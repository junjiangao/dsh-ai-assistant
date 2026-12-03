import { constants, copyFileSync, chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AuditLog } from './audit.js';
import { createApprovals } from './approvals.js';
import { createOwnerPolicy } from './owner-policy.js';
import { createChannelExtensions, readonlyCopy } from './extensions.js';
import { BUILTIN_COMMANDS, createCommands } from './commands.js';
import { registerEntrySettings } from './entry-settings-web.js';
import { maskProxyUrl } from './proxy.js';
import { createEntrySettings, validEntryRoute } from './entry-settings.js';
import { resolveCoreConfig } from './config.js';
import { configuredGroupRouting, createGroupClaims } from './group-routing.js';
import { Heartbeat } from './heartbeat.js';
import { createAgentRouting, createRoleSession, describeRole } from './agent-routing.js';
import { createAgentSettings } from './agent-settings.js';
import { registerAgentSettings } from './agent-settings-web.js';
import { createInbound } from './inbound.js';
import { isAlive, LockHeldError, PidLock } from './lock.js';
import { readJsonIfExists, writeJsonAtomicSync } from './json-store.js';
import { NotifySettings } from './notify.js';
import { createOutbound } from './outbound.js';
import { createQuestions } from './questions.js';
import { ChatPacer, RateLimitedError } from './rate-limit.js';
import { RuntimeState } from './runtime.js';
import { createSessionControls } from './session-controls.js';
import { ChannelStores } from './stores.js';
import { createTasks } from './tasks.js';
import { inboxDirFor, parseRouteKey, routeKey as routeKeyOf, safeFileName, systemClock } from './util.js';
import { startWatchdog } from './watchdog.js';
import { createScheduleRoutes, listAllSchedules } from './schedule-routes.js';
import { canonicalWorkspacePath, createRoleWorkspaces, ensureWorkspace } from './workspace.js';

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
export function apply(ctx, rawConfig = {}) {
  // 兜底：patch 层已按启动参数关掉这些行；即便有人手工改了 patch，也不在 --once/--doctor 里起通道。
  const startup = /** @type {any} */ (ctx.get('assistantStartup'));
  if (startup !== undefined && startup.mode !== 'daemon') return;
  const baseConfig = resolveCoreConfig(rawConfig);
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

  // 启动对账（登记默认工作区、补挂会话、收敛定时任务路由）在下面服务接线完成后统一发起：
  // 它需要 roleWorkspaces、schedule 与 outbound，且 workspaceRegistry 要等 Loader 收敛才挂上。

  // ── 单实例锁 ────────────────────────────────────────────────────────────────
  const lock = new PidLock({ path: join(config.runDir, 'host.pid') });
  try {
    const result = lock.acquire();
    if (result.stolenFrom !== undefined) logger.warn(`接管了已死进程 ${result.stolenFrom} 遗留的 pid 锁`);
  } catch (error) {
    if (error instanceof LockHeldError) {
      // appExit 可能在日志刷出前就结束进程，所以先同步写 stderr，再请求退出。
      process.stderr.write(`dsh: ${error.message}\n`);
      logger.error(error.message);
      ctx.get('appExit')?.(1);
      throw error;
    }
    throw error;
  }

  /** 看门狗与心跳定时器的句柄在注册 disposer 之后才就位，这里先声明以便 disposer 闭包捕获。 @type {{ stop: () => void, running: boolean } | undefined} */
  let watchdog;
  /** @type {() => void} */
  let stopHeartbeat = () => {};
  /** 资源收尾（adapter.stop() 等异步清理），由后面的初始化流程在末尾挂上。 @type {(() => Promise<void>) | undefined} */
  let teardownResources;

  // ── 取锁后立刻注册唯一的清理钩子并起看门狗（契约 §19.3 的启动顺序）────────────
  // 顺序不能反：取锁之后的**每一次同步磁盘 I/O**（notify.load() 读状态文件、各 store 首次读盘、
  // 首次心跳原子写）都必须已经在看门狗监控范围内，否则慢盘上第一次读就可能卡死整个进程而无兜底。
  //
  // 清理钩子**只能有一个**：基线 Cordis 卸载时用 Promise.all 并发执行同一插件的多个 effect，
  // 拆成两个的话"释放 pid 锁"会抢在 adapter.stop() 收尾之前跑完，下一个实例可能与收尾中的实例重叠。
  // 所以唯一这个 effect 里严格串行：停看门狗 →（若有）等资源收尾 → 无论如何释放锁。
  // 初始化中途抛错时 teardownResources 还是 undefined，此时只需要停看门狗 + 释放锁。
  ctx.effect(() => async () => {
    // 先同步解除看门狗（幂等）：一次慢 stop() 不该拖过探针窗口，白挨一次 SIGKILL。
    watchdog?.stop();
    try {
      await teardownResources?.();
    } finally {
      lock.release();
    }
  }, 'channel-core: lifecycle');
  watchdog = config.watchdog.enabled ? startWatchdog({ config: config.watchdog, logger }) : undefined;
  if (watchdog === undefined) {
    logger.info('看门狗未启用（受管环境由 systemd 注入 DSH_ASSISTANT_WATCHDOG=1）');
  } else {
    logger.info(
      '看门狗已启用：探针每 ' + String(config.watchdog.intervalMs) + 'ms 一次，单轮等 ' + String(config.watchdog.timeoutMs)
      + 'ms，连续 ' + String(config.watchdog.maxStrikes) + ' 次无回包即 SIGKILL（systemd 按 on-failure 拉起）'
    );
  }

  const state = new RuntimeState({ clock });
  const heartbeat = new Heartbeat({ path: join(config.runDir, 'heartbeat.json'), intervalMs: config.heartbeatIntervalMs, clock });
  const audit = new AuditLog({ dir: config.auditDir, logger });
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
  /** @type {Map<string,{adapter:import('./protocol.js').ChannelAdapter,active:boolean,ready:boolean,menu:Promise<void>,unregister?:Promise<void>}>} */
  const registrations = new Map();
  let stopping = false;
  /** @type {Set<{listener:(id:string)=>void|Promise<unknown>}>} */
  const adapterReadyListeners = new Set();
  /** @type {Map<string,{label:string,read:()=>string}>} */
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
    for (const [id, owned] of registrations) {
      if (!owned.active || !owned.adapter.setCommandMenu) continue;
      owned.menu = owned.menu.catch(()=>undefined).then(async () => {
        if (registrations.get(id) !== owned || !owned.active) return;
        await owned.adapter.setCommandMenu?.(commands.list());
      }).catch(error=>logger.warn('通道 '+id+' 命令菜单同步失败：'+String(error)));
    }
  }
  /** @param {InboundEvent} event */
  function isAuthorized(event) { return adapterFor(event.channel) !== undefined && ownerPolicy.authorized(event,event.userId); }
  /** @param {import('./entry-settings.js').EntryRoute} route @param {string} [owner] */
  function authorizeOutbound(route,owner) { return adapterFor(route.channel) !== undefined && ownerPolicy.authorized(route,owner); }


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

  /**
   * 定时任务 → 物理聊天入口的映射。先声明后赋值：它需要 outbound（发通知）与 roleWorkspaces（角色目录/preset），
   * 而 outbound 又要按它解析调度投递目标。两边都只通过这层薄门面互相引用，避免真实循环依赖。
   * @type {ReturnType<typeof createScheduleRoutes> | undefined}
   */
  let scheduleRoutes;
  /** @type {Pick<ReturnType<typeof createScheduleRoutes>, 'routeOf' | 'noteDelivery'>} */
  const scheduleRouteLookup = {
    /** @param {string} scheduleId */
    routeOf: (scheduleId) => scheduleRoutes?.routeOf(scheduleId),
    /** @param {string} sessionId @param {readonly string[]} scheduleIds */
    noteDelivery: (sessionId, scheduleIds) => { scheduleRoutes?.noteDelivery(sessionId, scheduleIds); }
  };

  const outbound = createOutbound({ config, clock, logger, audit, state, heartbeat, pacer, resolveRoute, adapterFor, allRoutes,
    resolveNotify, entryPolicy, resolveOrigin, storeFor, scheduleRoutes: scheduleRouteLookup,
    resolveExtensionRoute:extensions.resolveOutbound, authorize:authorizeOutbound });
  const profileDir = ctx.get('profileContext')?.dir ?? config.channelsDir;
  const agentSettings = createAgentSettings({
    path: join(profileDir, 'assistant-agent-settings.json'), rawAgents: rawConfig.agents,
    rawBindings: rawConfig.roleBindings, taskTimeoutMs: config.taskTimeoutMs, workspaceDir: config.workspaceDir
  });
  const agentRouting = createAgentRouting({ policy: agentSettings.routing, dir: config.channelsDir,
    workspaceDir: config.workspaceDir, owners: config.owners, logger });
  const roleWorkspaces = createRoleWorkspaces({ dshHome: config.dshHome, dir: config.channelsDir,
    registry: () => ctx.get('workspaceRegistry'), roles: () => agentRouting.roles, warn: logger.warn,
    workspaceDir: config.workspaceDir });
  const entrySettings = createEntrySettings(join(config.channelsDir, 'entry-settings.json'), logger.warn);
  const sessionControls = createSessionControls(ctx);
  /** @param {import('./entry-settings.js').EntryRoute} route */
  function entryPolicy(route) {
    const adapter = adapterFor(route.channel);
    return entrySettings.read(route, adapter?.entryDefaults?.() ?? {
      streaming: adapter !== undefined && adapter.capabilities?.edit !== false && adapter.capabilities?.streaming !== false,
      selected: { reply: adapter?.capabilities?.streaming === false || adapter?.capabilities?.edit === false ? 'final' : 'stream',
        progress: adapter?.showProgress?.() === false ? 'off' : 'on' }
    });
  }
  const tasks = createTasks({
    dir: config.channelsDir, timeoutMs: () => agentSettings.read().taskTimeoutMs, ctx, logger,
    authorized: (task) => agentRouting.enabled && (config.owners[task.route.channel] ?? []).includes(task.owner),
    isReachable: async (task) => (await adapterFor(task.route.channel)?.probe())?.ok === true,
    send: (task, text) => outbound.sendDirect(task.route, text, { throws: true, owner:task.owner }),
    prepareWorkspace: (role) => roleWorkspaces.prepare(role, config.workspaceDir),
    attachWorkspace: (id, role, cwd) => roleWorkspaces.record(id, role, cwd)
  });
  /**
   * 会话自身的元数据：header 里的 `cwd` 与 `agentPreset`（`dsh-session/src/types.ts` 的 SessionWireHeader）。
   * 归档迁移靠它保留原会话的实际目录与 preset，而不是回退到角色配置的默认值。
   * @param {string} sessionId
   * @returns {{ cwd?: string, agentPreset?: string }}
   */
  function sessionMetaOf(sessionId) {
    const session = /** @type {any} */ (ctx.get('sessions'))?.get?.(sessionId);
    const header = session?.header;
    if (header === undefined || header === null) return {};
    return {
      ...(typeof header.cwd === 'string' && header.cwd !== '' ? { cwd: header.cwd } : {}),
      ...(typeof header.agentPreset === 'string' && header.agentPreset !== '' ? { agentPreset: header.agentPreset } : {})
    };
  }

  // 定时任务 → 物理聊天入口。宿主的 schedule 只认识会话，不认识聊天；这张表补上那一层。
  scheduleRoutes = createScheduleRoutes({
    dir: config.channelsDir,
    clock,
    logger: { warn: logger.warn, info: logger.info },
    resolveOrigin,
    owners: config.owners,
    schedule: () => /** @type {any} */ (ctx.get('schedule')),
    archivedSessionIds: () => /** @type {any} */ (ctx.get('workspaceRegistry'))?.archivedSessionIds ?? [],
    cwdOf: (sessionId) => roleWorkspaces.get(sessionId)?.cwd,
    sessionMeta: sessionMetaOf,
    roleOf: (roleId) => agentRouting.roles.get(roleId),
    send: (chat, text) => outbound.sendDirect(/** @type {any} */ (chat), text)
  });

  // 内置解析器先占首位；M3b 迁入 assistant-tasks 时沿用相同三态契约。
  extensions.registerOutboundRouteResolver({id:'channel-core.schedule-routes',order:-1000,resolve(context) {
    if (context.source !== 'schedule') return {status:'not-applicable'};
    for (const id of context.scheduleIds) {
      const record = scheduleRoutes?.routeOf(id);
      if (!record?.channel || !record.account || !record.chatId) continue;
      if (!record.owner || !ownerPolicy.authorized({channel:record.channel,account:record.account},record.owner)) return {status:'denied',reason:'schedule-owner-denied'};
      return {status:'resolved',route:{channel:record.channel,account:record.account,chatId:record.chatId,owner:record.owner,
        ...(record.threadId === undefined ? {} : {threadId:record.threadId})}};
    }
    return {status:'not-applicable'};
  }});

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
    if (toolName !== 'schedule_create' || event?.data?.message?.isError === true) return;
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

  /** @param {string} sessionId */
  const resolveInteractionRoute = (sessionId) => {
    const task = tasks.runningChild(sessionId);
    if (task === undefined) {
      if (tasks.findChild(sessionId) !== undefined) return undefined;
      const origin = resolveOrigin(sessionId);
      if (origin === undefined) return undefined;
      const owner = origin.entry.userId;
      const denied = owner !== undefined && !(config.owners[origin.route.channel] ?? []).includes(owner);
      return { ...origin, owner, denied };
    }
    const denied = !(config.owners[task.route.channel] ?? []).includes(task.owner);
    return { routeKey: routeKeyOf(task.route) + ':task:' + task.id, route: task.route,
      stores: storeFor(task.route.channel), owner: task.owner, taskId: task.id, denied };
  };
  const questions = createQuestions({
    config,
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
  ctx.on('approval/request', (/** @type {any} */ request, /** @type {any} */ next) => {
    outbound.waitForReplyInput(request?.agent?.id);
    return approvals.request(request, next);
  }, { global: true, prepend: true });
  /**
   * 建角色会话，并把工作区绑定拆成两步看清楚：
   * 1. 优先让宿主按 `workspaceId` 建会话（建与挂接由宿主做，失败也不回退重建）；
   * 2. 记录角色快照——宿主已挂接时就记 pending=false，否则交给 retry() 补挂。
   * @param {any} request @param {import('./agent-routing.js').AgentRole} [role]
   */
  const createForRole = async (request, role) => {
    const snapshot = role ?? { id: 'default' };
    const fallback = request.cwd ?? config.workspaceDir;
    const cwd = role?.cwd === undefined ? canonicalWorkspacePath(fallback) : roleWorkspaces.prepare(role, fallback);
    const created = await createRoleSession(ctx, { ...request, cwd }, role === undefined ? undefined : { ...role, cwd },
      { defaultWorkspaceDir: config.workspaceDir, warn: logger.warn });
    await roleWorkspaces.record(created.sessionId, snapshot, cwd, { linked: created.linked === true,
      ...(created.agentPreset === undefined ? {} : { preset: created.agentPreset }) });
    return created;
  };

  /**
   * 把会话幂等登记到它**实际**的 cwd 对应工作区（启动对账与 /resume 共用）。
   * 角色取已有快照，没有就按 default——绝不拿"当前角色配置目录"覆盖会话历史的实际目录。
   * @param {string} sessionId @param {string} cwd
   * @returns {Promise<void>}
   */
  async function attachWorkspaceFor(sessionId, cwd) {
    const roleId = roleWorkspaces.get(sessionId)?.roleId ?? 'default';
    const role = agentRouting.roles.get(roleId) ?? { id: roleId };
    await roleWorkspaces.record(sessionId, role, canonicalWorkspacePath(cwd));
  }
  /** @param {string} sessionId @param {import('./agent-routing.js').AgentRole} role @param {string} [actualCwd] */
  async function roleSessionMatches(sessionId, role, actualCwd) {
    const cwd = roleWorkspaces.prepare(role, config.workspaceDir);
    const snapshot = roleWorkspaces.get(sessionId);
    if (snapshot !== undefined) return snapshot.cwd === cwd && snapshot.roleId === role.id;
    if (actualCwd === undefined) {
      const result = await ctx.get('sessionController').list({}, new AbortController().signal);
      actualCwd = result.items?.find((/** @type {any} */ item) => item.sessionId === sessionId)?.cwd;
    }
    if (typeof actualCwd !== 'string' || canonicalWorkspacePath(actualCwd) !== cwd) return false;
    const { persona: _persona, ...historical } = role;
    await roleWorkspaces.record(sessionId, historical, cwd);
    return true;
  }
  /**
   * 独立调度会话（new / new_once）的角色：按 schedule-routes 记下的 roleId 显式恢复，
   * 不用 cwd 猜——多个角色可以合法共享同一个工作区。
   * @param {string} sessionId
   * @returns {import('./agent-routing.js').AgentRole | undefined}
   */
  function scheduledRole(sessionId) {
    const record = scheduleRoutes?.forSession(sessionId);
    if (record?.roleId === undefined) return undefined;
    return agentRouting.roles.get(record.roleId);
  }

  /** @param {any} target */
  const registerPersona = (target) => target.effect(() => {
    const service = target.get('systemPrompt');
    return service.section({ name: 'assistant-role-persona', order: 100, interpolate: false,
      text: (/** @type {any} */ context) => {
        const sessionId = context?.session?.id;
        if (typeof sessionId !== 'string') return '';
        const role = tasks.findChild(sessionId)?.role ?? roleWorkspaces.get(sessionId) ?? scheduledRole(sessionId);
        return role?.persona === undefined ? '' : '## 当前角色人格\n\n' + role.persona;
      }
    });
  });
  if (ctx.get('systemPrompt')?.section) registerPersona(ctx);
  else ctx.inject?.(['systemPrompt'], registerPersona);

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
        if (typeof sessionId !== 'string' || resolveOrigin(sessionId) === undefined) return '';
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
  const canManageNotify = (event) => config.owners[event.channel]?.length === 1 ||
    administrators.has(JSON.stringify([routeKeyOf(event), event.userId]));
  /** @param {InboundEvent} event */
  const canManageOwner = (event) => (config.owners[event.channel] ?? []).includes(event.userId) && (
    (event.chatType !== 'group' && event.chatType !== 'supergroup') ||
    canManageNotify(event)
  );

  const commands = createCommands({
    extensions,isAuthorized,
    logger,
    audit,
    state,
    workspaceDir: config.workspaceDir,
    sessionController: /** @type {any} */ (ctx.get('sessionController')),
    agentPresets: () => /** @type {any} */ (ctx.get('agentPresets')),
    agentRouting,
    createRoleSession: createForRole,
    attachWorkspace: attachWorkspaceFor,
    roleSessionMatches,
    tasks,
    retryDelivery: outbound.retryPending,
    fallbackProviders: () => ctx.get('assistantModelFallback')?.providers() ?? [],
    observedFallback: (id, primary) => ctx.get('assistantModelFallback')?.observed?.(id, primary),
    sessionControls,
    ackChoice: (event, text) => event.callback ? adapterFor(event.channel)?.ackCallback?.(event.callback.id, text) : undefined,
    entrySettings,
    entryPolicy,
    /** @param {InboundEvent} event */
    canManageEntry: (event) => (event.chatType !== 'group' && event.chatType !== 'supergroup') ||
      config.owners[event.channel]?.length === 1 || administrators.has(JSON.stringify([routeKeyOf(event), event.userId])),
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
    config, isAuthorized, transformInbound:extensions.transformInbound,
    nativeReplies: {
      open: (event, queued, options) => {
        const reply = adapterFor(event.channel)?.openReply?.(event, queued, options);
        if (reply === undefined) return undefined;
        const adapter = adapterFor(event.channel);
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
    // 入站提前打一次「正在输入」：适配器不支持 typing 时返回 undefined，由 inbound 自己跳过。
    typing: (route) => {
      const adapter = adapterFor(route.channel);
      return typeof adapter?.typing === 'function' ? adapter.typing(route) : undefined;
    },
    clock,
    logger,
    audit,
    state,
    heartbeat,
    storeFor,
    sessionController: /** @type {any} */ (ctx.get('sessionController')),
    agentRouting,
    createRoleSession: createForRole,
    roleSessionMatches,
    notice: outbound.sendDirect,
    questionScopes: (event) => [
      ...allRoutes().filter((item) => item.entry.userId === event.userId && routeKeyOf(item.route) === routeKeyOf(event))
        .map((item) => item.routeKey),
      ...tasks.list(event, event.userId).filter((task) => tasks.runningChild(task.childId) !== undefined)
        .map((task) => routeKeyOf(task.route) + ':task:' + task.id)
    ],
    questions,
    approvals,
    commands,

  });

  // ── 事件接线：必须 global，否则会被 agent/session 作用域过滤掉 ──────────────
  /**
   * callId → 工具名。schedule_create 的物理入口必须在工具结果落地的那一刻捕获：
   * 之后任务可能在别的聊天里被编辑，那时就再也还原不出"创建它的用户入口"了。
   * @type {Map<string, string>}
   */
  const toolCallNames = new Map();

  /** @param {string} callId @param {string} name @returns {void} */
  function rememberToolCall(callId, name) {
    if (toolCallNames.size >= 500) toolCallNames.clear();
    toolCallNames.set(callId, name);
  }

  ctx.on('session/event', (/** @type {any} */ session, /** @type {any} */ event) => {
    const sessionId = session?.id;
    if (typeof sessionId !== 'string') return;
    if (event.type === 'tool/call' && typeof event.data?.callId === 'string' && typeof event.data?.name === 'string') {
      rememberToolCall(event.data.callId, event.data.name);
    } else if (event.type === 'assistant/message') {
      for (const block of event.data?.message?.content ?? []) {
        if (block?.type === 'tool-call' && typeof block.id === 'string' && typeof block.name === 'string') {
          rememberToolCall(block.id, block.name);
        }
      }
    } else if (event.type === 'tool/result') {
      const callId = event.data?.message?.source?.callId;
      const name = typeof callId === 'string' ? toolCallNames.get(callId) : undefined;
      if (typeof callId === 'string') toolCallNames.delete(callId);
      if (name === 'schedule_create') {
        void captureScheduleCreate(sessionId, event, name)
          .catch((error) => logger.warn('定时任务入口捕获失败：' + String(error)));
      }
    }
    if (tasks.findChild(sessionId) !== undefined) return;
    void outbound.onSessionEvent(session, event).catch((error) => logger.warn(`session/event 处理失败：${String(error)}`));
  }, { global: true });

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
    if (typeof service?.list !== 'function' || scheduleRoutes === undefined) return Promise.resolve(undefined);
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
        } while (reconcileDirty);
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
    void scheduleRoutes?.migrateArchived({ sessionId: request?.sessionId })
      .catch((error) => logger.warn('归档定时任务迁移失败：' + String(error)));
  }, { global: true });
  // 主动介入点：普通归档（stopActivity 未开）先跑 workspace/session-activity waterfall，
  // 宿主 schedule 会把仍指向该会话的活跃任务报成 activity，从而**直接拒绝归档**。
  // 在交给下游之前把任务迁成 new_once，归档才走得下去，提醒也不会断。
  ctx.on('workspace/session-activity', async (/** @type {any} */ request, /** @type {any} */ next) => {
    try {
      await scheduleRoutes?.migrateArchived({ sessionId: request?.sessionId });
    } catch (error) {
      logger.warn('归档前迁移定时任务失败：' + String(error));
    }
    return await next();
  }, { global: true, prepend: true });

  ctx.on('agent/assistant-stream', (/** @type {any} */ payload) => {
    if (tasks.findChild(payload?.agent?.id ?? payload?.agent?.session?.id) !== undefined) return;
    try {
      outbound.onAssistantStream(payload);
    } catch (error) {
      logger.warn(`assistant-stream 处理失败：${String(error)}`);
    }
  }, { global: true });

  ctx.on('agent/inbox/claimed', outbound.onInputClaim, { global: true });
  ctx.on('agent/inbox/discarded', outbound.onInputDiscard, { global: true });
  ctx.on('user-questions/request', (/** @type {any} */ request, /** @type {any} */ next) => {
    outbound.waitForReplyInput(request?.agent?.id);
    return questions.handleRequest(request, next);
  }, { global: true, prepend: true });

  const tools = ctx.get('tools');
  if (tools?.register !== undefined) ctx.effect(() => {
    /** @param {unknown} sessionId */
    const taskOrigin = (sessionId) => {
      if (typeof sessionId !== 'string' || tasks.findChild(sessionId) !== undefined) return undefined;
      const origin = resolveOrigin(sessionId);
      const owner = origin?.entry.userId;
      if (origin === undefined || owner === undefined || !(config.owners[origin.route.channel] ?? []).includes(owner)) return undefined;
      return { sessionId, owner, route: origin.route };
    };
    /** @param {unknown} value @param {string} field @param {(item:string)=>boolean} valid */
    function taskList(value, field, valid) {
      if (value === undefined) return undefined;
      if (!Array.isArray(value) || value.length > 5 ||
          !value.every((item) => typeof item === 'string' && valid(item.trim()))) {
        throw new TypeError(field + '须包含不超过 5 项有效内容');
      }
      return [...new Set(value.map((item) => item.trim()))];
    }
    const registerDelegate = () => tools.register({
      name: 'assistant_delegate',
      description: '向已配置的角色分派后台任务，返回任务 ID。用 assistant_task_results 回读结果。\n可选角色：\n' +
        [...agentRouting.roles.values()].map(describeRole).join('\n'),
      parameters: { type: 'object', additionalProperties: false, required: ['role', 'prompt'],
        properties: {
          role: { type: 'string' }, prompt: { type: 'string', description: '可独立执行的任务目标' },
          constraints: { type: 'array', maxItems: 5, items: { type: 'string' }, description: '工作范围、输入或交付约束' },
          acceptance: { type: 'array', maxItems: 5, items: { type: 'string' }, description: '逐项可核对的验收要求' },
          dependsOn: { type: 'array', maxItems: 5, items: { type: 'string' }, description: '本会话前置任务 ID，全部完成后开始' }
        } },
      output: { schema: { type: 'object', additionalProperties: false, required: ['task'],
        properties: { task: { type: 'string' } } },
        render: (/** @type {unknown} */ _args, /** @type {{task:string}} */ result) => [{ type: 'text', text: '已接受后台任务 ' + result.task }] },
      execute(/** @type {{role:string,prompt:string,constraints?:string[],acceptance?:string[],dependsOn?:string[]}} */ args, /** @type {any} */ exec) {
        const origin = taskOrigin(exec.agent?.id);
        const role = agentRouting.roles.get(args.role);
        if (origin === undefined || typeof exec.callId !== 'string' || !exec.callId ||
            role === undefined || typeof args.prompt !== 'string' || !args.prompt.trim() || args.prompt.length > 12000) {
          throw new Error('后台委派需要已绑定且受授权的聊天、已配置角色和有效任务描述');
        }
        const textItem = (/** @type {string} */ item) => item.length > 0 && item.length <= 500;
        const constraints = taskList(args.constraints, '约束', textItem);
        const acceptance = taskList(args.acceptance, '验收项', textItem);
        const dependsOn = taskList(args.dependsOn, '前置任务', (id) => /^[a-f0-9]{12}$/u.test(id));
        return { task: tasks.enqueue({ constraints, acceptance, dependsOn, parentId: origin.sessionId, owner: origin.owner, route: origin.route, role,
          prompt: args.prompt.trim(), requestId: JSON.stringify(['tool', origin.sessionId, exec.callId]) }) };
      }
    });
    const registerResults = () => tools.register({
      name: 'assistant_task_results',
      description: '按任务 ID 回读本会话委派的后台任务状态与结果，每次最多 5 项。按已完成、未完成和失败情况汇总。读取不会启动任务。',
      parameters: { type: 'object', additionalProperties: false, required: ['tasks'],
        properties: { tasks: { type: 'array', items: { type: 'string' }, description: 'assistant_delegate 返回的任务 ID' } } },
      output: {
        schema: { type: 'object', additionalProperties: false, required: ['results'], properties: {
          results: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['id', 'state'],
            properties: { id: { type: 'string' }, state: { type: 'string' }, role: { type: 'string' }, cwd: { type: 'string' }, delivery: { type: 'string' }, result: { type: 'string' } } } }
        } },
        render: (/** @type {unknown} */ _args, /** @type {{results:Array<{id:string,state:string,role?:string,delivery?:string,result?:string}>}} */ { results }) =>
          results.map((item) => ({ type: 'text', text: [item.id, item.role, item.state, item.delivery].filter(Boolean).join(' · ') +
            (item.result === undefined ? '' : '\n' + item.result) }))
      },
      execute(/** @type {{tasks:string[]}} */ args, /** @type {any} */ exec) {
        const origin = taskOrigin(exec.agent?.id);
        if (origin === undefined) throw new Error('任务回读需要已绑定且受授权的原会话');
        if (!Array.isArray(args.tasks) || args.tasks.length < 1 || args.tasks.length > 5 ||
            args.tasks.some((id) => typeof id !== 'string' || !/^[a-f0-9]{12}$/u.test(id))) {
          throw new Error('请提供 1 至 5 个有效任务 ID');
        }
        const ids = [...new Set(args.tasks)];
        return { results: ids.map((id) => {
          const task = tasks.get(id);
          if (task === undefined || task.parentId !== origin.sessionId || task.owner !== origin.owner ||
              routeKeyOf(task.route) !== routeKeyOf(origin.route)) return { id, state: 'unavailable' };
          const result = task.result;
          return { id, role: task.role.id, state: task.state,
            ...(task.role.cwd === undefined ? {} : { cwd: task.role.cwd }),
            ...(task.delivery === undefined ? {} : { delivery: task.delivery }),
            ...(result === undefined ? {} : {
            result: ids.length > 1 && result.length > 4000 ? result.slice(0, 4000) + '\n（可单独读取此任务。）' : result
          }) };
        }) };
      }
    });
    /** @type {Array<()=>void>} */
    let registered = [];
    function refresh() {
      for (const dispose of registered) dispose();
      registered = [];
      if (agentRouting.enabled) {
        registered.push(registerDelegate());
        registered.push(registerResults());
      }
    }
    refresh();
    const unsubscribe = agentSettings.onRolesChanged(refresh);
    return () => {
      unsubscribe();
      for (const dispose of registered) dispose();
    };
  }, 'channel-core: delegation tools');

  // ── 服务面 ────────────────────────────────────────────────────────────────
  /**
   * 适配器注册入口。
   * @param {import('./protocol.js').ChannelAdapter} adapter
   * @returns {import('./protocol.js').ChannelHost}
   */
  function registerAdapter(adapter) {
    if (stopping) throw new Error('channel-core 已停止');
    if (typeof adapter?.id !== 'string' || !adapter.id.trim()) throw new TypeError('channel-core: adapter.id 必须是非空字符串');
    if (registrations.has(adapter.id)) throw new Error(`channel-core: 通道 ${adapter.id} 已经注册过`);
    const account = adapter.account ?? 'default';
    if (typeof account !== 'string' || !account.trim()) throw new Error('adapter.account 必须非空');
    const policy = ownerPolicy.register(adapter.id,account,adapter.owners);
    const store = storeFor(adapter.id);
    const owned = {adapter,active:true,ready:false,menu:Promise.resolve(),unregister:/** @type {Promise<void>|undefined} */(undefined)};
    registrations.set(adapter.id,owned);
    adapters.set(adapter.id,adapter);
    const active = () => registrations.get(adapter.id) === owned && owned.active;
    audit.record('adapter-registered',{channel:adapter.id,account});
    logger.info(`通道 ${adapter.id} 已注册`);
    /** @type {import('./protocol.js').ChannelHost} */
    const host = {
      ingest:async (event,options) => {
        await ctx.get('loader')?.await?.();
        if (!active() || event.channel !== adapter.id || event.account !== account) return {status:'denied',detail:'adapter-unavailable'};
        return await serializeEntry(event,()=>active() ? inbound.ingest(event,options) : Promise.resolve({status:'denied',detail:'adapter-unavailable'}));
      },
      cursor:{get:()=>store.cursor.get()},
      advanceCursor:async next => active() ? await store.cursor.advance(next) : {advanced:false},
      reportPoll:ts=>{if(active()){state.recordPoll(ts);heartbeat.update({lastPoll:ts});}},
      reportError:error=>{if(active()){state.recordError(error);heartbeat.update({lastError:state.lastError});audit.record('adapter-error',{channel:adapter.id,error:String(error)});}},
      reportHealth:detail=>{if(active()){heartbeat.report(adapter.id,detail);if(typeof detail?.ok==='boolean'){state.lastGetMeOk=detail.ok;heartbeat.update({lastGetMeOk:detail.ok});}}},
      saveAttachment:async input=>{if(!active())throw new Error('通道已注销');return await saveAttachment(adapter.id,input);},
      inboxDir:join(config.workspaceDir,'inbox'),stats:()=>({inFlight:state.inFlightCount,queueDepth:pacer.totalDepth}),
      log:{info:message=>logger.info(`[${adapter.id}] ${message}`),warn:message=>logger.warn(`[${adapter.id}] ${message}`)},
      async updateOwners(owners) {
        if (!active()) throw new Error('通道已注销');
        policy.update(owners);
        audit.record('adapter-owners-updated',{channel:adapter.id,account,count:owners.length});
        await outbound.revokeUnauthorized();
      },
      unregister() {
        if (owned.unregister) return owned.unregister;
        owned.active = false;
        owned.unregister = (async()=>{
          try { await outbound.revokeUnauthorized('adapter-unregistered'); }
          finally { await adapter.stop(); }
          if (registrations.get(adapter.id) !== owned) return;
          registrations.delete(adapter.id); adapters.delete(adapter.id); policy.dispose();
          heartbeat.report(adapter.id,{ok:false,state:'unregistered'});
          audit.record('adapter-unregistered',{channel:adapter.id,account});
        })();
        return owned.unregister;
      }
    };
    refreshCommandMenus();
    void (async()=>{
      try {
        if (!active()) return;
        await outbound.recoverInterrupted(adapter.id);
        if (!active()) return;
        await questions.expireStale(store);
        if (!active()) return;
        await notifyIdentityChange(adapter.id);
        if (active()) {
          owned.ready = true;
          for (const registration of adapterReadyListeners) dispatchAdapterReady(registration,adapter.id);
        }
      } catch(error) {logger.warn(`通道 ${adapter.id} 的启动对账失败：${String(error)}`);}
    })();
    return host;
  }

  /**
   * @param {string} channel
   * @param {{ name?: string, bytes?: Uint8Array, sourcePath?: string }} input
   * @returns {Promise<string>}
   */
  async function saveAttachment(channel, { name: fileName, bytes, sourcePath }) {
    const dir = inboxDirFor(join(config.workspaceDir, 'inbox'), clock.now());
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const safe = safeFileName(fileName ?? 'attachment');
    const stem = safe.includes('.') ? safe.slice(0, safe.lastIndexOf('.')) : safe;
    const extension = safe.includes('.') ? safe.slice(safe.lastIndexOf('.')) : '';
    for (let index = 0; index < 1000; index += 1) {
      const candidate = join(dir, index === 0 ? safe : `${stem}-${index}${extension}`);
      try {
        if (sourcePath !== undefined) {
          copyFileSync(sourcePath, candidate, constants.COPYFILE_EXCL);
          chmodSync(candidate, 0o600);
        } else {
          if (bytes === undefined) throw new TypeError('附件内容缺失');
          writeFileSync(candidate, bytes, { flag: 'wx', mode: 0o600 });
        }
        audit.record('attachment-saved', { channel, path: candidate, bytes: statSync(candidate).size });
        return candidate;
      } catch (error) {
        if (/** @type {any} */ (error)?.code !== 'EEXIST') throw error;
      }
    }
    throw new Error(`channel-core: 附件目录 ${dir} 中无法分配唯一文件名`);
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
    let scheduleCount = '—';
    const schedule = /** @type {any} */ (ctx.get('schedule'));
    if (schedule !== undefined) {
      try {
        const tasks = await schedule.list({});
        // 分页：用宿主给的 total，别把一页当全部。
        scheduleCount = String(tasks?.total ?? (tasks?.items ?? tasks ?? []).length ?? '—');
      } catch (error) {
        scheduleCount = `读取失败：${error instanceof Error ? error.message : String(error)}`;
      }
    }
    const routes = allRoutes();
    const proxy = process.env.https_proxy ?? process.env.HTTPS_PROXY ?? process.env.http_proxy ?? process.env.HTTP_PROXY;
    const currentSession = routeKeyValue === undefined ? undefined : [...stores.values()].map((store) => store.routes.get(routeKeyValue)?.sessionId).find((value) => value !== undefined);
    const result = {
      版本: `channel-core ${VERSION} / DSH_HOME=${config.dshHome}`,
      进程: `pid ${process.pid}，已运行 ${Math.round((clock.now() - heartbeatSnapshot.startedAt) / 1000)}s`,
      通道: channels,
      代理: proxy === undefined || proxy === '' ? '未设置（Telegram 需要出网代理）' : `${maskProxyUrl(proxy)}${process.env.NODE_USE_ENV_PROXY === '1' ? '' : '（NODE_USE_ENV_PROXY 未开）'}`,
      本会话: currentSession ?? '—',
      路由: `${routes.length} 条`,
      在途回合: state.inFlightCount,
      队列深度: pacer.totalDepth,
      未投递: state.droppedCount,
      通知路由: describeNotify(notify.effective()),
      看门狗: describeWatchdog(config.watchdog, watchdog),

      待答提问: questions.activeCount(),
      心跳年龄: `${Math.round(ageMs / 1000)}s`,
      最近轮询: heartbeatSnapshot.lastPoll === null ? '—' : `${Math.round((clock.now() - heartbeatSnapshot.lastPoll) / 1000)}s 前`,
      定时任务: scheduleCount,
      最近错误: state.lastError ?? '—'
    };
    /** @type {Record<string,unknown>} */
    const report = {...result};
    for(const provider of statusProviders.values()) {
      if (Object.hasOwn(report,provider.label)) continue;
      try { report[provider.label]=provider.read(); }
      catch { report[provider.label]='状态不可用'; }
    }
    return report;
  }

  // 心跳与看门狗的启动顺序见下面 disposer 之后（先看门狗、后心跳）。

  ctx.provide('channelCore', {
    version: VERSION,
    config,
    registerAdapter,
    /** @param {{id:string,label:string,read:()=>string}} spec */
    registerStatusProvider(spec) {
      if(stopping || typeof spec.id!=='string' || !spec.id.trim() || typeof spec.label!=='string' || !spec.label.trim() || typeof spec.read!=='function')throw new Error('状态提供者需要 id、label 和 read');
      if(statusProviders.has(spec.id) || [...statusProviders.values()].some(item=>item.label===spec.label))throw new Error('状态提供者重复注册：'+spec.id);
      const owned=Object.freeze({...spec});statusProviders.set(spec.id,owned);
      return ()=>{if(statusProviders.get(spec.id)===owned)statusProviders.delete(spec.id);};
    },
    legacyConfig:Object.freeze({...rawConfig}),
    sendMessage:outbound.sendDirect,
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
    listMessageBindings:()=>readonlyCopy(allRoutes().map(({routeKey,route,entry})=>({routeKey,route,entry}))),
    /** @param {string} sessionId */
    memoryScope(sessionId) {
      const task = tasks.findChild(sessionId);
      if (task !== undefined) return JSON.stringify(['task', task.id]);
      if (!agentRouting.enabled) return undefined;
      for (const store of stores.values()) {
        const key = store.routes.ownerKeyOf(sessionId);
        const parts = key?.split(':');
        if (parts?.length === 6) return JSON.stringify([parts[0], parts[1], parts[4], parts[5]]);
      }
      // 独立调度会话（new / new_once）不在路由表里：按 schedule-routes 记下的入口 + 角色还原同一份作用域，
      // 这样定时任务读写的是该聊天该角色的记忆，而不是进程全局记忆。
      const scheduled = scheduleRoutes?.forSession(sessionId);
      if (scheduled !== undefined && typeof scheduled.owner === 'string' &&
          scheduled.channel !== undefined && scheduled.account !== undefined) {
        return JSON.stringify([scheduled.channel, scheduled.account,
          Buffer.from(scheduled.owner).toString('base64url'), scheduled.roleId ?? 'default']);
      }
      return undefined;
    },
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
  const workspaceRetry = setInterval(() => {
    void roleWorkspaces.retry().catch(() => logger.warn('会话工作区补挂失败'));
  }, 15_000).unref();
  teardownResources = async () => {
    stopping = true;
    for (const owned of registrations.values()) owned.active = false;
    clearInterval(workspaceRetry);
    statusProviders.clear();
    adapterReadyListeners.clear();
    extensions.dispose();
    approvals.dispose();
    questions.dispose();
    const pendingTasks = tasks.stop();
    for (const adapter of adapters.values()) {
      try {
        await adapter.stop();
      } catch (error) {
        logger.warn(`停止通道 ${adapter.id} 失败：${String(error)}`);
      }
    }
    await pendingTasks;
    outbound.dispose();
    stopHeartbeat();
    await Promise.all([...stores.values()].map(async (store) => await store.settled()));
    await notify.settled();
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
      key: routeKey, sessionId: entry.sessionId, userId: entry.userId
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
          ...(entry.topic === undefined ? {} : { topic: entry.topic }) });
        audit.record('entry-session-attached', { channel: route.channel, routeKey, sessionId: action.sessionId });
        return undefined;
      } finally {
        attachingSessions.delete(action.sessionId);
      }
    })
  });

  registerAgentSettings(ctx, agentSettings, () => ({
    workspaceStatus: roleWorkspaces.status(agentSettings.read().workspaces),
    taskRuns: tasks.recent().map(({ id, role, route, state, delivery, dependsOn }) => ({
      id, role: role.id, cwd: role.cwd, route: routeKeyOf(route), state, delivery, dependsOn
    }))
  }));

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
   * 登记默认工作区 → 补挂待关联会话 → 按实际 cwd 扫描路由表 → 收敛定时任务路由 → 迁移归档任务。
   *
   * 顺序不能乱：`roleWorkspaces.retry()` 依赖注册表已就绪；定时任务对账要用到路由表，
   * 而归档迁移的前提是路由与任务都能解析出物理聊天入口。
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
    await reconcileScheduleRoutes();
    try {
      const migrated = await scheduleRoutes?.migrateArchived();
      if (migrated !== undefined && migrated > 0) logger.info('channel-core: 归档迁移了 ' + String(migrated) + ' 个定时任务');
    } catch (error) {
      logger.warn('channel-core: 启动时迁移归档定时任务失败：' + (error instanceof Error ? error.message : String(error)));
    }
  })();

  // ── 心跳（看门狗已在取锁后启动，这里才第一次同步写盘）────────────────────────
  stopHeartbeat = heartbeat.start();
  heartbeat.update({ inFlight: 0, queueDepth: 0 });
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
