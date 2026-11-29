import { JsonStore } from './json-store.js';
import { systemClock } from './util.js';

/** @typedef {import('./util.js').Clock} Clock */
/** @typedef {import('./json-store.js').LoggerLike} LoggerLike */
/** @typedef {{ channel: string, account: string, chatId: string, threadId?: string }} NotifyRoute */

/**
 * 默认通知路由（设计文档 §7.6）。
 *
 * 语义：**没有聊天绑定的会话**（典型来源是 schedule 的 `new` / `new_once` 目标）产生终稿时，
 * 如果这里配置了目标聊天，就把结果主动推过去；没配置就保持原来的"记为未投递"。
 *
 * 优先级：聊天里 `/notify here` / `/notify off` 写下的状态 **覆盖** 环境变量；
 * 环境变量只在没有状态文件（或状态是 `env`）时生效。这样"在聊天里关掉"不会被重启复活。
 */

/**
 * 解析 `DSH_ASSISTANT_NOTIFY_ROUTE`（或 patch 里的 `notifyRoute`）。
 *
 * 接受两种写法，因为本项目的通道是单账号的，第一种更常见：
 * - `<channel>:<chatId>`、`<channel>:<chatId>:<threadId>`（账号取 `default`）
 * - `<channel>:<account>:<chatId>:<threadId?>`（显式账号）
 * @param {unknown} value
 * @returns {NotifyRoute | undefined}
 */
export function parseNotifyRoute(value) {
  if (typeof value !== 'string' || value.trim() === '') return undefined;
  const parts = value.trim().split(':');
  if (parts.length < 2 || parts.length > 4) {
    throw new Error('channel-core: 通知路由格式应为 channel:chatId[:threadId] 或 channel:account:chatId[:threadId]，收到 ' + JSON.stringify(value));
  }
  /** @type {string[]} */
  const [channel, ...rest] = parts;
  /** @type {string} */
  let account = 'default';
  /** @type {string} */
  let chatId;
  /** @type {string | undefined} */
  let threadId;
  if (rest.length === 1) {
    chatId = rest[0];
  } else if (rest.length === 2) {
    chatId = rest[0];
    threadId = rest[1];
  } else {
    account = rest[0];
    chatId = rest[1];
    threadId = rest[2];
  }
  for (const [label, part] of [['channel', channel], ['account', account], ['chatId', chatId]]) {
    if (typeof part !== 'string' || part.trim() === '') {
      throw new Error('channel-core: 通知路由的 ' + label + ' 不能为空：' + JSON.stringify(value));
    }
  }
  if (chatId.includes(':')) throw new Error('channel-core: 通知路由的 chatId 不能包含冒号');
  return {
    channel: channel.trim(),
    account: account.trim(),
    chatId: chatId.trim(),
    ...(threadId === undefined || threadId.trim() === '' ? {} : { threadId: threadId.trim() })
  };
}

/**
 * @typedef {object} EffectiveNotify
 * @property {'on'|'off'} mode
 * @property {'chat'|'env'|'off'} source 目标来自哪里（诊断与 /notify status 用）
 * @property {NotifyRoute} [route]
 */

/**
 * 默认通知路由的持久状态：`$DSH_HOME/channels/notify.json`。
 *
 * 单独一个文件而不是塞进某个通道的目录里：它是**跨通道**的默认值，
 * 写进 telegram 的目录会让"换个通道当默认推送目标"变成一次数据迁移。
 */
export class NotifySettings {
  /** @type {JsonStore} */
  #store;
  /** @type {NotifyRoute | undefined} */
  #envRoute;
  /** @type {Clock} */
  #clock;
  /** @type {boolean} */
  #recovered = false;

  /**
   * @param {{ path: string, envRoute?: NotifyRoute, clock?: Clock, logger?: LoggerLike }} options
   */
  constructor({ path, envRoute, clock = systemClock, logger }) {
    this.#envRoute = envRoute;
    this.#clock = clock;
    this.#store = new JsonStore({
      path,
      initial: () => ({ version: 1, mode: 'env', route: null, updatedAt: 0 }),
      logger
    });
  }

  /** @returns {{ recovered: boolean }} */
  load() {
    const result = this.#store.load();
    this.#recovered = result.recovered;
    return result;
  }

  /** @returns {boolean} */
  get recovered() {
    return this.#recovered;
  }

  /**
   * 当前生效的目标。状态文件优先；状态为 `env` 时用环境变量。
   * @returns {EffectiveNotify}
   */
  effective() {
    const data = /** @type {any} */ (this.#store.data);
    if (data?.mode === 'off') return { mode: 'off', source: 'off' };
    const stored = data?.mode === 'chat' ? routeOf(data.route) : undefined;
    if (stored !== undefined) return { mode: 'on', source: 'chat', route: stored };
    if (this.#envRoute !== undefined) return { mode: 'on', source: 'env', route: this.#envRoute };
    return { mode: 'off', source: 'off' };
  }

  /**
   * `/notify here`：把当前聊天设为默认推送目标。
   * @param {NotifyRoute} route
   * @returns {Promise<EffectiveNotify>}
   */
  async setHere(route) {
    if (typeof route?.channel !== 'string' || route.channel === '' || typeof route.chatId !== 'string' || route.chatId === '') {
      throw new Error('channel-core: /notify here 需要一个有效的聊天');
    }
    /** @type {NotifyRoute} */
    const normalized = {
      channel: route.channel,
      account: route.account === undefined || route.account === '' ? 'default' : route.account,
      chatId: route.chatId,
      ...(route.threadId === undefined || route.threadId === '' ? {} : { threadId: route.threadId })
    };
    await this.#store.update((data) => {
      data.mode = 'chat';
      data.route = normalized;
      data.updatedAt = this.#clock.now();
    });
    return this.effective();
  }

  /**
   * `/notify off`：显式关闭，覆盖环境变量。
   * @returns {Promise<EffectiveNotify>}
   */
  async off() {
    await this.#store.update((data) => {
      data.mode = 'off';
      data.updatedAt = this.#clock.now();
    });
    return this.effective();
  }

  /**
   * 回到"跟随环境变量"。
   * @returns {Promise<EffectiveNotify>}
   */
  async reset() {
    await this.#store.update((data) => {
      data.mode = 'env';
      data.route = null;
      data.updatedAt = this.#clock.now();
    });
    return this.effective();
  }

  /** @returns {string | undefined} */
  get path() {
    return this.#store.path;
  }

  /** @returns {Promise<void>} */
  async settled() {
    await this.#store.settled();
  }
}

/**
 * @param {unknown} value
 * @returns {NotifyRoute | undefined}
 */
function routeOf(value) {
  if (typeof value !== 'object' || value === null) return undefined;
  const route = /** @type {Record<string, unknown>} */ (value);
  if (typeof route.channel !== 'string' || typeof route.chatId !== 'string') return undefined;
  return {
    channel: route.channel,
    account: typeof route.account === 'string' && route.account !== '' ? route.account : 'default',
    chatId: route.chatId,
    ...(typeof route.threadId === 'string' && route.threadId !== '' ? { threadId: route.threadId } : {})
  };
}
