import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeJsonAtomicSync } from './json-store.js';

/** @typedef {{channel:string,account:string,chatId:string,threadId?:string}} TaskRoute */
/** @typedef {'queued'|'starting'|'running'|'cancelling'|'completed'|'failed'|'cancelled'|'unknown'} TaskState */
/** @typedef {{id:string,childId:string,parentId:string,owner:string,route:TaskRoute,role:import('./agent-routing.js').AgentRole,prompt:string,requestId:string,state:TaskState,result?:string,delivery?:'pending'|'sending'|'sent'|'unknown'}} Task */

const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'unknown']);

/** @param {{dir:string,workspaceDir:string,ctx:any,authorized:(task:Task)=>boolean,isReachable:(task:Task)=>Promise<boolean>,send:(task:Task,text:string)=>Promise<{messageId?:string}>,logger:{warn:(text:string)=>void}}} deps */
export function createTasks({ dir, workspaceDir, ctx, authorized, isReachable, send, logger }) {
  const path = join(dir, 'tasks.json');
  /** @type {Task[]} */
  let tasks = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : [];
  if (!Array.isArray(tasks)) throw new Error('任务台账格式错误');
  /** @type {Map<string, {controller:AbortController, activation?:any, done?:Promise<void>}>} */
  const active = new Map();
  /** @type {Map<string, Promise<void>>} */
  const deliveries = new Map();
  let closed = false;

  /** @param {Task[]} next */
  function save(next) {
    writeJsonAtomicSync(path, next);
    tasks = next;
  }
  /** @param {string} id @param {Partial<Task>} patch */
  function set(id, patch) {
    save(tasks.map((task) => task.id === id ? { ...task, ...patch } : task));
  }
  /** @param {string} id */
  const get = (id) => tasks.find((task) => task.id === id);

  if (tasks.some((task) => task.delivery === 'sending' || ['starting', 'running', 'cancelling'].includes(task.state))) {
    save(tasks.map((task) => {
      if (task.delivery === 'sending') return { ...task, delivery: 'unknown' };
      if (['starting', 'running', 'cancelling'].includes(task.state)) {
        return { ...task, state: 'unknown', result: '重启前执行结果未确认，请核对原会话和工作区。', delivery: 'pending' };
      }
      return task;
    }));
  }

  /** @param {Task} task */
  async function publish(task) {
    try {
      if (!(await isReachable(task)) || closed || !authorized(task)) return;
      set(task.id, { delivery: 'sending' });
      const outcome = await send(task, '任务 ' + task.id + ' · ' + task.state + '\n' + (task.result ?? ''));
      set(task.id, { delivery: outcome.messageId ? 'sent' : 'unknown' });
    } catch {
      logger.warn('任务 ' + task.id + ' 的投递状态待核对');
    } finally { deliveries.delete(task.id); }
  }

  /** @param {Task} task @param {{controller:AbortController,activation?:any}} run */
  async function execute(task, run) {
    /** @type {TaskState} */
    let state = 'failed';
    let result = '任务启动失败';
    try {
      const resolved = await ctx.get('sessionController').resolveAgent(task.parentId);
      run.controller.signal.throwIfAborted();
      if (!resolved?.agent) throw new Error('父会话不可用');
      const role = task.role;
      const subagents = ctx.get('subagents');
      if (!subagents?.startActivation) throw new Error('DSH 委派服务不可用');
      run.activation = await subagents.startActivation({
        provider: 'spawn', childId: task.childId, parent: resolved.agent,
        prompt: [{ type: 'text', text: task.prompt }], label: role.id + ' ' + task.id, delivery: 'caller',
        signal: run.controller.signal,
        ...(role.cwd === undefined ? {} : { cwd: role.cwd }),
        ...(role.preset === undefined ? {} : { agentPreset: role.preset }),
        ...(role.model === undefined ? {} : { agentOptions: role.model })
      });
      if (run.controller.signal.aborted) await run.activation.dispose();
      else set(task.id, { state: 'running' });
      const outcome = await run.activation.result;
      state = outcome.stopReason === 'completed' ? 'completed' : 'failed';
      result = (outcome.output ?? []).filter((/** @type {any} */ block) => block.type === 'text').map((/** @type {any} */ block) => block.text).join('\n').slice(0, 12000);
      if (!result) result = typeof outcome.diagnostic === 'string' ? outcome.diagnostic.slice(0, 1000) : String(outcome.stopReason);
    } catch (error) {
      const code = /** @type {any} */ (error)?.code;
      if (typeof code === 'string' && /^[A-Z_0-9/-]{1,80}$/iu.test(code)) result += '（' + code + '）';
    } finally {
      if (run.controller.signal.aborted) {
        state = closed ? 'unknown' : 'cancelled';
        result = closed ? '服务关闭时任务尚未结算，请核对原工作区。' : '任务已取消。';
      }
      try { set(task.id, { state, result, delivery: 'pending' }); }
      finally { active.delete(task.id); }
    }
  }

  function tick() {
    if (closed) return;
    for (const task of tasks) {
      if (!authorized(task)) continue;
      if (task.delivery === 'pending' && !deliveries.has(task.id)) deliveries.set(task.id, publish(task));
      if (task.state !== 'queued' || active.size >= 3) continue;
      const running = tasks.filter((other) => active.has(other.id));
      if (running.filter((other) => other.owner === task.owner && other.route.channel === task.route.channel).length >= 2 ||
        running.some((other) => (other.role.cwd ?? workspaceDir) === (task.role.cwd ?? workspaceDir))) continue;
      set(task.id, { state: 'starting' });
      const run = { controller: new AbortController(), done: /** @type {Promise<void> | undefined} */ (undefined) };
      active.set(task.id, run);
      run.done = execute(task, run).catch(() => logger.warn('任务 ' + task.id + ' 的执行结算未能写入台账'));
    }
  }

  const timer = setInterval(() => {
    try { tick(); } catch { logger.warn('任务调度写入失败'); }
  }, 1000);
  timer.unref();

  return {
    /** @param {Omit<Task, 'id'|'childId'|'state'>} input */
    enqueue(input) {
      if (closed) throw new Error('任务调度正在关闭');
      const previous = tasks.find((task) => task.requestId === input.requestId);
      if (previous) return previous.id;
      if (tasks.filter((task) => !TERMINAL.has(task.state)).length >= 50) throw new Error('任务队列已满');
      const childId = randomUUID();
      const id = childId.replaceAll('-', '').slice(0, 12);
      save([...tasks, { ...input, id, childId, state: 'queued' }]);
      return id;
    },
    get,
    /** @param {string} childId */
    ownsChild(childId) { return tasks.some((task) => task.childId === childId); },
    /** @param {string} childId */
    runningChild(childId) { return tasks.find((task) => task.childId === childId && active.has(task.id)); },
    /** @param {TaskRoute} route @param {string} owner */
    list(route, owner) {
      return tasks.filter((task) => task.owner === owner && task.route.channel === route.channel &&
        task.route.account === route.account && task.route.chatId === route.chatId && task.route.threadId === route.threadId);
    },
    /** @param {Task} task */
    async cancel(task) {
      if (TERMINAL.has(task.state)) return false;
      if (task.state === 'queued') { set(task.id, { state: 'cancelled', result: '排队任务已取消。' }); return true; }
      const run = active.get(task.id);
      if (run === undefined) return false;
      set(task.id, { state: 'cancelling' });
      run.controller.abort();
      if (run.activation) await run.activation.dispose();
      return true;
    },
    /** @param {Task} task @param {string} text */
    async reply(task, text) {
      if (task.state !== 'running') throw new Error('该任务当前不接收补充消息');
      const parent = await ctx.get('sessionController').resolveAgent(task.parentId);
      return await ctx.get('subagents').sendMessage(parent.agent, task.childId, [{ type: 'text', text }]);
    },
    async stop() {
      closed = true;
      clearInterval(timer);
      const runs = [...active.values()];
      for (const run of runs) run.controller.abort();
      await Promise.allSettled(runs.flatMap((run) => [run.done, run.activation?.dispose()]));
      await Promise.allSettled(deliveries.values());
    }
  };
}
