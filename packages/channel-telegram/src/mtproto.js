import { createCommandMenuPublisher, menuCleanupTargets, menuCommands } from './command-menus.js';
import { createHttpTransport } from './transport.js';

/**
 * @typedef {{apiId:number,apiHash:string}} MtprotoCredentials
 * @typedef {'auto'|'mtproto'|'bot-api'} TelegramTransportMode
 * @typedef {ReturnType<typeof createHttpTransport>} TelegramApi
 * @typedef {(chatId:string,thread?:string)=>{trigger?:string,anchor?:string}} DisplayResolver
 */

const MAX_INT32 = 0x7fffffff;
const API_HASH_RE = /^[0-9a-f]{32}$/iu;

/**
 * 按 DSH_TELEGRAM_API_ID 与 DSH_TELEGRAM_API_HASH 解析 MTProto 凭据：
 * 只有 apiId 为正 int32（1..2147483647）且 apiHash 为 32 位十六进制时返回凭据对象；
 * 其余情况（空、半配置、越界或非法格式）一律返回 null，静默回退 Bot API。
 * @param {Record<string,string|undefined>} [env]
 * @returns {MtprotoCredentials|null}
 */
export function resolveMtprotoCredentials(env = process.env) {
  const rawId = typeof env?.DSH_TELEGRAM_API_ID === 'string' ? env.DSH_TELEGRAM_API_ID.trim() : '';
  const rawHash = typeof env?.DSH_TELEGRAM_API_HASH === 'string' ? env.DSH_TELEGRAM_API_HASH.trim() : '';
  if (!rawId || !rawHash || !/^[1-9]\d*$/u.test(rawId) || !API_HASH_RE.test(rawHash)) {
    return null;
  }
  const apiId = Number(rawId);
  if (!Number.isSafeInteger(apiId) || apiId > MAX_INT32) return null;
  return { apiId, apiHash: rawHash };
}

/**
 * 决定单个机器人的实际传输协议。
 * 仅当凭据完整有效、未显式指定 bot-api 且未配置 proxy 时走 mtproto；否则静默回退 bot-api。
 * @param {{options?:{transport?:TelegramTransportMode,proxy?:string},credentials:MtprotoCredentials|null}} input
 * @returns {'mtproto'|'bot-api'}
 */
export function resolveBotTransport({ options = {}, credentials }) {
  if (!credentials) return 'bot-api';
  if (options?.transport === 'bot-api') return 'bot-api';
  if (typeof options?.proxy === 'string' && options.proxy.trim()) return 'bot-api';
  return 'mtproto';
}

/** @param {any} chat @returns {string|undefined} */
function peerIdOf(chat) {
  const id = chat?.type === 'thread' ? chat.parent?.id : chat?.id;
  return typeof id === 'string' && id ? id : undefined;
}

/** @param {any} chat @param {unknown} id */
function scopeMessageId(chat, id) {
  const peer = peerIdOf(chat);
  return typeof id === 'string' && id && peer && !id.includes(':') ? `${peer}:${id}` : id;
}

/** @param {any} chat @param {unknown} id */
function unscopeMessageId(chat, id) {
  const peer = peerIdOf(chat);
  const prefix = peer ? `${peer}:` : undefined;
  return typeof id === 'string' && prefix && id.startsWith(prefix) ? id.slice(prefix.length) : id;
}

/** @param {any} chat @param {any} message */
function scopeInboundMessage(chat, message) {
  if (!message) return message;
  const scopedId = scopeMessageId(chat, message.id);
  const quote = message.quote
    ? { ...message.quote, id: scopeMessageId(chat, message.quote.id) }
    : undefined;
  return {
    ...message,
    id: scopedId,
    ...(quote ? { quote } : {})
  };
}

/**
 * 包装上游 MTProto TelegramBot，补齐两项与本项目既有契约的一致性：
 * 1. 按 display.trigger / options.groupTrigger 过滤群聊消息（off 拦截、all/legacy 标记 self、mention 要求提及）；
 * 2. 将入站/出站/查询/回应中的裸消息号统一为 `${peerId}:${msgId}`，防止同机器人跨超级群同号串历史。
 * @param {any} TelegramBot
 * @param {{options?:{groupTrigger?:string},display?:DisplayResolver}} [extra]
 */
export function createMtprotoBotClass(TelegramBot, { options = {}, display } = {}) {
  class AssistantTelegramMtprotoBot extends TelegramBot {
    static inject = TelegramBot.inject ?? ['satori', 'http', 'telegram-store'];

    /** @param {any} session */
    receive(session) {
      if (session?.type === 'message' && session.message) {
        const message = session.message;
        const chat = message.chat;
        const parent = chat?.type === 'thread' ? chat.parent : chat;
        const topic = chat?.type === 'thread' ? chat.rootMessageId : undefined;
        let nextMessage = message;
        if (parent?.type === 'group') {
          const trigger = display?.(parent.id, topic)?.trigger ?? options?.groupTrigger ?? 'mention';
          if (trigger === 'off') return;
          if (trigger === 'all' || trigger === 'legacy') {
            nextMessage = { ...nextMessage, mentions: { ...nextMessage.mentions, self: true } };
          } else if (trigger === 'mention' && !nextMessage.mentions?.self) {
            return;
          }
        }
        nextMessage = scopeInboundMessage(chat, nextMessage);
        if (session.event) session.event.message = nextMessage;
        else session.message = nextMessage;
        return super.receive(session);
      }
      if (session?.type === 'interaction/button' && session.button?.message?.id) {
        const button = session.button;
        const chat = button.message.chat ?? button.chat;
        const scopedMessage = { ...button.message, id: scopeMessageId(chat, button.message.id) };
        const nextButton = { ...button, message: scopedMessage };
        if (session.event) session.event.button = nextButton;
        else session.button = nextButton;
        return super.receive(session);
      }
      return super.receive(session);
    }

    /** @param {any} payload @param {any} target @param {any} sendContext */
    async sendPayload(payload, target, sendContext) {
      const nextContext = sendContext?.quote !== undefined
        ? { ...sendContext, quote: unscopeMessageId(target?.chat, sendContext.quote) }
        : sendContext;
      const part = await super.sendPayload(payload, target, nextContext);
      if (!part || typeof part.id !== 'string') return part;
      return { ...part, id: scopeMessageId(target?.chat, part.id) };
    }

    /** @param {any} chat @param {string} id */
    async getMessage(chat, id) {
      const message = await super.getMessage(chat, unscopeMessageId(chat, id));
      return scopeInboundMessage(chat, message);
    }

    /** @param {any} message @param {string} emoji */
    createReaction(message, emoji) {
      const nextMessage = message?.id !== undefined
        ? { ...message, id: unscopeMessageId(message.chat, message.id) }
        : message;
      return super.createReaction(nextMessage, emoji);
    }

    /** @param {any} message @param {string} emoji */
    deleteReaction(message, emoji) {
      const nextMessage = message?.id !== undefined
        ? { ...message, id: unscopeMessageId(message.chat, message.id) }
        : message;
      return super.deleteReaction(nextMessage, emoji);
    }
  }
  return AssistantTelegramMtprotoBot;
}

/**
 * 将 IM Connector 的机器人配置映射为上游 MTProto 适配器配置。
 * @param {{bot:{appId:string},options?:{transport?:TelegramTransportMode,proxy?:string,markdown?:boolean,streaming?:string,groupTrigger?:string,commandMenuCleanup?:string},secret:string,credentials:MtprotoCredentials,display?:DisplayResolver}} input
 */
export function buildMtprotoAdapterConfig({ bot, options = {}, secret, credentials, display }) {
  const appId = bot?.appId;
  const token = typeof secret === 'string' && secret.includes(':') ? secret : appId + ':' + secret;
  if (!/^[1-9]\d*$/u.test(String(appId ?? '')) || !secret || !token.startsWith(appId + ':')) {
    throw new Error('Telegram App ID 需与 BotFather 令牌的数字前缀一致');
  }
  return {
    mode: /** @type {'mtproto'} */ ('mtproto'),
    appId,
    token,
    options,
    ...(display ? { display } : {}),
    telegramConfig: {
      apiId: credentials.apiId,
      apiHash: credentials.apiHash,
      account: { type: 'bot', token },
      richMessages: options?.markdown === false ? 'off' : 'auto',
      stream: {
        draft: options?.streaming !== 'edit' && options?.streaming !== 'off',
        draftIntervalMs: 300,
        editIntervalMs: 1000,
        canStop: false
      }
    }
  };
}

/**
 * 注册支持单机器人协议路由的 Telegram Connector 平台：
 * - transport: 'bot-api'、凭据不完整或配置了 proxy → 走现有 Bot API 适配器；
 * - 其余情况（凭据完整且无 proxy，transport 为 'auto' 或 'mtproto'）→ 走上游 MTProto 包装适配器。
 * 同一实例可同时混合运行 MTProto 与 Bot API 机器人。
 * @param {any} ctx
 * @param {{
 *   options:any,
 *   credentials:MtprotoCredentials,
 *   connections:Map<string,TelegramApi>,
 *   passthrough?:string[],
 *   display?:(appId:string)=>DisplayResolver,
 *   botApiAdapter:any,
 *   botApiAdapterConfig:(bot:any,options:any,secret:string)=>any,
 *   loadAdapter?:()=>Promise<any>,
 *   loadStore?:()=>Promise<any>,
 *   createTransport?:typeof createHttpTransport
 * }} input
 */
export function registerRoutedTelegramPlatform(ctx, {
  options,
  credentials,
  connections,
  passthrough = [],
  display,
  botApiAdapter,
  botApiAdapterConfig,
  loadAdapter = () => import('@deepseek-ai/cordis-plugin-im-adapter-telegram'),
  loadStore = () => import('@deepseek-ai/dsh-im-telegram-store'),
  createTransport = createHttpTransport
}) {
  /** @type {Promise<void>|undefined} */
  let storeMountPromise;
  async function ensureStoreReady() {
    if (ctx.get?.('telegram-store')) return;
    if (!storeMountPromise) {
      storeMountPromise = (async () => {
        const mod = await loadStore();
        const plugin = mod?.default ?? mod;
        const use = ctx.use ?? ctx.plugin;
        if (typeof use !== 'function') throw new Error('当前上下文不支持挂载 im-telegram-store');
        const fiber = use.call(ctx, plugin);
        if (typeof fiber?.await === 'function') await fiber.await();
      })().catch((error) => {
        storeMountPromise = undefined;
        throw error;
      });
    }
    await storeMountPromise;
    if (!ctx.get?.('telegram-store')) {
      throw new Error('Telegram MTProto 会话存储未就绪（缺少 telegram-store 服务）');
    }
  }

  const routedAdapter = {
    name: 'im-connector-telegram-router',
    inject: ['satori', 'http'],
    /** @param {any} child @param {any} cfg */
    async apply(child, cfg) {
      const use = child.use ?? child.plugin;
      if (typeof use !== 'function') throw new Error('当前上下文不支持挂载 Telegram 适配器');
      if (cfg?.mode === 'bot-api') {
        const fiber = use.call(child, botApiAdapter, cfg.botApiConfig);
        if (typeof fiber?.await === 'function') await fiber.await();
        return;
      }

      await ensureStoreReady();
      const mod = await loadAdapter();
      const TelegramBot = mod?.default ?? mod?.TelegramBot;
      if (!TelegramBot) throw new Error('上游 @deepseek-ai/cordis-plugin-im-adapter-telegram 缺少导出入口');
      const WrappedBot = createMtprotoBotClass(TelegramBot, { options: cfg.options, display: cfg.display });
      const botFiber = use.call(child, WrappedBot, cfg.telegramConfig);
      if (typeof botFiber?.await === 'function') await botFiber.await();

      const botId = 'telegram:' + cfg.appId;
      const api = createTransport({ token: cfg.token });
      connections.set(botId, api);
      child.effect(() => () => {
        if (connections.get(botId) === api) connections.delete(botId);
      }, 'channel-telegram: mtproto admin transport');

      const publish = createCommandMenuPublisher(api, menuCleanupTargets(cfg.options?.commandMenuCleanup));
      void publish(menuCommands(passthrough)).catch(() => {
        if (connections.get(botId) === api) ctx.logger?.warn?.('Telegram 命令菜单未同步，消息收发保持启用。');
      });
    }
  };

  return ctx.effect(() => ctx.imConnector.registerPlatform({
    id: 'telegram',
    options,
    adapter: routedAdapter,
    satoriId: (/** @type {string} */ appId) => 'telegram:' + appId,
    adapterConfig: (/** @type {any} */ bot, /** @type {any} */ resolvedOptions, /** @type {string} */ secret) => {
      if (resolveBotTransport({ options: resolvedOptions, credentials }) === 'mtproto') {
        return buildMtprotoAdapterConfig({
          bot,
          options: resolvedOptions,
          secret,
          credentials,
          display: display ? display(bot.appId) : undefined
        });
      }
      return {
        mode: 'bot-api',
        botApiConfig: botApiAdapterConfig(bot, resolvedOptions, secret)
      };
    }
  }), 'native-im:telegram');
}
