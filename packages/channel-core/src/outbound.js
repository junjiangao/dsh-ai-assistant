import { describePartialAttachments, latestPartialAttachments } from './attachment-receipts.js';
import { sendDocuments } from './attachment-delivery.js';
import { authorizedAdapter } from './authorized-adapter.js';
import { parseRouteKey } from './util.js';
import { deliverSegments, sendSegment } from './final-delivery.js';
import { sessionUsage } from './commands.js';
import { randomInt } from 'node:crypto';
import { win32 } from 'node:path';
import { parseReminderScheduleIds } from '@junjiangao/assistant-runtime/schedule-source';
import { hashText, routeKey } from './util.js';

/** @typedef {import('./util.js').Clock} Clock */
/** @typedef {import('./stores.js').RouteEntry} RouteEntry */
/** @typedef {import('./protocol.js').NativeReply} NativeReply */

/**
 * 首帧草稿的最短聚合窗口（毫秒）。
 *
 * 没有它时，第一个 `text-delta` 因为 `lastEditAt === 0` 会立刻把 1~2 个字发出去，
 * 随后整个 `editIntervalMs` 窗口都被这条「抢跑」的草稿占着，看起来像卡住不动。
 */
const FIRST_DRAFT_WINDOW_MS = 200;

/** 首帧草稿攒够这么多字符就不再等窗口，立即发出去（长句开头不必再等 200ms）。 */
const FIRST_DRAFT_MIN_CHARS = 40;

/**
 * 这次投递的目标：要么是会话已绑定的聊天，要么是默认通知路由（调度会话）。
 * @typedef {object} DeliveryRoute
 * @property {string} routeKey
 * @property {{ channel: string, account: string, chatId: string, threadId?: string }} route
 * @property {import('./stores.js').ChannelStores} stores
 * @property {string} [owner]
 * @property {RouteEntry} [entry]
 */

/**
 * 出站编排（设计文档 §7.3）。
 *
 * 两件事：把回合中的文本增量**编辑进同一条消息**（≤1 次/秒），并在 `turn/end` 用
 * 持久日志里的终稿覆盖它；无人值守回合没有在途标记，因此另发一条新消息。
 *
 * 终稿唯一性由账本保证：`ledger.finalize` 对同一 (turn, hash) 是幂等的，
 * 重复的 `turn/end`（重投、恢复）不会产生第二条终稿。
 *
 * @param {object} deps
 * @param {(channel:string,sessionId:string)=>boolean} [deps.admitDelivery]
 * @param {(sessionId:string)=>boolean} [deps.sessionAllowed]
 * @param {(sessionId:string)=>void} [deps.sealSession]
 * @param {(context:import('./extensions.js').ResolverContext)=>import('./extensions.js').RouteResolution} [deps.resolveExtensionRoute]
 * @param {(route:import('./entry-settings.js').EntryRoute,owner?:string)=>boolean} [deps.authorize]
 * @param {import('./config.js').CoreConfig} deps.config
 * @param {Clock} deps.clock
 * @param {{ debug: (m: string) => void, info: (m: string) => void, warn: (m: string) => void, error: (m: string) => void }} deps.logger
 * @param {import('./audit.js').AuditLog} deps.audit
 * @param {import('./runtime.js').RuntimeState} deps.state
 * @param {import('./heartbeat.js').Heartbeat} deps.heartbeat
 * @param {import('./rate-limit.js').ChatPacer} deps.pacer
 * @param {(sessionId: string) => { routeKey: string, route: { channel: string, account: string, chatId: string, threadId?: string }, entry: RouteEntry, stores: import('./stores.js').ChannelStores } | undefined} deps.resolveRoute
 * @param {(channel: string) => import('./protocol.js').ChannelAdapter | undefined} deps.adapterFor
 * @param {() => Array<{ routeKey: string, route: { channel: string, account: string, chatId: string, threadId?: string }, entry: RouteEntry, stores: import('./stores.js').ChannelStores }>} deps.allRoutes
 * @param {(route:import('./entry-settings.js').EntryRoute)=>import('./entry-settings.js').EntryView} [deps.entryPolicy]
 * @param {() => (DeliveryRoute | undefined)} [deps.resolveNotify] 默认通知路由（未配置时返回 undefined）
 * @param {(sessionId: string) => { routeKey: string, route: { channel: string, account: string, chatId: string, threadId?: string }, entry: RouteEntry, stores: import('./stores.js').ChannelStores } | undefined} [deps.resolveOrigin]
 *   会话来源回溯：活跃路由之外还覆盖 routes.json 的 history（`/new` 之后的旧会话）
 * @param {(channel: string) => import('./stores.js').ChannelStores} [deps.storeFor] 按通道取状态库（定时任务路由用）
 * @param {ReturnType<import('./reactions.js').createReactions>} [deps.reactions]
 *   入站回执表情句柄注册表：认领（take）、撤权清理（clearUnauthorized）、通道清理（clearChannel）
 * @param {(event: import('./protocol.js').InboundEvent) => boolean} [deps.isAuthorized]
 *   入站授权判定（与 inbound 同一口径）：撤权时用它筛掉还没被认领的排队句柄
 */
export function createOutbound({ admitDelivery=()=>true,sessionAllowed=()=>true,sealSession=()=>{},config, resolveExtensionRoute, authorize, clock, logger, audit, state, heartbeat, pacer, resolveRoute, adapterFor, allRoutes, entryPolicy, resolveNotify = () => undefined, resolveOrigin, storeFor, reactions, isAuthorized }) {
  /**
   * 以 `(routeKey, sessionId, turn)` 为键。
   *
   * 三部分都必要：
   * - 同一路由可以同时有多个已受理的回合在投递（排队时后一条的 `turn/start` 早于前一条的 `turn/end`），
   *   只按路由一个槽位会让前一个回合的账本永远停在 open，重启时被误判成"中断"；
   * - 同一个聊天里的**不同会话**也各自从 turn 0 开始：日常会话与独立调度会话同时投到同一聊天时，
   *   只按 `(routeKey, turn)` 归位会把两条投递并成一条，终稿互相覆盖，还会把日常会话的在途标记扣掉。
   * @type {Map<string, Delivery>}
   */
  const deliveries = new Map();

  /** @type {Map<string,{reply:NativeReply,timer:NodeJS.Timeout}>} */
  const pendingReplies = new Map();
  /** @type {Map<string,string>} */
  const inputAnchors = new Map();
  /** @param {string} id @param {string} request @param {import('./protocol.js').InboundEvent} event */
  function rememberInput(id, request, event) {
    if (event.telegram?.messageId) inputAnchors.set(JSON.stringify([id, request]), event.telegram.messageId);
    if (inputAnchors.size > 1024) inputAnchors.delete(inputAnchors.keys().next().value ?? '');
  }

  /** @param {string} sessionId @param {string} requestId */
  function takeReply(sessionId, requestId) {
    const key = JSON.stringify([sessionId, requestId]);
    const entry = pendingReplies.get(key);
    if (entry !== undefined) {
      clearTimeout(entry.timer);
      pendingReplies.delete(key);
    }
    return entry?.reply;
  }

  /** @param {string} sessionId @param {string} requestId @param {NativeReply} reply */
  function trackReply(sessionId, requestId, reply) {
    const key = JSON.stringify([sessionId, requestId]);
    if (pendingReplies.get(key)?.reply === reply) return;
    const timer = setTimeout(() => {
      const expired = takeReply(sessionId, requestId);
      void expired?.cancel('这条消息仍在排队，结果将在完成后发送。').catch(() => undefined);
    }, 360000).unref();
    pendingReplies.set(key, { reply, timer });
  }

  /** @param {{agent?:{id?:string},message?:{source?:{rpcId?:string,kind?:string}},turn?:number}} payload */
  function onInputClaim({ agent, message, turn }) {
    const sessionId = agent?.id;
    const requestId = message?.source?.rpcId;
    if (message?.source?.kind !== 'user' || typeof sessionId !== 'string' ||
        typeof requestId !== 'string' || typeof turn !== 'number') return;
    // 会话已不在授权范围或路由已解绑：这一轮不会有投递去清 👀，就在这里收掉自己这枚。
    if (!sessionAllowed(sessionId)) { clearReactions([reactionHandle(sessionId, requestId)]); return; }
    const resolved = resolveRoute(sessionId);
    if (resolved === undefined) { clearReactions([reactionHandle(sessionId, requestId)]); return; }
    const anchorKey = JSON.stringify([sessionId, requestId]);
    const anchor = inputAnchors.get(anchorKey);
    inputAnchors.delete(anchorKey);
    if (anchor !== undefined) {
      const target = deliveries.get(keyOf(resolved.routeKey, sessionId, turn)) ?? beginTurn(resolved, sessionId, turn, 'user');
      if (target && target.replyTo === undefined) target.replyTo = anchor;
    }
    // 认领这条输入的回执句柄：终稿、异常结束或撤销时由投递负责 clear。
    // 同一回合可能认领多条输入（排队插话），所以是数组：不能互相覆盖，否则前面的 👀 永远没人撤。
    const reaction = reactionHandle(sessionId, requestId);
    if (reaction !== undefined) {
      const target = deliveries.get(keyOf(resolved.routeKey, sessionId, turn)) ?? beginTurn(resolved, sessionId, turn, 'user');
      if (target !== undefined && canDeliver(target)) target.reactions.push(reaction);
      else clearReactions([reaction]);
    }
    const reply = takeReply(sessionId, requestId);
    if (reply === undefined) return;
    const delivery = deliveries.get(keyOf(resolved.routeKey, sessionId, turn))
      ?? beginTurn(resolved, sessionId, turn, 'user', reply.presentation);
    if (delivery === undefined || delivery.sessionId !== sessionId || delivery.finalized || delivery.reply !== undefined) {
      void reply.cancel('此回复入口已结束。').catch(() => undefined);
      return;
    }
    delivery.reply = reply;
    if (reply.presentation !== undefined) {
      delivery.presentation = reply.presentation;
      delivery.showProgress = reply.presentation.policy.progress === 'on';
    }
    delivery.kind = 'user';
    reply.update('', '正在处理…');
  }

  /** @param {{agent?:{id?:string},message?:{source?:{rpcId?:string,kind?:string}}}} payload */
  function onInputDiscard({ agent, message }) {
    if (message?.source?.kind !== 'user' || typeof agent?.id !== 'string' ||
        typeof message.source.rpcId !== 'string') return;
    // 还没被领取就取消：按 (session, request) 直接取句柄，不依赖当前会话还能不能解析出路由。
    clearReactions([reactionHandle(agent.id, /** @type {string} */ (message.source.rpcId))]);
    void takeReply(agent.id, message.source.rpcId)?.cancel('已取消排队中的请求。').catch(() => undefined);
  }

  /** @param {string|undefined} sessionId */
  function waitForReplyInput(sessionId) {
    if (sessionId === undefined || !sessionAllowed(sessionId)) return;
    const resolved = resolveRoute(sessionId);
    if (resolved === undefined) return;
    const delivery = latestOf(resolved.routeKey, sessionId);
    if (delivery !== undefined && delivery.reply !== undefined && !delivery.finalized) {
      delivery.reply.update(delivery.presentation?.policy.replies === 'final' ? '' : delivery.text, '等待确认…');
    }
  }

  /**
   * 正在处理终稿的 (session, turn)。
   *
   * 终稿处理权必须**独占**：并发到达两个 turn/end（重放、上游重复发射、订阅与恢复同时命中）时，
   * 两边都能通过账本的 prior 检查（此刻还没有 final 记录），也都会看到同一个 delivery；
   * 若只在"消息发完之后"才置 finalized，两边都会把超长终稿的续段各发一遍（reviewer #4）。
   * 因此进入终稿流程前就先占位，第二个事件直接短路。
   * @type {Set<string>}
   */
  const finalizing = new Set();

  /**
   * @param {string} sessionId
   * @param {number} turn
   * @returns {string}
   */
  function finalKey(sessionId, turn) {
    return sessionId + '\u0000' + String(turn);
  }

  /** @param {string} routeKeyValue @param {string} sessionId @param {number} turn @returns {string} */
  function keyOf(routeKeyValue, sessionId, turn) {
    return `${routeKeyValue}\u0000${sessionId}\u0000${turn}`;
  }

  /**
   * 事件对应的投递：事件里带 turn 就精确归位，否则退回**本会话**最近一个未终稿的回合。
   * @param {string} sessionId
   * @param {string} routeKeyValue
   * @param {unknown} turn
   * @returns {Delivery | undefined}
   */
  function deliveryFor(sessionId, routeKeyValue, turn) {
    if (typeof turn === 'number') {
      const exact = deliveries.get(keyOf(routeKeyValue, sessionId, turn));
      if (exact !== undefined) return exact;
    }
    return latestOf(routeKeyValue, sessionId);
  }

  /**
   * 已经报过"无路由丢弃"的 (session, turn)：一轮有很多事件，只留一条痕迹。
   * @type {Set<string>}
   */
  const droppedTurns = new Set();

  /**
   * 已经观察到"这一回合暂时没有可投递目标"的会话（sessionId → { turn? }）。
   *
   * 只记内存、不落审计：调度来源的 `user/message` 可能晚于 `turn/start` 到达，
   * 判定原因必须等到回合真正产出内容或结束时再定，否则会把整轮误标成 `no-route`，
   * 并用去重键把随后正确的 `schedule-no-notify` 一起吞掉。
   * @type {Map<string, { turn?: number }>}
   */
  const pendingDrops = new Map();

  /**
   * 最近的用户输入来自调度器的会话（设计文档 §7.6），带这一轮的 schedule id。
   *
   * 判据只能是**这一轮的用户消息**来源：user/message 的 data.source.kind === 'schedule'。
   * 不能用 session header 的 origin（它只有 subagent/side），也不能用"会话是新建的"——
   * Web 控制台里用户自己开的会话同样没有聊天绑定，把它们推到 IM 就是骚扰。
   * 人类输入（source.kind === 'user'）会把标记清掉，因此同一个会话后来在 Web 里继续聊不会继续推送。
   * @type {Map<string, { at: number, scheduleIds: string[] }>}
   */
  const scheduledSessions = new Map();

  /** 已经报过"调度来源但 owner 已撤销"的 (session, scheduleId)：一轮只留一条痕迹。 @type {Set<string>} */
  const deniedSchedules = new Set();

  /** @param {string} sessionId @returns {boolean} */
  function isScheduled(sessionId) {
    return scheduledSessions.has(sessionId);
  }

  /**
   * 调度回合的投递目标，按优先级：
   *
   * 1. schedule-routes.json 里该任务绑定的物理聊天入口（owner 仍需在白名单内；撤销即拒绝，不回落）；
   * 2. 会话来源回溯 resolveOrigin（活跃路由 + routes.json 的 history，覆盖未建档的 this_session 任务）；
   * 3. 全局默认通知路由（无 IM 来源或 ambiguous 的任务）。
   *
   * @param {string} sessionId
   * @returns {DeliveryRoute | undefined}
   */
  function resolveDelivery(sessionId) {
    const scheduled = scheduledSessions.get(sessionId);
    const extended = resolveExtensionRoute?.({sessionId,source:scheduled ? 'schedule':'user',scheduleIds:scheduled?.scheduleIds ?? []});
    if (extended?.status === 'denied') {
      audit.record('route-resolver-denied',{sessionId,reason:extended.reason});
      return undefined;
    }
    if (extended?.status === 'resolved') {
      const target = extended.route;
      if (authorize && !authorize(target,target.owner)) { audit.record('route-resolver-denied',{sessionId,reason:'owner-denied'}); return undefined; }
      const stores = storeFor?.(target.channel);
      if (!stores) return undefined;
      const {owner,...route} = target;
      return {routeKey:routeKey(route),route,stores,owner};
    }
    if (scheduled === undefined) return permitted(resolveRoute(sessionId));
    // 没有来源回溯依赖时退回当前绑定：行为与加入 history 回溯之前一致。
    const origin = resolveOrigin === undefined ? resolveRoute(sessionId) : resolveOrigin(sessionId);
    if (origin !== undefined) {
      const owner = origin.entry?.userId;
      if (owner !== undefined && !authorizedOwner(origin.route.channel, owner)) {
        noteOwnerDenied(sessionId, scheduled.scheduleIds[0], origin.route.channel, owner);
        return undefined;
      }
      return permitted(origin);
    }
    return permitted(resolveNotify());
  }

  /** @param {DeliveryRoute|undefined} resolved */
  function permitted(resolved) {
    return resolved && (!authorize || authorize(resolved.route,resolved.owner ?? resolved.entry?.userId)) ? resolved : undefined;
  }
  /** @param {Delivery} delivery */
  function canDeliver(delivery) {
    if(delivery.sealed || !sessionAllowed(delivery.sessionId) || delivery.adapterRef && adapterFor(delivery.channel)!==delivery.adapterRef)return false;
    if (!authorize) return true;
    const current = resolveDelivery(delivery.sessionId);
    const owner = current?.owner ?? current?.entry?.userId;
    return current !== undefined && current.routeKey === delivery.routeKey &&
      (owner === undefined || delivery.owner === undefined || owner === delivery.owner) &&
      authorize(parseRouteKey(delivery.routeKey),delivery.owner);
  }
  /** @param {Delivery} delivery */
  function deliveryAdapter(delivery) {
    const adapter = delivery.adapterRef ?? adapterFor(delivery.channel);
    if (!authorize) return adapter;
    return authorizedAdapter(adapter,()=>adapterFor(delivery.channel) === adapter && canDeliver(delivery));
  }

  /** 取走这条入站消息的回执表情句柄（认领/丢弃都由调用方决定怎么清）。 @param {string} sessionId @param {string} requestId */
  function reactionHandle(sessionId, requestId) {
    return reactions?.take(sessionId, requestId);
  }

  /** 清掉落单的回执表情句柄（句柄自己幂等、自己串行化）。 @param {Array<import('./reactions.js').ReactionHandle | undefined>} handles */
  function clearReactions(handles) {
    for (const handle of handles) void handle?.clear().catch(() => undefined);
  }

  /**
   * 通道注销/封口前清理该通道所有回执表情：已认领的在途投递 + 还没被认领的排队句柄。
   *
   * 必须在 `lifecycle.stop()` 之前调用——生命周期的 stopping 阶段会拒绝该代次的 react 调用，
   * 那时候再撤就会被挡掉，用户会一直看到一枚撤不掉的 👀。
   * @param {string} channel
   */
  function clearChannelReactions(channel) {
    /** @type {Promise<unknown>[]} */
    const clearing = [];
    // 全同步摘取：把该通道投递上的句柄一次 splice 走，await 之后不再按通道名二次扫描
    // （旧代次迟到的清理不能碰到刚重注册的新代次）。
    for (const delivery of deliveries.values()) {
      if (delivery.channel !== channel) continue;
      for (const handle of delivery.reactions.splice(0)) clearing.push(handle.clear());
    }
    // 未领取的句柄 + 关闭屏障由 reactions 同步完成，这里只等它们排空。
    if (reactions !== undefined) clearing.push(reactions.closeChannel(channel));
    return Promise.allSettled(clearing);
  }

  /**
   * 入口所有者是否仍被授权。
   *
   * 与入站白名单（`inbound.js`：`owners.includes(userId)`）同一口径：**空列表拒绝所有人**。
   * 移除最后一个 owner 之后，旧任务不能再往那个聊天投递——否则"删除唯一 owner"看起来生效了
   * （新消息进不来），实际定时产出还在往那个聊天发。没有记录 owner 的历史记录按放行处理：
   * 它来自本进程的路由表，入站时已经校验过一次。
   * @param {string} channel
   * @param {string | undefined} owner
   * @returns {boolean}
   */
  function authorizedOwner(channel, owner) {
    if (typeof owner !== 'string' || owner === '') return true;
    return (config.owners[channel] ?? []).includes(owner);
  }

  /**
   * 调度来源的聊天入口已不在白名单：拒绝投递并留审计（**不**回落到别的聊天，
   * 否则提醒会漂到一个没人认领的地方）。
   * @param {string} sessionId
   * @param {string | undefined} scheduleId
   * @param {string} channel
   * @param {string | undefined} owner
   * @returns {void}
   */
  function noteOwnerDenied(sessionId, scheduleId, channel, owner) {
    const key = sessionId + ':' + (scheduleId ?? '');
    if (deniedSchedules.has(key)) return;
    if (deniedSchedules.size >= 500) deniedSchedules.clear();
    deniedSchedules.add(key);
    audit.record('schedule-owner-denied', {
      sessionId, channel, ...(scheduleId === undefined ? {} : { scheduleId }), ...(owner === undefined ? {} : { owner })
    });
    logger.warn('channel-core: 定时任务的聊天入口已不在 owner 白名单，本轮输出不投递（' +
      channel + (scheduleId === undefined ? '' : '，任务 ' + scheduleId) + '）');
  }

  /**
   * 一条消息的可见正文（调度提醒的 framing 就在文本块里）。
   * @param {any} message
   * @returns {string}
   */
  function textOf(message) {
    return (message?.content ?? [])
      .filter((/** @type {any} */ block) => block?.type === 'text' && typeof block.text === 'string')
      .map((/** @type {any} */ block) => block.text)
      .join('\n');
  }

  /**
   * 平台能不能编辑已发出的消息。企业微信/微信声明 `capabilities.edit === false`：
   * 对它们**不发流式草稿**（每条草稿都会变成一条撤不回的独立消息），只在回合结束时发终稿。
   * @param {string} channel
   * @returns {boolean}
   */
  function canEdit(channel) {
    return adapterFor(channel)?.capabilities?.edit !== false;
  }

  /**
   * 调度来源**晚于** `turn/start` 到达时，把已经开出的投递改判为无人值守。
   *
   * 真机上 `turn/start` 可以早于带 `source.kind` 的用户消息（订阅/重放顺序），那时 `kind` 已按
   * "有没有在途标记"定成 `user`；不在这里改判，`turn/end` 就会扣掉日常会话的在途名额，
   * 群里还会留下"正在输入"。
   *
   * 两条保护：
   * - 已有原生回复入口的投递（IM 用户回合）不改判——那是真正的用户回合；
   * - 解析出的投递目标变了（具名角色的路由键带 owner/角色段，调度记录里是物理入口键），
   *   把这条投递**搬到新目标**上继续用同一份账本：这一回合并没有中止，只是改投了地方。
   *   账本按 `(sessionId, turn)` 查重，绝不能在这里标 `aborted`——那会让新目标上的 `turn/end`
   *   命中"已终结"直接返回，终稿永远发不出去。
   * @param {string} sessionId
   * @returns {void}
   */
  function adoptScheduleSource(sessionId) {
    const resolved = resolveDelivery(sessionId);
    for (const delivery of [...deliveries.values()]) {
      if (delivery.sessionId !== sessionId || delivery.finalized) continue;
      if (delivery.reply !== undefined) continue;
      if (resolved !== undefined && resolved.routeKey !== delivery.routeKey) {
        adoptRoute(delivery, resolved);
        continue;
      }
      delivery.kind = 'unattended';
      stopTyping(delivery);
    }
  }

  /**
   * 把一条尚未产出任何消息的投递改挂到新的投递目标上。
   *
   * 同一份账本（同一个通道的状态库）时原地搬迁：换键、换 route/channel/chatId、保持账本条目不变；
   * 跨状态库或已经发过草稿时不搬——旧目标的草稿不能丢，**但也不终结账本**，
   * 只把这条投递从内存里摘掉（账本条目留给重启恢复时的无提示封口，不会发出任何消息）。
   * @param {Delivery} delivery
   * @param {DeliveryRoute} resolved
   * @returns {void}
   */
  function adoptRoute(delivery, resolved) {
    const sameStore = resolved.stores === delivery.stores;
    const clean = delivery.messageId === null && !delivery.sending && delivery.timer === undefined;
    if (sameStore && clean) {
      deliveries.delete(keyOf(delivery.routeKey, delivery.sessionId, delivery.turn));
      delivery.routeKey = resolved.routeKey;
      delivery.owner = resolved.owner ?? resolved.entry?.userId;
      delivery.channel = resolved.route.channel;
      delivery.chatId = resolved.route.chatId;
      if (resolved.route.threadId === undefined) delete delivery.threadId;
      else delivery.threadId = resolved.route.threadId;
      delivery.kind = 'unattended';
      const presentation = entryPolicy?.(resolved.route);
      delivery.presentation = presentation;
      delivery.showProgress = presentation === undefined
        ? (adapterFor(resolved.route.channel)?.showProgress?.() ?? true)
        : presentation.policy.progress === 'on';
      stopTyping(delivery);
      deliveries.set(keyOf(resolved.routeKey, delivery.sessionId, delivery.turn), delivery);
      return;
    }
    delivery.finalized = true;
    stopTyping(delivery);
    deliveries.delete(keyOf(delivery.routeKey, delivery.sessionId, delivery.turn));
  }

  /**
   * 这一回合是不是「用户回合」。
   *
   * 判据是**这条路由的在途标记是否属于本会话**：调度回合落在一个聊天上时，同一路由可能正有
   * 用户的日常回合在飞；用「路由是否在途」判断会把调度回合误判成用户回合，
   * 于是在它结束时消耗掉日常回合的名额。
   * @param {string} sessionId
   * @param {string} routeKeyValue
   * @returns {'user'|'unattended'}
   */
  function turnKind(sessionId, routeKeyValue) {
    // 调度来源优先：this_session 任务落在日常会话上时，该会话可能恰好有用户的在途回合，
    // 按"有没有在途标记"判会把这个调度回合记成用户回合并扣掉在途名额。
    if (isScheduled(sessionId)) return 'unattended';
    return state.routeOfSession(sessionId) === routeKeyValue ? 'user' : 'unattended';
  }

  /**
   * 这一回合此刻该记成哪种未投递原因：调度发起且没配默认通知路由时，要指出可修的动作。
   * @param {string} sessionId
   * @returns {'no-route'|'schedule-no-notify'}
   */
  function dropReason(sessionId) {
    return isScheduled(sessionId) ? 'schedule-no-notify' : 'no-route';
  }

  /**
   * 先记下"这一回合没有可投递目标"，**不**落审计、不计数。
   * @param {string} sessionId
   * @param {unknown} turn
   * @returns {void}
   */
  function notePendingDrop(sessionId, turn) {
    if (!pendingDrops.has(sessionId) && pendingDrops.size >= 500) pendingDrops.clear();
    const seen = typeof turn === 'number' ? turn : pendingDrops.get(sessionId)?.turn;
    pendingDrops.set(sessionId, seen === undefined ? {} : { turn: seen });
  }

  /** @param {string} sessionId @returns {void} */
  function clearPendingDrop(sessionId) {
    pendingDrops.delete(sessionId);
  }

  /**
   * 会话确认没有可投递目标：**不投递**，但必须留痕。
   *
   * 这类会话通常来自 `schedule` 的 `new`/`new_once` 目标：宿主侧创建、路由表里没有它。
   * 早先这里直接 `return`，于是"消息蒸发"在审计、心跳、日志里都看不到。
   * 现在分两种原因：没有绑定也没有默认通知路由（`no-route`），
   * 以及本轮是调度发起但没配置默认通知路由（`schedule-no-notify`，用户可 /notify here 修）。
   * @param {string} sessionId
   * @param {unknown} turn
   * @returns {void}
   */
  function recordDrop(sessionId, turn) {
    const reason = dropReason(sessionId);
    const key = `${sessionId}\u0000${typeof turn === 'number' ? turn : 'unknown'}`;
    if (droppedTurns.has(key)) return;
    // 无路由的会话可能是长期的定时会话，别让集合无界增长。
    if (droppedTurns.size >= 500) droppedTurns.clear();
    droppedTurns.add(key);
    state.noteDrop();
    audit.record('outbound-dropped', {
      sessionId,
      ...(typeof turn === 'number' ? { turn } : {}),
      reason
    });
    const hint = reason === 'schedule-no-notify'
      ? '本轮来自定时任务，但没有配置默认通知路由（在任意聊天发 /notify here 即可开启）'
      : '会话没有聊天绑定，也没有默认通知路由';
    logger.warn(`channel-core: 会话 ${sessionId} 第 ${typeof turn === 'number' ? turn : '?'} 回合的输出没有投递：${hint}`);
    heartbeat.update({ dropped: state.droppedCount });
  }

  /**
   * 结算这一回合的未投递记录：优先用事件自带的回合号，其次用之前观察到的。
   * 只有在已经产出内容或回合结束时才调用——那时"谁发起的这一轮"才说得清。
   * @param {string} sessionId
   * @param {unknown} turn
   * @returns {void}
   */
  function flushDrop(sessionId, turn) {
    const pending = pendingDrops.get(sessionId);
    pendingDrops.delete(sessionId);
    recordDrop(sessionId, typeof turn === 'number' ? turn : pending?.turn);
  }

  /**
   * 这条 assistant 消息里有没有真正的正文（只有工具调用的消息不算"输出"）。
   * @param {any} message
   * @returns {boolean}
   */
  function hasText(message) {
    for (const block of message?.content ?? []) {
      if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '') return true;
    }
    return false;
  }

  /**
   * 本会话在该路由上最近一个未终稿的投递：流式帧没带 `turn` 时按它归位。
   * 必须带 sessionId：同一聊天里可能同时有日常会话与调度会话，退回"全局最近"会串会话。
   * @param {string} routeKeyValue
   * @param {string} sessionId
   * @returns {Delivery | undefined}
   */
  function latestOf(routeKeyValue, sessionId) {
    /** @type {Delivery | undefined} */
    let best;
    for (const delivery of deliveries.values()) {
      if (delivery.routeKey !== routeKeyValue || delivery.sessionId !== sessionId || delivery.finalized) continue;
      if (best === undefined || delivery.turn > best.turn) best = delivery;
    }
    return best;
  }

  /**
   * @param {import('./protocol.js').ChatRef & { channel: string, account?:string }} chat
   * @param {string} text
   * @param {{ buttons?: import('./protocol.js').Button[][], throws?: boolean, owner?:string }} [options]
   * @returns {Promise<{ messageId?: string }>}
   */
  async function sendDirect(chat, text, options = {}) {
    const current = adapterFor(chat.channel);
    const rawAdapter = chat.account === undefined || chat.account === (current?.account ?? 'default') ? current : undefined;
    const route = { ...chat, account:chat.account ?? rawAdapter?.account ?? 'default' };
    const owner = options.owner ?? allRoutes().find(item=>routeKey(item.route)===routeKey(route))?.entry.userId;
    const adapter = !authorize ? rawAdapter : authorizedAdapter(rawAdapter,()=>adapterFor(chat.channel)===rawAdapter && authorize(route,owner));
    if (adapter === undefined) {
      const reason = `channel-core: 通道 ${chat.channel} 没有匹配的账号适配器，出站被丢弃`;
      logger.warn(reason);
      if (options.throws === true) throw new Error(reason);
      return {};
    }
    const chunks = splitForDelivery(text, config);
    const chatKey = chatKeyOf(chat);
    try {
      /** @type {{ messageId?: string }} */
      let last = {};
      for (const [index, chunk] of chunks.entries()) {
        const isLast = index === chunks.length - 1;
        // 按钮挂最后一条：长问题分条时，操作入口跟着结尾。
        const sendOptions = isLast && options.buttons !== undefined ? { buttons: options.buttons } : {};
        last = await pacer.run(chatKey, async () => await adapter.send(chat, chunkText(index, chunks.length, chunk), sendOptions));
      }
      return last;
    } catch (error) {
      state.recordError(error);
      logger.error(`channel-core: 发送失败（${chatKey}）：${messageOf(error)}`);
      if (options.throws === true) throw error;
      return {};
    }
  }

  /**
   * 回合开始：登记账本与本次投递的草稿状态。
   * @param {DeliveryRoute} resolved
   * @param {string} sessionId
   * @param {number} turn
   * @param {'user'|'unattended'} kind
   * @returns {Delivery | undefined}
   */
  function beginTurn(resolved, sessionId, turn, kind, /** @type {import('./entry-settings.js').EntryView|undefined} */ presentation = entryPolicy?.(resolved.route)) {
    if(!sessionAllowed(sessionId))return undefined;
    const routeKey = resolved.routeKey;
    const existing = deliveries.get(keyOf(routeKey, sessionId, turn));
    if (existing !== undefined && !existing.finalized) return existing;
    if(!admitDelivery(resolved.route.channel,sessionId))return undefined;
    /** @type {Delivery} */
    const delivery = {
      routeKey,
      adapterRef:adapterFor(resolved.route.channel),
      owner:resolved.owner ?? resolved.entry?.userId,
      sessionId,
      channel: resolved.route.channel,
      chatId: resolved.route.chatId,
      ...(resolved.route.threadId === undefined ? {} : { threadId: resolved.route.threadId }),
      reactions: [],
      ledgerId: '',
      ledgerReady: /** @type {Promise<{ id: string }>} */ (/** @type {unknown} */ (undefined)),
      stores: resolved.stores,
      turn,
      currentStep: 0,
      kind,
      messageId: null,
      draftId: randomInt(1, 2147483648),
      presentation,
      showProgress: presentation === undefined ? (adapterFor(resolved.route.channel)?.showProgress?.() ?? true) : presentation.policy.progress === 'on',
      previewDisabled: false,
      extraMessageIds: [],
      text: '',
      steps: new Map(),
      tools: new Map(),
      toolStarts: new Map(),
      lastToolOutcome: '',
      deliverables: [],
      lastEditAt: 0,
      timer: undefined,
      typingTimer: undefined,
      sending: false,
      sendingPromise: undefined,
      dirty: false,
      finalized: false,
      typingWarned: false
    };
    // 先把投递放进内存，再异步落账本：否则 turn/start 与第一个 text-delta 之间的
    // 异步间隙会把流式首个文本块丢掉。
    deliveries.set(keyOf(routeKey, sessionId, turn), delivery);
    delivery.ledgerReady = resolved.stores.ledger.open({ routeKey, sessionId, turn, kind }).then((entry) => {
      delivery.ledgerId = entry.id;
      return entry;
    });
    // 用户回合才需要“正在输入”；无人值守（定时/续行）在群里打字是噪音。
    if (kind === 'user') startTyping(delivery);
    return delivery;
  }

  /**
   * 回合进行中的“正在输入”。Telegram 的 typing 5 秒过期，所以按配置间隔续。
   *
   * **不受** showProgress（Web 的「显示思考与进度提示」/ 入口的 progress）控制：
   * 那个开关只管临时预览里的工具进度；
   * 「正在输入」是「消息已收到、正在处理」的基础反馈，关掉思考提示时反而更需要它。
   *
   * 失败只在本回合记一次 warn（限频，不影响投递主流程）。
   * @param {Delivery} delivery
   * @returns {void}
   */
  function startTyping(delivery) {
    if (config.typingIntervalMs <= 0 || delivery.typingTimer !== undefined || delivery.presentation?.policy.typing === 'off') return;
    const adapter = deliveryAdapter(delivery);
    if (typeof adapter?.typing !== 'function') return;
    const chat = { chatId: delivery.chatId, ...(delivery.replyTo ? { replyTo: delivery.replyTo } : {}), ...(delivery.threadId === undefined ? {} : { threadId: delivery.threadId }) };
    const ping = () => {
      void Promise.resolve(/** @type {any} */ (adapter).typing(chat)).catch((error) => {
        if (delivery.typingWarned) return;
        delivery.typingWarned = true;
        logger.warn(`channel-core: “正在输入”刷新失败（${delivery.channel}:${delivery.chatId}）：${messageOf(error)}`);
      });
    };
    ping();
    delivery.typingTimer = setInterval(ping, config.typingIntervalMs);
    // typing 只是体验，不应成为进程存活的最后一个句柄（也让测试能自然退出）。
    delivery.typingTimer.unref?.();
  }

  /** @param {Delivery} delivery */
  function stopTyping(delivery) {
    if (delivery.typingTimer === undefined) return;
    clearInterval(delivery.typingTimer);
    delivery.typingTimer = undefined;
  }

  /**
   * 把当前草稿写进同一条消息（首次是新建，之后是编辑）。
   *
   * 两个并发保护：
   * 1. 同一投递同时只允许一个 send/edit 在飞（否则多个 flush 都看到 messageId=null，会各发一条新消息）；
   * 2. 飞行期间来的新文本记到 dirty，飞完后再按节流补一次（保证最后一段文字不会丢）。
   * @param {Delivery} delivery
   * @returns {Promise<void>}
   */
  async function flushDraft(delivery) {
    if (delivery.finalized || !canDeliver(delivery)) return;
    if (delivery.reply !== undefined) {
      const body = delivery.presentation?.policy.replies === 'final' ? '' : delivery.text;
      const stage = progressLine(delivery) || (body ? '' : '正在处理…');
      delivery.reply.update(body, stage);
      return;
    }
    // 不能编辑的通道没有"草稿"这个概念：中间态一旦发出就撤不回来。
    if (!canEdit(delivery.channel)) return;
    if (delivery.sending) {
      delivery.dirty = true;
      return;
    }
    if (delivery.kind === 'user') startTyping(delivery);
    // 状态可以独占临时预览，但从不与正文拼接，也不降级成普通聊天消息。
    const text = delivery.text;
    const statusOnly = !text.trim();
    const stage = statusOnly ? progressLine(delivery) : '';
    const adapter = deliveryAdapter(delivery);
    if (adapter === undefined || (delivery.presentation === undefined
      ? adapter.capabilities?.streaming === false : delivery.presentation.effectiveReply !== 'stream')) return;
    if (statusOnly && delivery.messageId === null &&
        (adapter.preview === undefined || delivery.previewDisabled || (!stage && !delivery.lastEditAt))) return;
    const chat = { chatId: delivery.chatId, ...(delivery.replyTo ? { replyTo: delivery.replyTo } : {}), ...(delivery.threadId === undefined ? {} : { threadId: delivery.threadId }) };
    // 如果已发出的旁白随后被识别为工具步骤，先撤下这段草稿，等正常正文。
    const body = statusOnly ? '…' : clampDraft(text, config);
    const chatKey = chatKeyOf({ channel: delivery.channel, chatId: delivery.chatId, ...(delivery.threadId === undefined ? {} : { threadId: delivery.threadId }) });
    delivery.sending = true;
    delivery.lastEditAt = clock.now();
    // 限速队列/原生预览可能在等待期间跨步骤。仍可发送较短的有效前缀，但不再发送已撤回的旁白。
    const obsolete = () => delivery.finalized || (statusOnly ? !!delivery.text.trim() : !delivery.text.startsWith(text));
    const run = (async () => {
      try {
        if (delivery.messageId === null) {
          const sent = await pacer.run(chatKey, async () => {
            if (obsolete()) return undefined;
            if (!delivery.previewDisabled && adapter.preview !== undefined) {
              if (await adapter.preview(chat, delivery.draftId, stage || body, delivery.presentation?.effectiveReply === 'stream')) return undefined;
              delivery.previewDisabled = true;
              if (obsolete()) return undefined;
            }
            if (statusOnly) return undefined;
            return await adapter.send(chat, body, {});
          });
          if (sent?.messageId !== undefined) {
            delivery.messageId = sent.messageId;
            await draftRecord(delivery, { messageId: sent.messageId, text: delivery.text });
          }
        } else {
          await pacer.run(chatKey, async () => {
            if (obsolete()) return 'skipped';
            return await adapter.edit(chat, /** @type {string} */ (delivery.messageId), body, {});
          });
          await draftRecord(delivery, { text: delivery.text });
        }
      } catch (error) {
        state.recordError(error);
        logger.warn(`channel-core: 草稿投递失败（${chatKey}）：${messageOf(error)}`);
      }
    })();
    delivery.sendingPromise = run;
    try {
      await run;
    } finally {
      delivery.sending = false;
      delivery.sendingPromise = undefined;
      if (delivery.dirty && !delivery.finalized) {
        delivery.dirty = false;
        scheduleFlush(delivery);
      }
    }
  }

  /**
   * 按 `intervalMs`（默认 editIntervalMs）安排下一次草稿刷新（同一时刻最多一个定时器）。
   * 首帧草稿会传更短的窗口，见 onAssistantStream。
   * @param {Delivery} delivery
   * @param {number} [intervalMs]
   * @returns {void}
   */
  function scheduleFlush(delivery, intervalMs = config.editIntervalMs) {
    if (delivery.finalized || delivery.timer !== undefined) return;
    if (delivery.sending) {
      // 飞行期间来的文本先记账；飞完后 flushDraft 的 finally 会再补一次。
      delivery.dirty = true;
      return;
    }
    // 同上：lastEditAt === 0 表示还没发过草稿，等满一整个窗口，而不是用绝对时钟去减。
    const waited = delivery.lastEditAt === 0 ? 0 : clock.now() - delivery.lastEditAt;
    const delay = Math.max(1, intervalMs - waited);
    delivery.timer = setTimeout(() => {
      delivery.timer = undefined;
      void flushDraft(delivery);
    }, delay);
  }

  /**
   * @param {{ agent: { id: string, session: { id: string } }, frame: any }} payload
   * @returns {void}
   */
  function onAssistantStream({ agent, frame }) {
    const sessionId = agent?.id ?? agent?.session?.id;
    if (typeof sessionId !== 'string' || !sessionAllowed(sessionId)) return;
    const resolved = resolveDelivery(sessionId);
    if (resolved === undefined) {
      notePendingDrop(sessionId, frame?.turn);
      return;
    }
    clearPendingDrop(sessionId);
    const delivery = typeof frame?.turn === 'number' && adapterFor(resolved.route.channel)?.openReply !== undefined
      ? deliveries.get(keyOf(resolved.routeKey, sessionId, frame.turn)) : deliveryFor(sessionId, resolved.routeKey, frame?.turn);
    if (delivery === undefined || delivery.finalized) return;

    if (frame?.type === 'start') {
      // 同一 (turn, step) 的重试覆盖该步既有文本，避免失败尝试的残句混进终稿。
      if (typeof frame.step === 'number') {
        // chunk 帧不带 step：记住这一步，后续 chunk 才能归位到同一步。
        delivery.currentStep = frame.step;
        delivery.steps.set(frame.step, '');
        delivery.text = draftText(delivery);
      }
      // 重试的步骤会把工具调用再发一遍；旧 callId 的状态已经失效。
      delivery.tools.clear();
      delivery.toolStarts.clear();
      delivery.lastToolOutcome = '';
      return;
    }
    if (frame?.type !== 'chunk') return;
    const chunk = frame.chunk;
    const step = typeof frame.step === 'number' ? frame.step : delivery.currentStep;
    if ((chunk?.type === 'block-start' && chunk.blockType === 'tool-call') || chunk?.type === 'tool-call-delta' ||
        (chunk?.type === 'block-end' && chunk.block?.type === 'tool-call')) {
      if (markToolStep(delivery, step)) scheduleFlush(delivery);
      return;
    }
    if (chunk?.type === 'reasoning-delta' && delivery.showProgress && delivery.reply !== undefined && !delivery.text) {
      delivery.reply.update('', '正在分析…');
    }
    if (chunk?.type !== 'text-delta' || typeof chunk.text !== 'string' || chunk.text === '') return;
    // DSH 只在 start 帧带 step，chunk 帧没有：不记住当前步，多步回合的后续步骤会全部落回 0 号步，
    // 重试清理与步间分隔都失效（不同步的旁白粘成一坨，重试还把整段覆盖掉）。
    if (delivery.steps.get(step) === null) return;
    delivery.steps.set(step, `${delivery.steps.get(step) ?? ''}${chunk.text}`);
    delivery.text = draftText(delivery);

    const now = clock.now();
    // 首帧草稿做一次短聚合：1~2 个字就发包会立刻把整个 editIntervalMs 窗口占满，
    // 用户看到的是「半天不动的一两个字」。攒到短窗口（或足够多字）再发，首字依然很快可见。
    const firstDraft = delivery.messageId === null && delivery.lastEditAt === 0;
    const window = firstDraft ? Math.min(FIRST_DRAFT_WINDOW_MS, config.editIntervalMs) : config.editIntervalMs;
    // lastEditAt === 0 是「还没发过任何草稿」的哨兵值，不能拿去算间隔（时钟起点不一定是 0）。
    const waited = delivery.lastEditAt === 0 ? 0 : now - delivery.lastEditAt;
    if (!delivery.sending && (waited >= window || (firstDraft && delivery.text.length >= FIRST_DRAFT_MIN_CHARS))) {
      // 立即刷新前必须清掉已挂的定时器：否则 t=0 挂起的 200ms 定时器会在这次发送之后再到点，
      // 绕过 editIntervalMs 的节流窗口多发一次草稿。
      if (delivery.timer !== undefined) {
        clearTimeout(delivery.timer);
        delivery.timer = undefined;
      }
      void flushDraft(delivery);
      return;
    }
    scheduleFlush(delivery, window);
  }

  /**
   * @param {{ id: string, snapshotEvents?: (from?: number, to?: number) => any[], seq?: number }} session
   * @param {{ type: string, data?: any, seq?: number }} event
   * @returns {Promise<void>}
   */
  async function onSessionEvent(session, event) {
    const sessionId = session?.id;
    if (typeof sessionId !== 'string' || !sessionAllowed(sessionId)) return;

    // 调度标记必须**在**路由判定之前更新：这一轮到底是谁发起的，只有这条用户消息说得清。
    if (event.type === 'user/message') {
      const source = typeof event.data?.source?.kind === 'string' ? event.data.source.kind : typeof event.data?.source === 'string' ? event.data.source : undefined;
      if (source === 'schedule') {
        const scheduleIds = parseReminderScheduleIds(textOf(event.data));
        scheduledSessions.set(sessionId, { at: clock.now(), scheduleIds });
        // new 目标的会话 id 只在投递时才由宿主分配：记下来，角色人格与记忆作用域才找得到它。
        // turn/start 可能已经先到：把这一轮的投递改判为无人值守。
        adoptScheduleSource(sessionId);
      } else if (source === 'user') {
        scheduledSessions.delete(sessionId);
      }
    }

    const resolved = resolveDelivery(sessionId);
    if (resolved === undefined) {
      // 调度回合的 turn/start 常常早于带 source.kind 的用户消息：真正有输出或回合结束时才算账。
      if (event.type === 'turn/end' || (event.type === 'assistant/message' && hasText(event.data?.message))) {
        flushDrop(sessionId, event.data?.turn);
      } else {
        notePendingDrop(sessionId, event.data?.turn);
      }
      return;
    }
    clearPendingDrop(sessionId);

    if (event.type === 'turn/start') {
      const turn = typeof event.data?.turn === 'number' ? event.data.turn : 0;
      const kind = turnKind(sessionId, resolved.routeKey);
      const started = beginTurn(resolved, sessionId, turn, kind);
      started?.tools.clear();
      state.setTurn(resolved.routeKey, turn);
      heartbeat.update({ inFlight: state.inFlightCount });
      return;
    }

    // 工具状态行：assistant/message 里的 tool-call 块带名字，tool/result 按 callId 清掉。
    // 草稿里显示“正在执行 X”，让长工具调用期间不是一片空白。
    if (event.type === 'assistant/message') {
      const current = deliveryFor(sessionId, resolved.routeKey, event.data?.turn);
      if (current === undefined || current.finalized) return;
      let changed = false;
      for (const block of event.data?.message?.content ?? []) {
        if (block?.type !== 'tool-call') continue;
        const step = typeof event.data.step === 'number' ? event.data.step : current.currentStep;
        if (markToolStep(current, step)) changed = true;
        if (current.showProgress && typeof block.id === 'string' && typeof block.name === 'string') {
          current.tools.set(block.id, block.name);
          current.toolStarts.set(block.id, clock.now());
          changed = true;
        }
      }
      if (changed) scheduleFlush(current);
      return;
    }

    if (event.type === 'tool/result') {
      const current = deliveryFor(sessionId, resolved.routeKey, event.data?.turn);
      if (current === undefined || current.finalized) return;
      const callId = event.data?.message?.source?.callId;
      if (typeof callId === 'string') {
        const name = current.tools.get(callId);
        if (name === undefined) return;
        const elapsed = clock.now() - (current.toolStarts.get(callId) ?? clock.now());
        current.tools.delete(callId);
        current.toolStarts.delete(callId);
        if (current.presentation?.policy.steps === 'detailed' && safeToolName(name)) {
          const message = event.data?.message;
          const failed = message?.isError === true || event.data?.isError === true;
          current.lastToolOutcome = name + ' · ' + (failed ? '失败' : '已结束') + (elapsed >= 1000 ? ' · ' + Math.round(elapsed / 1000) + ' 秒' : '');
        }
        scheduleFlush(current);
      }
      return;
    }

    if (event.type === 'deliverables/presented') {
      const current = deliveryFor(sessionId, resolved.routeKey, event.data?.turn);
      if (current === undefined || current.finalized) return;
      for (const file of event.data?.files ?? []) {
        if (typeof file?.path !== 'string' || file.path === '') continue;
        if (current.deliverables.some((entry) => entry.path === file.path)) continue;
        current.deliverables.push({
          path: file.path,
          ...(typeof file.description === 'string' && file.description !== '' ? { description: file.description } : {})
        });
      }
      return;
    }

    if (event.type !== 'turn/end') return;
    const turn = typeof event.data?.turn === 'number'
      ? event.data.turn
      : latestOf(resolved.routeKey, sessionId)?.turn ?? 0;
    const turnKey = finalKey(sessionId, turn);

    // 这一回合的终稿已经在处理：并发/重放的第二个 turn/end 直接短路。
    if (finalizing.has(turnKey)) return;

    // 重复 turn/end（重放、恢复、上游重复发射）不能让同一回合出现第二份终稿。
    const prior = resolved.stores.ledger.findByTurn(sessionId, turn);
    if (prior !== undefined && (prior.state === 'final' || prior.state === 'aborted' || prior.segments !== undefined)) {
      const stale = deliveries.get(keyOf(resolved.routeKey, sessionId, turn));
      if (stale !== undefined) {
        stale.finalized = true;
        stopTyping(stale);
        deliveries.delete(keyOf(resolved.routeKey, sessionId, turn));
      }
      return;
    }
    // 没有看到 turn/start（例如订阅晚于回合开始）：仍要尽力给出终稿。
    // 这条路由上还有已受理未结束的提交，就说明这一轮是用户回合，别判成无人值守。
    const current = deliveries.get(keyOf(resolved.routeKey, sessionId, turn))
      ?? beginTurn(resolved, sessionId, turn, turnKind(sessionId, resolved.routeKey));
    if (current === undefined || current.finalized) return;

    // ── 独占终稿处理权（reviewer #4：并发 turn/end 的终稿竞态）──────────────────
    // 必须早于 `await current.sendingPromise`：草稿可能正卡在一次 send/edit 上，
    // 两个并发事件都会通过上面所有检查，只有"先占位"能保证只有一个赢家。
    // 置 finalized 的第二个作用：正在飞的那次草稿发送收尾时不会再调度新一轮 flush。
    current.finalized = true;
    finalizing.add(turnKey);

    const chat = { chatId: current.chatId, ...(current.replyTo ? { replyTo: current.replyTo } : {}), ...(current.threadId === undefined ? {} : { threadId: current.threadId }) };
    const adapter = deliveryAdapter(current);
    const chatKey = chatKeyOf({ channel: current.channel, ...chat });
    const nativeChannel = adapter?.openReply !== undefined;

    try {
      if (current.timer !== undefined) {
        clearTimeout(current.timer);
        current.timer = undefined;
      }
      // 等正在飞的那次草稿发送自然结束：它会带回 messageId，终稿据此决定"编辑还是新发"。
      if (current.sendingPromise !== undefined) await current.sendingPromise.catch(() => undefined);
      stopTyping(current);
      current.tools.clear();
      const reason = event.data?.reason ?? { kind: 'completed' };
      const summary = finalTextOf(session, turn, current, reason);
      const usage = usageFooter(session, turn, current.presentation?.policy.usage ?? 'off');
      const finalText = [summary, usage].filter(Boolean).join('\n\n');
      const chunks = await adapter?.splitFinal?.(finalText, Math.max(200, Math.min(config.maxMessageChars, 4096) - 16))
        ?? splitForDelivery(finalText, config);
      const hash = hashText(finalText);

      if (adapter === undefined) throw new Error(`通道 ${current.channel} 未注册`);
      // 第一条复用流式那条消息；超长终稿的其余部分作为新消息补发，保证一份终稿不丢内容。
      const first = chunks[0] ?? '';
      const options = { ...(adapter.splitFinal === undefined ? {} : { markdown: true }), ...(nativeChannel && current.kind === 'user' ? { proactive: true } : {}) };
      if (nativeChannel && current.kind === 'user') {
        const entry = await current.ledgerReady;
        await current.stores.ledger.draft(entry.id, { finalPending: true, text: finalText });
      }
      if (current.channel === 'telegram') {
        const ledger = await current.ledgerReady;
        /** @type {import("./final-delivery.js").Segment[]} */
        const segments = [
          ...chunks.map((text, index) => ({ kind: /** @type {const} */ ('text'), text: index ? `（${index + 1}/${chunks.length}）\n${text}` : text,
            status: /** @type {const} */ ('pending'),
            replyTo: current.presentation?.policy.anchor === 'off' || (index > 0 && current.presentation?.policy.anchor !== 'all') ? null : current.replyTo ?? null,
            ...(index === 0 && current.messageId ? { editId: current.messageId } : {}) })),
          ...current.deliverables.map((file) => adapter.sendDocument
            ? { kind: /** @type {const} */ ('file'), path: file.path, caption: file.description, status: /** @type {const} */ ('pending') }
            : { kind: /** @type {const} */ ('text'), text: '📎 交付物：\n- ' + win32.basename(file.path), status: /** @type {const} */ ('pending') })
        ];
        // 相册只能装同一种媒体：图片与视频各自成组，图片+视频混排（或含其它类型）仍逐件发送。
        const mediaKinds = current.deliverables.map((file) => /\.(jpe?g|png|webp)$/iu.test(file.path) ? 'photo' : /\.(mp4|mov)$/iu.test(file.path) ? 'video' : 'file');
        if (adapter.sendAlbum && current.deliverables.length > 1 && mediaKinds[0] !== 'file' && mediaKinds.every((kind) => kind === mediaKinds[0])) {
          segments.splice(chunks.length);
          for (let offset = 0; offset < current.deliverables.length; offset += 10) {
            const files = current.deliverables.slice(offset, offset + 10).map((file) => ({ path: file.path, caption: file.description }));
            segments.push(files.length === 1 ? { kind: 'file', path: files[0].path, caption: files[0].caption, status: 'pending' } : { kind: 'album', files, status: 'pending' });
          }
        }
        const save = () => current.stores.ledger.draft(ledger.id, { segments, text: finalText });
        await deliverSegments({ segments, save, send: (part) => sendSegment(adapter, chat, pacer, chatKey, part) });
        const ids = segments.flatMap((part) => part.messageIds ?? [part.messageId]).filter((id) => id !== undefined);
        await current.stores.ledger.finalize(ledger.id, { messageId: ids[0] ?? '', messageIds: ids, text: finalText, finalHash: hash });
        audit.record('outbound-final', { channel: current.channel, sessionId, turn, finalHash: hash, turnKind: current.kind, written: true });
        return;
      }
      if (current.reply !== undefined) {
        if (!canDeliver(current)) throw new Error('投递目标已撤销');
        current.messageId = (await current.reply.finish(first)).messageId;
      } else if (current.messageId === null || !canEdit(current.channel)) {
        const sent = await pacer.run(chatKey, async () => await adapter.send(chat, first, options));
        current.messageId = sent.messageId;
      } else {
        await pacer.run(chatKey, async () => await adapter.edit(chat, /** @type {string} */ (current.messageId), first, adapter.splitFinal === undefined ? {} : { markdown: true }));
      }
      for (let index = 1; index < chunks.length; index += 1) {
        const prefix = `（${index + 1}/${chunks.length}）\n`;
        const sent = await pacer.run(chatKey, async () => await adapter.send(chat, `${prefix}${chunks[index]}`, options));
        current.extraMessageIds.push(sent.messageId);
      }
      const ledgerEntry = await current.ledgerReady;
      // 交付物：present 产出的文件在终稿之后作为附件发出；通道不支持附件时只列文件名，不发送宿主路径或文件描述。
      if (current.deliverables.length > 0) {
        if (typeof adapter.sendDocument === 'function') {
          const messageIds = [current.messageId, ...current.extraMessageIds];
          /** @type {import('./final-delivery.js').Segment[]} */
          const segments = [{ kind: 'text', status: 'sent', messageIds },
            ...current.deliverables.map(file => ({
              kind: /** @type {const} */ ('file'), status: /** @type {const} */ ('pending'),
              path: file.path, caption: file.description, ownerId: current.kind === 'user' ? current.owner : undefined,
              proactive: options.proactive
            }))];
          const ledger = current.stores.ledger;
          await ledger.draft(ledgerEntry.id, { messageId: current.messageId, messageIds, segments, text: finalText, finalPending: false });
          await sendDocuments({ segments, adapter, chat, pacer, key: chatKey + ':doc', retry: false,
            save: () => ledger.draft(ledgerEntry.id, { segments }) });
          if (segments.some(part => part.status !== 'sent')) {
            await ledger.abandon(ledgerEntry.id, 'attachment-incomplete');
            audit.record('outbound-partial', { channel: current.channel, sessionId, turn, attachments: segments.slice(1).map(part => part.status) });
            const receipt = ledger.findByTurn(sessionId, turn);
            if (receipt && !receipt.tombstone) {
              const notice = describePartialAttachments(receipt);
              await pacer.run(chatKey, () => adapter.send(chat, notice, options))
                .catch(() => logger.warn('channel-core: 附件投递提示发送失败，请使用 /delivery status 核对'));
            }
            return;
          }
        } else {
          const listing = current.deliverables.map((file) => `- ${win32.basename(file.path)}`).join('\n');
          await pacer.run(chatKey, async () => await adapter.send(chat, splitForDelivery(`📎 交付物：\n${listing}`, config)[0] ?? '', {}));
        }
      }
      const written = await resolved.stores.ledger.finalize(ledgerEntry.id, {
        messageId: /** @type {string} */ (current.messageId),
        messageIds: [/** @type {string} */ (current.messageId), ...current.extraMessageIds],
        text: finalText,
        finalHash: hash
      });
      audit.record('outbound-final', {
        channel: current.channel,
        chatId: current.chatId,
        sessionId,
        turn,
        messageId: current.messageId,
        finalHash: hash,
        // 不能叫 `kind`：`AuditLog.record` 会把它拼在事件名之后，payload 里的 `kind` 会覆盖事件名，
        // 固定字段名，避免回合数据改变审计事件的类型。
        turnKind: current.kind,
        reason: reason.kind,
        written: written.written
      });
    } catch (error) {
      state.recordError(error);
      logger.error(`channel-core: 终稿投递失败（${chatKey}）：${messageOf(error)}`);
      const unknown = /** @type {{code?:string}} */ (error)?.code === 'WECOM_ACK_UNKNOWN';
      await current.ledgerReady.then(async (entry) => {
        if (current.channel === 'telegram' && resolved.stores.ledger.findByTurn(sessionId, turn)?.segments) return;
        await resolved.stores.ledger.abandon(entry.id,
        unknown ? 'final-ack-unknown' : `final-failed:${messageOf(error)}`);
      }).catch(() => undefined);
    } finally {
      stopTyping(current);
      if (current.kind === 'user' && config.sessionIdleTimeoutMs > 0) {
        await resolved.stores.routes.touch(resolved.routeKey, sessionId).catch((error) => {
          logger.warn('channel-core: 无法更新 IM 会话活动时间：' + messageOf(error));
        });
      }
      deliveries.delete(keyOf(resolved.routeKey, sessionId, turn));
      // 无论成功、失败还是抛错都要释放终稿处理权，否则这一回合以后再也进不来。
      finalizing.delete(turnKey);
      // 只有用户回合消耗一次在途标记：无人值守回合本来就没有标记，
      // 无条件清掉会把同一路由上仍在排队的用户回合一起抹掉。
      if (current.kind === 'user') state.consumeInFlight(resolved.routeKey);
      // 终稿完成、异常结束或抛错都在这里收口：撤掉入站那条消息的 👀。
      clearReactions(current.reactions);
      current.reactions.length = 0;
      // 一次调度投递只推一轮：之后同一会话若在 Web 里继续聊，不该再进 IM。
      // （人类输入本来就会清标记，这里是调度自身多步回合的兜底。）
      if (isScheduled(sessionId)) scheduledSessions.delete(sessionId);
      heartbeat.update({ inFlight: state.inFlightCount, queueDepth: pacer.totalDepth });
    }
  }

  /** @param {string} sessionId @param {string} routeKey @param {string} [actor] */
  async function retryPending(sessionId, routeKey, actor) {
    if (parseRouteKey(routeKey).channel === 'telegram') return recoverInterrupted('telegram', { sessionId, routeKey });
    const target = resolveRoute(sessionId);
    if (!actor || !target || target.routeKey !== routeKey || target.entry.userId !== actor) return 0;
    const { stores, route } = target;
    const { ledger } = stores;
    const entry = latestPartialAttachments(ledger.all(), sessionId, routeKey, actor);
    if (!entry?.segments || entry.turn === null || !entry.segments.some(part => part.status === 'pending' && part.sha256 && part.path)) return 0;
    const turn = entry.turn;
    const key = finalKey(sessionId, turn);
    const raw = adapterFor(route.channel);
    const allowed = () => {
      const binding = stores.routes.get(routeKey);
      const current = ledger.findByTurn(sessionId, turn);
      return sessionAllowed(sessionId) && binding?.sessionId === sessionId && binding.userId === actor &&
        adapterFor(route.channel) === raw && (raw?.account ?? 'default') === route.account &&
        (!authorize || authorize(route, actor)) && current?.id === entry.id && !current.tombstone && current.state === 'aborted';
    };
    const adapter = authorizedAdapter(raw, allowed);
    if (finalizing.has(key) || !adapter?.sendDocument || adapter.capabilities?.documentRetry !== true || !allowed()) return 0;
    finalizing.add(key);
    try {
      const segments = structuredClone(entry.segments);
      await sendDocuments({ segments, adapter, chat: { chatId: route.chatId, threadId: route.threadId },
        pacer, key: chatKeyOf(route) + ':doc', retry: true, save: () => ledger.draft(entry.id, { segments }) });
      if (segments.every(part => part.status === 'sent')) {
        await ledger.finalize(entry.id, { messageId: entry.messageId ?? '', messageIds: entry.messageIds,
          text: entry.text, finalHash: hashText(entry.text) });
      }
      audit.record('outbound-attachment-retry', { channel: route.channel, sessionId, turn: entry.turn, attachments: segments.slice(1).map(part => part.status) });
      return 1;
    } finally { finalizing.delete(key); }
  }

  /**
   * 启动恢复可封口遗留草稿；手动续发只能触碰当前入口、当前会话的已有终稿分段。
   * @param {string} [onlyChannel] 只处理该通道（未注册适配器的通道留到它注册时再处理）
   * @param {{sessionId:string,routeKey:string}} [retry] 仅供 /delivery retry，不能按进程重启处理。
   * @returns {Promise<number>} 处理条数
   */
  async function recoverInterrupted(onlyChannel, retry) {
    let handled = 0;
    // 默认通知路由不是"会话绑定"，不在 allRoutes() 里；它的账本同样可能停在 open，
    // 漏掉就会在下次启动后留一条永远不会封口的中断记录。
    const notify = retry ? undefined : resolveNotify();
    const candidates = [...allRoutes(), ...(notify === undefined ? [] : [notify])];
    for (const candidate of candidates) {
      if (onlyChannel !== undefined && candidate.route.channel !== onlyChannel) continue;
      if (retry && candidate.routeKey !== retry.routeKey) continue;
      for (const entry of candidate.stores.ledger.all()) {
        if (entry.routeKey !== candidate.routeKey) continue;
        // An interrupted document operation never repeats itself or the already delivered body.
        if (!retry && candidate.route.channel !== 'telegram' && !entry.tombstone &&
            (entry.state === 'open' || (entry.state === 'aborted' && entry.abandonReason === 'attachment-incomplete')) &&
            entry.segments?.[0]?.status === 'sent' && entry.segments[1]?.kind === 'file') {
          const segments = structuredClone(entry.segments);
          if (segments.every(part => part.status === 'sent')) {
            await candidate.stores.ledger.finalize(entry.id, { messageId: entry.messageId ?? '', messageIds: entry.messageIds,
              text: entry.text, finalHash: hashText(entry.text) });
          } else {
            if (segments.some(part => part.status === 'sending')) {
              for (const part of segments) if (part.status === 'sending') {
                part.status = 'unknown';
                delete part.path;
                delete part.caption;
                delete part.sha256;
              }
              await candidate.stores.ledger.draft(entry.id, { segments });
            }
            if (entry.state === 'open') await candidate.stores.ledger.abandon(entry.id, 'attachment-incomplete');
          }
          continue;
        }
        if (entry.state !== 'open') continue;
        if (retry && (entry.sessionId !== retry.sessionId || !entry.segments?.length ||
          (entry.turn !== null && finalizing.has(finalKey(entry.sessionId, entry.turn))))) continue;
        handled += 1;
        if (entry.segments && candidate.route.channel === 'telegram') {
          // 未核对的段不重发；人工确认后由 owner 显式续发剩余段，重启不代为决定。
          if (entry.segments.some(part => part.status === 'unknown' || (!retry && part.confirmedByOwner))) continue;
          const owner = candidate.stores.routes.get(entry.routeKey)?.userId;
          if (owner && !(config.owners?.telegram ?? []).includes(owner)) continue;
          const rawAdapter = adapterFor('telegram');
          const adapter = !authorize ? rawAdapter : authorizedAdapter(rawAdapter,()=>adapterFor('telegram')===rawAdapter && authorize(candidate.route,owner));
          if (!adapter) continue;
          const chat = { chatId: candidate.route.chatId, threadId: candidate.route.threadId };
          try {
            // 每次 draft 都会用快照替换 entry.segments，投递与回执汇总须持有同一个工作数组。
            const segments = entry.segments;
            await deliverSegments({ segments,
              save: () => candidate.stores.ledger.draft(entry.id, { segments }),
              send: (part) => sendSegment(adapter, chat, pacer, chatKeyOf({ channel: 'telegram', ...chat }), part) });
            const ids = segments.flatMap((part) => part.messageIds ?? [part.messageId]).filter((id) => id !== undefined);
            await candidate.stores.ledger.finalize(entry.id, { messageId: ids[0] ?? '', messageIds: ids, text: entry.text, finalHash: hashText(entry.text) });
          } catch (error) { logger.warn('Telegram 终稿恢复待处理 · ' + messageOf(error)); }
          continue;
        }
        const rawAdapter = adapterFor(candidate.route.channel);
        const adapter = !authorize ? rawAdapter : authorizedAdapter(rawAdapter,()=>adapterFor(candidate.route.channel)===rawAdapter && authorize(candidate.route,candidate.entry?.userId ?? ('owner' in candidate ? candidate.owner : undefined)));
        if (!entry.finalPending && entry.messageId !== null && adapter !== undefined) {
          const head = splitForDelivery(entry.text, config)[0] ?? '';
          const notice = entry.text.trim() === ''
            ? '⚠️ 上一回合在进程重启时中断（无输出）。'
            : `${head}\n\n⚠️ 上一回合在进程重启时中断。`;
          const chat = { chatId: candidate.route.chatId, ...(candidate.route.threadId === undefined ? {} : { threadId: candidate.route.threadId }) };
          try {
            await pacer.run(chatKeyOf({ channel: candidate.route.channel, ...chat }), async () =>
              await adapter.edit(chat, /** @type {string} */ (entry.messageId), notice, {})
            );
          } catch (error) {
            logger.warn(`channel-core: 中断提示投递失败：${messageOf(error)}`);
          }
        }
        await candidate.stores.ledger.abandon(entry.id, entry.finalPending ? 'final-ack-unknown' : 'process-restart');
        audit.record('interrupted-sealed', { channel: candidate.route.channel, sessionId: entry.sessionId, ledger: entry.id });
      }
    }
    if (!retry && handled > 0) logger.info(`channel-core: 重启恢复检查了 ${handled} 条中断投递`);
    return handled;
  }

  /** @returns {void} */
  function dispose() {
    for (const delivery of deliveries.values()) {
      if (delivery.timer !== undefined) clearTimeout(delivery.timer);
      stopTyping(delivery);
      void delivery.reply?.cancel('服务已停止，本次回复已中断。').catch(() => undefined);
    }
    deliveries.clear();
    for (const { timer, reply } of pendingReplies.values()) {
      clearTimeout(timer);
      void reply.cancel('服务已停止，本次回复已中断。').catch(() => undefined);
    }
    pendingReplies.clear();
  }

  async function revokeUnauthorized(reason = 'owner-revoked') {
    if (!authorize) return;
    for (const [key,delivery] of deliveries) {
      if (delivery.finalized || authorize(parseRouteKey(delivery.routeKey),delivery.owner)) continue;
      delivery.finalized = true;
      if (delivery.timer) clearTimeout(delivery.timer);
      stopTyping(delivery);
      deliveries.delete(key);
      clearReactions(delivery.reactions);delivery.reactions.length=0;
      if (delivery.kind === 'user') state.consumeInFlight(delivery.routeKey);
      const entry = await delivery.ledgerReady;
      await delivery.stores.ledger.abandon(entry.id,reason);
    }
    // 整条投递仍授权、但发起输入的人已被撤权（多 owner 群：7 建会话、8 提交）：逐条清掉那些回执。
    for (const delivery of deliveries.values()) {
      if (delivery.finalized) continue;
      for (let index = delivery.reactions.length - 1; index >= 0; index -= 1) {
        const handle = delivery.reactions[index];
        if (handle.authorized()) continue;
        clearReactions([handle]);
        delivery.reactions.splice(index, 1);
      }
    }
    // 还没被认领的排队输入也要清：它们不会再有任何投递替它们撤 👀。
    if (reactions !== undefined && isAuthorized !== undefined) await reactions.clearUnauthorized(isAuthorized);
    heartbeat.update({inFlight:state.inFlightCount});
  }

  /** Seal synchronously before awaiting storage; late platform completions cannot revive a turn.
   * @param {string} channel @param {number} epoch */
  async function sealChannel(channel,epoch) {
    const writes=[];
    const affected=new Set();
    for(const [key,delivery] of deliveries) {
      if(delivery.channel!==channel)continue;
      affected.add(delivery.sessionId);sealSession(delivery.sessionId);
      delivery.sealed=true;delivery.finalized=true;
      if(delivery.timer)clearTimeout(delivery.timer);stopTyping(delivery);
      // 撤销 owner / 解绑通道时也要把还在飞的 👀 收掉：句柄绑定了原 chat 与适配器代次。
      clearReactions(delivery.reactions);delivery.reactions.length = 0;
      deliveries.delete(key);state.clearInFlight(delivery.routeKey);
      writes.push((async()=>{
        const entry=await delivery.ledgerReady.catch(()=>delivery.stores.ledger.open({routeKey:delivery.routeKey,sessionId:delivery.sessionId,turn:delivery.turn,kind:delivery.kind}));
        await delivery.stores.ledger.seal(entry.id,epoch);
      })());
    }
    for(const [key,entry] of state.inFlight) {
      if(parseRouteKey(key).channel!==channel)continue;
      affected.add(entry.sessionId);sealSession(entry.sessionId);state.clearInFlight(key);
      const stores=storeFor?.(channel);if(!stores)continue;
      writes.push((async()=>{
        const saved=entry.turn===null ? undefined:stores.ledger.findByTurn(entry.sessionId,entry.turn);
        const record=saved ?? await stores.ledger.open({routeKey:key,sessionId:entry.sessionId,turn:entry.turn,kind:'user'});
        await stores.ledger.seal(record.id,epoch);
      })());
    }
    for(const {routeKey,route,entry,stores} of allRoutes()) {
      if(route.channel!==channel || affected.has(entry.sessionId))continue;
      affected.add(entry.sessionId);sealSession(entry.sessionId);
      writes.push((async()=>{const record=await stores.ledger.open({routeKey,sessionId:entry.sessionId,turn:null,kind:'user'});await stores.ledger.seal(record.id,epoch);})());
    }
    for(const [key,row] of pendingReplies)if(affected.has(JSON.parse(key)[0])){clearTimeout(row.timer);pendingReplies.delete(key);}
    await Promise.all(writes);
    heartbeat.update({inFlight:state.inFlightCount});
  }

  return {
    sealChannel,
    clearChannelReactions,
    hasPendingChannel:(/** @type {string} */ id)=>[...deliveries.values()].some(row=>row.channel===id),
    ownsSession:(/** @type {string} */ id,/** @type {string} */ session)=>[...deliveries.values()].some(row=>row.channel===id && row.sessionId===session),
    revokeUnauthorized,
    onAssistantStream,
    onSessionEvent,
    retryPending,
    rememberInput,
    onInputClaim,
    onInputDiscard,
    waitForReplyInput,
    /** 该路由上任意会话是否还有未终稿的回合。 @param {string} route */
    hasActiveTurn: (route) => {
      for (const delivery of deliveries.values()) {
        if (delivery.routeKey === route && !delivery.finalized) return true;
      }
      return false;
    },
    trackReply,
    takeReply,
    recoverInterrupted,
    sendDirect,
    dispose,
    get activeDeliveries() { return deliveries.size; },
    /** 正在处理终稿的回合数（诊断/测试用；正常情况下只有 0 或 1）。 @returns {number} */
    get activeFinalizations() { return finalizing.size; }
  };
}

/**
 * 账本写入是异步的：投递状态先更新，记录其次。
 * @param {Delivery} delivery
 * @param {{ messageId?: string | null, text?: string }} patch
 * @returns {Promise<void>}
 */
async function draftRecord(delivery, patch) {
  const entry = await delivery.ledgerReady;
  await delivery.stores.ledger.draft(entry.id, patch);
}

/**
 * @typedef {object} Delivery
 * @property {string} routeKey
 * @property {import('./protocol.js').ChannelAdapter} [adapterRef]
 * @property {boolean} [sealed]
 * @property {string} sessionId
 * @property {string} [owner]
 * @property {string} channel
 * @property {string} chatId
 * @property {string} [threadId]
 * @property {string} ledgerId
 * @property {Promise<{ id: string }>} ledgerReady
 * @property {import('./stores.js').ChannelStores} stores
 * @property {number} turn
 * @property {import('./reactions.js').ReactionHandle[]} reactions 认领到的回执表情句柄（同一回合多条输入各一枚；终稿/异常/撤销时全部 clear）
 * @property {number} currentStep 本回合最近一个 `start` 帧的步号；`chunk` 帧不带 step 时归位到它
 * @property {'user'|'unattended'} kind
 * @property {string | null} messageId
 * @property {NativeReply} [reply]
 * @property {number} draftId
 * @property {import('./entry-settings.js').EntryView|undefined} presentation
 * @property {boolean} showProgress
 * @property {boolean} previewDisabled
 * @property {string[]} extraMessageIds 终稿分条时补发的消息
 * @property {string} text 助手正文（不含工具状态行）
 * @property {Map<number, string|null>} steps null 表示该步是工具调用，正文不保留它的旁白
 * @property {Map<string, string>} tools 正在执行的工具：callId → 名称
 * @property {Map<string, number>} toolStarts
 * @property {string} lastToolOutcome
 * @property {{ path: string, description?: string }[]} deliverables
 * @property {number} lastEditAt
 * @property {NodeJS.Timeout | undefined} timer
 * @property {NodeJS.Timeout | undefined} typingTimer
 * @property {boolean} sending 是否有一个 send/edit 正在飞行
 * @property {Promise<void> | undefined} sendingPromise 在飞行的投递
 * @property {boolean} dirty 飞行期间又来了新文本
 * @property {boolean} finalized
 * @property {string} [replyTo]
 * @property {boolean} typingWarned 本回合是否已经为 typing 失败记过 warn（限频用）
 */

/**
 * 只合并公开文本；遇见工具块后立即从草稿移除该步旁白，同一步重试会重新开始。
 * @param {Delivery} delivery
 */
function draftText(delivery) {
  return [...delivery.steps.entries()]
    .sort(([left], [right]) => left - right)
    .map(([, text]) => text)
    .filter((text) => text?.trim())
    .join('\n\n');
}

/** @param {Delivery} delivery @param {number} step */
function markToolStep(delivery, step) {
  const previous = delivery.steps.get(step);
  delivery.steps.set(step, null);
  if (!previous) return false;
  delivery.text = draftText(delivery);
  return true;
}

/** @param {string} name */
function safeToolName(name) {
  return /^[a-zA-Z0-9_-]{1,60}$/u.test(name);
}

/** @param {Delivery} delivery */
function progressLine(delivery) {
  if (!delivery.showProgress) return '';
  const names = [...delivery.tools.values()].filter(safeToolName);
  if (names.length === 0) return delivery.lastToolOutcome;
  if (delivery.presentation?.policy.steps === 'compact') return '⏳ 正在执行工具…';
  return '⏳ 正在执行 ' + names.slice(0, 3).join('、') + (names.length > 3 ? ' 等…' : '…');
}

/** @param {any} session @param {number} turn @param {import('./entry-settings.js').EntryPolicy['usage']} level */
function usageFooter(session, turn, level) {
  if (level === 'off') return '';
  const usage = sessionUsage({ session }, turn);
  if (!usage.calls) return '';
  const total = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
  return level === 'compact' ? '本轮用量 · ' + total + ' tokens' :
    '本轮用量 · 输入 ' + usage.input + ' · 输出 ' + usage.output + ' · 缓存读 ' + usage.cacheRead +
    ' · 缓存写 ' + usage.cacheWrite + ' · 共 ' + total + ' tokens';
}

/**
 * 从**持久日志**取终稿：比流式草稿可靠（流可能丢帧、可能重试）。
 * @param {{ snapshotEvents?: (from?: number, to?: number) => any[] }} session
 * @param {number} turn
 * @param {Delivery} delivery
 * @param {{ kind: string, error?: { code?: string, message?: string } }} reason
 * @returns {string}
 */
export function finalTextOf(session, turn, delivery, reason) {
  /** @type {Map<number, string>} */
  const steps = new Map();
  let lastCommittedStep = -1;
  if (typeof session.snapshotEvents === 'function') {
    for (const event of session.snapshotEvents()) {
      if (event.type !== 'assistant/message') continue;
      if (event.data?.turn !== turn) continue;
      const step = typeof event.data.step === 'number' ? event.data.step : 0;
      lastCommittedStep = Math.max(lastCommittedStep, step);
      const blocks = event.data.message?.content ?? [];
      // 工具步骤的公开旁白是进度，不是回答；即使仅最后回答或回合中止也不把它兜底成终稿。
      if (blocks.some((/** @type {any} */ block) => block?.type === 'tool-call')) continue;
      const text = blocks
        .filter((/** @type {{type: string}} */ block) => block.type === 'text')
        .map((/** @type {{text?: string}} */ block) => block.text ?? '')
        .join('');
      if (text.trim() === '') continue;
      steps.set(step, steps.get(step) === undefined ? text : `${steps.get(step)}\n\n${text}`);
    }
  }
  // 后续步骤有时在提交 assistant/message 前被中断。只从尚未提交的步骤补回可见文本，
  // 不用整条草稿兜底，以免把已提交的工具步骤旁白或被重试取代的残句重新放回终稿。
  for (const [step, partial] of delivery.steps) {
    if (step > lastCommittedStep && partial?.trim()) steps.set(step, partial);
  }
  const texts = [...steps.entries()].sort(([left], [right]) => left - right).map(([, value]) => value);
  let text = delivery.presentation?.policy.replies === 'final' ? texts.at(-1) ?? '' : texts.join('\n\n');
  if (reason.kind === 'error') {
    const code = reason.error?.code ?? 'ERROR';
    const message = reason.error?.message ?? '回合失败';
    text = `${text === '' ? '' : `${text}\n\n`}⚠️ 回合失败：${code} ${message}`.trim();
  } else if (reason.kind === 'interrupted') {
    text = `${text === '' ? '' : `${text}\n\n`}⚠️ 本回合被中断`.trim();
  }
  if (text.trim() === '') text = `（回合结束，无输出；reason=${reason.kind}）`;
  return text;
}

/**
 * 把一条长文本切成平台能接受的多条消息。
 *
 * 不做“已截断”：终稿丢内容比多发两条严重。优先在空行、其次单行处断开；
 * 留出分条前缀（`（2/10）`）的余量，并避免把代理对切成两半。
 * @param {string} text
 * @param {import('./config.js').CoreConfig} config
 * @returns {string[]}
 */
function splitForDelivery(text, config) {
  const limit = Math.max(200, (config.maxMessageChars ?? 4000) - 16);
  if (text.length <= limit) return [text];
  /** @type {string[]} */
  const chunks = [];
  let rest = text;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf('\n\n', limit);
    if (cut < limit / 2) cut = rest.lastIndexOf('\n', limit);
    if (cut < limit / 2) cut = limit;
    if (isHighSurrogate(rest.charCodeAt(cut - 1))) cut -= 1;
    chunks.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest !== '') chunks.push(rest);
  return chunks.length === 0 ? [''] : chunks;
}

/**
 * 流式草稿只显示第一条的容量，其余等终稿再分条补发；
 * 这样超长回答的第一个字也能 1 秒内出现。
 * @param {string} text
 * @param {import('./config.js').CoreConfig} config
 * @returns {string}
 */
function clampDraft(text, config) {
  const limit = config.maxMessageChars ?? 4000;
  if (text.length <= limit) return text;
  const marker = '\n\n…（内容较长，结束后分条补发）';
  let cut = Math.max(1, limit - marker.length);
  if (isHighSurrogate(text.charCodeAt(cut - 1))) cut -= 1;
  return `${text.slice(0, cut)}${marker}`;
}

/**
 * @param {number} index 0 基
 * @param {number} total
 * @param {string} chunk
 * @returns {string}
 */
function chunkText(index, total, chunk) {
  return index === 0 || total <= 1 ? chunk : `（${index + 1}/${total}）\n${chunk}`;
}

/** @param {number} code @returns {boolean} */
function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff;
}

/**
 * @param {{ channel: string, account?:string, chatId: string, threadId?: string }} chat
 * @returns {string}
 */
function chatKeyOf(chat) {
  return `${chat.channel}:${chat.chatId}:${chat.threadId ?? ''}`;
}

/** @param {unknown} error @returns {string} */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}
