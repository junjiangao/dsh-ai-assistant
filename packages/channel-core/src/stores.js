import { assertOperationActive } from '@junjiangao/assistant-runtime/operation-scope';
import { join } from 'node:path';
import { JsonStore } from './json-store.js';
import { hashText, systemClock } from './util.js';

/** @typedef {import('./util.js').Clock} Clock */
/** @typedef {import('./json-store.js').LoggerLike} LoggerLike */

/** 同一聊天切换会话后回合号会复用；核对码必须绑定具体终稿。
 * @param {LedgerEntry} entry */
export function deliveryCode(entry) {
  return hashText(JSON.stringify([entry.routeKey, entry.sessionId, entry.id])).slice(0, 10);
}

/**
 * Old offset.json had no account attribution. Only the default slot may use it;
 * changing a named bot must not skip new messages using the last bot's offset.
 * @param {unknown} data @param {string} [account]
 */
export function channelOffset(data, account = 'default') {
  const cursor = /** @type {{offset?:unknown, accounts?:Record<string,unknown>} | null} */ (data);
  const value = account === 'default' ? cursor?.offset : cursor?.accounts?.['@' + account];
  return typeof value === 'number' || typeof value === 'string' ? value : null;
}

/**
 * 通道级持久状态。文件布局对应设计文档 §10：
 * `$DSH_HOME/channels/<channel>/{offset,receipts,routes,ledger,approvals}.json`。
 */
export class ChannelStores {
  /** @type {string} */
  channel;
  /** @type {JsonStore} */
  #cursorStore;
  /** @type {JsonStore} */
  #receiptStore;
  /** @type {JsonStore} */
  #routeStore;
  /** @type {JsonStore} */
  #ledgerStore;
  /** @type {JsonStore} */
  #approvalStore;
  /** @type {Clock} */
  #clock;
  /** @type {number} */
  #receiptLimit;
  /** @type {number} */
  #ledgerLimit;
  /** @type {number} */
  #approvalLimit;
  /** @type {number} */
  #recovered;

  /**
   * @param {{ dir: string, channel: string, clock?: Clock, logger?: LoggerLike, receiptLimit?: number, ledgerLimit?: number, approvalLimit?: number }} options
   */
  constructor({ dir, channel, clock = systemClock, logger, receiptLimit = 5000, ledgerLimit = 200, approvalLimit = 100 }) {
    this.channel = channel;
    this.#clock = clock;
    this.#receiptLimit = receiptLimit;
    this.#ledgerLimit = ledgerLimit;
    this.#approvalLimit = approvalLimit;
    const paths = {
      cursor: join(dir, 'offset.json'),
      receipts: join(dir, 'receipts.json'),
      routes: join(dir, 'routes.json'),
      ledger: join(dir, 'ledger.json'),
      approvals: join(dir, 'approvals.json')
    };
    this.#cursorStore = new JsonStore({ path: paths.cursor, guard:assertOperationActive, initial: () => ({ version: 1, offset: null }), logger });
    this.#receiptStore = new JsonStore({ path: paths.receipts, guard:assertOperationActive, initial: () => ({ version: 1, entries: [] }), logger });
    this.#routeStore = new JsonStore({ path: paths.routes, guard:assertOperationActive, initial: () => ({ version: 1, routes: {} }), logger });
    this.#ledgerStore = new JsonStore({ path: paths.ledger, guard:assertOperationActive, initial: () => ({ version: 1, entries: [] }), logger });
    this.#approvalStore = new JsonStore({ path: paths.approvals, guard:assertOperationActive, initial: () => ({ version: 1, pending: {} }), logger });
    let recovered = 0;
    for (const store of [this.#cursorStore, this.#receiptStore, this.#routeStore, this.#ledgerStore, this.#approvalStore]) {
      if (store.load().recovered) recovered += 1;
    }
    this.#recovered = recovered;
  }

  /** @returns {number} 加载时被隔离的损坏文件数 */
  get recoveredFiles() {
    return this.#recovered;
  }

  /** 游标：只允许单调前进，崩溃后重投由收据去重兜住。 */
  get cursor() {
    const self = this;
    return {
      /** @param {string} [account] */
      get(account) {
        return channelOffset(self.#cursorStore.data, account);
      },
      /**
       * @param {number | string} next
       * @param {string} [account]
       * @returns {Promise<{ advanced: boolean, offset: number | string }>}
       */
      async advance(next, account = 'default') {
        return await self.#cursorStore.update((data) => {
          const current = channelOffset(data, account);
          if (typeof current === 'number' && typeof next === 'number') {
            if (next <= current) return { advanced: false, offset: current };
          } else if (current === next) {
            return { advanced: false, offset: current };
          }
          if (account === 'default') data.offset = next;
          else (data.accounts ??= {})['@' + account] = next;
          return { advanced: true, offset: next };
        });
      }
    };
  }

  /** 收据：已处理事件标识的有界集合（FIFO 淘汰）。 */
  get receipts() {
    const self = this;
    return {
      /** @param {string} key @returns {boolean} */
      has(key) {
        const data = /** @type {{entries: [string, number][]}} */ (self.#receiptStore.data);
        return data.entries.some(([existing]) => existing === key);
      },
      /**
       * 首次落盘时的内容摘要；旧记录（没有第三项）返回 undefined，比对时跳过。
       * @param {string} key
       * @returns {string | undefined}
       */
      digest(key) {
        const data = /** @type {{entries: unknown[][]}} */ (self.#receiptStore.data);
        const entry = data.entries.find(([existing]) => existing === key);
        return typeof entry?.[2] === 'string' ? entry[2] : undefined;
      },
      /**
       * 记录一条收据；已存在时返回 false。
       *
       * 第三项是内容摘要：平台重投时用来识别"同一条 id、内容却变了"。
       * 旧文件里只有 `[key, ts]`，读出来时 digest 缺失就跳过比对——格式保持向后兼容。
       * @param {string} key
       * @param {string} [digest]
       * @returns {Promise<boolean>}
       */
      async add(key, digest) {
        return await self.#receiptStore.update((data) => {
          const entries = /** @type {[string, number, string?][]} */ (data.entries);
          if (entries.some(([existing]) => existing === key)) return false;
          entries.push(digest === undefined ? [key, self.#clock.now()] : [key, self.#clock.now(), digest]);
          const overflow = entries.length - self.#receiptLimit;
          if (overflow > 0) entries.splice(0, overflow);
          return true;
        });
      },
      /** @returns {number} */
      get size() {
        return /** @type {{entries: unknown[]}} */ (self.#receiptStore.data).entries.length;
      }
    };
  }

  /** 路由：(通道,账号,chat,thread) ↔ 会话。 */
  get routes() {
    const self = this;
    /** @param {string} key */
    const entryOf = (key) => {
      const routes = /** @type {Record<string, RouteEntry>} */ (/** @type {any} */ (self.#routeStore.data).routes);
      return routes[key];
    };
    return {
      /** @param {string} key @returns {RouteEntry | undefined} */
      get: entryOf,
      /** @param {string} key @returns {string[]} */
      knownSessions(key) {
        const prior = /** @type {any} */ (self.#routeStore.data).history?.[key] ?? [];
        const active = entryOf(key)?.sessionId;
        return active === undefined ? prior : [...new Set([active, ...prior])];
      },
      /** @param {string} sessionId @returns {string | undefined} */
      ownerKeyOf(sessionId) {
        const data = /** @type {{routes: Record<string, RouteEntry>, history?: Record<string, string[]>}} */ (self.#routeStore.data);
        return Object.keys(data.routes).find((key) => data.routes[key]?.sessionId === sessionId || data.history?.[key]?.includes(sessionId));
      },
      /** @param {string} sessionId @returns {{key: string, entry: RouteEntry} | undefined} */
      bySession(sessionId) {
        const routes = /** @type {Record<string, RouteEntry>} */ (/** @type {any} */ (self.#routeStore.data).routes);
        for (const [key, entry] of Object.entries(routes)) if (entry.sessionId === sessionId) return { key, entry };
        return undefined;
      },
      /**
       * @param {string} key
       * @param {{ sessionId: string, agentPreset?: string, userId?: string, cwd?: string, topic?: string, chatType?: string }} binding
       * @param {(previous: RouteEntry | undefined) => boolean} [ifCurrent] 在落盘前同步复核换绑条件
       * @returns {Promise<RouteEntry | undefined>}
       */
      async bind(key, binding, ifCurrent) {
        return await self.#routeStore.update((data) => {
          const now = self.#clock.now();
          const previous = data.routes[key];
          if (ifCurrent && !ifCurrent(previous)) return undefined;
          const entry = {
            sessionId: binding.sessionId,
            ...(binding.chatType === undefined ? {} : { chatType: binding.chatType }),
            ...(binding.agentPreset === undefined ? {} : { agentPreset: binding.agentPreset }),
            ...(binding.userId === undefined ? {} : { userId: binding.userId }),
            ...(binding.cwd === undefined ? {} : { cwd: binding.cwd }),
            ...(binding.topic === undefined ? {} : { topic: binding.topic }),
            createdAt: previous?.createdAt ?? now,
            updatedAt: now
          };
          data.routes[key] = entry;
          if (previous?.sessionId !== undefined && previous.sessionId !== entry.sessionId && previous.userId === entry.userId) {
            const history = (data.history ??= {});
            history[key] = [...new Set([previous.sessionId, ...(history[key] ?? [])])].slice(0, 50);
          }
          return entry;
        });
      },
      /** 延续活动时间，只可更新仍指向该会话的路由；晚到回合不能刷新替换后的会话。
       * @param {string} key @param {string} sessionId
       */
      async touch(key, sessionId) {
        await self.#routeStore.update((data) => {
          const entry = data.routes[key];
          if (entry?.sessionId !== sessionId) return;
          entry.lastActiveAt = Math.max(entry.updatedAt, entry.lastActiveAt ?? 0, self.#clock.now());
        });
      },
      /** Move an idle, owned session between private-chat topics in one atomic state write.
       * @param {{from:string,to:string,sessionId:string,userId:string,allowed:()=>boolean}} input */
      async transfer(input) {
        return await self.#routeStore.update((data) => {
          const source = data.routes[input.from];
          const target = data.routes[input.to];
          if (!input.allowed() || source?.userId !== input.userId || (target && target.userId !== input.userId) ||
              (source.sessionId !== input.sessionId && !(data.history?.[input.from] ?? []).includes(input.sessionId))) return false;
          const history = (data.history ??= {});
          for (const key of Object.keys(history)) history[key] = history[key].filter((/** @type {string} */ id) => id !== input.sessionId);
          if (source.sessionId === input.sessionId) delete data.routes[input.from];
          if (target && target.sessionId !== input.sessionId) history[input.to] = [...new Set([target.sessionId, ...(history[input.to] ?? [])])].slice(0, 50);
          const { lastActiveAt: _lastActiveAt, ...binding } = source;
          data.routes[input.to] = { ...binding, sessionId: input.sessionId, updatedAt: self.#clock.now() };
          return true;
        });
      },
      /** @returns {string[]} */
      keys() {
        return Object.keys(/** @type {Record<string, unknown>} */ (/** @type {any} */ (self.#routeStore.data).routes));
      }
    };
  }

  /** 投递账本：一条回复只有一份终稿，重启后可恢复。 */
  get ledger() {
    const self = this;
    return {
      /**
       * 登记一次投递（回合开始时调用）。
       * @param {{ routeKey: string, sessionId: string, turn: number | null, kind: 'user'|'unattended'|'task' }} input
       * @returns {Promise<LedgerEntry>}
       */
      async open(input) {
        return await self.#ledgerStore.update((data) => {
          const now = self.#clock.now();
          /** @type {LedgerEntry} */
          const entry = {
            id: `${input.sessionId}:${input.turn ?? 'new'}:${now.toString(36)}`,
            routeKey: input.routeKey,
            sessionId: input.sessionId,
            turn: input.turn,
            kind: input.kind,
            state: 'open',
            messageId: null,
            finalHash: null,
            text: '',
            startedAt: now,
            updatedAt: now
          };
          data.entries.push(entry);
          return entry;
        });
      },
      /**
       * @param {string} id
       * @param {{ messageId?: string | null, messageIds?: string[], text?: string, segments?:import('./final-delivery.js').Segment[], finalPending?: boolean }} patch
       * @returns {Promise<void>}
       */
      async draft(id, patch) {
        await self.#ledgerStore.update((data) => {
          const entry = findEntry(data.entries, id);
          if (entry === undefined || entry.tombstone) return;
          if (patch.messageId !== undefined) entry.messageId = patch.messageId;
          if (patch.messageIds !== undefined) entry.messageIds = patch.messageIds;
          if (patch.text !== undefined) entry.text = patch.text;
          if (patch.segments !== undefined) entry.segments = structuredClone(patch.segments);
          if (patch.finalPending !== undefined) entry.finalPending = patch.finalPending;
          entry.updatedAt = self.#clock.now();
        });
      },
      /** 只结算当前绑定 owner 核对过的 Telegram 终稿，不生成平台回执。
       * @param {{routeKey:string,sessionId:string,userId:string,code:string,part:number,action:'received'|'discard'}} input */
      async resolveUnknown(input) {
        return await self.#ledgerStore.update((data) => {
          const binding = self.routes.get(input.routeKey);
          if (self.channel !== 'telegram' || !binding?.userId || binding.userId !== input.userId ||
              binding.sessionId !== input.sessionId) return;
          const matches = self.ledger.openFor(input.routeKey).filter(entry =>
            entry.sessionId === input.sessionId && deliveryCode(entry) === input.code);
          if (matches.length !== 1) return;
          const entry = matches[0];
          const segments = entry.segments;
          const part = segments?.[input.part - 1];
          if (!segments || part?.status !== 'unknown' || entry.tombstone) return;
          entry.updatedAt = self.#clock.now();
          if (input.action === 'discard') {
            entry.state = 'aborted';
            entry.abandonReason = 'owner-discarded';
          } else {
            // 沿用 sent 让旧版也能跳过人工确认的段；没有真实消息 ID 时保持为空。
            part.status = 'sent';
            part.confirmedByOwner = true;
            delete part.error;
            if (!segments.every(item => item.status === 'sent')) return 'pending';
            entry.state = 'final';
            entry.finalHash = hashText(entry.text);
            entry.messageIds = segments.flatMap(item => item.messageIds ?? (item.messageId ? [item.messageId] : []));
            entry.messageId = entry.messageIds[0] ?? null;
            delete entry.finalPending;
          }
          trimClosedHistory(data, self.#ledgerLimit, entry);
          return entry.state;
        });
      },
      /**
       * 写终稿；已 final 且哈希相同则幂等返回 false。
       * @param {string} id
       * @param {{ messageId: string, messageIds?: string[], text: string, finalHash: string }} final
       * @returns {Promise<{ written: boolean, entry?: LedgerEntry }>}
       */
      async finalize(id, final) {
        return await self.#ledgerStore.update((data) => {
          const entry = findEntry(data.entries, id);
          if (entry === undefined || entry.tombstone) return { written: false };
          if (entry.state === 'final' && entry.finalHash === final.finalHash) return { written: false, entry };
          entry.state = 'final';
          delete entry.finalPending;
          delete entry.abandonReason;
          entry.messageId = final.messageId;
          if (final.messageIds !== undefined) entry.messageIds = final.messageIds;
          entry.text = final.text;
          entry.finalHash = final.finalHash;
          entry.updatedAt = self.#clock.now();
          trimClosedHistory(data, self.#ledgerLimit, entry);
          return { written: true, entry };
        });
      },
      /**
       * @param {string} id
       * @param {string} reason
       * @returns {Promise<void>}
       */
      async abandon(id, reason) {
        await self.#ledgerStore.update((data) => {
          const entry = findEntry(data.entries, id);
          if (entry === undefined) return;
          if (entry.state === 'final' || entry.tombstone) return;
          entry.state = 'aborted';
          entry.abandonReason = reason;
          entry.updatedAt = self.#clock.now();
          trimClosedHistory(data, self.#ledgerLimit, entry);
        });
      },
      /** @param {string} id @param {number} epoch */
      async seal(id,epoch) {
        await self.#ledgerStore.update(data=>{
          const entry=findEntry(data.entries,id);if(!entry || entry.state==='final')return;
          entry.state='aborted';entry.tombstone={epoch,at:self.#clock.now()};entry.abandonReason='adapter-drain-timeout:result-unknown';
          // Recovery callers may still hold the old segment array while awaiting a platform ACK.
          if(entry.segments)entry.segments=structuredClone(entry.segments);
          for(const part of entry.segments ?? [])if(part.status==='sending'){part.status='unknown';part.error='通道停止时平台回执未确认';}
          entry.updatedAt=self.#clock.now();
          trimClosedHistory(data, self.#ledgerLimit, entry);
        });
      },
      /**
       * 同一会话同一回合的既有投递记录（用于识别重复 turn/end 与重启恢复）。
       * @param {string} sessionId
       * @param {number} turn
       * @returns {LedgerEntry | undefined}
       */
      findByTurn(sessionId, turn) {
        const data = /** @type {{entries: LedgerEntry[]}} */ (/** @type {any} */ (self.#ledgerStore.data));
        return data.entries.findLast((entry) => entry.sessionId === sessionId && entry.turn === turn);
      },
      /** @param {string} routeKey @returns {LedgerEntry[]} */
      openFor(routeKey) {
        const data = /** @type {{entries: LedgerEntry[]}} */ (/** @type {any} */ (self.#ledgerStore.data));
        return data.entries.filter((entry) => entry.routeKey === routeKey && entry.kind !== 'task' && entry.state === 'open');
      },
      /** @returns {LedgerEntry[]} */
      all() {
        return [.../** @type {{entries: LedgerEntry[]}} */ (/** @type {any} */ (self.#ledgerStore.data)).entries];
      }
    };
  }

  /** 提问应答：待答提问、迟到补答所需的 callId 与消息位置。 */
  get approvals() {
    const self = this;
    return {
      /**
       * @param {string} id
       * @returns {PendingQuestion | undefined}
       */
      get(id) {
        return /** @type {Record<string, PendingQuestion>} */ (/** @type {any} */ (self.#approvalStore.data).pending)[id];
      },
      /**
       * @param {PendingQuestion} record
       * @returns {Promise<void>}
       */
      async put(record) {
        await self.#approvalStore.update((data) => {
          /** @type {any} */ (data).pending[record.id] = record;
          const keys = Object.keys(/** @type {any} */ (data).pending);
          const overflow = keys.length - self.#approvalLimit;
          if (overflow > 0) {
            for (const key of keys.slice(0, overflow)) delete /** @type {any} */ (data).pending[key];
          }
        });
      },
      /**
       * @param {string} id
       * @param {{ state: string, answers?: unknown, updatedAt?: number }} patch
       * @returns {Promise<void>}
       */
      async settle(id, patch) {
        await self.#approvalStore.update((data) => {
          const record = /** @type {any} */ (data).pending[id];
          if (record === undefined) return;
          Object.assign(record, patch);
        });
      },
      /** @param {string} sessionId @returns {PendingQuestion[]} */
      openForSession(sessionId) {
        const pending = /** @type {Record<string, PendingQuestion>} */ (/** @type {any} */ (self.#approvalStore.data).pending);
        return Object.values(pending).filter((record) => record.sessionId === sessionId && record.state === 'open');
      },
      /** @returns {PendingQuestion[]} */
      all() {
        const pending = /** @type {Record<string, PendingQuestion>} */ (/** @type {any} */ (self.#approvalStore.data).pending);
        return Object.values(pending);
      },
      /** @param {string} routeKey @returns {PendingQuestion[]} */
      openForRoute(routeKey) {
        const pending = /** @type {Record<string, PendingQuestion>} */ (/** @type {any} */ (self.#approvalStore.data).pending);
        return Object.values(pending).filter((record) => record.routeKey === routeKey && record.state === 'open');
      },
      /**
       * 仍在等待回答的记录，含已超时但仍可补答的那些。
       * @param {string} routeKey
       * @returns {PendingQuestion[]}
       */
      pendingForRoute(routeKey) {
        const pending = /** @type {Record<string, PendingQuestion>} */ (/** @type {any} */ (self.#approvalStore.data).pending);
        return Object.values(pending)
          .filter((record) => record.routeKey === routeKey && (record.state === 'open' || record.state === 'expired'))
          .sort((left, right) => left.createdAt - right.createdAt);
      },
      /** @param {string} routeKey @returns {PendingQuestion[]} */
      expiredForRoute(routeKey) {
        const pending = /** @type {Record<string, PendingQuestion>} */ (/** @type {any} */ (self.#approvalStore.data).pending);
        return Object.values(pending).filter((record) => record.routeKey === routeKey && record.state === 'expired');
      }
    };
  }

  /** 等待所有写入落盘。 @returns {Promise<void>} */
  async settled() {
    await Promise.all([
      this.#cursorStore.settled(),
      this.#receiptStore.settled(),
      this.#routeStore.settled(),
      this.#ledgerStore.settled(),
      this.#approvalStore.settled()
    ]);
  }
}

/**
 * @param {unknown} entries
 * @param {string} id
 * @returns {LedgerEntry | undefined}
 */
function findEntry(entries, id) {
  return /** @type {LedgerEntry[]} */ (entries).find((entry) => entry.id === id);
}

/**
 * 限额只算已结算历史；保留原数组的开单顺序供 findByTurn 查询。
 * @param {{entries: LedgerEntry[]}} data
 * @param {number} limit
 * @param {LedgerEntry} latest 本次结算的记录，同一毫秒内优先保留
 */
function trimClosedHistory(data, limit, latest) {
  if (data.entries.length <= limit) return;
  const closed = data.entries.filter((entry) => entry.state === 'final' || entry.state === 'aborted');
  if (closed.length <= limit) return;
  closed.sort((a, b) => a.updatedAt - b.updatedAt || Number(a === latest) - Number(b === latest));
  const expired = new Set(closed.slice(0, closed.length - limit));
  data.entries = data.entries.filter((entry) => !expired.has(entry));
}

/**
 * @typedef {object} RouteEntry
 * @property {string} sessionId
 * @property {string} [agentPreset]
 * @property {string} [chatType] 仅明确 private 的入口允许使用个人库
 * @property {string} [cwd] 话题绑定的工作目录（/new 沿用）
 * @property {string} [topic] 话题展示名（/whoami 与日志用）
 * @property {string} [userId] 绑定时记下平台用户 id，用于"推给 owner"（身份 diff、告警）
 * @property {number} createdAt
 * @property {number} updatedAt
 * @property {number} [lastActiveAt] 最近一次已接收的 IM 输入或该 IM 回合结算
 */

/**
 * @typedef {object} LedgerEntry
 * @property {import('./final-delivery.js').Segment[]} [segments]
 * @property {boolean} [finalPending] 原生回复终帧已开始发送，重启后不自动补发
 * @property {{epoch:number,at:number}} [tombstone] 热卸载超时封口，晚到写入不能覆盖
 * @property {string} id
 * @property {string} routeKey
 * @property {string} sessionId
 * @property {number | null} turn
 * @property {'user'|'unattended'|'task'} kind
 * @property {'open'|'final'|'aborted'} state
 * @property {string | null} messageId 首条消息（流式编辑的那条）
 * @property {string[]} [messageIds] 终稿分条时的全部消息 id
 * @property {string | null} finalHash
 * @property {string} text
 * @property {number} startedAt
 * @property {number} updatedAt
 * @property {string} [abandonReason]
 */

/**
 * @typedef {object} PendingQuestion
 * @property {string} [owner] 发出提问时的入口所有者
 * @property {string} id
 * @property {string} routeKey
 * @property {string} sessionId
 * @property {string} agentId
 * @property {string} [callId]
 * @property {boolean} timed
 * @property {string} channel
 * @property {string} account
 * @property {string} chatId
 * @property {string} [threadId]
 * @property {string} [messageId]
 * @property {import('./questions.js').RenderableQuestion[]} questions
 * @property {string} shortId 按钮回传用的短码（重启后仍可解析）
 * @property {Record<string, string[]>} selected 多选已选项
 * @property {{ id: string, selected: string[], custom?: string }[]} [answers]
 * @property {'open'|'answered'|'expired'|'skipped'} state
 * @property {number} createdAt
 * @property {number} updatedAt
 */
