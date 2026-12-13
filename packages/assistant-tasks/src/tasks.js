import { checkArtifact, taskOutcome, validateArtifact } from './outcomes.js';
import { visibleText } from '@junjiangao/assistant-runtime/turn';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeJsonAtomicSync } from '@junjiangao/assistant-runtime/json-store';
import { roleTaskPolicy, startRoleTaskSession } from './role-task-session.js';
import { canonicalWorkspacePath } from '@junjiangao/assistant-runtime/workspace';
import { truncate } from '@junjiangao/assistant-runtime/util';

/** @typedef {{channel:string,account:string,chatId:string,threadId?:string}} TaskRoute */
/** @typedef {'queued'|'starting'|'running'|'cancelling'|'completed'|'failed'|'cancelled'|'timed-out'|'unknown'} TaskState */
/** @typedef {{id:string,childId:string,parentId:string,owner:string,route:TaskRoute,role:import('@junjiangao/assistant-runtime/role-types').AssistantRole,prompt:string,constraints?:string[],acceptance?:string[],dependsOn?:string[],requestId:string,state:TaskState,result?:string,stopReason?:string,artifact?:import('./outcomes.js').Artifact,evidence?:import('./outcomes.js').Evidence,receiptId?:string,delivery?:'pending'|'sending'|'sent'|'unknown'|'readback'|'partial'|'rejected'}} Task */
/** @typedef {{stopReason:string,output?:Array<{type:string,text?:string}>,diagnostic?:string}} TaskOutcome */
/** @typedef {{result:Promise<TaskOutcome>, dispose:()=>Promise<void>,reply?:(text:string)=>void}} TaskActivation */
/** @typedef {{controller:AbortController, activation?:TaskActivation, disposal?:Promise<void>, done?:Promise<void>}} TaskRun */

const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'timed-out', 'unknown']);

// A Web delegate is read back by its parent; there is no IM delivery to retry.
/** @param {Task} task @returns {'readback'|'pending'} */
function resultDelivery(task) {
  return task.route?.channel === 'web' && task.owner === 'web-owner' && task.route.chatId === task.parentId
    ? 'readback' : 'pending';
}

/** @param {Task} task */
function pendingWebResult(task) {
  return task.delivery === 'pending' && TERMINAL.has(task.state) && resultDelivery(task) === 'readback';
}

/** @param {{dir:string,timeoutMs:number | (()=>number),ctx:any,authorized:(task:Task)=>boolean,isReachable:(task:Task)=>Promise<boolean>,send:(task:Task,text:string)=>Promise<{messageId?:string,receiptId?:string,delivery?:'sent'|'unknown'|'partial'|'rejected'}>,prepareWorkspace?:(role:Task['role'])=>string,attachWorkspace?:(childId:string,role:Task['role'],cwd:string)=>Promise<void>,logger:{warn:(text:string)=>void}}} deps */
export function createTasks({ dir, timeoutMs, ctx, authorized, isReachable, send, logger, prepareWorkspace, attachWorkspace }) {
  const path = join(dir, 'tasks.json');
  /** @type {Task[]} */
  let tasks = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : [];
  if (!Array.isArray(tasks)) throw new Error('任务台账格式错误');
  /** @type {Map<string, TaskRun>} */
  const active = new Map();
  /** @type {Map<string, Promise<void>>} */
  const deliveries = new Map();
  let closed = false, upgradeFenced = false;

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

  if (tasks.some((task) => pendingWebResult(task) || task.delivery === 'sending' || ['starting', 'running', 'cancelling'].includes(task.state))) {
    save(tasks.map((task) => {
      if (pendingWebResult(task)) return { ...task, delivery: 'readback' };
      if (task.delivery === 'sending') return { ...task, delivery: 'unknown' };
      if (['starting', 'running', 'cancelling'].includes(task.state)) {
        return { ...task, state: 'unknown', result: '重启前执行结果未确认，请核对原会话和工作区。', delivery: resultDelivery(task) };
      }
      return task;
    }));
  }

  /** @param {Task} task */
  async function publish(task) {
    try {
      if (!(await isReachable(task)) || closed || !authorized(task)) return;
      set(task.id, { delivery: 'sending' });
      const view = taskOutcome(task);
      const outcome = await send(task, '任务 ' + task.id + ' · ' + view.execution + ' · 产物' + view.artifact + '\n' + (task.result ?? ''));
      set(task.id, { delivery: outcome.delivery ?? (outcome.messageId ? 'sent' : 'unknown'), receiptId:outcome.receiptId });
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
    let nativeReason, evidence;
    try {
      const resolved = await ctx.get('sessionController').resolveAgent(task.parentId);
      signal.throwIfAborted();
      if (!resolved?.agent) throw new Error('父会话不可用');
      const role = task.role;
      const subagents = ctx.get('subagents');
      const prerequisites = task.dependsOn?.map((id) => id + '\n' + truncate(get(id)?.result ?? '', 3000));
      const prompt = [
        role.description === undefined ? undefined : '角色职责：' + role.description,
        '任务：' + task.prompt,
        task.artifact?.kind === 'file' ? '交付文件（相对工作区）：'+task.artifact.path : task.artifact ? '交付正文：请直接给出最终结果。' : undefined,
        task.constraints?.length ? '约束\n- ' + task.constraints.join('\n- ') : undefined,
        task.acceptance?.length ? '验收项\n- ' + task.acceptance.join('\n- ') : undefined,
        prerequisites?.length ? '前置任务交付\n' + prerequisites.join('\n\n') : undefined
      ].filter(Boolean).join('\n\n');
      const agents = ctx.get('agents');
      const parentCwd = resolved.agent.session?.header?.cwd;
      const policy = roleTaskPolicy(resolved.agent, task.route.channel !== 'web');
      const cwd = role.cwd ?? parentCwd;
      if (policy.isolated && (!agents?.create || !cwd)) {
        throw Object.assign(new Error('无法建立独立任务会话'), { code: 'TASK_SCOPE_UNAVAILABLE' });
      }
      const maxDepth = subagents?.resolveMaxDepth?.();
      const scoped = policy.isolated || (role.cwd !== undefined && agents?.create !== undefined &&
        (typeof parentCwd !== 'string' || canonicalWorkspacePath(parentCwd) !== role.cwd));
      if (!scoped && !subagents?.startActivation) throw new Error('DSH 委派服务不可用');
      // Resolving a cold parent can outlive the original pairing. Recheck at
      // the actual activation boundary, not only when the queue was scanned.
      if (!authorized(task)) {
        result = '任务入口授权已撤销，未启动委派。';
        return;
      }
      /** @type {TaskActivation} */
      const activation = scoped
        ? await startRoleTaskSession({ agents, parent: resolved.agent, task, cwd, prompt, signal, policy, maxDepth })
        : await subagents.startActivation({
          provider: 'spawn', childId: task.childId, parent: resolved.agent,
          prompt: [{ type: 'text', text: prompt }],
          label: (role.name ?? role.id) + ' ' + task.id, delivery: 'caller',
          signal, ...(maxDepth === undefined ? {} : { maxDepth }),
          // 存量任务可能没有目录快照，保持 DSH 的父目录继承行为。
          ...(role.cwd === undefined ? {} : { cwd: role.cwd }),
          ...(role.preset === undefined ? {} : { agentPreset: role.preset }),
          ...(role.model === undefined ? {} : { agentOptions: role.model })
        });
      run.activation = activation;
      const outcomePromise = activation.result;
      // DSH 同时提供 result 和 dispose，落盘异常时也必须结算这两条路径。
      outcomePromise.catch(() => {});
      if (!signal.aborted && !authorized(task)) abortRun(run,'cancelled');
      if (signal.aborted) await disposeActivation(run);
      else {
        set(task.id, { state: 'running' });
        if (role.cwd !== undefined) {
          await attachWorkspace?.(task.childId, role, role.cwd).catch(() => logger.warn('任务 ' + task.id + ' 的会话工作区未能保存'));
        }
      }
      result = '任务执行失败';
      const outcome = await outcomePromise;
      nativeReason = outcome.stopReason;
      const text = visibleText(outcome.output ?? []);
      result = truncate(text,12000);
      if (!result) result = typeof outcome.diagnostic === 'string' ? outcome.diagnostic.slice(0, 1000) : '没有可回读的终稿。';
      state = nativeReason === 'completed' ? 'completed' : nativeReason === 'aborted' ? 'cancelled' :
        nativeReason === 'interrupted' ? 'unknown' : 'failed';
      if (state === 'completed' && !signal.aborted) evidence = checkArtifact(task,text);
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
      try { set(task.id, { state, result, stopReason:nativeReason, evidence, delivery: resultDelivery(task) }); }
      finally { active.delete(task.id); }
    }
  }

  function tick() {
    if (closed || upgradeFenced) return;
    for (const task of tasks) {
      if (!authorized(task)) continue;
      if (task.delivery === 'pending' && !deliveries.has(task.id)) deliveries.set(task.id, publish(task));
      if (task.state !== 'queued' || active.size >= 3) continue;
      const dependencies = task.dependsOn?.map(get) ?? [];
      if (dependencies.some((prior) => prior === undefined || (TERMINAL.has(prior.state) && (prior.state !== 'completed' || prior.artifact && prior.evidence !== 'readable')))) {
        set(task.id, { state: 'failed', result: '前置任务未成功完成，本任务未执行。', delivery: resultDelivery(task) });
        continue;
      }
      if (dependencies.some((prior) => prior?.state !== 'completed')) continue;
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
      if (input.artifact !== undefined) validateArtifact(input.artifact);
      if (tasks.filter((task) => !TERMINAL.has(task.state)).length >= 50) throw new Error('任务队列已满');
      for (const id of input.dependsOn ?? []) {
        const prior = get(id);
        if (prior === undefined || prior.parentId !== input.parentId || prior.owner !== input.owner ||
            prior.route.channel !== input.route.channel || prior.route.account !== input.route.account ||
            prior.route.chatId !== input.route.chatId || prior.route.threadId !== input.route.threadId) {
          throw new Error('前置任务必须属于同一发起会话和入口');
        }
      }
      const cwd = prepareWorkspace?.(input.role);
      const role = cwd === undefined ? input.role : { ...input.role, cwd };
      const childId = randomUUID();
      const id = childId.replaceAll('-', '').slice(0, 12);
      save([...tasks, { ...input, role, id, childId, state: 'queued' }]);
      return id;
    },
    // A fence pauses new starts/retries; queued work stays in the existing persistent ledger.
    /** @param {boolean} value */
    setUpgradeFenced(value){upgradeFenced=value;},
    upgradeIdle:()=>!active.size && !deliveries.size,
    get,
    findChild,
    recent: () => tasks.slice(-20).reverse(),
    /**
     * 子会话的原生 Job 归 DSH 管理。这里只投影运行数，不消费输出、转交
     * 命令行或再次 jobs.start（后者会额外唤醒父会话）。
     * @param {Task} task
     */
    activeJobCount(task) {
      if (!active.has(task.id) || !authorized(task)) return 0;
      const jobs = ctx.get('jobs')?.list?.(task.childId) ?? [];
      return jobs.filter((/** @type {{owner?:string,status:string}} */ job) =>
        job.owner === task.childId && (job.status === 'running' || job.status === 'stopping')).length;
    },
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
    async retryDelivery(task) {
      const current = get(task.id);
      if (closed || upgradeFenced || !current?.receiptId || !authorized(current) || deliveries.has(task.id) ||
          (current.delivery !== 'partial' && current.delivery !== 'rejected')) return false;
      const attempt = publish(current);
      deliveries.set(task.id, attempt);
      await attempt;
      return get(task.id)?.delivery === 'sent';
    },
    /** @param {Task} task */
    async cancel(task) {
      const current = get(task.id);
      if (current === undefined || TERMINAL.has(current.state)) return false;
      if (current.state === 'queued') {
        set(task.id, { state: 'cancelled', result: '排队任务已取消。',
          ...(resultDelivery(current) === 'readback' ? { delivery: 'readback' } : {}) });
        return true;
      }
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
      if (run.activation?.reply !== undefined) return run.activation.reply(text);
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
