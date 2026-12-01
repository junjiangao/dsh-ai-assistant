import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeJsonAtomicSync } from './json-store.js';
import { truncate } from './util.js';

/** @typedef {{channel:string,account:string,chatId:string,threadId?:string}} TaskRoute */
/** @typedef {'queued'|'starting'|'running'|'cancelling'|'completed'|'failed'|'cancelled'|'timed-out'|'unknown'} TaskState */
/** @typedef {{id:string,childId:string,parentId:string,owner:string,route:TaskRoute,role:import('./agent-routing.js').AgentRole,prompt:string,requestId:string,state:TaskState,result?:string,delivery?:'pending'|'sending'|'sent'|'unknown'}} Task */
/** @typedef {{stopReason:string,output?:Array<{type:string,text?:string}>,diagnostic?:string}} TaskOutcome */
/** @typedef {{result:Promise<TaskOutcome>, dispose:()=>Promise<void>}} TaskActivation */
/** @typedef {{controller:AbortController, activation?:TaskActivation, disposal?:Promise<void>, done?:Promise<void>}} TaskRun */

const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'timed-out', 'unknown']);

/** @param {{dir:string,timeoutMs:number | (()=>number),ctx:any,authorized:(task:Task)=>boolean,isReachable:(task:Task)=>Promise<boolean>,send:(task:Task,text:string)=>Promise<{messageId?:string}>,logger:{warn:(text:string)=>void}}} deps */
export function createTasks({ dir, timeoutMs, ctx, authorized, isReachable, send, logger }) {
  const path = join(dir, 'tasks.json');
  /** @type {Task[]} */
  let tasks = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : [];
  if (!Array.isArray(tasks)) throw new Error('任务台账格式错误');
  /** @type {Map<string, TaskRun>} */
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
  /** @param {unknown} childId */
  const findChild = (childId) => typeof childId === 'string' ? tasks.find((task) => task.childId === childId) : undefined;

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
      if (get(task.id)?.delivery === 'sending') {
        try { set(task.id, { delivery: 'unknown' }); }
        catch { logger.warn('任务 ' + task.id + ' 的投递状态未能写入台账'); }
      }
    } finally { deliveries.delete(task.id); }
  }

  /** @param {TaskRun} run */
  function disposeActivation(run) {
    if (run.activation === undefined) return;
    const activation = run.activation;
    return run.disposal ??= Promise.resolve().then(() => activation.dispose());
  }

  /** @param {TaskRun} run @param {'cancelled'|'timed-out'|'shutdown'} reason */
  function abortRun(run, reason) {
    run.controller.abort(reason);
    disposeActivation(run)?.catch(() => {});
  }

  /** @param {Task} task @param {TaskRun} run */
  async function execute(task, run) {
    const signal = run.controller.signal;
    const limit = typeof timeoutMs === 'number' ? timeoutMs : timeoutMs();
    const deadline = limit === 0 ? undefined : setTimeout(() => {
      if (signal.aborted) return;
      try { set(task.id, { state: 'cancelling' }); }
      catch { logger.warn('任务 ' + task.id + ' 的超时状态未能写入台账'); }
      abortRun(run, 'timed-out');
    }, limit).unref();
    /** @type {TaskState} */
    let state = 'failed';
    let result = '任务启动失败';
    try {
      const resolved = await ctx.get('sessionController').resolveAgent(task.parentId);
      signal.throwIfAborted();
      if (!resolved?.agent) throw new Error('父会话不可用');
      const role = task.role;
      const subagents = ctx.get('subagents');
      if (!subagents?.startActivation) throw new Error('DSH 委派服务不可用');
      const prompt = role.description === undefined ? task.prompt : '角色职责：' + role.description + '\n\n任务：' + task.prompt;
      /** @type {TaskActivation} */
      const activation = await subagents.startActivation({
        provider: 'spawn', childId: task.childId, parent: resolved.agent,
        prompt: [{ type: 'text', text: prompt }],
        label: (role.name ?? role.id) + ' ' + task.id, delivery: 'caller',
        signal,
        // 角色没写 cwd 时不传：子代理继承父会话的工作目录（父会话默认落在 $DSH_HOME/workspace）。
        ...(role.cwd === undefined ? {} : { cwd: role.cwd }),
        ...(role.preset === undefined ? {} : { agentPreset: role.preset }),
        ...(role.model === undefined ? {} : { agentOptions: role.model })
      });
      run.activation = activation;
      const outcomePromise = activation.result;
      // DSH 同时提供 result 和 dispose，落盘异常时也必须结算这两条路径。
      outcomePromise.catch(() => {});
      if (signal.aborted) await disposeActivation(run);
      else set(task.id, { state: 'running' });
      result = '任务执行失败';
      const outcome = await outcomePromise;
      result = truncate((outcome.output ?? []).filter((block) => block.type === 'text').map((block) => block.text).join('\n'), 12000);
      if (!result) result = typeof outcome.diagnostic === 'string' ? outcome.diagnostic.slice(0, 1000) : String(outcome.stopReason);
      state = outcome.stopReason === 'completed' ? 'completed' : 'failed';
    } catch (error) {
      const code = /** @type {any} */ (error)?.code;
      if (typeof code === 'string' && /^[A-Z_0-9/-]{1,80}$/iu.test(code)) result += '（' + code + '）';
      disposeActivation(run)?.catch(() => {});
    } finally {
      clearTimeout(deadline);
      const stopReason = signal.reason;
      run.controller.abort('settled');
      if (stopReason === 'shutdown') {
        state = 'unknown';
        result = '服务关闭时任务尚未结算，请核对原工作区。';
      } else if (stopReason === 'timed-out') {
        state = 'timed-out';
        result = '任务超过执行时限，已请求停止。';
      } else if (stopReason === 'cancelled') {
        state = 'cancelled';
        result = '任务已取消。';
      }
      try { await run.disposal; }
      catch {
        state = 'unknown';
        result = 'DSH 未确认任务已停止，请核对原会话和工作区。';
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
      // 未指定目录时 DSH 继承父会话实际目录，无法提前判定与另一任务是否重叠。
      if (running.filter((other) => other.owner === task.owner && other.route.channel === task.route.channel).length >= 2 ||
        running.some((other) => task.role.cwd === undefined || other.role.cwd === undefined || other.role.cwd === task.role.cwd)) continue;
      set(task.id, { state: 'starting' });
      /** @type {TaskRun} */
      const run = { controller: new AbortController() };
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
    findChild,
    /** @param {string} childId */
    runningChild(childId) {
      const task = findChild(childId);
      return task !== undefined && active.has(task.id) ? task : undefined;
    },
    /** @param {TaskRoute} route @param {string} owner */
    list(route, owner) {
      return tasks.filter((task) => task.owner === owner && task.route.channel === route.channel &&
        task.route.account === route.account && task.route.chatId === route.chatId && task.route.threadId === route.threadId);
    },
    /** @param {Task} task */
    async cancel(task) {
      const current = get(task.id);
      if (current === undefined || TERMINAL.has(current.state)) return false;
      if (current.state === 'queued') { set(task.id, { state: 'cancelled', result: '排队任务已取消。' }); return true; }
      const run = active.get(task.id);
      if (run === undefined) return false;
      if (!run.controller.signal.aborted) {
        set(task.id, { state: 'cancelling' });
        abortRun(run, 'cancelled');
      }
      return true;
    },
    /** @param {Task} task @param {string} text */
    async reply(task, text) {
      const run = active.get(task.id);
      if (run === undefined || get(task.id)?.state !== 'running') throw new Error('该任务当前不接收补充消息');
      const parent = await ctx.get('sessionController').resolveAgent(task.parentId);
      const signal = run.controller.signal;
      if (signal.aborted || get(task.id)?.state !== 'running') throw new Error('该任务当前不接收补充消息');
      if (parent?.agent === undefined) throw new Error('父会话不可用');
      return await ctx.get('subagents').sendMessage(parent.agent, task.childId, [{ type: 'text', text }], { signal });
    },
    async stop() {
      closed = true;
      clearInterval(timer);
      const runs = [...active.values()];
      for (const run of runs) abortRun(run, 'shutdown');
      await Promise.allSettled(runs.map((run) => run.done));
      await Promise.allSettled(deliveries.values());
    }
  };
}
