import { existsSync, readFileSync } from 'node:fs';
import { writeJsonAtomicSync } from '@junjiangao/channel-core';

/**
 * 频道运行期配置：群/topic → 角色（preset）与工作目录。
 *
 * 放在 `$DSH_HOME/channels/telegram/settings.json`，与 bundle patch 分开：
 * 改群配置不需要重装 profile，也不会把运行期状态写回仓库。
 *
 * 话题用 `(chatId, threadId)` 匹配；General 没有 thread id，按 `'1'` 匹配
 * （与路由/发送两侧的约定一致）。没有配置的项目按默认预设与默认目录运行。
 *
 * @typedef {object} TopicRule
 * @property {string} chatId
 * @property {string} [threadId]
 * @property {string} [name] 展示名，只在该话题的第一个回合写进对话
 * @property {string} [preset] 该话题新会话使用的 agent preset
 * @property {string} [cwd] 该话题新会话的工作目录
 * @property {string} [role] 助手 Profile 中的角色 ID
 */

/**
 * @typedef {object} TelegramSettings
 * @property {readonly TopicRule[]} topics
 * @property {(chatId: string, threadId?: string) => TopicRule | undefined} topicFor
 */

/** @returns {TelegramSettings} */
export function emptyTelegramSettings() {
  return Object.freeze({ topics: Object.freeze([]), topicFor: () => undefined });
}

/** @param {string} chatId @param {string} [threadId] @returns {string} */
function keyOf(chatId, threadId) {
  return `${chatId}:${threadId ?? '1'}`;
}

/**
 * 读取并校验 settings.json。文件不存在视为"没有配置"；
 * 存在但写错则抛错——宁可启动失败，也不要带着半套角色跑。
 * @param {string} filePath
 * @returns {TelegramSettings}
 */
export function loadTelegramSettings(filePath) {
  if (!existsSync(filePath)) return emptyTelegramSettings();
  let raw;
  try {
    raw = JSON.parse(readFileSync(filePath, 'utf8'));
  } catch (error) {
    throw new Error(`channel-telegram: 无法解析 ${filePath}：${error instanceof Error ? error.message : String(error)}`);
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError(`channel-telegram: ${filePath} 顶层必须是对象`);
  }
  const rawTopics = /** @type {{ topics?: unknown }} */ (raw).topics ?? [];
  if (!Array.isArray(rawTopics)) throw new TypeError(`channel-telegram: ${filePath} 的 topics 必须是数组`);

  /** @type {Map<string, TopicRule>} */
  const index = new Map();
  /** @type {TopicRule[]} */
  const topics = [];
  rawTopics.forEach((item, position) => {
    const where = `topics[${position}]`;
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      throw new TypeError(`channel-telegram: ${filePath} 的 ${where} 必须是对象`);
    }
    const record = /** @type {Record<string, unknown>} */ (item);
    const chatId = requiredString(record.chatId, where, 'chatId');
    if (!/^-?\d+$/u.test(chatId)) throw new TypeError(`channel-telegram: ${filePath} 的 ${where}.chatId 必须是整数`);
    const threadId = optionalString(record.threadId, where, 'threadId');
    if (threadId !== undefined && !/^\d+$/u.test(threadId)) {
      throw new TypeError(`channel-telegram: ${filePath} 的 ${where}.threadId 必须是非负整数`);
    }
    const name = optionalString(record.name, where, 'name');
    const preset = optionalString(record.preset, where, 'preset');
    const cwd = optionalString(record.cwd, where, 'cwd');
    const role = optionalString(record.role, where, 'role');
    if (role !== undefined && !/^[a-z][a-z0-9-]{0,31}$/u.test(role)) {
      throw new TypeError(`channel-telegram: ${filePath} 的 ${where}.role 不是有效角色 ID`);
    }
    /** @type {TopicRule} */
    const topic = Object.freeze({
      chatId,
      ...(threadId === undefined ? {} : { threadId }),
      ...(name === undefined ? {} : { name }),
      ...(preset === undefined ? {} : { preset }),
      ...(cwd === undefined ? {} : { cwd }),
      ...(role === undefined ? {} : { role })
    });
    const key = keyOf(topic.chatId, topic.threadId);
    if (index.has(key)) throw new Error(`channel-telegram: ${filePath} 里 ${where} 与前面的条目重复（${key}）`);
    index.set(key, topic);
    topics.push(topic);
  });

  return Object.freeze({
    topics: Object.freeze(topics),
    /** @param {string} chatId @param {string} [threadId] @returns {TopicRule | undefined} */
    topicFor(chatId, threadId) {
      return index.get(keyOf(chatId, threadId));
    }
  });
}

/**
 * 把命中的 topic 规则挂到归一化事件上；core 只在建会话时读它。
 * @param {any} event
 * @param {TelegramSettings} settings
 * @returns {any}
 */
export function attachTopic(event, settings) {
  if (event === null || typeof event !== 'object' || event.unsupported === true) return event;
  const topic = settings.topicFor(String(event.chatId ?? ''), event.threadId === undefined ? undefined : String(event.threadId));
  if (topic === undefined || (topic.name === undefined && topic.preset === undefined && topic.cwd === undefined && topic.role === undefined)) return event;
  return {
    ...event,
    topic: {
      ...(topic.name === undefined ? {} : { name: topic.name }),
      ...(topic.preset === undefined ? {} : { preset: topic.preset }),
      ...(topic.cwd === undefined ? {} : { cwd: topic.cwd }),
      ...(topic.role === undefined ? {} : { role: topic.role })
    }
  };
}

/**
 * @param {unknown} value
 * @param {string} where
 * @param {string} field
 * @returns {string}
 */
function requiredString(value, where, field) {
  const parsed = optionalString(value, where, field);
  if (parsed === undefined) throw new TypeError(`channel-telegram: settings.json 的 ${where}.${field} 必填`);
  return parsed;
}

/**
 * @param {unknown} value
 * @param {string} where
 * @param {string} field
 * @returns {string | undefined}
 */
function optionalString(value, where, field) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`channel-telegram: settings.json 的 ${where}.${field} 必须是非空字符串`);
  }
  return value.trim();
}

/** @param {string} path @param {boolean} defaultShowThinking */
export function createTelegramReplySettings(path, defaultShowThinking) {
  /** @type {{revision: number, showThinking: boolean|null}} */
  let state = { revision: 0, showThinking: null };
  try {
    const saved = JSON.parse(readFileSync(path, 'utf8'));
    if (!Number.isSafeInteger(saved?.revision) || saved.revision < 0 ||
        (saved.showThinking !== null && typeof saved.showThinking !== 'boolean')) {
      throw new TypeError('无效的 Telegram 回复展示配置');
    }
    state = saved;
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error)?.code !== 'ENOENT') throw new Error('无法读取 Telegram 回复展示配置');
  }
  return {
    read() {
      return { revision: state.revision, showThinking: state.showThinking ?? defaultShowThinking, override: state.showThinking !== null };
    },
    /** @param {number} revision @param {boolean|null} showThinking */
    save(revision, showThinking) {
      if (revision !== state.revision) return false;
      const next = { revision: revision + 1, showThinking };
      writeJsonAtomicSync(path, next);
      state = next;
      return true;
    }
  };
}

const MAX_BODY_BYTES = 2048;

/** @param {import('node:http').IncomingMessage} request */
async function readUpdate(request) {
  let bytes = 0;
  const chunks = [];
  for await (const chunk of request) {
    const data = Buffer.from(chunk);
    bytes += data.length;
    if (bytes > MAX_BODY_BYTES) throw new Error('配置体积超限');
    chunks.push(data);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/**
 * 显示 Telegram 生效配置，并允许所有者修改回复提示。
 * @param {any} ctx
 * @param {Readonly<import('./config.js').TelegramConfig>} config
 * @param {TelegramSettings} settings
 * @param {ReturnType<typeof createTelegramReplySettings>} replies
 * @param {{read?:()=>object,create?:(input:{chatId:string,name:string,requestId:string})=>Promise<string>}} [topics]
 */
export function registerTelegramSettingsOverview(ctx, config, settings, replies, topics = {}) {
  // 没配 TELEGRAM_BOT_TOKEN 时通道跑在占位符传输上：控制台不注册这个接口（前端按 404 隐藏卡片），
  // 否则"未配置"会被渲染成"本地模拟"，看起来像已启用的通道。
  if (config.transport !== 'http') return;
  const overview = {
    transport: config.transport,
    streaming: config.streaming,
    topics: settings.topics.map(({ chatId, threadId, name, role, preset }) => ({ chatId, threadId, name, role, preset }))
  };
  ctx.inject?.(['webServer'], (/** @type {any} */ child) => {
    child.effect(() => child.webServer.register({
      kind: 'exact', path: '/assistant-settings/telegram', auth: 'required',
      /** @param {import('node:http').IncomingMessage} request @param {import('node:http').ServerResponse} response @param {{principal?:{kind?:string}}} [peer] */
      async handler(request, response, peer) {
        const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
        const view = () => response.writeHead(200, headers).end(JSON.stringify({ ...overview, topicManager: topics.read?.(), replyDisplay: replies.read() }));
        const fail = (/** @type {number} */ status, /** @type {string} */ error) =>
          response.writeHead(status, headers).end(JSON.stringify({ error }));
        if (peer?.principal?.kind !== 'owner') {
          return fail(403, '需要宿主所有者权限');
        }
        if (request.method === 'GET') return view();
        if (request.method !== 'PUT' && !(request.method === 'POST' && topics.create)) {
          return response.writeHead(405, { ...headers, Allow: 'GET, PUT' }).end(JSON.stringify({ error: '此方法不可用' }));
        }
        if (request.headers.origin !== child.webServer.protocol + '//' + request.headers.host) {
          return fail(403, '请求来源无效');
        }
        if (request.headers['content-type']?.split(';', 1)[0]?.trim() !== 'application/json' ||
            Number(request.headers['content-length'] ?? 0) > MAX_BODY_BYTES) {
          return fail(400, '请求格式无效');
        }
        let input;
        try { input = await readUpdate(request); }
        catch { return fail(400, '请求格式无效'); }
        if (request.method === 'POST' && topics.create) {
          if (typeof input?.chatId !== 'string' || !/^\d{1,20}$/u.test(input.chatId) ||
              typeof input.name !== 'string' || input.name.length < 1 || input.name.length > 80 || /[\r\n]/u.test(input.name) ||
              typeof input.requestId !== 'string' || !/^[a-zA-Z0-9-]{1,64}$/u.test(input.requestId)) return fail(400, '话题参数无效');
          try { return response.writeHead(200, headers).end(JSON.stringify({ message: await topics.create(input) })); }
          catch { return fail(409, '话题创建未确认，请检查聊天权限和 BotFather 话题设置。'); }
        }
        if (!Number.isSafeInteger(input?.revision) || input.revision < 0 ||
            (input.showThinking !== null && typeof input.showThinking !== 'boolean')) {
          return fail(400, '展示设置或版本无效');
        }
        try {
          if (!replies.save(input.revision, input.showThinking)) return fail(409, '设置已在其他页面更新，请刷新后重试');
          return view();
        } catch {
          return fail(500, '无法保存回复展示设置');
        }
      }
    }), 'channel-telegram: settings overview');
  });
}
