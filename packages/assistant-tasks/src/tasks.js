import { checkArtifact, taskOutcome, validateArtifact } from './outcomes.js';
import { visibleText } from '@junjiangao/assistant-runtime/turn';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeJsonAtomicSync } from '@junjiangao/assistant-runtime/json-store';
import { currentDestination,notify,sameEntrance,sameHome } from './origin.js';
import { truncate } from '@junjiangao/assistant-runtime/util';
import { IM_PUBLICATION_TOOLS } from '@junjiangao/assistant-runtime/tool-observation';

/** @typedef {import('./origin.js').Home} Home */
/** @typedef {{sessionId:string,home?:Home}} Origin */
/** @typedef {'queued'|'starting'|'running'|'cancelling'|'completed'|'failed'|'cancelled'|'timed-out'|'unknown'} TaskState */
/** @typedef {{text:string,attempt:number,status:'pending'|'sending'|'sent'|'unknown'|'partial'|'rejected'}} TaskPart */
/** @typedef {{id:string,childId:string,parentId:string,home?:Home,parts?:TaskPart[],role:import('@junjiangao/assistant-runtime/role-types').AssistantRole,prompt:string,constraints?:string[],acceptance?:string[],dependsOn?:string[],requestId:string,state:TaskState,result?:string,stopReason?:string,artifact?:import('./outcomes.js').Artifact,evidence?:import('./outcomes.js').Evidence,attempt?:number,delivery?:'pending'|'sending'|'sent'|'unknown'|'readback'|'partial'|'rejected'}} Task */
/** @typedef {{stopReason:string,output?:Array<{type:string,text?:string}>}} TaskOutcome */
/** @typedef {{result:Promise<TaskOutcome>, dispose:()=>Promise<void>}} TaskActivation */
/** @typedef {{controller:AbortController, published?:boolean, activation?:TaskActivation, disposal?:Promise<void>, done?:Promise<void>}} TaskRun */

const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'timed-out', 'unknown']);

// A Web delegate is read back by its parent; there is no IM delivery to retry.
/** @param {Task} task @returns {'readback'|'pending'|'unknown'} */
function resultDelivery(task) {
  if (task.delivery==='unknown') return 'unknown';
  return task.home ? 'pending' : 'readback';
}

/** Split the terminal text before sending so verified parts have independent native receipt IDs.
 * For Chinese and emoji use UTF-8 bytes; prefer a preceding paragraph/newline.
 * @param {string} text @param {number} budget @returns {TaskPart[]}
 */
export function splitResult(text,budget=1500) {
  if (!text) return [];
  /** @type {string[]} */ const parts=[];
  let begin=0,end=0,bytes=0,bookmark=0;
  for(const ch of text) {
    const width=Buffer.byteLength(ch);
    if(bytes+width>budget && end>begin) {
      const cut=bookmark>begin && end-bookmark<=(end-begin)/2 ? bookmark : end;
      parts.push(text.slice(begin,cut));
      begin=cut;bytes=Buffer.byteLength(text.slice(begin,end));bookmark=0;
    }
    if (ch==='\n') bookmark=end+1;
    end+=ch.length;bytes+=width;
  }
  if(end>begin)parts.push(text.slice(begin,end));
  return parts.map(text=>({text,attempt:0,status:'pending'}));
}

/** @param {Task} task */
export function canRetryDelivery(task) {
  if (task.parts===undefined) return task.delivery==='rejected';
  return ['rejected','partial'].includes(task.delivery??'') &&
    task.parts.some(p=>p.status==='rejected') && task.parts.every(p=>!['unknown','partial','sending'].includes(p.status));
}

/** @param {Task} task @param {Origin} origin */
export function belongsTo(task,origin) {
  return task.parentId===origin.sessionId && sameHome(task.home,origin.home);
}

/** @param {{dir:string,timeoutMs:()=>number,ctx:any,authorized:(task:Task)=>boolean,prepareWorkspace:(role:Task['role'],parentId:string)=>string,logger:{warn:(text:string)=>void}}} deps */
export function createTasks({ dir, timeoutMs, ctx, authorized, logger, prepareWorkspace }) {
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

  // DSH grants a spawned child its parent's native IM bindings. An attempted
  // or confirmed nested/direct publication makes an automatic second send unsafe.
  /** @param {string} sessionId */
  function notePublication(sessionId) {
    const task=findChild(sessionId);
    if (!task?.home) return;
    const run=active.get(task.id);
    if (!run || run.published) return;
    run.published=true;
    set(task.id,{delivery:'unknown'});
  }
  ctx.on('session/event',(/** @type {any} */ session,/** @type {any} */ {type,data})=>{
    if (!['tool/call','tool/ptc-dispatch-start','tool/ptc-dispatch'].includes(type)) return;
    if (!IM_PUBLICATION_TOOLS.has(data?.name)) return;
    notePublication(session.id);
  },{global:true});
  const watchToolResults=()=>ctx.on('tools/result',(/** @type {any} */ exec)=>{
    if (!IM_PUBLICATION_TOOLS.has(exec?.name)) return;
    const session=exec?.agent?.session;
    if (typeof session?.id==='string') notePublication(session.id);
  },{global:true});
  if (typeof ctx.effect==='function') ctx.effect(watchToolResults,'assistant-tasks: nested publication');
  else watchToolResults();

  /** @param {Task} task */
  const pendingWeb = task=>!task.home && task.delivery==='pending' && TERMINAL.has(task.state);
  if (tasks.some((task) => pendingWeb(task) || task.delivery === 'sending' || ['starting', 'running', 'cancelling'].includes(task.state))) {
    save(tasks.map((task) => {
      if (pendingWeb(task)) return {...task,delivery:'readback'};
      if (task.delivery === 'sending') return { ...task, delivery:'unknown', parts:task.parts?.map(p=>
        p.status==='sending' ? {...p,status:'unknown'} : p) };
      if (['starting', 'running', 'cancelling'].includes(task.state)) {
        return { ...task, state: 'unknown', result: '重启前执行结果未确认，请核对原会话和工作区。', delivery: resultDelivery(task) };
      }
      return task;
    }));
  }

  /** @param {Task} task */
  async function publish(task) {
    try {
      const home=task.home;
      if (!home || closed || !mayNotify(task)) return;
      const view=taskOutcome(task);
      const text='任务 ' + task.id + ' · ' + view.execution + ' · 产物' + view.artifact + '\n' + (task.result ?? '');
      const parts=task.parts?.map(row=>({...row})) ?? splitResult(text);
      const storeParts=(/** @type {Task['delivery']} */ delivery)=>set(task.id,{delivery,parts:parts.map(row=>({...row}))});
      for(const [i,part] of parts.entries()) {
        if(part.status==='sent')continue;
        if(!mayNotify(task) || closed)return;
        if(part.status==='unknown' || part.status==='partial' || part.status==='sending')return;
        part.status='sending';part.attempt++;
        storeParts('sending');
        const status=await notify(ctx,home,part.text,'assistant:task:'+task.childId+':'+i+':'+part.attempt);
        part.status=status==='confirmed' ? 'sent' : status==='partial' ? 'partial'
          : status==='failed' ? 'rejected' : 'unknown';
        const hasSent=parts.some(p=>p.status==='sent');
        if(part.status!=='sent') {
          storeParts(part.status==='partial' || hasSent ? 'partial' : part.status);
          return;
        }
        // A stop between parts is not an ambiguous in-flight send. On the
        // next connector wake, only never-attempted parts may continue.
        storeParts(i===parts.length-1 ? 'sent' : 'pending');
      }
    } catch {
      logger.warn('任务 ' + task.id + ' 的投递状态待核对');
      if (get(task.id)?.delivery === 'sending') {
        try { set(task.id, { delivery: 'unknown' }); }
        catch { logger.warn('任务 ' + task.id + ' 的投递状态未能写入台账'); }
      }
    }
  }

  /** @param {Task} task */
  function deliver(task) {
    const attempt=publish(task).finally(()=>deliveries.delete(task.id));
    deliveries.set(task.id,attempt);
    return attempt;
  }

  /** @param {Task} task */
  async function parentOf(task) {
    return task.home ? ctx.get('im').sessions.agent(task.parentId)
      : (await ctx.get('sessionController').resolveAgent(task.parentId))?.agent;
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
    const limit = timeoutMs();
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
      const parent = await parentOf(task);
      signal.throwIfAborted();
      if (!parent) throw new Error('父会话不可用');
      const role = task.role;
      const subagents = ctx.get('subagents');
      const prerequisites = task.dependsOn?.map((id) => id + '\n' + truncate(get(id)?.result ?? '', 3000));
      const prompt = [
        role.description === undefined ? undefined : '角色职责：' + role.description,
        task.home ? '请只返回任务终稿，由任务台账通知原聊天，不要另用 im_reply、im_send 或 im_send_file 发布。' : undefined,
        '遇到需要用户决定或权限不足的事项，请在终稿说明待确认项，交给原会话处理。',
        '任务：' + task.prompt,
        task.artifact?.kind === 'file' ? '交付文件（相对工作区）：'+task.artifact.path : task.artifact ? '交付正文：请直接给出最终结果。' : undefined,
        task.constraints?.length ? '约束\n- ' + task.constraints.join('\n- ') : undefined,
        task.acceptance?.length ? '验收项\n- ' + task.acceptance.join('\n- ') : undefined,
        prerequisites?.length ? '前置任务交付\n' + prerequisites.join('\n\n') : undefined
      ].filter(Boolean).join('\n\n');
      const maxDepth = subagents.resolveMaxDepth();
      // The DSH record may have been reset while a cold session resumed.
      if (!authorized(task)) {
        result = '任务入口授权已撤销，未启动委派。';
        return;
      }
      /** @type {TaskActivation} */
      const activation = await subagents.startActivation({
          provider: 'spawn', childId: task.childId, parent,
          prompt: [{ type: 'text', text: prompt }],
          label: (role.name ?? role.id) + ' ' + task.id, delivery: 'caller',
          signal, maxDepth, cwd:role.cwd,
          // 不传 agentPreset：宿主从父会话实际装配的预设组合子会话。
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
        // DSH owns the child and its working-directory selection. Restore
        // only the local role snapshot and the Web workspace association.
        try {await ctx.get('assistantRoles')?.workspaces?.record?.(task.childId,role,role.cwd);}
        catch {logger.warn('后台任务 ' + task.id + ' 工作区未登记，请核对原会话。');}
      }
      result = '任务执行失败';
      const outcome = await outcomePromise;
      nativeReason = outcome.stopReason;
      const text = visibleText(outcome.output ?? []);
      result = truncate(text,12000);
      if (!result) result = '没有可回读的终稿。';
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
      try { set(task.id, { state, result, stopReason:nativeReason, evidence, delivery: run.published ? 'unknown' : resultDelivery(task) }); }
      finally { active.delete(task.id); }
    }
  }

  function tick() {
    if (closed) return;
    for (const task of tasks) {
      if (task.delivery==='pending' && mayNotify(task) && !deliveries.has(task.id)) void deliver(task);
      if (task.state!=='queued' || active.size>=3 || !authorized(task)) continue;
      const dependencies = task.dependsOn?.map(get) ?? [];
      if (dependencies.some((prior) => prior === undefined || (TERMINAL.has(prior.state) && (prior.state !== 'completed' || prior.artifact && prior.evidence !== 'readable')))) {
        set(task.id, { state: 'failed', result: '前置任务未成功完成，本任务未执行。', delivery: resultDelivery(task) });
        wake();
        continue;
      }
      if (dependencies.some((prior) => prior?.state !== 'completed')) continue;
      const running = tasks.filter((other) => active.has(other.id));
      if (running.filter((other) => other.parentId === task.parentId).length >= 2 ||
        running.some((other) => other.role.cwd === task.role.cwd)) continue;
      set(task.id, { state: 'starting' });
      /** @type {TaskRun} */
      const run = { controller: new AbortController() };
      active.set(task.id, run);
      run.done = execute(task, run).finally(wake).catch(() => logger.warn('任务 ' + task.id + ' 的执行结算未能写入台账'));
    }
  }

  // Only business dependencies are queued here. DSH itself runs every child.
  /** @param {Task} task */
  function mayNotify(task) {
    return !!task.home && ctx.get('assistantRoles')?.routing?.enabled!==false &&
      currentDestination(ctx,task.home)!==undefined &&
      ctx.get('assistantNativeIm')?.connectorReady?.(task.home.trigger)!==false;
  }

  function wake() {
    queueMicrotask(()=>{try {tick();} catch {logger.warn('任务状态写入失败');}});
  }

  return {
    /** @param {Omit<Task, 'id'|'childId'|'state'>} input */
    enqueue(input) {
      if (closed) throw new Error('任务调度正在关闭');
      const previous = tasks.find((task) => task.requestId === input.requestId &&
        belongsTo(task,{sessionId:input.parentId,home:input.home}));
      if (previous) return previous.id;
      if (input.artifact !== undefined) validateArtifact(input.artifact);
      if (tasks.filter((task) => !TERMINAL.has(task.state)).length >= 50) throw new Error('任务队列已满');
      for (const id of input.dependsOn ?? []) {
        const prior = get(id);
        if (prior === undefined || !belongsTo(prior,{sessionId:input.parentId,home:input.home})) {
          throw new Error('前置任务必须属于同一发起会话和入口');
        }
      }
      const role = { ...input.role, cwd:prepareWorkspace(input.role,input.parentId) };
      const childId = randomUUID();
      const id = childId.replaceAll('-', '').slice(0, 12);
      save([...tasks, { ...input, role, id, childId, state: 'queued' }]);
      wake();
      return id;
    },
    wake,
    canRetryDelivery,
    get,
    findChild,
    /** Internal liveness only: list() is scoped by home and cannot answer this.
     * @param {string} id */
    hasUnsettledParent(id) {
      return tasks.some(task=>task.parentId===id && (!TERMINAL.has(task.state) ||
        task.state==='unknown' || task.delivery==='sending' || task.delivery==='pending' ||
        active.has(task.id) || deliveries.has(task.id)));
    },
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
    /** @param {Origin} origin */
    list(origin) {
      return tasks.filter(task=>belongsTo(task,origin) || TERMINAL.has(task.state) && sameEntrance(task.home,origin.home));
    },
    /** @param {Task} task */
    async retryDelivery(task) {
      const current = get(task.id);
      if (closed || current===undefined || !canRetryDelivery(current) || !mayNotify(current) || deliveries.has(task.id)) return false;
      await deliver(current);
      return get(task.id)?.delivery === 'sent';
    },
    /** @param {Task} task */
    async cancel(task) {
      const current = get(task.id);
      if (current === undefined || TERMINAL.has(current.state)) return false;
      if (current.state === 'queued') {
        set(task.id, { state: 'cancelled', result: '排队任务已取消。',
          delivery: resultDelivery(current) });
        wake();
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
      const parent = await parentOf(task);
      const signal = run.controller.signal;
      if (signal.aborted || get(task.id)?.state !== 'running') throw new Error('该任务当前不接收补充消息');
      if (!parent || !authorized(task)) throw new Error('父会话不可用');
      return await ctx.get('subagents').sendMessage(parent, task.childId, [{ type: 'text', text }], { signal });
    },
    async stop() {
      closed = true;
      const runs = [...active.values()];
      for (const run of runs) abortRun(run, 'shutdown');
      await Promise.allSettled(runs.map((run) => run.done));
      await Promise.allSettled(deliveries.values());
    }
  };
}
