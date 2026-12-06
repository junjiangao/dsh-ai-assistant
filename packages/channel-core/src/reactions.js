import { messageOf } from './inbound.js';

/** @typedef {{ clear: () => Promise<unknown>, authorized: () => boolean }} ReactionHandle */
/** @typedef {{ handle: ReactionHandle, event: import('./protocol.js').InboundEvent, channel: string }} Pending */

/**
 * 入站消息的一次性回执表情（👀）。
 *
 * 句柄只做两件事：打开时贴一次，`clear()` 时撤一次。两者挂在**同一条 promise 链**上，
 * 所以"贴 → 撤"永远按顺序到达平台，不会出现 null → 👀 的倒序竞态；`clear()` 幂等并返回
 * 串行清理的 Promise（停服时可以等它排空），也完全不参与正文投递队列。
 *
 * 三个额外的安全边界：
 * - 真正发请求前再验一次授权与"该通道是否已在关闭中"：撤权/关停后才轮到执行的那一条，
 *   既不会补贴 👀，也不会多发一个 null；
 * - 句柄在打开时就把 chat/messageId 与**发起这枚 👀 的适配器代次**绑定下来，所以之后
 *   路由解绑或 owner 被撤销，仍然能把这枚已经发出去的表情撤掉；
 * - 每个通道维护一份活跃句柄集合，覆盖"已认领 + 排队 + 尚在入站准备中"的全部句柄，
 *   通道关闭时统一清空。
 * @param {{ adapterFor: (channel: string) => import('./protocol.js').ChannelAdapter | undefined,
 *   isAuthorized?: (event: import('./protocol.js').InboundEvent) => boolean,
 *   warn: (message: string) => void }} deps
 */
export function createReactions({ adapterFor, isAuthorized, warn }) {
  /** @type {Map<string, Pending>} */
  const pending = new Map();
  /** 按通道的活跃句柄（还未清除完）。 @type {Map<string, Set<ReactionHandle>>} */
  const live = new Map();
  /** 已停止受理的通道：新句柄直接不建，尚未发出的 👀 不再发。 @type {Set<string>} */
  const closing = new Set();
  /** 已经因为贴表情失败告警过的路由（每路由一次，最多 200 条）。 @type {Set<string>} */
  const warned = new Set();
  /** @param {string} sessionId @param {string} requestId */
  const keyOf = (sessionId, requestId) => JSON.stringify([sessionId, requestId]);

  /** @param {string} channel */
  function liveSet(channel) {
    let bucket = live.get(channel);
    if (bucket === undefined) { bucket = new Set(); live.set(channel, bucket); }
    return bucket;
  }

  /**
   * 批量清理未领取句柄：命中条件的移出注册表并 clear。
   * @param {(entry: Pending) => boolean} match
   */
  async function dropWhere(match) {
    /** @type {Promise<unknown>[]} */
    const clearing = [];
    for (const [key, entry] of pending) {
      if (!match(entry)) continue;
      pending.delete(key);
      clearing.push(entry.handle.clear());
    }
    await Promise.allSettled(clearing);
  }

  return {
    /**
     * 为一条入站消息打开回执句柄；适配器不支持、消息没有平台 id 或通道已在关闭中时返回 undefined。
     * @param {import('./protocol.js').InboundEvent} event
     * @returns {ReactionHandle | undefined}
     */
    open(event) {
      const channel = event.channel;
      if (closing.has(channel)) return undefined;
      const messageId = event.telegram?.messageId;
      const adapter = adapterFor(channel);
      if (messageId === undefined || typeof adapter?.react !== 'function') return undefined;
      const chat = { chatId: event.chatId, ...(event.threadId === undefined ? {} : { threadId: event.threadId }) };
      // 绑定打开时的适配器方法：撤销 owner / 解绑路由之后仍能清理这枚 👀。
      const react = adapter.react.bind(adapter);
      const hint = `${channel}:${event.chatId}`;
      /** @type {Promise<unknown>} */
      let chain = Promise.resolve();
      let cleared = false;
      let added = false;
      let forgotten = false;
      /** @param {string | null} emoji */
      const mark = async (emoji) => {
        try { await react(chat, messageId, emoji); }
        catch (error) {
          // 撤不掉就算了（平台会自己过期），不打扰日志；贴失败才告警，且每路由一次。
          if (emoji === null) return;
          if (warned.size >= 200) warned.clear();
          if (warned.has(hint)) return;
          warned.add(hint);
          warn(`channel-core: 入站回执表情失败（${hint}）：${messageOf(error)}`);
        }
      };
      /** @type {ReactionHandle} */
      const handle = {
        clear() {
          if (!cleared) {
            cleared = true;
            chain = chain.then(async () => {
              // 贴都没发过就别发多余的 null。
              if (!added) return;
              added = false;
              await mark(null);
            });
          }
          return chain.finally(() => { if (!forgotten) { forgotten = true; live.get(channel)?.delete(handle); } });
        },
        authorized: () => isAuthorized === undefined || isAuthorized(event)
      };
      chain = chain.then(async () => {
        // 撤权/关停后才轮到执行的这一条：不补贴。
        if (cleared || closing.has(channel) || (isAuthorized !== undefined && !isAuthorized(event))) return;
        added = true;
        await mark('👀');
      });
      const bucket = liveSet(channel);
      bucket.add(handle);
      // 与 inputAnchors 同样有界：异常的"受理了但一直没人清"不会无限堆积。
      if (bucket.size > 1024) bucket.delete(bucket.values().next().value ?? handle);
      return handle;
    },
    /**
     * 登记句柄：按 (session, request) 可被出站认领；同时保留 event 与 channel 供批量清理。
     * @param {string} sessionId @param {string} requestId @param {ReactionHandle} handle
     * @param {import('./protocol.js').InboundEvent} event
     */
    track(sessionId, requestId, handle, event) {
      pending.set(keyOf(sessionId, requestId), { handle, event, channel: event.channel });
      // 与 inputAnchors 同样有界：异常的"受理了但既没被领取也没被丢弃"不会无限堆积。
      if (pending.size > 512) pending.delete(pending.keys().next().value ?? '');
    },
    /** @param {string} sessionId @param {string} requestId @returns {ReactionHandle | undefined} */
    take(sessionId, requestId) {
      const key = keyOf(sessionId, requestId);
      const entry = pending.get(key);
      pending.delete(key);
      return entry?.handle;
    },
    /** 撤权清理：还没被认领的句柄按入口授权重新判定。 @param {(event: import('./protocol.js').InboundEvent) => boolean} allowed */
    clearUnauthorized(allowed) {
      return dropWhere((entry) => !allowed(entry.event));
    },
    /** 通道注销时清理该通道所有未认领句柄。 @param {string} channel */
    clearChannel(channel) {
      return dropWhere((entry) => entry.channel === channel);
    },
    /**
     * 停服前关掉该通道的回执：**同步**加上关闭标记、**同步**把该通道的旧句柄从活跃集合与
     * 认领表里摘走（摘一次就清空，await 之后不再按通道名扫描任何表，否则旧代次迟到的清理
     * 会误伤刚重注册的新代次），最后只等这批旧句柄自己排空。
     * @param {string} channel
     */
    closeChannel(channel) {
      closing.add(channel);
      /** @type {Promise<unknown>[]} */
      const clearing = [];
      const bucket = live.get(channel);
      if (bucket !== undefined) {
        live.delete(channel);
        for (const handle of bucket) clearing.push(handle.clear());
        bucket.clear();
      }
      for (const [key, entry] of pending) {
        if (entry.channel !== channel) continue;
        pending.delete(key);
        clearing.push(entry.handle.clear());
      }
      return Promise.allSettled(clearing);
    },
    /**
     * 通道重新注册（同进程 HMR / 重装）后恢复受理：只是解掉关闭标记，句柄注册表本来就是空的。
     * @param {string} channel
     */
    reopenChannel(channel) {
      closing.delete(channel);
      live.delete(channel);
    },
    /** 仅供诊断/测试观察。 @returns {number} */
    size: () => pending.size
  };
}
