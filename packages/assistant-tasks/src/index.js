import { taskOutcome } from './outcomes.js';
import { createSessionMetadataIndex } from '@junjiangao/assistant-runtime/session-metadata';
import { join } from 'node:path';
import { createTasks } from './tasks.js';
import { scheduleReceipt } from '@junjiangao/assistant-runtime/schedule-source';
import { createScheduleRoutes,listAllSchedules } from './schedule-routes.js';
import { registerTaskTools } from './tools.js';
import { createTaskCommand } from './commands.js';
import { systemClock,routeKey as routeKeyOf } from '@junjiangao/assistant-runtime/util';
export const name='assistant-tasks';
export const inject=['assistantRuntime','assistantRoles','sessionController'];
/** @param {any} ctx */
export function apply(ctx) {
  const runtime=ctx.get('assistantRuntime');
  if(runtime.mode!=='daemon')return;
  const roles=ctx.get('assistantRoles'),agentRouting=roles.routing,roleWorkspaces=roles.workspaces;
  const config={channelsDir:join(runtime.dshHome,'channels')},clock=systemClock,logger=ctx.logger;
  const core=()=>ctx.get('channelCore');
  const metadata=createSessionMetadataIndex(runtime.dshHome);
  let closing=false;
  const pending=new Set();
  /** @param {Promise<any>} promise */
  function track(promise){pending.add(promise);void promise.finally(()=>pending.delete(promise)).catch(()=>{});return promise;}
  const audit={record:(/** @type {string} */ kind,/** @type {Record<string,unknown>} */ data)=>runtime.daemon?.audit.record(kind,data)};
  const owners=new Proxy(/** @type {Readonly<Record<string,readonly string[]>>} */({}),{get:(_target,key)=>key==='web' ? ['web-owner'] : core()?.config.owners[key] ?? []});
  /** @param {string} id */
  function resolveOrigin(id) {
    const origin=core()?.resolveMessageBinding(id,{history:true});
    if(origin)return origin;
    if(!roleWorkspaces.get(id))return undefined;
    const saved=metadata.lookup(id);
    if(saved.routes.length || saved.schedules.some(row=>row.channel && row.channel!=='web'))return undefined;
    const route={channel:'web',account:'default',chatId:id};
    return {routeKey:routeKeyOf(route),route,entry:{userId:'web-owner'}};
  }
  /** @param {import('./tasks.js').Task} task */
  const authorized=task=>agentRouting.enabled && (task.route.channel==='web' ? task.owner==='web-owner' && Boolean(roleWorkspaces.get(task.parentId)) : core()?.isOwnerAuthorized(task.route,task.owner)===true);
  const tasks=createTasks({dir:config.channelsDir,timeoutMs:()=>roles.settings.read().taskTimeoutMs,ctx,logger,authorized,
    isReachable:async task=>task.route.channel!=='web' && await core()?.isRouteReachable(task.route)===true,
    send:(task,text)=>{const channel=core();if(!channel)throw new Error('消息核心不可用');return channel.sendMessage(task.route,text,{throws:true,owner:task.owner,task:{childId:task.childId,receiptId:task.receiptId}});},
    prepareWorkspace:role=>roleWorkspaces.prepare(role,join(runtime.dshHome,'workspace')),
    attachWorkspace:(id,role,cwd)=>roleWorkspaces.record(id,role,cwd)});
  // No periodic task starts before a split worker has claimed and checked its fence.
  if(process.env.DSH_ASSISTANT_CHANNEL_GATEWAY_SOCKET!==undefined) {
    tasks.setUpgradeFenced(core()?.gatewayWorkerStatus?.()?.state!=='active');
  }
  /**
   * 会话自身的元数据：header 里的 `cwd` 与宿主的当前 preset 投影（`dsh-session/src/types.ts` 的 SessionWireHeader）。
   * 归档迁移靠它保留原会话的实际目录与 preset，而不是回退到角色配置的默认值。
   * @param {string} sessionId
   * @returns {{ cwd?: string, agentPreset?: string }}
   */
  function sessionMetaOf(sessionId) {
    const session = /** @type {any} */ (ctx.get('sessions'))?.get?.(sessionId);
    const header = session?.header;
    if (header === undefined || header === null) return {};
    const preset = ctx.get('agentPresets')?.presetForSession?.(session) ?? header.agentPreset;
    return {
      ...(typeof header.cwd === 'string' && header.cwd !== '' ? { cwd: header.cwd } : {}),
      ...(typeof preset === 'string' && preset !== '' ? { agentPreset: preset } : {})
    };
  }

  // 定时任务 → 物理聊天入口。宿主的 schedule 只认识会话，不认识聊天；这张表补上那一层。
  const scheduleRoutes = createScheduleRoutes({
    dir: config.channelsDir,
    clock,
    logger: { warn: logger.warn, info: logger.info },
    resolveOrigin,
    owners,
    schedule: () => /** @type {any} */ (ctx.get('schedule')),
    archivedSessionIds: () => /** @type {any} */ (ctx.get('workspaceRegistry'))?.archivedSessionIds ?? [],
    cwdOf: (sessionId) => roleWorkspaces.get(sessionId)?.cwd,
    workspaceRoleId: (sessionId) => roleWorkspaces.get(sessionId)?.roleId,
    sessionMeta: sessionMetaOf,
    roleOf: (roleId) => agentRouting.roles.get(roleId),
    send: (chat, text, owner) => core()?.sendMessage(chat,text,{owner}) ?? Promise.resolve()
  });

  /**
   * 建任务时实时捕获物理入口。
   *
   * 为什么不能只靠对账：involvedSessionIds 只保证"建账时的入口是唯一的"，
   * 用户之后可能在别的聊天里编辑同一个任务；实时捕获才能钉住**创建那一刻**的用户入口。
   * @param {string} sessionId
   * @param {any} event tool/result 事件
   * @param {string | undefined} toolName
   * @returns {Promise<void>}
   */
  async function captureScheduleCreate(sessionId, event, toolName) {
    if (closing || toolName !== 'schedule_create' || event?.data?.message?.isError === true) return;
    const origin = resolveOrigin(sessionId);
    if (origin === undefined) return;
    const text = (event.data?.message?.content ?? [])
      .filter((/** @type {any} */ block) => block?.type === 'text' && typeof block.text === 'string')
      .map((/** @type {any} */ block) => block.text).join('');
    /** @type {any} */
    let task;
    try {
      task = JSON.parse(text);
    } catch {
      return;
    }
    if (typeof task?.id !== 'string' || task.id === '' || typeof task?.target?.kind !== 'string') return;
    const target = task.target;
    const targetSessionId = target.kind === 'session' || target.kind === 'new_once' ? target.sessionId : undefined;
    const roleId = roleWorkspaces.get(sessionId)?.roleId;
    const meta = sessionMetaOf(sessionId);
    await scheduleRoutes?.bind(task.id, {
      channel: origin.route.channel,
      account: origin.route.account,
      chatId: origin.route.chatId,
      ...(origin.route.threadId === undefined ? {} : { threadId: origin.route.threadId }),
      ...(origin.entry.userId === undefined ? {} : { owner: origin.entry.userId }),
      ...(roleId === undefined ? {} : { roleId }),
      ...(meta.agentPreset === undefined ? {} : { preset: meta.agentPreset }),
      ...(meta.cwd === undefined ? {} : { cwd: meta.cwd }),
      targetKind: target.kind,
      ...(typeof targetSessionId === 'string' ? { targetSessionId } : {})
    }, { source: 'created' });
    audit.record('schedule-route-captured', { channel: origin.route.channel, scheduleId: task.id, targetKind: target.kind });
  }

  /**
   * 定时任务路由对账：任务增删改后重新收敛 schedule-routes.json。
   *
   * 单飞 + dirty 重跑：一次对账是"读全量 → 删陈旧 → 建缺失"的多步写，两个 `schedule/changed`
   * 并发进来会拿着交叉的快照互相覆盖（删掉对方刚建的记录）。所以同一时刻只跑一轮，
   * 期间再来的触发只置一个 dirty 标记，本轮结束后补跑一次。
   * @returns {Promise<unknown>}
   */
  /** @type {Promise<unknown> | undefined} */
  let reconcileTask;
  let reconcileDirty = false;
  function reconcileScheduleRoutes() {
    const service = /** @type {any} */ (ctx.get('schedule'));
    if (closing || typeof service?.list !== 'function' || scheduleRoutes === undefined) return Promise.resolve(undefined);
    if (reconcileTask !== undefined) {
      reconcileDirty = true;
      return reconcileTask;
    }
    reconcileTask = (async () => {
      try {
        do {
          reconcileDirty = false;
          // 分页拉全量：只读第一页会把页外任务当成已删除，进而清掉它们的路由记录。
          const page = await listAllSchedules(service);
          await scheduleRoutes.reconcile(async () => ({ items: page.tasks, complete: page.complete }));
        } while (reconcileDirty && !closing);
      } catch (error) {
        logger.warn('定时任务路由对账失败：' + String(error));
      } finally {
        reconcileTask = undefined;
      }
    })();
    return reconcileTask;
  }

  ctx.on('schedule/changed', () => { void reconcileScheduleRoutes(); }, { global: true });
  // 兜底：stopActivity:true 的强制归档由宿主先删任务再发本事件，此时通常已无任务可迁。
  ctx.on('workspace/session-archived', (/** @type {any} */ request) => {
    if(closing)return;
    void track(scheduleRoutes.migrateArchived({ sessionId: request?.sessionId }))
      .catch((error) => logger.warn('归档定时任务迁移失败：' + String(error)));
  }, { global: true });
  // 主动介入点：普通归档（stopActivity 未开）先跑 workspace/session-activity waterfall，
  // 宿主 schedule 会把仍指向该会话的活跃任务报成 activity，从而**直接拒绝归档**。
  // 在交给下游之前把任务迁成 new_once，归档才走得下去，提醒也不会断。
  ctx.on('workspace/session-activity', async (/** @type {any} */ request, /** @type {any} */ next) => {
    try {
      if(!closing)await track(scheduleRoutes.migrateArchived({ sessionId: request?.sessionId }));
    } catch (error) {
      logger.warn('归档前迁移定时任务失败：' + String(error));
    }
    return await next();
  }, { global: true, prepend: true });

  /**
   * 面向消息通道的定时任务目标引导。
   *
   * 只有在 IM 会话里才注入：Web 控制台的会话没有聊天入口，调度产出本来就该留在 Web，
   * 对它们说"别用 this_session"是噪音。文本用函数式 text，每次组装都按当前会话判定。
   * @param {any} target
   */
  const registerScheduleGuidance = (target) => target.effect(() => {
    const service = target.get('systemPrompt');
    return service.section({ name: 'assistant-schedule-targets', order: 200, interpolate: false,
      text: (/** @type {any} */ context) => {
        const sessionId = context?.session?.id;
        if (typeof sessionId !== 'string' || core()?.resolveMessageBinding(sessionId,{history:true}) === undefined) return '';
        return [
          '## 定时任务的目标选择',
          '',
          '你在消息通道里对话，日常会话会被 /new、归档或重置替换。因此在消息通道里调用 schedule_create 时：',
          '- 周期提醒与固定提醒用 target: "new_once"（专用调度会话，首次投递时创建并长期复用，推荐）；',
          '- 每次都要独立上下文的周期工作用 target: "new"；',
          '- 不要用 target: "this_session"：任务会绑死当前日常会话，一旦 /new 或归档就断掉，产出也会与日常对话混在一起。',
          '',
          '调度产出会由通道层投回发起任务的聊天，不需要在提示词里写聊天地址。'
        ].join('\n');
      }
    });
  });
  if (ctx.get('systemPrompt')?.section) registerScheduleGuidance(ctx);
  else ctx.inject?.(['systemPrompt'], registerScheduleGuidance);
  const toolCallNames=new Map();
  ctx.on('session/event',(/** @type {any} */ session,/** @type {any} */ event)=>{
    const id=session?.id;if(closing || typeof id!=='string')return;
    const receipt=event.type==='user/message' ? scheduleReceipt(event.data) : undefined;
    if(receipt) {
      scheduleRoutes.noteDelivery(id,receipt.scheduleIds);
      const binding=scheduleRoutes.forSession(id);
      if(binding?.roleId) {
        // Persist the observed scope without changing the existing schedule ledger schema.
        roles.resolveSessionScope(id);
        const role=agentRouting.roles.get(binding.roleId);
        const cwd=sessionMetaOf(id).cwd ?? binding.cwd;
        if(role && cwd)void track(roleWorkspaces.record(id,role,cwd)).catch(error=>logger.warn('调度会话工作区快照失败：'+String(error)));
      }
    }
    const remember=(/** @type {string} */ callId,/** @type {string} */ name)=>{if(toolCallNames.size>=500)toolCallNames.clear();toolCallNames.set(JSON.stringify([id,callId]),name);};
    if(event.type==='tool/call' && typeof event.data?.callId==='string' && typeof event.data?.name==='string')remember(event.data.callId,event.data.name);
    if(event.type==='assistant/message')for(const block of event.data?.message?.content ?? [])if(block.type==='tool-call')remember(block.id,block.name);
    if(event.type==='tool/result') {
      const key=JSON.stringify([id,event.data?.message?.source?.callId]),name=toolCallNames.get(key);toolCallNames.delete(key);
      void track(captureScheduleCreate(id,event,name)).catch(error=>logger.warn('定时任务入口捕获失败：'+String(error)));
    }
  },{global:true});
  const service={...tasks,upgradeIdle:()=>tasks.upgradeIdle() && pending.size===0,forSession:scheduleRoutes.forSession,roleOfSession:(/** @type {string} */ id)=>tasks.findChild(id)?.role,
    recentRuns:()=>tasks.recent().map(task=>({id:task.id,role:task.role.id,cwd:task.role.cwd,route:routeKeyOf(task.route),
      state:task.state,delivery:task.delivery,dependsOn:task.dependsOn,stopReason:task.stopReason,outcome:taskOutcome(task)})),
    schedules:scheduleRoutes};
  ctx.provide('assistantTasks',service);
  /** @param {unknown} id */
  const taskOrigin=id=>{
    if(typeof id!=='string' || tasks.findChild(id))return undefined;
    const origin=resolveOrigin(id),owner=origin?.entry.userId;
    if(!origin || !owner || !(owners[origin.route.channel] ?? []).includes(owner))return undefined;
    if(origin.route.channel!=='web' && core()?.isOwnerAuthorized(origin.route,owner)!==true)return undefined;
    return {sessionId:id,owner,route:origin.route};
  };
  if(ctx.get('tools'))registerTaskTools(ctx,{tasks,roles,taskOrigin});
  else ctx.inject?.(['tools'],(/** @type {any} */ child)=>registerTaskTools(child,{tasks,roles,taskOrigin}));
  ctx.inject?.(['channelCore'],(/** @type {any} */ child)=>{
    const channel=child.get('channelCore');
    child.effect(()=>channel.registerStatusProvider({id:'assistant-tasks.schedule',label:'定时任务',read:async()=>{
      const schedule=ctx.get('schedule');if(!schedule?.list)return '—';
      try {const page=await schedule.list({});return String(page?.total ?? (page?.items ?? page ?? []).length);}
      catch {return '读取失败';}
    }}),'assistant-tasks: schedule status');
    child.effect(()=>channel.registerCommand({name:'task',input:'start | list | status | retry | reply | cancel',description:'管理后台任务',handler:createTaskCommand({tasks,roles,core:channel,reviewCount:scheduleRoutes.reviewCount})}),'assistant-tasks: command');
    child.effect(()=>channel.registerOutboundRouteResolver({id:'assistant-tasks.schedule-routes',order:0,resolve:(/** @type {any} */ context)=>{
      if(context.source!=='schedule')return {status:'not-applicable'};
      const row=scheduleRoutes.deliveryOf(context.sessionId,context.scheduleIds);
      if(!row)return {status:'denied',reason:'schedule-route-needs-review'};
      if(row.channel==='web')return {status:'denied',reason:'web-schedule-stays-in-web'};
      if(!row.owner || !channel.isOwnerAuthorized(row,row.owner))return {status:'denied',reason:'schedule-owner-denied'};
      return {status:'resolved',route:{channel:row.channel,account:row.account,chatId:row.chatId,owner:row.owner,...(row.threadId ? {threadId:row.threadId}:{})}};
    }}),'assistant-tasks: outbound resolver');
    child.effect(()=>channel.registerSessionPolicy({id:'assistant-tasks.children',suppress:(/** @type {string} */ id)=>tasks.findChild(id)!==undefined,
      interaction:(/** @type {string} */ id)=>{const task=tasks.runningChild(id);if(!task || task.route.channel==='web')return undefined;
        return {route:task.route,owner:task.owner,scope:routeKeyOf(task.route)+':task:'+task.id,taskId:task.id,denied:!channel.isOwnerAuthorized(task.route,task.owner)};},
      scopes:(/** @type {any} */ event)=>tasks.list(event,event.userId).filter(task=>tasks.runningChild(task.childId)!==undefined).map(task=>routeKeyOf(task.route)+':task:'+task.id)
    }),'assistant-tasks: child sessions');
  });
  ctx.effect(()=>runtime.daemon.registerParticipant({id:'assistant-tasks',order:50,stop:async()=>{closing=true;await tasks.stop();await reconcileTask;await Promise.allSettled([...pending]);await scheduleRoutes.settled();}}),'assistant-tasks: lifecycle');
  void track((async()=>{await ctx.get('loader')?.await?.();if(closing)return;await roleWorkspaces.retry();await reconcileScheduleRoutes();if(!closing)await scheduleRoutes.migrateArchived();})()).catch(error=>logger.warn('任务启动对账失败：'+String(error)));
}
