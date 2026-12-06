import { appendFileSync, createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { readFile, rm, stat } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { createProxyFetch } from '@junjiangao/assistant-runtime/proxy';

/**
 * 传输层：把"Telegram Bot API 的形状"和"本地占位符"放在同一组方法后面。
 *
 * 方法契约（适配器只用这些）：
 * - `getUpdates({ offset, timeoutSeconds, signal })` → `Update[]`（`update_id` 由 transport 负责给）
 * - `sendMessage({ chatId, threadId, text, keyboard })` → `{ message_id }`
 * - `editMessageText({ chatId, messageId, text, keyboard })` → `{ unchanged? }`
 * - `answerCallbackQuery({ callbackId, text })`
 * - `downloadFile({ fileId })` → `{ bytes, name? }`
 * - `setMyCommands({ commands, scope?, languageCode? })` / `deleteMyCommands(...)`
 * - `sendChatAction({ chatId, threadId?, action? })`（threadId 原样传，General 要 1）
 * - `getChat({ chatId })` → `{ type, is_forum?, title? }`
 * - `getMe()` → `{ username, can_read_all_group_messages? }`
 *
 * 429 约定：抛出的错误带 `retryAfterMs`（core 的限速器按这个字段重排队，不需要 import 类型）。
 *
 * 投递判定约定（与 dsh-im 的 PlatformError 语义对齐）：抛出的错误带 `published`：
 * - `'no'`：平台明确没有接收（4xx 拒绝、本地前置校验、限流）→ core 可以安全重发；
 * - `'unknown'`：5xx、网络/超时、非 JSON 响应 → 可能已经落库，绝不盲目重发。
 */

/** @typedef {ReturnType<typeof createSimulatedTransport>} Transport */

/**
 * 占位符传输：从 `<dir>/inbox.jsonl` 读脚本化消息，把出站写进 `<dir>/outbox.jsonl`。
 *
 * 这是**可用的**占位符而不是空实现：追加一行 JSON 就能让助理回应，
 * 让整条管线（归一化 → 路由 → 回合 → 流式编辑 → 终稿）在没有真实 token 时也能跑与验收。
 *
 * @param {{ dir: string }} options
 */
export function createSimulatedTransport({ dir }) {
  const inboxPath = join(dir, 'inbox.jsonl');
  const outboxPath = join(dir, 'outbox.jsonl');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!existsSync(inboxPath)) writeFileSync(inboxPath, '', { mode: 0o600 });
  if (!existsSync(outboxPath)) writeFileSync(outboxPath, '', { mode: 0o600 });

  /** @type {Map<string, { bytes: Buffer, name?: string }>} */
  const files = new Map();
  let messageCounter = readMessageCounter(outboxPath);

  /** @param {string} path @returns {string[]} */
  const linesOf = (path) => {
    if (!existsSync(path)) return [];
    return readFileSync(path, 'utf8').split('\n').filter((line) => line.trim() !== '');
  };

  /** @param {Record<string, unknown>} record */
  const append = (record) => {
    appendFileSync(outboxPath, `${JSON.stringify({ ts: Date.now(), ...record })}\n`, { mode: 0o600 });
  };

  return {
    id: 'simulated',
    stop() {},
    /** 占位符没有真实长轮询，用短轮询节奏。 */
    longPoll: false,

    /**
     * @param {{ offset: number, timeoutSeconds?: number }} request
     * @returns {Promise<any[]>}
     */
    async getUpdates({ offset }) {
      const lines = linesOf(inboxPath);
      const start = Math.max(0, Number.isFinite(offset) ? Math.trunc(offset) : 0);
      return lines.slice(start).map((line, index) => {
        const updateId = start + index;
        let parsed;
        try {
          parsed = JSON.parse(line);
        } catch {
          return { update_id: updateId, message: { message_id: updateId, from: { id: 0 }, chat: { id: 0 }, text: `（无法解析的 inbox 行：${line.slice(0, 80)}）` } };
        }
        return { update_id: updateId, .../** @type {any} */ (scriptedToUpdate(parsed, { files, updateId })) };
      });
    },

    /**
     * @param {{ chatId: number, threadId?: number, text: string, keyboard?: any, entities?: any[], replyTo?:string }} request
     * @returns {Promise<{ message_id: number }>}
     */
    async sendMessage({ chatId, threadId, text, keyboard, entities, replyTo }) {
      messageCounter += 1;
      const messageId = messageCounter;
      append({
        kind: 'send',
        chatId,
        ...(threadId === undefined ? {} : { threadId }),
        text,
        ...(entities === undefined ? {} : { entities }),
        ...(keyboard === undefined ? {} : { keyboard }),
        messageId
      });
      return { message_id: messageId };
    },

    /**
     * @param {{ chatId: number, threadId?: number, markdown: string, keyboard?: any, replyTo?:string }} request
     * @returns {Promise<{ message_id: number }>}
     */
    async sendRichMessage({ chatId, threadId, markdown, keyboard, replyTo }) {
      messageCounter += 1;
      const messageId = messageCounter;
      append({
        kind: 'sendRich',
        chatId,
        ...(threadId === undefined ? {} : { threadId }),
        markdown,
        ...(keyboard === undefined ? {} : { keyboard }),
        messageId
      });
      return { message_id: messageId };
    },

    /**
     * @param {{ chatId: number, messageId: number, text: string, keyboard?: any, entities?: any[], replyTo?:string }} request
     * @returns {Promise<{ unchanged?: boolean }>}
     */
    async editMessageText({ chatId, messageId, text, keyboard, entities }) {
      const previous = lastFor(linesOf(outboxPath), messageId);
      if (previous !== undefined && previous.text === text && JSON.stringify(previous.keyboard ?? null) === JSON.stringify(keyboard ?? null) &&
          JSON.stringify(previous.entities ?? null) === JSON.stringify(entities ?? null)) {
        return { unchanged: true };
      }
      append({ kind: 'edit', chatId, messageId, text, ...(keyboard === undefined ? {} : { keyboard }),
        ...(entities === undefined ? {} : { entities }) });
      return {};
    },

    /**
     * @param {{ callbackId: string, text?: string }} request
     * @returns {Promise<void>}
     */
    async answerCallbackQuery({ callbackId, text }) {
      append({ kind: 'ack', callbackId, ...(text === undefined ? {} : { text }) });
    },

    /**
     * 表情回执：贴/撤都记一条，离线时能核对是否真的发过。
     * @param {{ chatId: number, messageId: number, emoji?: string|null }} request
     */
    async setMessageReaction({ chatId, messageId, emoji }) {
      append({ kind: 'reaction', chatId, messageId, emoji: emoji === undefined || emoji === '' ? null : emoji });
    },

    /**
     * 占位符把"发文件"记成一条带本地路径的事件，便于离线核对交付物确实被投递。
     * @param {{ chatId: number, threadId?: number, path: string, caption?: string }} request
     * @returns {Promise<{ message_id: number }>}
     */
    async sendDocument({ chatId, threadId, path, caption }) {
      messageCounter += 1;
      const messageId = messageCounter;
      append({ kind: 'document', chatId, ...(threadId === undefined ? {} : { threadId }), path, ...(caption === undefined ? {} : { caption }), messageId });
      return { message_id: messageId };
    },

    /**
     * @param {{ fileId: string }} request
     * @returns {Promise<{ bytes: Buffer, name?: string }>}
     */
    async downloadFile({ fileId }) {
      const file = files.get(fileId);
      if (file === undefined) throw new Error(`占位符里没有这个文件：${fileId}（脚本化消息需要 data_base64）`);
      return file;
    },

    /**
     * 命令菜单在占位符里落一条记录，便于离线核对待注册的清单。
     * @param {{ commands: { command: string, description: string }[], scope?: any, languageCode?: string }} request
     * @returns {Promise<true>}
     */
    async setMyCommands({ commands, scope, languageCode }) {
      append({ kind: 'menu', commands, ...(scope === undefined ? {} : { scope }), ...(languageCode === undefined ? {} : { languageCode }) });
      return true;
    },

    /**
     * @param {{ scope?: any, languageCode?: string }} [request]
     * @returns {Promise<true>}
     */
    async deleteMyCommands({ scope, languageCode } = {}) {
      append({ kind: 'menu-clear', ...(scope === undefined ? {} : { scope }), ...(languageCode === undefined ? {} : { languageCode }) });
      return true;
    },

    /**
     * @param {{ chatId: number, threadId?: number, action?: string }} request
     * @returns {Promise<true>}
     */
    async sendChatAction({ chatId, threadId, action = 'typing' }) {
      append({ kind: 'chatAction', chatId, ...(threadId === undefined ? {} : { threadId }), action });
      return true;
    },

    /**
     * @param {{ chatId: number }} request
     * @returns {Promise<{ id: number, type: string, title: string, is_forum: boolean }>}
     */
    async getChat({ chatId }) {
      return { id: chatId, type: 'private', title: '模拟聊天', is_forum: false };
    },

    async getMe() {
      return { id: 0, username: 'assistant-placeholder', is_bot: true, can_read_all_group_messages: false };
    }
  };
}

/**
 * 真实 Bot API 传输；默认使用官方地址，可由部署配置指定可信服务器或独立代理。
 * @param {{ token: string, apiBase?: string, proxy?: string, fetchImpl?: typeof fetch, timeoutMs?: number, downloadDir?:string }} options
 */
export function createHttpTransport({ token, apiBase = 'https://api.telegram.org', proxy, fetchImpl, timeoutMs = 40000, downloadDir }) {
  if (typeof token !== 'string' || token.trim() === '') throw new Error('createHttpTransport: 需要非空 bot token');
  const resolvedFetch = fetchImpl ?? createProxyFetch(proxy);
  const lifetime=new AbortController();

  /**
   * @param {string} value
   */
  const cleanErrorText = (value) => value
    .replaceAll(token, '[REDACTED]')
    .replace(/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/giu, '$1[REDACTED]@');

  /**
   * @param {string} url
   * @param {RequestInit} init
   */
  async function fetchTelegram(url, init) {
    try {
      return await resolvedFetch(url, { ...init, signal:AbortSignal.any([lifetime.signal,...(init.signal ? [init.signal]:[])]),redirect: 'error' });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      // 网络中断/超时：请求可能已经到达平台，按"结果未确认"处理。
      throw Object.assign(new Error(cleanErrorText(detail)), { published: /** @type {const} */ ('unknown') });
    }
  }

  /**
   * @param {string} method
   * @param {Record<string, unknown>} params
   * @param {AbortSignal} [signal]
   * @returns {Promise<any>}
   */
  async function call(method, params, signal) {
    const timeout = AbortSignal.timeout(timeoutMs);
    const response = await fetchTelegram(`${apiBase}/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(params),
      signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout])
    });
    // undefined 表示"没解析出 JSON"（HTML 网关页、空响应），必须与合法 JSON 区分：
    // 读不懂的响应不是平台回执，不能当成"明确拒绝"。
    /** @type {any} */
    const payload = await response.json().catch(() => undefined);
    // 成功回执必须同时满足 HTTP ok 与 payload.ok：HTTP 5xx 里的 ok:true 不可信。
    if (response.ok && payload?.ok === true) return payload.result;
    const receipt = classifyReceipt(Number(response.status), payload);
    const description = cleanErrorText(String(payload?.description ?? `HTTP ${response.status}`));
    if (receipt.rejected && receipt.code === 429) {
      const retryAfter = Number(payload.parameters?.retry_after ?? 1);
      const error = new Error(`Telegram 限速：${description}`);
      /** @type {any} */ (error).retryAfterMs = Math.max(0, retryAfter * 1000);
      /** @type {any} */ (error).published = 'no';
      throw error;
    }
    // "没有变化"也是平台回执，只有明确拒收（HTTP < 500 + 合法 JSON 4xx）时才成立；
    // 网关 502 恰好带这句话时仍按未确认处理，不能当成编辑成功。
    if (receipt.rejected && description.includes('message is not modified')) return { unchanged: true };
    const label = String(receipt.code ?? receipt.status);
    // 平台码与 HTTP 状态不一致时（例如网关用 502 包了 error_code 400）把两者都留下，方便诊断。
    const note = receipt.code !== undefined && receipt.code !== receipt.status ? `（HTTP ${String(receipt.status)}）` : '';
    const error = new Error(`Telegram ${method} 失败（${label}）：${description}${note}`);
    /** @type {any} */ (error).telegramCode = receipt.rejected ? receipt.code : undefined;
    /** @type {any} */ (error).published = receipt.published;
    throw error;
  }

  return {
    id: 'http',
    stop() {lifetime.abort();},
    longPoll: true,
    /** @param {{ offset: number, timeoutSeconds?: number, signal?: AbortSignal }} request */
    async getUpdates({ offset, timeoutSeconds = 0, signal }) {
      return await call('getUpdates', { offset, timeout: timeoutSeconds, allowed_updates: ['message', 'callback_query'] }, signal);
    },
    /** @param {{ chatId: number, threadId?: number, text: string, keyboard?: any, entities?: any[], replyTo?:string }} request */
    async sendMessage({ chatId, threadId, text, keyboard, entities, replyTo }) {
      return await call('sendMessage', {
        chat_id: chatId,
        text,
        ...(entities === undefined ? {} : { entities }),
        ...(replyTo === undefined ? {} : { reply_parameters: { message_id: Number(replyTo), allow_sending_without_reply: true } }),
        ...(threadId === undefined ? {} : { message_thread_id: threadId }),
        ...(keyboard === undefined ? {} : { reply_markup: keyboard }),
        link_preview_options: { is_disabled: true }
      });
    },
    /** @param {{ chatId: number, threadId?: number, markdown: string, keyboard?: any, replyTo?:string }} request */
    async sendRichMessage({ chatId, threadId, markdown, keyboard, replyTo }) {
      return await call('sendRichMessage', {
        chat_id: chatId,
        rich_message: { markdown },
        ...(replyTo === undefined ? {} : { reply_parameters: { message_id: Number(replyTo), allow_sending_without_reply: true } }),
        ...(threadId === undefined ? {} : { message_thread_id: threadId }),
        ...(keyboard === undefined ? {} : { reply_markup: keyboard })
      });
    },
    /** @param {{ chatId: number, messageId: number, text: string, keyboard?: any, entities?: any[], replyTo?:string }} request */
    async editMessageText({ chatId, messageId, text, keyboard, entities }) {
      return await call('editMessageText', {
        chat_id: chatId,
        message_id: messageId,
        text,
        ...(entities === undefined ? {} : { entities }),
        link_preview_options: { is_disabled: true },
        ...(keyboard === undefined ? {} : { reply_markup: keyboard })
      });
    },
    /** @param {{chatId:number,threadId?:number,draftId:number,text:string}} request */
    async sendMessageDraft({ chatId, threadId, draftId, text }) {
      return await call('sendMessageDraft', {
        chat_id: chatId, draft_id: draftId, text,
        ...(threadId === undefined ? {} : { message_thread_id: threadId })
      });
    },
    /** @param {{chatId:number,messageId:number,markdown:string,keyboard?:any}} request */
    async editRichMessage({ chatId, messageId, markdown, keyboard }) {
      return await call('editMessageText', { chat_id: chatId, message_id: messageId, rich_message: { markdown },
        ...(keyboard === undefined ? {} : { reply_markup: keyboard }) });
    },
    /** @param {{chatId:number,name:string}} request */
    async createForumTopic({ chatId, name }) {
      return await call('createForumTopic', { chat_id: chatId, name });
    },
    /** @param {{ callbackId: string, text?: string }} request */
    async answerCallbackQuery({ callbackId, text }) {
      await call('answerCallbackQuery', { callback_query_id: callbackId, ...(text === undefined ? {} : { text }) });
    },
    /**
     * 消息表情回执：emoji 为空/ null 时传空数组撤掉，其余按 Bot API 的 emoji reaction 形状。
     * @param {{ chatId: number, messageId: number, emoji?: string|null }} request
     */
    async setMessageReaction({ chatId, messageId, emoji }) {
      await call('setMessageReaction', {
        chat_id: chatId,
        message_id: messageId,
        reaction: emoji === undefined || emoji === null || emoji === '' ? [] : [{ type: 'emoji', emoji }]
      });
    },
    /**
     * 文件走 multipart（Bot API 的 sendDocument 不接受 JSON 里的本地路径）。
     * @param {{ chatId: number, threadId?: number, path: string, caption?: string }} request
     * @returns {Promise<{ message_id: number }>}
     */
    async sendDocument({ chatId, threadId, path, caption }) {
      return await uploadMedia('document', { chatId, threadId, path, caption });
    },
    /** @param {'photo'|'video'|'audio'|'voice'|'animation'|'document'} kind @param {{chatId:number,threadId?:number,path:string,caption?:string}} input */
    async sendMedia(kind, input) { return await uploadMedia(kind, input); },
    /** @param {{chatId:number,threadId?:number,files:Array<{path:string,caption?:string}>}} input */
    async sendAlbum({ chatId, threadId, files }) {
      // 本地前置校验：明确没有发出任何请求 → published 'no'（core 可以安全降级/重发）。
      if (files.length < 2 || files.length > 10) throw Object.assign(new Error('相册需要 2 到 10 个媒体文件'), { telegramCode: 400, published: /** @type {const} */ ('no') });
      // 相册只能同一种媒体：按后缀区分图片/视频；混排交给 core 降级成逐个发送。
      const kind = files.map((file) => albumKindOf(file.path)).includes('video') ? 'video' : 'photo';
      if (files.some((file) => albumKindOf(file.path) !== kind)) {
        throw Object.assign(new Error('相册不能混排图片与视频，已改为逐个发送'), { telegramCode: 400, published: /** @type {const} */ ('no') });
      }
      const limit = kind === 'video' ? 50 * 1024 * 1024 : 10 * 1024 * 1024;
      const form = new FormData();
      form.append('chat_id', String(chatId));
      if (threadId !== undefined) form.append('message_thread_id', String(threadId));
      const media = [];
      for (const [index, file] of files.entries()) {
        if ((await localSize(file.path)) > limit) {
          throw Object.assign(new Error(`相册${kind === 'video' ? '视频超过 50 MB' : '图片超过 10 MB'}`), { telegramCode: 400, published: /** @type {const} */ ('no') });
        }
        const field = kind + index;
        const bytes = await localBytes(file.path);
        form.append(field, new Blob([bytes]), basename(file.path));
        media.push({ type: kind, media: 'attach://' + field, ...(file.caption ? { caption: file.caption.slice(0, 1024) } : {}) });
      }
      form.append('media', JSON.stringify(media));
      const response = await fetchTelegram(`${apiBase}/bot${token}/sendMediaGroup`, { method: 'POST', body: form, signal: AbortSignal.timeout(timeoutMs) });
      // 502/504 之类的网关错误体不是 JSON：兜住解析失败，别把它变成 SyntaxError。
      const payload = /** @type {any} */ (await response.json().catch(() => undefined));
      if (response.ok && payload?.ok === true) return payload.result;
      const receipt = classifyReceipt(Number(response.status), payload);
      if (receipt.rejected && receipt.code === 429) {
        throw Object.assign(new Error('Telegram 相册限流'), {
          retryAfterMs: Math.max(1000, Number(payload.parameters?.retry_after ?? 1) * 1000),
          published: /** @type {const} */ ('no')
        });
      }
      throw Object.assign(new Error(`Telegram 相册发送失败（${String(receipt.code ?? receipt.status)}）`),
        receipt.rejected ? { telegramCode: receipt.code, published: /** @type {const} */ ('no') } : { published: /** @type {const} */ ('unknown') });
    },
    /** @param {{fileId:string}} request */
    async downloadFile({ fileId }) {
      const file = await call('getFile', { file_id: fileId });
      const response = await fetchTelegram(`${apiBase}/file/bot${token}/${file.file_path}`, { signal: AbortSignal.timeout(timeoutMs) });
      if (!response.ok) throw new Error(`下载文件失败：HTTP ${response.status}`);
      if (downloadDir && response.body) {
        mkdirSync(downloadDir, { recursive: true, mode: 0o700 });
        const path = join(downloadDir, randomUUID() + '.part');
        let size = 0;
        const limit = new Transform({ transform(chunk, _encoding, done) {
          size += chunk.length;
          done(size > 20 * 1024 * 1024 ? new Error('附件超过 20 MB 下载限制') : null, chunk);
        } });
        try {
          await pipeline(/** @type {any} */ (response.body), limit, createWriteStream(path, { flags: 'wx', mode: 0o600 }));
          return { sourcePath: path, name: file.file_path?.split('/').pop() };
        } catch (error) { await rm(path, { force: true }); throw error; }
      }
      const chunks = []; let total = 0;
      if (!response.body) {
        const bytes = Buffer.from(await response.arrayBuffer());
        if (bytes.length > 20 * 1024 * 1024) throw new Error('附件超过 20 MB 下载限制');
        return { bytes, name: file.file_path?.split('/').pop() };
      }
      for await (const chunk of response.body) {
        total += chunk.byteLength;
        if (total > 20 * 1024 * 1024) throw new Error('附件超过 20 MB 下载限制');
        chunks.push(Buffer.from(chunk));
      }
      return { bytes: Buffer.concat(chunks), name: file.file_path?.split('/').pop() };
    },
    /** @param {{commands:any[],scope?:any,languageCode?:string}} request */
    async setMyCommands({ commands, scope, languageCode }) {
      return await call('setMyCommands', { commands, scope, language_code: languageCode });
    },
    /** @param {{scope?:any,languageCode?:string}} [request] */
    async deleteMyCommands({ scope, languageCode } = {}) { return await call('deleteMyCommands', { scope, language_code: languageCode }); },
    /** @param {{chatId:number,threadId?:number,action?:string}} input */
    async sendChatAction({ chatId, threadId, action = 'typing' }) { return await call('sendChatAction', { chat_id: chatId, message_thread_id: threadId, action }); },
    /** @param {{chatId:number}} input */
    async getChat({ chatId }) { return await call('getChat', { chat_id: chatId }); },
    /** @param {{signal?:AbortSignal}} [options] */
    async getMe({ signal } = {}) { return await call('getMe', {}, signal); }
  };

  /** @param {'photo'|'video'|'audio'|'voice'|'animation'|'document'} kind @param {{chatId:number,threadId?:number,path:string,caption?:string}} input */
  async function uploadMedia(kind, { chatId, threadId, path, caption }) {
      if ((await localSize(path)) > 50 * 1024 * 1024) {
        const error = new Error('文件超过 50 MB 上传限制');
        /** @type {any} */ (error).telegramCode = 400;
        /** @type {any} */ (error).published = 'no';
        throw error;
      }
      const bytes = await localBytes(path);
      // Node 的 FormData/Blob 类型定义在 @types/node 里与 DOM 的构造签名不完全一致，
      // 这里只依赖运行时行为（undici 实现），类型上用 any 收口。
      const FormDataCtor = /** @type {any} */ (globalThis).FormData;
      const form = new FormDataCtor();
      form.append('chat_id', String(chatId));
      if (threadId !== undefined) form.append('message_thread_id', String(threadId));
      if (caption !== undefined) form.append('caption', caption);
      form.append(kind, new Blob([/** @type {any} */ (bytes)]), basename(path));
      const response = await fetchTelegram(`${apiBase}/bot${token}/send${kind[0].toUpperCase() + kind.slice(1)}`, {
        method: 'POST',
        body: form,
        signal: AbortSignal.timeout(timeoutMs)
      });
      /** @type {any} */
      const payload = await response.json().catch(() => undefined);
      if (response.ok && payload?.ok === true) return payload.result;
      const receipt = classifyReceipt(Number(response.status), payload);
      const description = cleanErrorText(String(payload?.description ?? ''));
      if (receipt.rejected && receipt.code === 429) {
        const retryAfter = Number(payload.parameters?.retry_after ?? 1);
        const error = new Error(`Telegram 限速：${description}`);
        /** @type {any} */ (error).retryAfterMs = Math.max(0, retryAfter * 1000);
        /** @type {any} */ (error).published = 'no';
        throw error;
      }
      const error = new Error(`Telegram 媒体发送失败（${String(receipt.code ?? receipt.status)}）：${description}`);
      /** @type {any} */ (error).telegramCode = receipt.rejected ? receipt.code : undefined;
      /** @type {any} */ (error).published = receipt.published;
      throw error;
  }
}

/**
 * 上传前的本地准备失败（文件不存在、权限、读盘错误）意味着一个字节都没发出去：
 * 带上 published 'no'，保留原始系统错误与诊断信息，让 core 可以安全重发/降级。
 * @param {unknown} error
 * @returns {Error}
 */
function asLocalFailure(error) {
  const failure = error instanceof Error ? error : new Error(String(error));
  return /** @type {any} */ (Object.assign(failure, { published: 'no' }));
}

/** @param {string} path @returns {Promise<number>} */
async function localSize(path) {
  try { return (await stat(path)).size; } catch (error) { throw asLocalFailure(error); }
}

/** @param {string} path @returns {Promise<Buffer>} */
async function localBytes(path) {
  try { return await readFile(path); } catch (error) { throw asLocalFailure(error); }
}

/**
 * 平台回执判定：只有"HTTP < 500 + 合法 JSON + payload.ok === false + 400..499"才是平台
 * **明确拒收**（published 'no'，可以安全重发）。其余——5xx、HTML/网关错误页、读不懂的
 * 响应——都可能已经落库，一律按 'unknown' 处理，且不赋可信的 telegramCode。
 * @param {number} status HTTP 状态码
 * @param {any} payload 解析成功的 JSON；解析失败传 undefined
 * @returns {{code:number|undefined,status:number,rejected:boolean,published:'no'|'unknown'}}
 */
function classifyReceipt(status, payload) {
  const parsed = payload !== undefined && payload !== null && typeof payload === 'object';
  const platformCode = parsed && Number.isFinite(Number(payload.error_code)) ? Number(payload.error_code) : undefined;
  const code = platformCode ?? (Number.isFinite(status) && status >= 400 ? status : undefined);
  const rejected = parsed && payload.ok === false && status < 500
    && code !== undefined && code >= 400 && code < 500;
  return { code, status, rejected, published: rejected ? 'no' : 'unknown' };
}

/** 视频相册的后缀（其余按图片处理，与单条 media 的上传类型判断保持一致）。 @param {string} path */
function albumKindOf(path) {
  const extension = extname(path).toLowerCase();
  return extension === '.mp4' || extension === '.mov' ? 'video' : 'photo';
}

/**
 * 把脚本化的简写转成 Telegram 形状的 update，让归一化路径被真实覆盖。
 * @param {any} parsed
 * @param {{ files: Map<string, { bytes: Buffer, name?: string }>, updateId: number }} context
 * @returns {any}
 */
function scriptedToUpdate(parsed, { files, updateId }) {
  if (parsed.message !== undefined || parsed.callback_query !== undefined) return parsed;
  if (parsed.text === undefined && parsed.callback === undefined) return {};
  if (parsed.callback !== undefined) {
    return {
      callback_query: {
        id: parsed.callback.id ?? `sim-cb-${updateId}`,
        from: { id: parsed.userId ?? 0 },
        data: parsed.callback.data ?? '',
        message: {
          message_id: updateId,
          chat: { id: parsed.chatId ?? 0, type: parsed.chatType ?? 'private', ...(parsed.isForum === true ? { is_forum: true } : {}) },
          ...(parsed.threadId === undefined ? {} : { message_thread_id: parsed.threadId })
        }
      }
    };
  }
  /** @type {any} */
  const message = {
    message_id: updateId,
    from: { id: parsed.userId ?? 0 },
    chat: { id: parsed.chatId ?? 0, type: parsed.chatType ?? 'private', ...(parsed.isForum === true ? { is_forum: true } : {}) },
    date: Math.trunc(Date.now() / 1000),
    text: parsed.text ?? ''
  };
  if (parsed.threadId !== undefined) {
    message.message_thread_id = parsed.threadId;
    message.is_topic_message = true;
  }
  for (const attachment of parsed.attachments ?? []) {
    const fileId = `sim-${updateId}-${attachment.kind}-${files.size}`;
    files.set(fileId, {
      bytes: Buffer.from(attachment.data_base64 ?? '', 'base64'),
      ...(attachment.name === undefined ? {} : { name: attachment.name })
    });
    if (attachment.kind === 'photo') message.photo = [{ file_id: fileId, file_size: files.get(fileId)?.bytes.byteLength ?? 0 }];
    else if (attachment.kind === 'document') message.document = { file_id: fileId, file_name: attachment.name, file_size: files.get(fileId)?.bytes.byteLength ?? 0 };
    else if (attachment.kind === 'voice') message.voice = { file_id: fileId, file_size: files.get(fileId)?.bytes.byteLength ?? 0 };
    else if (attachment.kind === 'audio') message.audio = { file_id: fileId, file_name: attachment.name, file_size: files.get(fileId)?.bytes.byteLength ?? 0 };
    else if (attachment.kind === 'video') message.video = { file_id: fileId, file_name: attachment.name, file_size: files.get(fileId)?.bytes.byteLength ?? 0 };
  }
  return { message };
}

/**
 * @param {string[]} lines
 * @param {number} messageId
 * @returns {any}
 */
function lastFor(lines, messageId) {
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      const entry = JSON.parse(lines[index]);
      if (entry.messageId === messageId) return entry;
    } catch {
      /* 跳过坏行 */
    }
  }
  return undefined;
}

/**
 * @param {string} outboxPath
 * @returns {number}
 */
function readMessageCounter(outboxPath) {
  if (!existsSync(outboxPath)) return 0;
  let max = 0;
  for (const line of readFileSync(outboxPath, 'utf8').split('\n')) {
    if (line.trim() === '') continue;
    try {
      const entry = JSON.parse(line);
      if (typeof entry.messageId === 'number' && entry.messageId > max) max = entry.messageId;
    } catch {
      /* 坏行不影响计数 */
    }
  }
  return max;
}
