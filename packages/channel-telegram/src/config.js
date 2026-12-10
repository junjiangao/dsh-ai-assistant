import { menuCleanupTargets } from './command-menus.js';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseProxyUrl } from '@junjiangao/assistant-runtime/proxy';

/** 占位符 token 的判定：空、显式占位、或文档里的示例值。 */
const PLACEHOLDER = /^(|placeholder|changeme|change-me|your[_-]?token|123456:[A-Za-z0-9_-]*)$/iu;

/**
 * @param {string} token
 * @returns {boolean}
 */
export function isPlaceholderToken(token) {
  return PLACEHOLDER.test(token.trim());
}

/**
 * @typedef {object} TelegramConfig
 * @property {string} dshHome
 * @property {'legacy'|'mention'|'all'|'off'} groupTrigger
 * @property {import('./command-menus.js').MenuTarget[]} commandMenuCleanup
 * @property {string[]} allowedChats
 * @property {string} account
 * @property {'simulated'|'http'} transport
 * @property {string} token
 * @property {string} apiBase
 * @property {string} [proxy]
 * @property {number} pollIntervalMs
 * @property {number} timeoutMs
 * @property {string} simulateDir
 * @property {string} settingsPath 群/topic 角色配置（可缺失）
 * @property {'auto'|'edit'|'off'} streaming 流式方式：auto（默认，私聊先试原生草稿、群聊编辑同一条消息）/ edit（一律编辑）/ off（只发终稿）
 * @property {boolean} showThinking 是否显示思考与工具进度提示（不再影响「正在输入」）
 */

/**
 * @param {Record<string, unknown>} [raw]
 * @param {NodeJS.ProcessEnv} [env]
 * @param {string} [home]
 * @returns {Readonly<TelegramConfig>}
 */
export function resolveTelegramConfig(raw = {}, env = process.env, home = homedir()) {
  const rawHome = typeof raw.home === 'string' && raw.home.trim() !== '' ? raw.home.trim() : undefined;
  const dshHome = resolve(rawHome ?? env.DSH_HOME ?? join(home, '.dsh-assistant'));
  const token = (typeof raw.token === 'string' && raw.token.trim() !== '' ? raw.token.trim() : (env.TELEGRAM_BOT_TOKEN ?? '').trim());
  // 默认 auto：私聊（chatId > 0）优先走原生草稿 sendMessageDraft，接口不支持或返回失败时
  // 自动退化为 editMessageText；群聊（chatId < 0）不走原生草稿，一律编辑同一条消息。
  const streaming = raw.streaming ?? env.DSH_TELEGRAM_STREAMING ?? 'auto';
  if (streaming !== 'auto' && streaming !== 'edit' && streaming !== 'off') {
    throw new Error('channel-telegram: streaming 只能是 auto / edit / off');
  }
  const showThinking = raw.showThinking ?? env.DSH_TELEGRAM_SHOW_THINKING?.trim().toLowerCase() ?? true;
  if (typeof showThinking !== 'boolean' && showThinking !== 'true' && showThinking !== 'false') {
    throw new Error('channel-telegram: DSH_TELEGRAM_SHOW_THINKING 只能是 true / false');
  }
  const proxy = parseProxyUrl(raw.proxy ?? env.DSH_TELEGRAM_PROXY, 'DSH_TELEGRAM_PROXY');
  const requested = raw.transport === undefined || raw.transport === 'auto'
    ? (isPlaceholderToken(token) ? 'simulated' : 'http')
    : raw.transport;
  if (requested !== 'simulated' && requested !== 'http') {
    throw new Error(`channel-telegram: transport 只能是 auto/simulated/http，收到 ${JSON.stringify(raw.transport)}`);
  }
  if (requested === 'http' && isPlaceholderToken(token)) {
    throw new Error('channel-telegram: transport=http 需要真实的 TELEGRAM_BOT_TOKEN；当前是占位符，请改用 simulated');
  }
  /** @param {string} key @param {number} fallback */
  const positive = (key, fallback) => {
    const value = raw[key];
    if (value === undefined) return fallback;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
      throw new Error(`channel-telegram: ${key} 必须是正整数`);
    }
    return value;
  };
  const groupTrigger = raw.groupTrigger ?? env.DSH_TELEGRAM_GROUP_TRIGGER ?? 'legacy';
  if (!['legacy', 'mention', 'all', 'off'].includes(String(groupTrigger))) throw new Error('groupTrigger 只能是 legacy/mention/all/off');
  const allowedChats = raw.allowedChats ?? (env.DSH_TELEGRAM_ALLOWED_CHATS ?? '').split(',').map((value) => value.trim()).filter(Boolean);
  if (!Array.isArray(allowedChats) || allowedChats.some((value) => typeof value !== 'string' || !/^-?\d+$/u.test(value))) throw new Error('allowedChats 必须是聊天 ID 列表');
  return Object.freeze({
    groupTrigger: /** @type {'legacy'|'mention'|'all'|'off'} */ (groupTrigger), allowedChats,
    commandMenuCleanup: menuCleanupTargets(raw.commandMenuCleanup ?? env.DSH_TELEGRAM_COMMAND_MENU_CLEANUP),
    dshHome,
    account: typeof raw.account === 'string' && raw.account !== '' ? raw.account : 'default',
    transport: requested,
    token,
    streaming,
    showThinking: showThinking === true || showThinking === 'true',
    ...(proxy === undefined ? {} : { proxy }),
    apiBase: typeof raw.apiBase === 'string' && raw.apiBase !== '' ? raw.apiBase : 'https://api.telegram.org',
    pollIntervalMs: positive('pollIntervalMs', 1000),
    timeoutMs: positive('timeoutMs', 40000),
    simulateDir: typeof raw.simulateDir === 'string' && raw.simulateDir !== ''
      ? resolve(raw.simulateDir)
      : join(dshHome, 'channels', 'telegram', 'sim'),
    settingsPath: typeof raw.settingsPath === 'string' && raw.settingsPath !== ''
      ? resolve(raw.settingsPath)
      : join(dshHome, 'channels', 'telegram', 'settings.json')
  });
}
