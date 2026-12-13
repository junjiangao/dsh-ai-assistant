import { requireDevice } from './device-mode.js';
import { createDeviceGate } from './device-gate.js';
import { startDeviceIpc } from './device-ipc.js';
import { createGatewayWorker, gatewayWorkerConfig } from './gateway-worker.js';
export { skipDirectTransport } from './gateway-worker.js';
import { storeAttachment } from './attachment-store.js';
import { entrySessionBinding, entrySessionRequest, roleWorkspaceDir } from './entry-session.js';
import { assertOperationActive,operationIsActive,currentOperation } from '@junjiangao/assistant-runtime/operation-scope';
import { serviceFacade } from '@junjiangao/assistant-runtime/role-types';
import { createAssistantRuntime } from '@junjiangao/assistant-runtime';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createApprovals } from './approvals.js';
import { createOwnerPolicy } from './owner-policy.js';
import { createChannelExtensions, readonlyCopy } from './extensions.js';
import { BUILTIN_COMMANDS, createCommands } from './commands.js';
import { registerEntrySettings } from './entry-settings-web.js';
import { maskProxyUrl } from './proxy.js';
import { createEntrySettings, validEntryRoute } from './entry-settings.js';
import { resolveCoreConfig } from './config.js';
import { configuredGroupRouting, createGroupClaims } from './group-routing.js';
import { createInbound } from './inbound.js';
import { isAlive, LockHeldError, PidLock } from './lock.js';
import { readJsonIfExists, writeJsonAtomicSync } from './json-store.js';
import { NotifySettings } from './notify.js';
import { setTimeout as delay } from 'node:timers/promises';
import { createOutbound } from './outbound.js';
import { createReactions } from './reactions.js';
import { createQuestions } from './questions.js';
import { ChatPacer, RateLimitedError } from './rate-limit.js';
import { RuntimeState } from './runtime.js';
import { createSessionControls } from './session-controls.js';
import { createSessionPermission } from './session-permission.js';
import { isDeviceRoute, verifiedDeviceFor } from './device-gate.js';
import { mountPermissionInputGuard } from './permission-input.js';
import { ChannelStores } from './stores.js';
import { parseRouteKey, routeKey as routeKeyOf, systemClock } from './util.js';
import { canonicalWorkspacePath, ensureWorkspace, createSessionInWorkspace, attachSessionWorkspace } from './workspace.js';

/**
 * 通道契约的类型别名：适配器包通过 `import('@junjiangao/channel-core').ChannelHost` 取用，
 * 这样通道包不需要依赖 core 的运行时实现，只依赖它的类型。
 * @typedef {import('./protocol.js').AttachmentRef} AttachmentRef
 * @typedef {import('./protocol.js').ChannelAdapter} ChannelAdapter
 * @typedef {import('./protocol.js').ChannelHost} ChannelHost
 * @typedef {import('./protocol.js').Button} Button
 * @typedef {import('./protocol.js').ChatRef} ChatRef
 * @typedef {import('./protocol.js').InboundEvent} InboundEvent
 * @typedef {import('./protocol.js').NativeReply} NativeReply
 * @typedef {import('./protocol.js').IngestResult} IngestResult
 * @typedef {import('./stores.js').RouteEntry} RouteEntry
 * @typedef {import('./questions.js').RenderableQuestion} RenderableQuestion
 * @typedef {import('./questions.js').Answer} Answer
 */

/** 稳定插件名。 */
export const name = 'channel-core';

/** 会话控制是唯一硬依赖；提问、预设、调度都是可选的（缺失时功能降级而不是崩溃）。 */
export const inject = ['sessionController'];

export const VERSION = '0.1.0';
/** @typedef {import('./extensions.js').ChannelCommandSpec} ChannelCommandSpec */
/** @typedef {import('./extensions.js').ChannelCommandContext} ChannelCommandContext */
/** @typedef {import('./extensions.js').CallbackContext} CallbackContext */
/** @typedef {import('./extensions.js').InboundTransformSpec} InboundTransformSpec */
/** @typedef {import('./extensions.js').OutboundRouteResolverSpec} OutboundRouteResolverSpec */
/** @typedef {import('./extensions.js').RouteResolution} RouteResolution */

// 供配套工具（doctor）复用的原语：锁的语义必须只有一份实现。
export { isAlive, LockHeldError, PidLock, writeJsonAtomicSync };
// 入站内容摘要：适配器（如 telegram receiver）与 core 必须用同一份定义，否则重投比对会永远不相等。
export { contentDigest } from './inbound.js';
// 工作区绑定是跨包共用的原语（`--once` 也要按宿主的 workspaceId 建会话），只实现一份。
export { ASSISTANT_WORKSPACE_TITLE, attachFailedSessionId, createSessionInWorkspace, ensureWorkspace } from './workspace.js';
export { bindUpgradeHandler, createProxyFetch, createProxyUpgradeDispatcher, maskProxyUrl, parseProxyUrl } from './proxy.js';

/**
 * 通道无关的治理层（设计文档 §7.1）。
 *
 * 提供 `channelCore` 服务，适配器（`@junjiangao/channel-telegram`）通过 `registerAdapter` 接入；
 * 会话、路由、去重、账本、限速、提问、心跳与单实例锁都在这里，适配器一律不重复实现。
 *
 * 生命周期：持有 pid 锁 → 起心跳 → 恢复账本 → 等适配器注册 → 收事件。dispose 通过显式生命周期协调器停看门狗、停通道、落盘并释放锁，
 * 且**不注册**自己的 signal handler / `process.exit`（设计文档 §9.5，信号由启动器兜底）。
 *
 * @param {any} ctx Cordis 插件上下文
 * @param {Record<string, unknown>} [rawConfig]
 * @returns {void}
 */
export function apply(ctx, rawConfig = {}) { return mount(ctx,rawConfig); }

/** Same plugin entry with injectable local RPC I/O (as with the platform adapters).
 * @param {any} ctx @param {Record<string, unknown>} [rawConfig]
 * @param {{connect?:(socket:string)=>import('./gateway-worker.js').Rpc,startDeviceIpc?:typeof startDeviceIpc}} [io] */
export function mount(ctx, rawConfig = {}, io={}) {
  // 兜底：patch 层已按启动参数关掉这些行；即便有人手工改了 patch，也不在 --once/--doctor 里起通道。
  const startup = /** @type {any} */ (ctx.get('assistantStartup'));
  if (startup !== undefined && startup.mode !== 'daemon') return;
  if(ctx.get('assistantRuntime') && ctx.get('assistantRuntime').mode!=='daemon')return;
  const workerConfig=gatewayWorkerConfig(process.env);
  /** @type {ReturnType<typeof createGatewayWorker>|undefined} */
  let gatewayWorker;
  const baseConfig = resolveCoreConfig(rawConfig);
  const deviceRequired = requireDevice(baseConfig.dshHome,rawConfig.deviceMode);
  const ownerPolicy = createOwnerPolicy(baseConfig.owners);
  const config = Object.freeze({...baseConfig,owners:ownerPolicy.owners});
  const groupPolicies = configuredGroupRouting(rawConfig.groupRouting);
  const admins = rawConfig.entryAdministrators ?? [];
  if (!Array.isArray(admins) || admins.some((row) => !validEntryRoute(row) || typeof (/** @type {any} */ (row)).userId !== 'string')) {
    throw new TypeError('entryAdministrators 必须列出入口与 userId');
  }
  const administrators = new Set(admins.map((row) => JSON.stringify([routeKeyOf(row), row.userId])));
  const clock = systemClock;
  const logger = {
    debug: (/** @type {string} */ message) => ctx.logger.debug(`[channel-core] ${message}`),
    info: (/** @type {string} */ message) => ctx.logger.info(`[channel-core] ${message}`),
    warn: (/** @type {string} */ message) => ctx.logger.warn(`[channel-core] ${message}`),
    error: (/** @type {string} */ message) => ctx.logger.error(`[channel-core] ${message}`)
  };

  for (const dir of [config.runDir, config.channelsDir, config.auditDir, config.workspaceDir]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  // 启动对账（登记默认工作区、补挂会话）在下面服务接线完成后统一发起：
  // 它需要 roleWorkspaces 与 outbound，且 workspaceRegistry 要等 Loader 收敛才挂上。

  let runtime=ctx.get('assistantRuntime');
  if(!runtime) {
    runtime=createAssistantRuntime({home:config.dshHome});
    ctx.provide('assistantRuntime',runtime);
  }
  if(runtime.mode!=='daemon')return;
  /** @type {ReturnType<import('@junjiangao/assistant-runtime/supervisor').createSupervisor>} */
  let supervisor;
  try {
    supervisor=runtime.ensureDaemon({config,logger,own:(/** @type {()=>Promise<void>} */ dispose)=>ctx.effect(()=>dispose,'assistant-runtime: supervisor')});
  } catch(error) {
    if(error instanceof LockHeldError){process.stderr.write('dsh: '+error.message+'\n');ctx.get('appExit')?.(1);}
    throw error;
  }
  /** @type {(()=>Promise<void>)|undefined} */
  let teardownResources;
  ctx.effect(()=>supervisor.registerParticipant({id:'channel-core',order:100,stop:async()=>{await teardownResources?.();}}),'channel-core: lifecycle');
  const state=new RuntimeState({clock,allowed:operationIsActive});
  const heartbeat=supervisor.heartbeat,audit=supervisor.audit;
  const pacer = new ChatPacer({ ...config.rate, clock });

  // ── 默认通知路由（设计文档 §7.6）──────────────────────────
  // 通知路由的状态文件放在 channels/ 根下：它是跨通道的默认值，不属于某一个通道。
  const notify = new NotifySettings({
    path: join(config.channelsDir, 'notify.json'),
    envRoute: config.notifyRoute,
    clock,
    logger
  });
  const notifyLoad = notify.load();
  if (notifyLoad.recovered) logger.warn('channel-core: 通知路由状态文件损坏，已隔离并从环境变量/未设置继续');

  /** @type {Map<string, ChannelStores>} */
  const stores = new Map();
  /** @type {Map<string, import('./protocol.js').ChannelAdapter>} */
  const adapters = new Map();
  /** @type {Map<string,{adapter:import('./protocol.js').ChannelAdapter,active:boolean,closing:boolean,ready:boolean,menu:Promise<void>,lifecycle:import('@junjiangao/assistant-runtime/channel-lifecycle').ChannelLifecycle,pause:()=>Promise<unknown>,stopping?:Promise<void>}>} */
  const registrations = new Map();
  /**
   * 显式注销与核心整体 teardown 共用的停服入口。
   *
   * 顺序不能反：lifecycle.stop() 会先进 draining/stopping，之后该代次的 react 一律被拒，
   * 那时候再撤 👀 只会被静默吞掉，用户永远看到一枚撤不掉的眼睛。所以
   * 1) 先停收新入站（ingest 拒绝）并关掉该代次新贴表情；
   * 2) 在有界窗口内等已认领 / 排队 / 准备中的回执清完（正在飞的添加结束后会补撤 null）；
   * 3) 最后才封口，代次隔离照旧由 lifecycle 负责。
   * @param {{adapter:import('./protocol.js').ChannelAdapter,closing:boolean,lifecycle:import('@junjiangao/assistant-runtime/channel-lifecycle').ChannelLifecycle,pause:()=>Promise<unknown>,stopping?:Promise<void>}} entry
   */
  function stopChannel(entry) {
    return entry.stopping ??= (async()=>{
      // 同步的三步：停收新入站 → 触发（不 await）pause → 同步建立关闭屏障并摘走旧句柄。
      // pause 卡住也不能拖住注销：它的等待预算由 lifecycle.stop() 的 drain 期限负责兜底。
      entry.closing = true;
      void entry.pause?.().catch(()=>undefined);
      const clearing = outbound.clearChannelReactions(entry.adapter.id);
      await Promise.race([clearing,delay(300)]);
      await entry.lifecycle.stop();
    })();
  }
  let stopping = false;
  /** @param {string} id */
  function registeredDeviceAdapter(id) {
    const current = registrations.get(id);
    return current?.active && !current.closing ? current.adapter : undefined;
  }
  const deviceGate = deviceRequired ? createDeviceGate(ctx,{
    home:config.dshHome,
    adapterFor:registeredDeviceAdapter,
    maxChars:config.maxPromptChars,
    parse:text=>commands.parse(text),
    authorized:ownerPolicy.authorized,
    available:(admitted=false)=>{
      const phase = gatewayWorker?.status().state;
      return !stopping && (!workerConfig || phase==='active' || (admitted && phase==='fenced'));
    },
    dispatch:async event=>{
      const registration = registrations.get(event.channel);
      if (!registration?.active || registration.closing) return {status:'denied'};
      return await registration.lifecycle.run(async()=>{
        await ctx.get('loader')?.await?.();
        return await serializeEntry(event,async()=>{
          registration.lifecycle.assertValid();
          if (!isAuthorized(event)) return {status:'denied'};
          return await inbound.ingest(event);
        });
      });
    }
  }) : undefined;
  /** @type {Set<{listener:(id:string)=>void|Promise<unknown>}>} */
  const adapterReadyListeners = new Set();
  /** @type {Map<string,{label:string,read:()=>string|Promise<string>}>} */
  const statusProviders = new Map();
  /** @param {{listener:(id:string)=>void|Promise<unknown>}} owned @param {string} id */
  function dispatchAdapterReady(owned,id) {
    const adapterRegistration=registrations.get(id);
    if (!adapterReadyListeners.has(owned) || !adapterRegistration?.active || !adapterRegistration.ready) return;
    void Promise.resolve().then(()=>{
      if (adapterReadyListeners.has(owned) && registrations.get(id) === adapterRegistration && adapterRegistration.active) return owned.listener(id);
    }).catch(error=>logger.warn('通道就绪回调失败：'+String(error)));
  }

  const extensions = createChannelExtensions({reservedCommands:BUILTIN_COMMANDS.map(item=>item.name),now:()=>clock.now(),changed:refreshCommandMenus});
  function refreshCommandMenus() {
    if (deviceRequired) return;
    for (const [id, owned] of registrations) {
      if (!owned.active || !owned.adapter.setCommandMenu) continue;
      owned.menu = owned.menu.catch(()=>undefined).then(async () => {
        if (registrations.get(id) !== owned || !owned.active) return;
        await owned.lifecycle.run(async()=>{await owned.adapter.setCommandMenu?.(commands.list());});
      }).catch(error=>logger.warn('通道 '+id+' 命令菜单同步失败：'+String(error)));
    }
  }
  /** @param {InboundEvent} event */
  function isAuthorized(event) { return operationIsActive() && adapterFor(event.channel) !== undefined && ownerPolicy.authorized(event,event.userId) && (!deviceGate || deviceGate.authorized(event)); }
  /** @param {import('./entry-settings.js').EntryRoute} route @param {string} [owner] */
  function authorizeOutbound(route,owner) { return adapterFor(route.channel) !== undefined && ownerPolicy.authorized(route,owner) && (!deviceGate || !!deviceGate.recipient(route,owner)); }


  /**
   * @param {string} channel
   * @returns {ChannelStores}
   */
  function storeFor(channel) {
    let store = stores.get(channel);
    if (store === undefined) {
      store = new ChannelStores({
        dir: join(config.channelsDir, channel),
        channel,
        clock,
        logger,
        receiptLimit: config.receiptLimit
      });
      stores.set(channel, store);
      for(const entry of store.ledger.all())if(entry.tombstone)runtime.channels.sealSession(entry.sessionId);
      if (store.recoveredFiles > 0) {
        logger.warn(`通道 ${channel} 有 ${store.recoveredFiles} 个状态文件损坏，已隔离并从空状态继续`);
        audit.record('store-recovered', { channel, files: store.recoveredFiles });
      }
    }
    return store;
  }

  /** @type {(sessionId: string) => { routeKey: string, route: { channel: string, account: string, chatId: string, threadId?: string }, entry: import('./stores.js').RouteEntry, stores: ChannelStores } | undefined} */
  function resolveRoute(sessionId) {
    for (const [channel, store] of stores) {
      const found = store.routes.bySession(sessionId);
      if (found === undefined) continue;
      const route = parseRouteKey(found.key);
      if (route.channel !== channel) continue;
      return { routeKey: found.key, route, entry: found.entry, stores: store };
    }
    return undefined;
  }

  /** @returns {Array<{ routeKey: string, route: { channel: string, account: string, chatId: string, threadId?: string }, entry: import('./stores.js').RouteEntry, stores: ChannelStores }>} */
  function allRoutes() {
    const list = [];
    for (const store of stores.values()) {
      for (const key of store.routes.keys()) {
        const entry = store.routes.get(key);
        if (entry === undefined) continue;
        list.push({ routeKey: key, route: parseRouteKey(key), entry, stores: store });
      }
    }
    return list;
  }

  /** @param {string} channel @returns {import('./protocol.js').ChannelAdapter | undefined} */
  function adapterFor(channel) {
    return registrations.get(channel)?.active ? adapters.get(channel) : undefined;
  }

  /**
   * 当前生效的默认通知路由（供 outbound 用）。状态文件优先于环境变量；
   * 通道还没注册适配器时也照样返回——出站会自己降级成"发不出去"并留痕。
   * @returns {{ routeKey: string, route: import('./notify.js').NotifyRoute, stores: ChannelStores, owner?:string } | undefined}
   */
  function resolveNotify() {
    const effective = notify.effective();
    if (effective.mode !== 'on' || effective.route === undefined) return undefined;
    const route = effective.route;
    const origin = allRoutes().find(item=>routeKeyOf(item.route)===routeKeyOf(route));
    return { routeKey:routeKeyOf(route), route, stores:storeFor(route.channel), owner:origin?.entry.userId };
  }

  /** @param {string} sessionId */
  function resolveOrigin(sessionId) {
    return resolveRoute(sessionId) ?? allRoutes().find(({ stores, routeKey }) => stores.routes.knownSessions(routeKey).includes(sessionId));
  }

  const sessionAllowed=(/** @type {string} */ id)=>!runtime.channels.sessionSealed(id);
  const admitDelivery=(/** @type {string} */ channel,/** @type {string} */ id)=>{const owned=registrations.get(channel);return owned?.lifecycle.phase==='active' || owned?.lifecycle.phase==='draining' && [...state.inFlight.values()].some(row=>row.sessionId===id);};
  // 回执表情句柄：与 nativeReplies 同一套 open / track / take 生命周期。
  const reactionHandles = createReactions({ adapterFor, isAuthorized, warn: logger.warn });
  const outbound = createOutbound({ admitDelivery,sessionAllowed,sealSession:runtime.channels.sealSession,config, clock, logger, audit, state, heartbeat, pacer, resolveRoute, adapterFor, allRoutes,
    resolveNotify, entryPolicy, resolveOrigin, storeFor, reactions: reactionHandles, isAuthorized,
    resolveExtensionRoute:extensions.resolveOutbound, authorize:authorizeOutbound });
  const roleService=()=>ctx.get('assistantRoles');
  /** @type {import('@junjiangao/assistant-runtime/role-types').AssistantRoleRouting} */
  const defaultRouting={enabled:false,roles:new Map([['default',{id:'default'}]]),fixed:()=>false,
    current:event=>({key:routeKeyOf(event),role:{id:'default'},...(rawConfig.agents === undefined && rawConfig.roleBindings === undefined && !existsSync(join(ctx.get('profileContext')?.dir ?? config.channelsDir,'assistant-agent-settings.json')) ? {} : {invalid:true})}),
    select:async()=>false,reset:async()=>false};
  const agentRouting=serviceFacade(()=>roleService()?.routing,defaultRouting);
  /** @type {import('@junjiangao/assistant-runtime/role-types').RoleWorkspaces} */
  const defaultWorkspaces={prepare:(role,fallback)=>canonicalWorkspacePath(role.cwd ?? fallback),get:()=>undefined,record:async()=>{},status:()=>({}),retry:async()=>{}};
  const roleWorkspaces=serviceFacade(()=>roleService()?.workspaces,defaultWorkspaces);
  const entrySettings = createEntrySettings(join(config.channelsDir, 'entry-settings.json'), logger.warn);
  const sessionControls = createSessionControls(ctx);
  if (rawConfig.temporaryPermissionPresets !== undefined) logger.warn('temporaryPermissionPresets 已停用，旧配置已忽略。');
  const permissionInput = mountPermissionInputGuard(ctx, config.channelsDir, id =>
    deviceRequired && isDeviceRoute(resolveOrigin(id)?.route));
  /** @param {import('./entry-settings.js').EntryRoute} route */
  function entryPolicy(route) {
    const adapter = adapterFor(route.channel);
    return entrySettings.read(route, adapter?.entryDefaults?.() ?? {
      streaming: adapter !== undefined && adapter.capabilities?.edit !== false && adapter.capabilities?.streaming !== false,
      selected: { reply: adapter?.capabilities?.streaming === false || adapter?.capabilities?.edit === false ? 'final' : 'stream',
        progress: adapter?.showProgress?.() === false ? 'off' : 'on' }
    });
  }
  /** @param {string} sessionId */
  const resolveInteractionRoute = (sessionId) => {
    if(!sessionAllowed(sessionId))return undefined;
    const special=extensions.interactionRoute(sessionId);
    if(special)return {...special,routeKey:special.scope,stores:storeFor(special.route.channel),
      denied:special.denied || !authorizeOutbound(special.route,special.owner)};
    if(extensions.suppressSession(sessionId))return undefined;
    // History lets the user resume a session, but is not permission to send a
    // new approval there. Tasks can still claim their explicit route above.
    const origin=deviceRequired ? resolveOrigin(sessionId) : resolveRoute(sessionId);
    if(!origin)return undefined;
    const owner=origin.entry.userId;
    return {...origin,owner,denied:origin.entry.sessionId!==sessionId || !authorizeOutbound(origin.route,owner)};
  };
  const questions = createQuestions({
    sessionAllowed,config,
    clock,
    logger,
    audit,
    resolveRoute: resolveInteractionRoute,
    adapterFor,
    userQuestions: () => /** @type {any} */ (ctx.get('userQuestions')),
    sessionController: /** @type {any} */ (ctx.get('sessionController')),
    sendDirect: outbound.sendDirect
  });
  const approvals = createApprovals({ resolveRoute: resolveInteractionRoute, adapterFor, sendDirect: outbound.sendDirect });
  // Both DSH waterfalls have the same ownership boundary. No route means next()
  // (Web/native IM); a known but unauthorised route is never handed to a fallback.
  const interactions = /** @type {const} */ ([
    ['approval/request', approvals.request],
    ['user-questions/request', questions.handleRequest]
  ]);
  for (const [name, answer] of interactions) {
    ctx.on(name, (/** @type {any} */ request, /** @type {any} */ next) => {
      outbound.waitForReplyInput(request?.agent?.id ?? request?.agent?.session?.id);
      return answer(request, next);
    }, { global: true, prepend: true });
  }
  /** @param {any} request @param {import('@junjiangao/assistant-runtime/role-types').AssistantRole} [role] */
  const createForRole=async(request,role)=>{
    if(roleService())return await roleService().createSession(request,role);
    if(role?.id && role.id!=='default')throw new Error('角色服务不可用');
    const result=await createSessionInWorkspace({controller:ctx.get('sessionController'),registry:ctx.get('workspaceRegistry'),cwd:request.cwd ?? config.workspaceDir,request,warn:logger.warn});
    return {...result.created,cwd:result.cwd,linked:result.linked};
  };
  /** @param {string} id @param {string} cwd */
  async function attachWorkspaceFor(id,cwd) {
    if(roleService())return await roleService().attachSession(id,cwd);
    await ensureWorkspace({registry:ctx.get('workspaceRegistry'),workspaceDir:cwd});
    await attachSessionWorkspace({registry:ctx.get('workspaceRegistry'),sessionId:id,cwd,warn:logger.warn});
  }
  /** @param {string} id @param {import('@junjiangao/assistant-runtime/role-types').AssistantRole} role @param {string} [cwd] */
  async function roleSessionMatches(id,role,cwd) {
    return sessionAllowed(id) && (roleService() ? await roleService().sessionMatches(id,role,cwd) : role.id==='default');
  }

  /** @type {Map<string,Promise<unknown>>} */
  const inputQueue = new Map();
  /**
   * @template T
   * @param {import('./entry-settings.js').EntryRoute} route
   * @param {()=>Promise<T>} action
   */
  async function serializeEntry(route, action) {
    const key = routeKeyOf(route);
    const work = (inputQueue.get(key) ?? Promise.resolve()).catch(() => undefined).then(action);
    inputQueue.set(key, work);
    try { return await work; }
    finally { if (inputQueue.get(key) === work) inputQueue.delete(key); }
  }

  /** @param {InboundEvent} event */
  const policyKey = event => routeKeyOf({...event,chatId:event.policyChatId ?? event.chatId});
  /** @param {InboundEvent} event */
  const canManageNotify = (event) => config.owners[event.channel]?.length === 1 ||
    administrators.has(JSON.stringify([policyKey(event), event.userId]));
  /** @param {InboundEvent} event */
  const canManageOwner = (event) => (config.owners[event.channel] ?? []).includes(event.userId) && (
    (event.chatType !== 'group' && event.chatType !== 'supergroup') ||
    canManageNotify(event)
  );

  const changePermission = createSessionPermission(ctx, {
    enabled: rawConfig.allowSessionFullAccess === true, verifiedDeviceFor, isAuthorized, canManageOwner,
    markDeviceSession: permissionInput.markDeviceSession,
    agentRouting, roleSessionMatches, sessionAllowed, sessionControls, now: clock.now,
    inFlight: key => state.inFlight.has(key),
    shared: (id, key) => !!extensions.interactionRoute(id) ||
      allRoutes().some(item => item.routeKey !== key && item.entry.sessionId === id)
  });
  const commands = createCommands({
    changePermission,
    extensions,isAuthorized,
    logger,
    audit,
    state,
    workspaceDir: config.workspaceDir,
    sessionController: /** @type {any} */ (ctx.get('sessionController')),
    // 模型目录由宿主的 modelController 提供；惰性取值，组合里没有它时 /model 逐项降级。
    modelController: () => ctx.get('modelController'),
    agentPresets: () => /** @type {any} */ (ctx.get('agentPresets')),
    agentRouting,
    createRoleSession: createForRole,
    attachWorkspace: attachWorkspaceFor,
    roleSessionMatches,
    retryDelivery: outbound.retryPending,
    fallbackProviders: () => ctx.get('assistantModelFallback')?.providers() ?? [],
    observedFallback: (id, primary) => ctx.get('assistantModelFallback')?.observed?.(id, primary),
    sessionControls,
    ackChoice: (event, text) => event.callback ? adapterFor(event.channel)?.ackCallback?.(event.callback.id, text) : undefined,
    entrySettings,
    entryPolicy,
    /** @param {InboundEvent} event */
    canManageEntry: (event) => (event.chatType !== 'group' && event.chatType !== 'supergroup') ||
      config.owners[event.channel]?.length === 1 || administrators.has(JSON.stringify([policyKey(event), event.userId])),
    canManageNotify,
    canManageOwner,
    clock,
    commandsService: () => /** @type {any} */ (ctx.get('commands')),
    questions,
    approvals,
    report: (context) => buildStatus(context?.routeKey),
    sendDirect: outbound.sendDirect,
    notify
  });
  const inbound = createInbound({
    sessionAllowed,config, isAuthorized, transformInbound:deviceRequired ? undefined : extensions.transformInbound,
    nativeReplies: {
      open: async (event, queued, options) => {
        const adapter = adapterFor(event.channel);
        const reply = await adapter?.openReply?.(event, queued, options);
        if (reply === undefined) return undefined;
        const allowed = () => adapterFor(event.channel) === adapter && isAuthorized(event);
        return { ...reply, presentation:options,
          update:(text,stage)=>{if(allowed())reply.update(text,stage);},
          finish:async text=>{if(!allowed())throw new Error('原生回复入口已撤销');return await reply.finish(text);},
          cancel:async text=>{if(allowed())await reply.cancel(text);}
        };
      },
      track: outbound.trackReply,
      take: outbound.takeReply
    },
    rememberInput: outbound.rememberInput,
    admitPlatform: async (event) => await adapterFor(event.channel)?.admit?.(event, entryPolicy(event)) ?? true,
    platformCommand: async (event) => await adapterFor(event.channel)?.command?.(event),
    claimGroup: createGroupClaims({ policies: groupPolicies, dir: config.channelsDir, warn: logger.warn }),
    entryPolicy,
    hasActiveTurn: outbound.hasActiveTurn,
    holdsSession: (channel, sessionId) => {
      const status = ctx.get('agents')?.get?.(sessionId)?.status;
      return (status !== undefined && status !== 'idle') ||
        outbound.ownsSession(channel, sessionId) || approvals.hasPendingSession(sessionId);
    },
    // 入站提前打一次「正在输入」：适配器不支持 typing 时返回 undefined，由 inbound 自己跳过。
    typing: (route) => {
      const adapter = adapterFor(route.channel);
      return typeof adapter?.typing === 'function' ? adapter.typing(route) : undefined;
    },
    // 入站确认表情：句柄负责"贴一次 → 撤一次"的顺序与幂等，终稿/取消由 outbound 清理。
    reactions: reactionHandles,
    clock,
    logger,
    audit,
    state,
    heartbeat,
    storeFor,
    sessionController: /** @type {any} */ (ctx.get('sessionController')),
    sessionPreset: sessionControls.preset,
    agentRouting,
    createRoleSession: createForRole,
    roleSessionMatches,
    notice: outbound.sendDirect,
    questionScopes: (event) => [
      ...allRoutes().filter((item) => item.entry.userId === event.userId && routeKeyOf(item.route) === routeKeyOf(event))
        .map((item) => item.routeKey),
      ...extensions.questionScopes(event)
    ],
    questions,
    approvals,
    commands,

  });

  // ── 事件接线：必须 global，否则会被 agent/session 作用域过滤掉 ──────────────
  /** @param {string|undefined} id @param {()=>void|Promise<void>} action */
  function dispatchSession(id,action) {
    if(!id || !sessionAllowed(id) || extensions.suppressSession(id))return;
    const origin=resolveOrigin(id);
    const owned=origin ? registrations.get(origin.route.channel):undefined;
    // Unbound schedule sessions resolve through capability providers in outbound.
    if(owned && !owned.active)return;
    if(!owned){void Promise.resolve().then(action).catch(error=>logger.warn('出站事件失败：'+String(error)));return;}
    const continuation=outbound.ownsSession(owned.adapter.id,id) || [...state.inFlight.values()].some(row=>row.sessionId===id);
    if(owned.lifecycle.phase!=='active' && !(owned.lifecycle.phase==='draining' && continuation))return;
    void owned.lifecycle.run(action,{continuation}).catch(error=>{if(owned.lifecycle.phase==='active')logger.warn('出站事件失败：'+String(error));});
  }
  ctx.on('session/event', (/** @type {any} */ session, /** @type {any} */ event) => {
    const notice = event?.type === 'turn/end' && event.data?.reason?.kind === 'blocked' && session
      ? permissionInput.takeBlock(session,event.data.turn) : undefined;
    // The native Session still records "blocked"; only the owner-facing
    // result explains why the input was refused.
    const delivery = notice ? {...event,data:{...event.data,reason:{kind:'error',error:{code:'IM_PERMISSION',message:notice}}}} : event;
    dispatchSession(session?.id,()=>outbound.onSessionEvent(session,delivery));
  }, {global:true});
  ctx.on('agent/assistant-stream',(/** @type {any} */ payload)=>dispatchSession(payload?.agent?.id ?? payload?.agent?.session?.id,()=>outbound.onAssistantStream(payload)),{global:true});
  ctx.on('agent/inbox/claimed',(/** @type {any} */ payload)=>dispatchSession(payload?.agent?.id,()=>outbound.onInputClaim(payload)),{global:true});
  ctx.on('agent/inbox/discarded',(/** @type {any} */ payload)=>dispatchSession(payload?.agent?.id,()=>outbound.onInputDiscard(payload)),{global:true});
  // ── 服务面 ────────────────────────────────────────────────────────────────
  /**
   * 适配器注册入口。
   * @param {import('./protocol.js').ChannelAdapter} adapter
   * @param {((activate:()=>void)=>void)} [defer] Private worker-only hook; a fenced
   * successor mounts the slot, but exposes no adapter or I/O until acceptance.
   * @returns {import('./protocol.js').ChannelHost}
   */
  function registerAdapter(adapter, defer) {
    if (stopping) throw new Error('channel-core 已停止');
    if (typeof adapter?.id !== 'string' || !adapter.id.trim()) throw new TypeError('adapter.id 必须非空');
    if (registrations.has(adapter.id) || runtime.channels.get(adapter.id)) throw new Error('通道 '+adapter.id+' 已注册或资源仍被隔离');
    const account=adapter.account ?? 'default';
    if(typeof account!=='string' || !account.trim())throw new Error('adapter.account 必须非空');
    const store=storeFor(adapter.id);
    const policy=ownerPolicy.register(adapter.id,account,adapter.owners);
    /** 同一代次只调一次 adapter.pause()：drain 与注销入口共用同一个 Promise。 @type {Promise<unknown>|undefined} */
    let pausing;
    const pauseOnce = () => (pausing ??= Promise.resolve().then(()=>adapter.pause?.()));
    /** @type {import('@junjiangao/assistant-runtime/channel-lifecycle').ChannelLifecycle} */
    let lifecycle;
    try {
      lifecycle=runtime.channels.mount(adapter.id,{
        drainTimeoutMs:config.adapterDrainTimeoutMs,stopTimeoutMs:config.adapterStopTimeoutMs,
        pending:()=>outbound.hasPendingChannel(adapter.id) || [...state.inFlight.keys()].some(key=>parseRouteKey(key).channel===adapter.id),
        pause:pauseOnce,
        seal:async(/** @type {boolean} */ timedOut,/** @type {number} */ epoch)=>{
          owned.active=false;
          extensions.revokeChannel(adapter.id);approvals.revokeChannel(adapter.id);questions.revokeChannel(adapter.id);
          if(timedOut){
            for(const key of inputQueue.keys())if(parseRouteKey(key).channel===adapter.id)inputQueue.delete(key);
            await outbound.sealChannel(adapter.id,epoch);
          }
          pacer.retireChannel(adapter.id);
        },
        stop:async()=>{await adapter.stop();},
        finalize:async()=>{
          await store.settled();
          if(registrations.get(adapter.id)!==owned)return;
          registrations.delete(adapter.id);adapters.delete(adapter.id);policy.dispose();
          audit.record('adapter-unregistered',{channel:adapter.id,account,epoch:lifecycle.epoch});
          refreshCommandMenus();
        },
        changed:(/** @type {import('@junjiangao/assistant-runtime/channel-lifecycle').ChannelSnapshot} */ snapshot)=>{heartbeat.report(adapter.id,{ok:snapshot.phase==='active',...snapshot});heartbeat.write();}
      });
    } catch(error){policy.dispose();throw error;}
    const owned={adapter,active:!defer,closing:false,ready:false,menu:Promise.resolve(),lifecycle,pause:pauseOnce,stopping:/** @type {Promise<void>|undefined} */(undefined)};
    registrations.set(adapter.id,owned);
    // 同一进程内注销后重新注册（HMR / 重装）：解掉上一次停服留下的关闭标记，回执表情恢复受理。
    reactionHandles.reopenChannel(adapter.id);
    const target = deviceGate?.escrow(adapter) ?? adapter;
    const sending=new Set(['send','edit','typing','preview','sendDocument','sendAlbum','ackCallback','react']);
    const bound=new Proxy(/** @type {ChannelAdapter} */({}),{get(_target,key){
      const value=Reflect.get(target,key,target);
      if(typeof value!=='function')return value;
      return sending.has(String(key)) ? (/** @type {any[]} */...args)=>lifecycle.run(()=>Reflect.apply(value,target,args)) : value.bind(target);
    }});
    adapters.set(adapter.id,bound);
    const active=()=>registrations.get(adapter.id)===owned && owned.active;
    audit.record('adapter-registered',{channel:adapter.id,account,epoch:lifecycle.epoch});
    /** @type {import('./protocol.js').ChannelHost} */
    const host={
      deviceRequired,
      lifecycle:()=>lifecycle.snapshot(),
      withLease:action=>lifecycle.run(action),
      ingest:async(event,options)=>{
        if(deviceRequired)return {status:'denied',detail:'device-required'};
        if(event.channel!==adapter.id || event.account!==account)return {status:'denied',detail:'adapter-identity-mismatch'};
        // 停服已开始：新入站一律不受理（不建会话、不排队、也不再贴新的 👀）。
        if(owned.closing)return {status:'failed',detail:'adapter-closing'};
        try {return await lifecycle.run(async()=>{
          await ctx.get('loader')?.await?.();lifecycle.assertValid();
          return await serializeEntry(event,async()=>{lifecycle.assertValid();return await inbound.ingest(event,options);});
        });}catch(error){return {status:'failed',detail:'adapter-unavailable',error};}
      },
      cursor:{get:()=>store.cursor.get(account)},
      advanceCursor:async next=>{
        if(!active() || lifecycle.phase!=='active' && currentOperation()?.token!==lifecycle.token)return {advanced:false};
        assertOperationActive();return await store.cursor.advance(next, account);
      },
      reportPoll:ts=>{if(active()){state.recordPoll(ts);heartbeat.update({lastPoll:ts});}},
      reportError:error=>{if(active()){state.recordError(error);heartbeat.update({lastError:state.lastError});audit.record('adapter-error',{channel:adapter.id,error:String(error)});}},
      reportHealth:detail=>{if(active()){heartbeat.report(adapter.id,detail);if(typeof detail?.ok==='boolean'){state.lastGetMeOk=detail.ok;heartbeat.update({lastGetMeOk:detail.ok});}}},
      saveAttachment:async input=>{if(deviceRequired)throw Error('设备模式禁止平台附件');if(!active())throw new Error('通道已注销');assertOperationActive();return await saveAttachment(adapter.id,input);},
      inboxDir:join(config.workspaceDir,'inbox'),stats:()=>({inFlight:state.inFlightCount,queueDepth:pacer.totalDepth}),
      log:{info:message=>logger.info('['+adapter.id+'] '+message),warn:message=>logger.warn('['+adapter.id+'] '+message)},
      async updateOwners(owners){if(!active())throw new Error('通道已注销');assertOperationActive();policy.update(owners);audit.record('adapter-owners-updated',{channel:adapter.id,account,count:owners.length});await outbound.revokeUnauthorized();},
      unregister(){return stopChannel(owned);}
    };
    const activate=()=>{
      if(owned.closing || stopping)return;
      owned.active=true;refreshCommandMenus();
      void lifecycle.run(async()=>{
        await outbound.recoverInterrupted(adapter.id);lifecycle.assertValid();
        await questions.expireStale(store);lifecycle.assertValid();
        await notifyIdentityChange(adapter.id);
        if(active() && lifecycle.phase==='active'){owned.ready=true;for(const registration of adapterReadyListeners)dispatchAdapterReady(registration,adapter.id);}
      }).catch(error=>{if(lifecycle.phase==='active')logger.warn('通道启动对账失败：'+String(error));});
    };
    if(defer)defer(activate);else activate();
    return host;
  }

  /**
   * @param {string} channel
   * @param {{ name?: string, bytes?: Uint8Array, sourcePath?: string }} input
   * @returns {Promise<string>}
   */
  async function saveAttachment(channel, { name: fileName, bytes, sourcePath }) {
    const path = storeAttachment(join(config.workspaceDir, 'inbox'), clock.now(), {name:fileName,bytes,sourcePath});
    audit.record('attachment-saved', {channel,path,bytes:statSync(path).size});
    return path;
  }

  /**
   * 身份变更推送：`identity-snapshot.sh` 在启动前写好快照与 DIFF，这里把非空 DIFF 推给 owner。
   * 每个快照目录只推一次（`.notified` 标记）。
   * @param {string} channel
   * @returns {Promise<void>}
   */
  async function notifyIdentityChange(channel) {
    if (!config.pushIdentityDiff) return;
    const latest = latestIdentitySnapshot();
    if (latest === undefined) return;
    const diffPath = join(latest, 'DIFF.txt');
    if (!existsSync(diffPath)) return;
    const diff = readFileSync(diffPath, 'utf8').trim();
    if (diff === '') return;
    const marker = join(latest, '.notified');
    if (existsSync(marker)) return;
    const owners = config.owners[channel] ?? [];
    const route = allRoutes()
      .filter((candidate) => candidate.route.channel === channel && candidate.entry.userId !== undefined && owners.includes(candidate.entry.userId))
      .sort((left, right) => right.entry.updatedAt - left.entry.updatedAt)[0];
    if (route === undefined) return;
    const sent = await outbound.sendDirect(
      { channel, chatId: route.route.chatId, ...(route.route.threadId === undefined ? {} : { threadId: route.route.threadId }) },
      `🪞 身份文件在启动前有变更（${latest.split('/').pop()}）：\n\n${diff.slice(0, 3500)}`
    );
    if (sent.messageId !== undefined) {
      writeFileSync(marker, `${new Date(clock.now()).toISOString()}\n`, { flag: 'wx', mode: 0o600 });
      audit.record('identity-diff-pushed', { channel, snapshot: latest.split('/').pop() });
    }
  }

  /** @returns {string | undefined} */
  function latestIdentitySnapshot() {
    if (!existsSync(config.identityHistoryDir)) return undefined;
    const entries = readdirSync(config.identityHistoryDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    const latest = entries.at(-1);
    return latest === undefined ? undefined : join(config.identityHistoryDir, latest);
  }

  /**
   * @param {string} [routeKeyValue]
   * @returns {Promise<Record<string, unknown>>}
   */
  async function buildStatus(routeKeyValue) {
    const heartbeatSnapshot = heartbeat.snapshot();
    const ageMs = Math.max(0, clock.now() - heartbeatSnapshot.ts);
    /** @type {Record<string, string>} */
    const channels = {};
    for (const [id, adapter] of adapters) {
      try {
        const probe = await adapter.probe();
        channels[id] = probe.ok ? `连通${probe.detail === undefined ? '' : `（${probe.detail}）`}` : `不可用：${probe.detail ?? '未知'}`;
      } catch (error) {
        channels[id] = `探活失败：${error instanceof Error ? error.message : String(error)}`;
      }
    }
    const routes = allRoutes();
    const proxy = process.env.https_proxy ?? process.env.HTTPS_PROXY ?? process.env.http_proxy ?? process.env.HTTP_PROXY;
    const currentSession = routeKeyValue === undefined ? undefined : [...stores.values()].map((store) => store.routes.get(routeKeyValue)?.sessionId).find((value) => value !== undefined);
    const result = {
      版本: `channel-core ${VERSION} / DSH_HOME=${config.dshHome}`,
      进程: `pid ${process.pid}，已运行 ${Math.round((clock.now() - heartbeatSnapshot.startedAt) / 1000)}s`,
      通道: channels,
      ...(deviceRequired ? {配对设备接口:deviceEndpoint} : {}),
      ...(gatewayWorker ? {独立入口工作进程: gatewayWorker.status().state} : {}),
      代理: proxy === undefined || proxy === '' ? '未设置（Telegram 需要出网代理）' : `${maskProxyUrl(proxy)}${process.env.NODE_USE_ENV_PROXY === '1' ? '' : '（NODE_USE_ENV_PROXY 未开）'}`,
      本会话: currentSession ?? '—',
      路由: `${routes.length} 条`,
      在途回合: state.inFlightCount,
      队列深度: pacer.totalDepth,
      未投递: state.droppedCount,
      通知路由: describeNotify(notify.effective()),
      看门狗: describeWatchdog(supervisor.watchdogConfig, supervisor.watchdog),

      通道生命周期: runtime.channels.snapshots(),
      待答提问: questions.activeCount(),
      心跳年龄: `${Math.round(ageMs / 1000)}s`,
      最近轮询: heartbeatSnapshot.lastPoll === null ? '—' : `${Math.round((clock.now() - heartbeatSnapshot.lastPoll) / 1000)}s 前`,
      最近错误: state.lastError ?? '—'
    };
    /** @type {Record<string,unknown>} */
    const report = {...result};
    for(const provider of statusProviders.values()) {
      if (Object.hasOwn(report,provider.label)) continue;
      try { report[provider.label]=await provider.read(); }
      catch { report[provider.label]='状态不可用'; }
    }
    return report;
  }

  // 心跳与看门狗的启动顺序见下面 disposer 之后（先看门狗、后心跳）。

  let deviceEndpoint = deviceRequired ? 'starting' : 'disabled';
  const stopDeviceIpc = deviceGate && (io.startDeviceIpc ?? startDeviceIpc)({home:config.dshHome,logger,...deviceGate.api});
  void stopDeviceIpc?.ready.then(()=>{deviceEndpoint='listening';},()=>{
    deviceEndpoint='unavailable';
    logger.error('设备接口启动失败；平台消息业务保持关闭。请通过本机 CLI 或管理控制台检查。');
  });
  ctx.provide('channelCore', {
    deviceRequired,
    ...deviceGate?.api,
    deviceEndpointStatus:()=>deviceEndpoint,
    version: VERSION,
    gatewayWorkerStatus:()=>gatewayWorker?.status(),
    config,
    registerAdapter,
    adapterLifecycles:()=>runtime.channels.snapshots(),
    /** @param {{id:string,label:string,read:()=>string|Promise<string>}} spec */
    registerStatusProvider(spec) {
      if(stopping || typeof spec.id!=='string' || !spec.id.trim() || typeof spec.label!=='string' || !spec.label.trim() || typeof spec.read!=='function')throw new Error('状态提供者需要 id、label 和 read');
      if(statusProviders.has(spec.id) || [...statusProviders.values()].some(item=>item.label===spec.label))throw new Error('状态提供者重复注册：'+spec.id);
      const owned=Object.freeze({...spec});statusProviders.set(spec.id,owned);
      return ()=>{if(statusProviders.get(spec.id)===owned)statusProviders.delete(spec.id);};
    },
    legacyConfig:Object.freeze({...rawConfig}),
    sendMessage:outbound.sendDirect,
    isOwnerAuthorized:(/** @type {{channel:string,account:string}} */ route,/** @type {string} */ owner)=>deviceGate ? !!deviceGate.recipient(route,owner) : ownerPolicy.authorized(route,owner),
    isRouteReachable:async(/** @type {{channel:string}} */ route)=>
      (!deviceGate || !!deviceGate.recipient(route)) && (await adapterFor(route.channel)?.probe())?.ok === true,
    registerSessionPolicy:extensions.registerSessionPolicy,
    /** 已授权命令内复用普通入口建会话规则，不把业务能力放回核心。 @param {InboundEvent} event */
    async ensureMessageSession(event) {
      if(stopping || !isAuthorized(event))throw new Error('入口 owner 已撤销');
      const storage=storeFor(event.channel),selected=agentRouting.current(event,storage);
      if(selected.invalid)throw new Error('当前入口角色不可用');
      /** @type {string|undefined} */
      let id=storage.routes.get(selected.key)?.sessionId;
      if(id && (!sessionAllowed(id) || (roleWorkspaceDir(selected.role,config.workspaceDir) !== undefined &&
          !(await roleSessionMatches(id,selected.role))))) {
        if(state.inFlight.has(selected.key) || outbound.hasActiveTurn(selected.key))throw new Error('旧会话仍在运行，请在回合结束后重试。');
        id=undefined;
      }
      if(!id) {
        const request=entrySessionRequest(event.topic,selected.role,config.workspaceDir);
        const created=await createForRole(request,selected.role);
        const sessionId=created.sessionId;
        if(typeof sessionId!=='string')throw new Error('宿主未返回会话 ID');
        id=sessionId;
        await storage.routes.bind(selected.key,entrySessionBinding(event,created,request.cwd));
      }
      return id;
    },
    /** @param {InboundEvent} event @param {string} scope */
    async answerScopedQuestion(event,scope) {
      if(!isAuthorized(event))return {handled:false};
      return await questions.tryAnswer(event,{routeKey:scope,route:event,stores:storeFor(event.channel)});
    },
    canManageOperation:(/** @type {InboundEvent} */ event)=>isAuthorized(event) && canManageOwner(event),
    recordAudit:(/** @type {string} */ kind,/** @type {Record<string,unknown>} */ data)=>audit.record(kind,data),
    /** @param {(id:string)=>void|Promise<unknown>} listener */
    onAdapterReady(listener) {
      if (stopping) throw new Error('channel-core 已停止');
      const owned={listener};adapterReadyListeners.add(owned);
      for (const [id,registration] of registrations) if(registration.active && registration.ready) dispatchAdapterReady(owned,id);
      return ()=>adapterReadyListeners.delete(owned);
    },
    registerCommand:extensions.registerCommand,
    registerCallback:extensions.registerCallback,
    createCallback:extensions.createCallback,
    registerInboundTransform:extensions.registerInboundTransform,
    /** @param {import('./extensions.js').OutboundRouteResolverSpec} spec */
    registerOutboundRouteResolver(spec) {
      if ((spec.order ?? 0) < 0) throw new Error('外部出站解析器 order 必须非负');
      return extensions.registerOutboundRouteResolver(spec);
    },
    /** @param {string} sessionId @param {{history?:boolean}} [options] */
    resolveMessageBinding(sessionId,{history=false}={}) {
      const found = history ? resolveOrigin(sessionId) : resolveRoute(sessionId);
      return found === undefined ? undefined : readonlyCopy({routeKey:found.routeKey,route:found.route,entry:found.entry});
    },
    /** @param {string} key */
    messageBindingForKey(key) {const found=allRoutes().find(item=>item.routeKey===key);return found ? readonlyCopy({routeKey:found.routeKey,route:found.route,entry:found.entry}) : undefined;},
    listMessageBindings:()=>readonlyCopy(allRoutes().map(({routeKey,route,entry})=>({routeKey,route,entry}))),
    /** @param {string} sessionId */
    memoryScope(sessionId) { return roleService()?.resolveSessionScope(sessionId)?.memoryScope; },
    /** 供 `--doctor`/测试读取的只读状态。 @param {string} [routeKeyValue] @returns {Promise<Record<string, unknown>>} */
    status: buildStatus,
    /**
     * 主动给 owner 发一条消息（无人值守：身份 diff、健康告警等）。
     * @param {string} text
     * @returns {Promise<number>} 实际投递条数
     */
    async notifyOwner(text) {
      let sent = 0;
      const seen = new Set();
      for (const [channel, store] of stores) {
        const owners = config.owners[channel] ?? [];
        for (const route of allRoutes().filter((candidate) => candidate.stores === store && candidate.entry.userId !== undefined && owners.includes(candidate.entry.userId))) {
          const key = routeKeyOf(route.route);
          if (seen.has(key)) continue;
          seen.add(key);
          const result = await outbound.sendDirect(
            { channel, chatId: route.route.chatId, ...(route.route.threadId === undefined ? {} : { threadId: route.route.threadId }) },
            text
          );
          if (result.messageId !== undefined) sent += 1;
        }
      }
      return sent;
    },
    /** 供适配器注册客户端菜单：与 /help 同源，避免两处文案漂移。 @returns {{ name: string, description: string }[]} */
    botCommands: () => commands.list(),
    /** @returns {number} */
    inFlightCount: () => state.inFlightCount,
    /** @returns {import('./rate-limit.js').RateLimitedError} */
    rateLimited: (/** @type {number} */ retryAfterMs, /** @type {string} */ detail) => new RateLimitedError(retryAfterMs, detail)
  });

  // 收尾逻辑**挂到取锁后那个唯一的 effect 上**，不再新增 effect（并发 dispose 的理由见那里）。
  // 锁的释放由该 effect 的 finally 负责，这里只管"已初始化资源怎么收"。
  teardownResources = async () => {
    stopping = true;
    await stopDeviceIpc?.();
    let workerError;
    try { await gatewayWorker?.stop(); } catch(error) { workerError=error; }
    await Promise.allSettled([...registrations.values()].map(owned=>stopChannel(owned)));
    statusProviders.clear();adapterReadyListeners.clear();extensions.dispose();approvals.dispose();questions.dispose();
    outbound.dispose();
    await Promise.all([...stores.values()].map(async (store) => await store.settled()));
    await notify.settled();
    if(workerError)throw workerError;
  };

  /** @param {import('./entry-settings.js').EntryRoute} route */
  function entryBindings(route) {
    return allRoutes().filter((item) => routeKeyOf(item.route) === routeKeyOf(route));
  }
  const attachingSessions = new Set();
  registerEntrySettings(ctx, { store: entrySettings, read: entryPolicy,
    routes: () => {
      const keys = new Set([...allRoutes().map(({ route }) => routeKeyOf(route)), ...entrySettings.keys()]);
      return [...keys].map(parseRouteKey).filter(validEntryRoute).filter((route) => adapters.has(route.channel));
    },
    bindings: (route) => entryBindings(route).map(({ routeKey, entry }) => ({
      key: routeKey, sessionId: entry.sessionId, userId: entry.userId, memoryLabel: sessionControls.memoryLabel(entry.sessionId)
    })),
    attach: (route, action) => serializeEntry(route, async () => {
      if (attachingSessions.has(action.sessionId)) return '目标会话正在接入，请重试。';
      attachingSessions.add(action.sessionId);
      try {
        const binding = entryBindings(route).find((item) => item.routeKey === action.key);
        if (binding === undefined || binding.entry.sessionId !== action.previous) return '入口的会话绑定已变更。';
        const { routeKey, stores: storage, entry } = binding;
        if (outbound.hasActiveTurn(routeKey) || state.inFlight.has(routeKey) || !entry.cwd || !entry.userId ||
            !(config.owners[route.channel] ?? []).includes(entry.userId)) return '需要一个空闲且有工作区的有效入口会话。';
        const list = await ctx.get('sessionController').list({}, AbortSignal.timeout(8000));
        const items = list?.items ?? [];
        const target = items.find((/** @type {any} */ item) => item.sessionId === action.sessionId);
        if (!target || target.running === true || target.parentSessionId !== undefined || typeof target.cwd !== 'string' ||
            items.some((/** @type {any} */ item) => item.sessionId === action.previous && item.running === true) ||
            canonicalWorkspacePath(entry.cwd) !== canonicalWorkspacePath(target.cwd)) {
          return '只能接入同一工作区的空闲根会话。';
        }
        if ([...stores.values()].some((item) => item.routes.ownerKeyOf(action.sessionId) !== undefined)) {
          return '该会话已属于消息通道。请从原入口接回。';
        }
        const previousRole = roleWorkspaces.get(entry.sessionId);
        const targetRole = roleWorkspaces.get(action.sessionId);
        const roleId = previousRole?.roleId ?? 'default';
        if (targetRole && targetRole.roleId !== roleId) return '目标会话属于其他角色。';
        if (!targetRole) {
          const role = agentRouting.roles.get(roleId);
          if (!role || !(await roleSessionMatches(action.sessionId, role, target.cwd))) return '目标会话不符合入口角色。';
        }
        if (outbound.hasActiveTurn(routeKey) || state.inFlight.has(routeKey) ||
            [...stores.values()].some((item) => item.routes.ownerKeyOf(action.sessionId) !== undefined)) {
          return '入口或目标会话已变更。';
        }
        await storage.routes.bind(routeKey, { sessionId: action.sessionId, cwd: entry.cwd, userId: entry.userId,
          ...(entry.chatType === undefined ? {} : { chatType: entry.chatType }),
          ...(entry.topic === undefined ? {} : { topic: entry.topic }) });
        audit.record('entry-session-attached', { channel: route.channel, routeKey, sessionId: action.sessionId });
        return undefined;
      } finally {
        attachingSessions.delete(action.sessionId);
      }
    })
  });



  /**
   * 按会话**实际** cwd 幂等补挂工作区（启动对账用）。
   *
   * 覆盖活跃路由与 routes.json 的 history：/new 之后旧会话仍在 history 里，
   * 它的 cwd 是历史事实，不能拿"当前角色配置目录"覆盖。
   * @returns {Promise<number>} 本次新挂接的会话数
   */
  async function reconcileWorkspaceBindings() {
    const controller = /** @type {any} */ (ctx.get('sessionController'));
    if (typeof controller?.list !== 'function' || ctx.get('workspaceRegistry') === undefined) return 0;
    const list = await controller.list({}, AbortSignal.timeout(8000));
    const items = new Map((list?.items ?? []).map((/** @type {any} */ item) => [item.sessionId, item]));
    let linked = 0;
    for (const { entry, stores: storage, routeKey } of allRoutes()) {
      for (const sessionId of storage.routes.knownSessions(routeKey)) {
        const cwd = items.get(sessionId)?.cwd ?? entry.cwd;
        if (typeof cwd !== 'string' || cwd === '') continue;
        const snapshot = roleWorkspaces.get(sessionId);
        if (snapshot !== undefined && snapshot.pending !== true) continue;
        try {
          await attachWorkspaceFor(sessionId, cwd);
          linked += 1;
        } catch (error) {
          logger.warn('channel-core: 会话 ' + sessionId + ' 的工作区补挂失败：' +
            (error instanceof Error ? error.message : String(error)));
        }
      }
    }
    return linked;
  }

  /**
   * 启动对账（不阻塞通道接线）：
   * 登记默认工作区 → 补挂待关联会话 → 按实际 cwd 扫描路由表。
   *
   * `roleWorkspaces.retry()` 依赖工作区注册表已就绪。
   */
  void (async () => {
    await /** @type {any} */ (ctx.get('loader'))?.await?.();
    try {
      const result = await ensureWorkspace({ registry: ctx.get('workspaceRegistry'), workspaceDir: config.workspaceDir });
      if (result.created) logger.info('channel-core: 已登记默认工作区 ' + config.workspaceDir + '（Assistant）');
    } catch (error) {
      // 登记失败不影响会话：没有工作区条目时宿主仍按目录建会话，只是 Web 侧看不到归组。
      logger.warn('channel-core: 登记默认工作区失败：' + (error instanceof Error ? error.message : String(error)));
    }
    try {
      await roleWorkspaces.retry();
    } catch (error) {
      logger.warn('channel-core: 会话工作区补挂失败：' + (error instanceof Error ? error.message : String(error)));
    }
    try {
      const linked = await reconcileWorkspaceBindings();
      if (linked > 0) logger.info('channel-core: 启动对账补挂了 ' + String(linked) + ' 个会话的工作区');
    } catch (error) {
      logger.warn('channel-core: 启动时扫描会话工作区失败：' + (error instanceof Error ? error.message : String(error)));
    }
  })();

  // 刷新通道指标；心跳与看门狗由运行时统一持有。
  heartbeat.update({ inFlight: 0, queueDepth: 0 });
  if(workerConfig) {
    const {socket,generation}=workerConfig;
    // Import the Unix transport only on the split path; direct mode stays self-contained.
    const client=io.connect ? Promise.resolve(io.connect(socket)) : import('./gateway-rpc.js').then(({createGatewayClient})=>createGatewayClient(socket));
    let retiring=false;
    const retire=(/** @type {unknown} */ failure)=>{
      if(retiring || stopping)return;retiring=true;
      logger.error('独立 IM 入口失联或代次不可用，不回退直连。停稳后交由服务管理器恢复：'+String(failure));
      // The loop that detects loss of ownership is itself part of the drain; never wait
      // for shutdown from inside that loop. Do not request a restart on normal disposal.
      void supervisor.dispose().catch(error=>logger.warn('消息工作进程未能确认排空：'+String(error)))
        .finally(()=>ctx.get('appExit')?.(1));
    };
    gatewayWorker=createGatewayWorker({generation,deviceRequired,rpc:async request=>(await client)(request),
      registerAdapter,drainTimeoutMs:config.adapterDrainTimeoutMs,isReady:id=>registrations.get(id)?.ready===true,
      onFence:fenced=>ctx.get('assistantTasks')?.setUpgradeFenced?.(fenced),
      isIdle:()=>{
        const tasks=ctx.get('assistantTasks');
        return !state.inFlightCount && !inputQueue.size && !pacer.busy &&
          (!tasks || tasks.upgradeIdle?.()===true) &&
          [...registrations.values()].every(({adapter,lifecycle})=>!lifecycle.snapshot().leases && !outbound.hasPendingChannel(adapter.id));
      },
      onBlocked:retire,report:error=>logger.error('独立 IM 入口：'+String(error))});
    const worker=gatewayWorker;
    // A worker must not claim the only business ingress before its private listener is ready.
    const started=stopDeviceIpc ? stopDeviceIpc.ready.then(()=>stopping ? undefined : worker.start()) : worker.start();
    void started.catch(retire);
  }
}

/**
 * /status 里「看门狗」一行的人话描述。
 * @param {import('./watchdog.js').WatchdogConfig} config
 * @param {{ running: boolean } | undefined} handle
 * @returns {string}
 */
function describeWatchdog(config, handle) {
  if (!config.enabled || handle === undefined) return '未启用';
  if (!handle.running) return '已退出（本次运行不再有阻塞保护）';
  return '运行中（' + String(config.intervalMs) + 'ms 探针 / ' + String(config.timeoutMs) + 'ms 超时 / '
    + String(config.maxStrikes) + ' 次即强退）';
}

/**
 * /status 里「通知路由」一行的人话描述。
 * @param {import('./notify.js').EffectiveNotify} effective
 * @returns {string}
 */
function describeNotify(effective) {
  if (effective.mode !== 'on' || effective.route === undefined) return '未设置（无绑定会话的输出只记为未投递）';
  const route = effective.route;
  const source = effective.source === 'chat' ? '聊天设置' : '环境变量';
  return route.channel + '/' + route.account + '/' + route.chatId + (route.threadId === undefined ? '' : '/' + route.threadId) + '（' + source + '）';
}

export { readHeartbeat } from '@junjiangao/assistant-runtime/state-files';


/**
 * 身份变更快照目录（doctor 用）。
 * @param {string} dshHome
 * @returns {string | undefined}
 */
export function latestIdentitySnapshotDir(dshHome) {
  const root = join(dshHome, 'identity-history');
  if (!existsSync(root)) return undefined;
  const entries = readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  const latest = entries.at(-1);
  return latest === undefined ? undefined : join(root, latest);
}

/** @type {import('./protocol.js').ChannelAdapter | undefined} */ undefined;
