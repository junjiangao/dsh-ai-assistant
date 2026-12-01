import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseProxyUrl } from '@junjiangao/channel-core';

/** 支持的传输模式。空串表示"未配置"（插件整行 disabled，不会占端口）。 */
export const WECOM_MODES = /** @type {readonly string[]} */ (['simulated', 'wecom', 'bot', 'bridge']);

/** 企业微信文本消息的字节上限（官方限制 2048 字节，中文按 3 字节算）。 */
export const DEFAULT_MAX_TEXT_BYTES = 2048;

/**
 * @typedef {object} WecomConfig
 * @property {string} dshHome
 * @property {string} account
 * @property {''|'simulated'|'wecom'|'bot'|'bridge'} mode
 * @property {boolean} enabled mode 非空
 * @property {string} simulateDir
 * @property {string} apiBase
 * @property {string} [proxy] 出站 HTTP(S) 代理；未配置时沿用宿主环境的 fetch 行为
 * @property {string} corpId
 * @property {string} corpSecret
 * @property {number | undefined} agentId
 * @property {string} token 回调签名 token
 * @property {string} encodingAESKey 回调加密 key
 * @property {{ id: string, secret: string, url: string }} bot 智能机器人长连接配置
 * @property {string} host 入站 HTTP 监听地址（默认 127.0.0.1）
 * @property {number} port 入站 HTTP 端口
 * @property {string} path 回调路径
 * @property {{ sendUrl: string, key: string }} bridge 桥接进程的出站地址与共享密钥
 * @property {ReadonlyArray<string>} allowedUsers owner 白名单（与 core 的 owners 同源）
 * @property {number} timeoutMs 出站/下载超时
 * @property {number} maxTextBytes 单条文本字节上限
 */

/**
 * 解析通道配置。**没配置模式时返回 enabled=false 且不校验其它字段**：
 * patch 层会用 `disabled: !!js` 直接关掉整行，这里只是给"手工挂载但没配置"兜底。
 * @param {Record<string, unknown>} [raw]
 * @param {NodeJS.ProcessEnv} [env]
 * @param {string} [home]
 * @returns {Readonly<WecomConfig>}
 */
export function resolveWecomConfig(raw = {}, env = process.env, home = homedir()) {
  const rawHome = typeof raw.home === 'string' && raw.home.trim() !== '' ? raw.home.trim() : undefined;
  const dshHome = resolve(rawHome ?? env.DSH_HOME ?? join(home, '.dsh-assistant'));
  const mode = stringOrUndefined(raw.mode) ?? stringOrUndefined(env.DSH_WECOM_MODE) ?? '';
  if (mode !== '' && !WECOM_MODES.includes(mode)) {
    throw new Error('channel-wecom: DSH_WECOM_MODE 只能是 simulated / wecom / bot / bridge');
  }
  const account = stringOrUndefined(raw.account) ?? 'default';
  const apiBase = stringOrUndefined(raw.apiBase) ?? stringOrUndefined(env.DSH_WECOM_API_BASE) ?? 'https://qyapi.weixin.qq.com';
  // 与 token/白名单不同，代理在 enabled 判定之前就解析：写错的代理必须在启动时暴露，
  // 而不是等到第一次出站（甚至只在掉线重连时才用到）。
  const proxy = parseProxyUrl(raw.proxy ?? env.DSH_WECOM_PROXY, 'DSH_WECOM_PROXY');
  const corpId = stringOrUndefined(raw.corpId) ?? stringOrUndefined(env.DSH_WECOM_CORP_ID) ?? '';
  const corpSecret = stringOrUndefined(raw.corpSecret) ?? stringOrUndefined(env.DSH_WECOM_CORP_SECRET) ?? '';
  const token = stringOrUndefined(raw.token) ?? stringOrUndefined(env.DSH_WECOM_TOKEN) ?? '';
  const encodingAESKey = stringOrUndefined(raw.encodingAESKey) ?? stringOrUndefined(env.DSH_WECOM_ENCODING_AES_KEY) ?? '';
  const agentIdRaw = raw.agentId ?? env.DSH_WECOM_AGENT_ID;
  const timeoutMs = positiveInt(raw.timeoutMs ?? env.DSH_WECOM_TIMEOUT_MS, 20000, 'DSH_WECOM_TIMEOUT_MS');
  const maxTextBytes = positiveInt(raw.maxTextBytes ?? env.DSH_WECOM_MAX_TEXT_BYTES, DEFAULT_MAX_TEXT_BYTES, 'DSH_WECOM_MAX_TEXT_BYTES');
  const host = stringOrUndefined(raw.host) ?? stringOrUndefined(env.DSH_WECOM_HOST) ?? '127.0.0.1';
  // 端口允许 0：测试与"让内核挑一个空闲端口"都靠它。
  const port = nonNegativeInt(raw.port ?? env.DSH_WECOM_PORT, 8787, 'DSH_WECOM_PORT');
  const defaultPath = mode === 'bridge' ? '/bridge/inbound' : '/wecom/callback';
  const basePath = stringOrUndefined(raw.path) ?? stringOrUndefined(env.DSH_WECOM_PATH) ?? defaultPath;
  const bridgeSendUrl = stringOrUndefined(raw.bridgeSendUrl) ?? stringOrUndefined(env.DSH_WECOM_BRIDGE_URL) ?? '';
  const bridgeKey = stringOrUndefined(raw.bridgeKey) ?? stringOrUndefined(env.DSH_WECOM_BRIDGE_KEY) ?? '';
  const allowedUsers = parseUsers(raw.allowedUsers ?? env.DSH_WECOM_ALLOWED_USERS);

  /** @type {WecomConfig} */
  const config = {
    dshHome,
    account,
    mode: /** @type {''|'simulated'|'wecom'|'bot'|'bridge'} */ (mode),
    enabled: mode !== '',
    simulateDir: stringOrUndefined(raw.simulateDir) === undefined
      ? join(dshHome, 'channels', 'wecom', 'sim')
      : resolve(/** @type {string} */ (stringOrUndefined(raw.simulateDir))),
    apiBase,
    ...(proxy === undefined ? {} : { proxy }),
    corpId,
    corpSecret,
    agentId: agentIdRaw === undefined || agentIdRaw === '' ? undefined : parseAgentId(agentIdRaw),
    token,
    encodingAESKey,
    bot: {
      id: stringOrUndefined(raw.botId) ?? stringOrUndefined(env.DSH_WECOM_BOT_ID) ?? '',
      secret: stringOrUndefined(raw.botSecret) ?? stringOrUndefined(env.DSH_WECOM_BOT_SECRET) ?? '',
      url: stringOrUndefined(raw.botUrl) ?? stringOrUndefined(env.DSH_WECOM_BOT_URL) ?? 'wss://openws.work.weixin.qq.com'
    },
    host,
    port,
    path: basePath.startsWith('/') ? basePath : '/' + basePath,
    bridge: { sendUrl: bridgeSendUrl, key: bridgeKey },
    allowedUsers: Object.freeze(allowedUsers),
    timeoutMs,
    maxTextBytes
  };

  if (!config.enabled) return Object.freeze(config);
  if (config.mode === 'bot') {
    if (config.bot.id === '' || config.bot.secret === '') {
      throw new Error('channel-wecom: bot 模式需要 DSH_WECOM_BOT_ID 和 DSH_WECOM_BOT_SECRET');
    }
    if (!URL.canParse(config.bot.url) || new URL(config.bot.url).protocol !== 'wss:') {
      throw new Error('channel-wecom: DSH_WECOM_BOT_URL 必须是 wss:// 地址');
    }
  }
  if (config.mode === 'wecom') {
    const missing = [];
    if (config.corpId === '') missing.push('DSH_WECOM_CORP_ID');
    if (config.corpSecret === '') missing.push('DSH_WECOM_CORP_SECRET');
    if (config.agentId === undefined) missing.push('DSH_WECOM_AGENT_ID');
    if (config.token === '') missing.push('DSH_WECOM_TOKEN');
    if (config.encodingAESKey === '') missing.push('DSH_WECOM_ENCODING_AES_KEY');
    if (missing.length > 0) {
      throw new Error('channel-wecom: DSH_WECOM_MODE=wecom 还缺少 ' + missing.join('、'));
    }
  }
  if (config.mode === 'bridge' && config.bridge.sendUrl === '') {
    throw new Error('channel-wecom: DSH_WECOM_MODE=bridge 需要 DSH_WECOM_BRIDGE_URL（桥接进程的出站地址）');
  }
  if (config.allowedUsers.length === 0) {
    throw new Error('channel-wecom: 必须显式配置 DSH_WECOM_ALLOWED_USERS（owner 白名单）；空白名单会让助理对所有人开放');
  }
  return Object.freeze(config);
}

/**
 * @param {unknown} value
 * @returns {string[]}
 */
export function parseUsers(value) {
  const list = Array.isArray(value) ? value.map((entry) => String(entry)) : String(value ?? '').split(',');
  return [...new Set(list.map((entry) => entry.trim()).filter((entry) => entry !== ''))];
}

/**
 * @param {unknown} value
 * @returns {number}
 */
function parseAgentId(value) {
  const parsed = Number(String(value));
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error('channel-wecom: DSH_WECOM_AGENT_ID 必须是正整数，收到 ' + JSON.stringify(value));
  }
  return parsed;
}

/**
 * @param {unknown} value
 * @param {number} fallback
 * @param {string} label
 * @returns {number}
 */
function nonNegativeInt(value, fallback, label) {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = typeof value === 'number' ? value : Number(String(value));
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error('channel-wecom: ' + label + ' 必须是非负整数，收到 ' + JSON.stringify(value));
  }
  return parsed;
}

/**
 * @param {unknown} value
 * @param {number} fallback
 * @param {string} label
 * @returns {number}
 */
function positiveInt(value, fallback, label) {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = typeof value === 'number' ? value : Number(String(value));
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error('channel-wecom: ' + label + ' 必须是正整数，收到 ' + JSON.stringify(value));
  }
  return parsed;
}

/** @param {unknown} value @returns {string | undefined} */
function stringOrUndefined(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}
