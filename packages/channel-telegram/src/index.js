import { join } from 'node:path';
import { createTelegramAdapter } from './adapter.js';
import { resolveTelegramConfig } from './config.js';
import { normalizeUpdate } from './normalize.js';
import { attachTopic, createTelegramReplySettings, loadTelegramSettings, registerTelegramSettingsOverview } from './settings.js';
import { createHttpTransport, createSimulatedTransport } from './transport.js';

/** 稳定插件名。 */
export const name = 'channel-telegram';

/** 通道核心必须先就绪（它拥有路由、收据与账本）。 */
export const inject = ['channelCore'];

export { createTelegramAdapter } from './adapter.js';
export { normalizeUpdate, threadForSend } from './normalize.js';
export { createHttpTransport, createSimulatedTransport } from './transport.js';
export { probeFromEnv } from './probe.js';
export { isPlaceholderToken, resolveTelegramConfig } from './config.js';

/**
 * Telegram 通道（设计文档 §7）。
 *
 * 占位 token 使用本地传输；配置真实 TELEGRAM_BOT_TOKEN 后使用 Bot API。
 * 归一化和通道治理沿用同一组宿主接口。
 *
 * @param {any} ctx
 * @param {Record<string, unknown>} [rawConfig]
 * @returns {void}
 */
export function apply(ctx, rawConfig = {}) {
  // 兜底：patch 层已按启动参数关掉这些行；即便有人手工改了 patch，也不在 --once/--doctor 里起通道。
  const startup = /** @type {any} */ (ctx.get('assistantStartup'));
  if (startup !== undefined && startup.mode !== 'daemon') return;
  const config = resolveTelegramConfig(rawConfig);
  const settings = loadTelegramSettings(config.settingsPath);
  const replies = createTelegramReplySettings(join(config.dshHome, 'channels', 'telegram', 'reply-settings.json'), config.showThinking);
  const transport = config.transport === 'http'
    ? createHttpTransport({ token: config.token, apiBase: config.apiBase, timeoutMs: config.timeoutMs, downloadDir: join(config.dshHome, 'channels', 'telegram', 'downloads'), ...(config.proxy === undefined ? {} : { proxy: config.proxy }) })
    : createSimulatedTransport({ dir: config.simulateDir });

  const transportAdapter = createTelegramAdapter({
    id: 'telegram',
    account: config.account,
    stateDir: join(config.dshHome, 'channels', 'telegram'),
    groupTrigger: config.groupTrigger,
    allowedChats: config.allowedChats,
    transport,
    pollIntervalMs: config.pollIntervalMs,
    streaming: config.streaming,
    showProgress: () => replies.read().showThinking,
    normalize: (/** @type {any} */ update, /** @type {any} */ context) => attachTopic(normalizeUpdate(update, context), settings),
    logger: {
      info: (message) => ctx.logger.info(`[channel-telegram] ${message}`),
      warn: (message) => ctx.logger.warn(`[channel-telegram] ${message}`),
      error: (message) => ctx.logger.error(`[channel-telegram] ${message}`)
    }
  });

  /** @type {import('@junjiangao/channel-core').ChannelAdapter} */
  const adapter = { ...transportAdapter, entryDefaults: () => {
    const current = replies.read();
    return { streaming: true, selected: { reply: config.streaming === 'off' ? 'final' : 'stream',
      progress: current.showThinking ? 'on' : 'off', trigger: config.groupTrigger },
      source: { trigger: '部署', reply: '部署', progress: current.override ? 'Web' : '部署' } };
  } };

  const channelCore = ctx.get('channelCore');
  const host = channelCore.registerAdapter(adapter);
  registerTelegramSettingsOverview(ctx, config, settings, replies, {
    read: transportAdapter.topicOverview,
    async create({ chatId, name, requestId }) {
      if (!(channelCore.config.owners.telegram ?? []).includes(chatId)) throw new Error('需要已授权的私聊 owner');
      const message = await transportAdapter.command?.({ channel: 'telegram', account: config.account, chatId, userId: chatId,
        rawId: 'web-' + requestId, kind: 'message', chatType: 'private', text: '/topic new ' + name, nextCursor: 0, receivedAt: Date.now() });
      if (!message) throw new Error('话题服务尚未就绪');
      return message;
    }
  });
  ctx.logger.info(`channel-telegram: 传输=${config.transport}${config.transport === 'simulated' ? `（占位符，${config.simulateDir}）` : ''}`);
  if (settings.topics.length > 0) ctx.logger.info(`channel-telegram: 已加载 ${settings.topics.length} 条 topic 规则（${config.settingsPath}）`);

  adapter.start(host).catch((error) => ctx.logger.error(`channel-telegram: 轮询启动失败：${error instanceof Error ? error.message : String(error)}`));

  // 客户端 "/" 菜单：一次启动注册一次。失败只告警——菜单看不到不影响长轮询与命令本身。
  if (typeof channelCore.botCommands === 'function') {
    const commands = channelCore.botCommands();
    void transportAdapter.setCommandMenu(commands)
      .then(async (count) => {
        if (typeof transport.setMyCommands === 'function') {
          const menu = commands.map((/** @type {{name:string,description:string}} */ item) => ({ command: item.name, description: item.description }));
          await transport.setMyCommands({ commands: menu, scope: { type: 'all_private_chats' } });
          await transport.setMyCommands({ commands: menu.filter((/** @type {{command:string}} */ item) => item.command !== 'topic'), scope: { type: 'all_group_chats' } });
        }
        ctx.logger.info(`channel-telegram: 已注册 ${count} 条命令菜单`);
      })
      .catch((error) => ctx.logger.warn(`channel-telegram: 命令菜单注册失败：${error instanceof Error ? error.message : String(error)}`));
  }

  ctx.effect(() => async () => {
    await transportAdapter.stop();
  }, 'channel-telegram: poll loop');
}
