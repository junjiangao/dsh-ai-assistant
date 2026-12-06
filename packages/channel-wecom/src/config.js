import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseProxyUrl } from '@junjiangao/assistant-runtime/proxy';

/** 支持的传输模式。空串表示"未配置"（插件整行 disabled，不会占端口）。 */
export const WECOM_MODES = /** @type {readonly string[]} */ (['simulated', 'wecom', 'bot', 'bridge']);

/**
 * 企业微信自建应用的出站消息格式（只影响 `wecom` 模式的 message/send）。
 *
 * `markdown` 只支持企业微信的子集语法（标题、加粗、链接、列表等，不支持表格与内联代码块），
 * 并且在「微信插件」里看不到——插件只渲染纯文本。因此默认仍是 `text`。
 */
export const MSG_FORMATS = /** @type {readonly string[]} */ (['text', 'markdown']);

/**
 * 默认实例名。**必须保持 `wecom`**：它是适配器 id，也是 `$DSH_HOME/channels/` 下的目录名，
 * 单实例部署的数据目录与设置页路径都依赖它，改名会让既有收件箱与路由账本失联。
 */
export const DEFAULT_INSTANCE = 'wecom';

/** 实例名同时用作适配器 id、目录名与设置页路径段，因此限制在安全字符集内。 */
const INSTANCE_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/u;

/**
 * 多实例列表的环境变量名（逗号或空白分隔）。
 *
 * 为什么不用"每实例一行 patch"：`applyPatches` 只按**已存在的顶层行 id** 覆盖 config，
 * 实例的 profile 补丁里新增的 id 会被跳过（只告警），多写一行根本不会生效。
 * 所以多实例由一行插件按 env 循环挂载，patch 结构不变。
 */
export const INSTANCES_ENV = 'DSH_WECOM_INSTANCES';

/**
 * 非默认实例的 env 前缀，例如实例 `prod-2` 的 Mode 是 `DSH_WECOM_PROD_2_MODE`。
 * @param {string} instance
 * @returns {string}
 */
export function instanceEnvPrefix(instance) {
  return 'DSH_WECOM_' + instance.toUpperCase().replaceAll('-', '_') + '_';
}

/**
 * 把共享 env 折成某实例的等效 env：`DSH_WECOM_PROD_MODE` → `DSH_WECOM_MODE`。
 *
 * 这样 `resolveWecomConfig` 不必感知多实例，凭据仍然只存在 env 文件里（不写进 patch）。
 * 默认实例原样返回——它永远读无前缀的键，因此不会被某个实例前缀串味。
 *
 * @param {NodeJS.ProcessEnv} env
 * @param {string} instance
 * @param {boolean} [explicit]
 * @returns {NodeJS.ProcessEnv}
 */
export function envForInstance(env, instance, explicit = false) {
  if (instance === DEFAULT_INSTANCE && !explicit) return env;
  const prefix = instanceEnvPrefix(instance);
  /** @type {Record<string, string | undefined>} */
  const out = { ...env };
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && key.startsWith(prefix)) out['DSH_WECOM_' + key.slice(prefix.length)] = value;
  }
  if (explicit) out.DSH_WECOM_MODE = env[prefix + 'MODE'];
  return out;
}

/**
 * 解析要挂载的实例名列表。
 *
 * - 设了 `DSH_WECOM_INSTANCES`：它列出的就是**全部**实例（默认实例要一起写进去，不做隐式包含）；
 * - 否则只有单个实例：`DSH_WECOM_INSTANCE` ?? `wecom`，与单实例部署完全一致。
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string[]}
 */
export function resolveInstanceNames(env = process.env) {
  const raw = (env[INSTANCES_ENV] ?? '').trim();
  /** @type {string[]} */
  const names = raw === ''
    ? [((env.DSH_WECOM_INSTANCE ?? '').trim() === '' ? DEFAULT_INSTANCE : String(env.DSH_WECOM_INSTANCE).trim())]
    : raw.split(/[\s,]+/u).filter((name) => name !== '');
  const unique = [...new Set(names)];
  if (unique.length === 0) {
    throw new Error('channel-wecom: ' + INSTANCES_ENV + ' 至少要列出一个实例名');
  }
  for (const name of unique) {
    if (!INSTANCE_PATTERN.test(name)) {
      throw new Error('channel-wecom: 实例名（' + INSTANCES_ENV + ' / DSH_WECOM_INSTANCE）只能是 1-32 位小写字母、数字、下划线或连字符，且以字母或数字开头：' + JSON.stringify(name));
    }
  }
  return unique;
}

/** 企业微信自建应用文本消息的字节上限（官方限制 2048 字节，中文按 3 字节算）。 */
export const DEFAULT_MAX_TEXT_BYTES = 2048;

/** 智能机器人的 markdown 消息上限（官方 4096 字节）：沿用 2048 会把长终稿多切一刀。 */
export const DEFAULT_BOT_MAX_TEXT_BYTES = 4096;

/**
 * @typedef {object} WecomConfig
 * @property {string} dshHome
 * @property {string} instance 实例名，同时是适配器 id（默认 wecom；多实例时每行 patch 各给一个）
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
 * @property {'off'|'status'|'stream'} streaming 编排普通用户回合的展示方式
 * @property {'text'|'markdown'} msgFormat 自建应用出站消息格式（默认 text；其它模式忽略）
 * @property {boolean} showThinking 是否显示智能机器人的思考与进度提示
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
  // 实例名决定适配器 id 与数据目录：core 的 registerAdapter 按 id 去重，同 id 第二次注册直接抛错，
  // 所以"同进程多账号"必须靠这里区分，而不是靠 account。
  const instance = stringOrUndefined(raw.instance) ?? stringOrUndefined(env.DSH_WECOM_INSTANCE) ?? DEFAULT_INSTANCE;
  if (!INSTANCE_PATTERN.test(instance)) {
    throw new Error('channel-wecom: 实例名（DSH_WECOM_INSTANCE）只能是 1-32 位小写字母、数字、下划线或连字符，且以字母或数字开头');
  }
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
  // 智能机器人的 aibot_send_msg markdown 上限是 4096 字节，自建应用/桥接仍是 2048；
  // 显式配置（raw 或环境变量）始终优先。
  const maxTextBytes = positiveInt(raw.maxTextBytes ?? env.DSH_WECOM_MAX_TEXT_BYTES,
    mode === 'bot' ? DEFAULT_BOT_MAX_TEXT_BYTES : DEFAULT_MAX_TEXT_BYTES, 'DSH_WECOM_MAX_TEXT_BYTES');
  const host = stringOrUndefined(raw.host) ?? stringOrUndefined(env.DSH_WECOM_HOST) ?? '127.0.0.1';
  // 端口允许 0：测试与"让内核挑一个空闲端口"都靠它。
  const port = nonNegativeInt(raw.port ?? env.DSH_WECOM_PORT, 8787, 'DSH_WECOM_PORT');
  if (port > 65535) throw new Error('DSH_WECOM_PORT 必须在 0 至 65535 之间');
  // 格式大小写不敏感；非法值在启动解析时就报错，而不是等到第一次出站才发现。
  const msgFormat = (stringOrUndefined(raw.msgFormat) ?? stringOrUndefined(env.DSH_WECOM_MSG_FORMAT) ?? 'text').toLowerCase();
  if (!MSG_FORMATS.includes(msgFormat)) {
    throw new Error('channel-wecom: DSH_WECOM_MSG_FORMAT 只能是 text / markdown');
  }
  const streaming = stringOrUndefined(env.DSH_WECOM_STREAMING) ?? 'off';
  const showThinking = stringOrUndefined(env.DSH_WECOM_SHOW_THINKING)?.toLowerCase() ?? 'true';
  if (mode === 'bot' && streaming !== 'off' && streaming !== 'status' && streaming !== 'stream') {
    throw new Error('DSH_WECOM_STREAMING 只能是 off / status / stream');
  }
  if (mode === 'bot' && showThinking !== 'true' && showThinking !== 'false') {
    throw new Error('DSH_WECOM_SHOW_THINKING 只能是 true / false');
  }
  const defaultPath = mode === 'bridge' ? '/bridge/inbound' : '/wecom/callback';
  const basePath = stringOrUndefined(raw.path) ?? stringOrUndefined(env.DSH_WECOM_PATH) ?? defaultPath;
  const bridgeSendUrl = stringOrUndefined(raw.bridgeSendUrl) ?? stringOrUndefined(env.DSH_WECOM_BRIDGE_URL) ?? '';
  const bridgeKey = stringOrUndefined(raw.bridgeKey) ?? stringOrUndefined(env.DSH_WECOM_BRIDGE_KEY) ?? '';
  const allowedUsers = parseUsers(raw.allowedUsers ?? env.DSH_WECOM_ALLOWED_USERS);

  /** @type {WecomConfig} */
  const config = {
    dshHome,
    instance,
    account,
    mode: /** @type {''|'simulated'|'wecom'|'bot'|'bridge'} */ (mode),
    enabled: mode !== '',
    simulateDir: stringOrUndefined(raw.simulateDir) === undefined
      ? join(dshHome, 'channels', instance, 'sim')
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
    streaming: mode === 'bot' && (streaming === 'status' || streaming === 'stream') ? streaming : 'off',
    msgFormat: /** @type {'text'|'markdown'} */ (msgFormat),
    showThinking: mode === 'bot' && showThinking === 'true',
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
  if (config.mode === 'bridge' && !/^https?:/u.test(URL.parse(config.bridge.sendUrl)?.protocol ?? '')) {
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
    throw new Error('channel-wecom: DSH_WECOM_AGENT_ID 必须是正整数');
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
    throw new Error('channel-wecom: ' + label + ' 必须是非负整数');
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
    throw new Error('channel-wecom: ' + label + ' 必须是正整数');
  }
  return parsed;
}

/** @param {unknown} value @returns {string | undefined} */
function stringOrUndefined(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}
