import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { createProxyFetch } from '@junjiangao/assistant-runtime/proxy';

/**
 * 三种传输（设计文档 §8.1）。形状对齐 channel-telegram 的 transport：
 * `sendMessage` / `sendDocument` / `downloadFile` / `probe`，占位符模式另有 `pull`。
 *
 * - `simulated`：本地 inbox/outbox JSONL，用于离线测试与验收；
 * - `wecom`：企业微信自建应用官方 API（gettoken 缓存、message/send、media/upload、media/get）；
 * - `bridge`：本机微信桥接进程的极简 HTTP JSON 协议，与 DSH（以及掉线/风控）解耦。
 *
 * 三者都不碰路由、去重、账本——那是 channel-core 的事。
 */

/** 企业微信频控/限流错误码：可重试，带 retryAfterMs 交给 core 的限速器。 */
const RETRYABLE_ERRCODES = new Set([45009, 45033, 45047, -1]);
/** access_token 失效。 */
const TOKEN_ERRCODES = new Set([40014, 42001, 40001]);

/**
 * @typedef {object} WecomTransport
 * @property {string} id
 * @property {(event: import('@junjiangao/channel-core').InboundEvent, queued:boolean) => import('@junjiangao/channel-core').NativeReply | undefined} [openReply]
 * @property {(input: { chatId: string, text: string, proactive?:boolean }) => Promise<{ message_id: string }>} sendMessage
 * @property {(input: { chatId: string, path: string, caption?: string, proactive?:boolean, sha256?:string }) => Promise<{ message_id: string }>} [sendDocument]
 * @property {(input: { fileId: string }) => Promise<{ bytes: Buffer, name?: string }>} downloadFile
 * @property {() => Promise<{ ok: boolean, detail?: string }>} probe
 * @property {(() => Promise<any[]>) | undefined} [pull]
 * @property {() => void} [stop]
 */

/**
 * 占位符传输：`<dir>/inbox.jsonl` 每行一条简化 JSON，出站写 `<dir>/outbox.jsonl`。
 * @param {{ dir: string }} options
 * @returns {WecomTransport}
 */
export function createSimulatedTransport({ dir }) {
  const inboxPath = join(dir, 'inbox.jsonl');
  const outboxPath = join(dir, 'outbox.jsonl');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!existsSync(inboxPath)) writeFileSync(inboxPath, '', { mode: 0o600 });
  if (!existsSync(outboxPath)) writeFileSync(outboxPath, '', { mode: 0o600 });
  /** @type {Map<string, { bytes: Buffer, name?: string }>} */
  const files = new Map();
  let index = 0;
  let counter = 0;

  /** @param {any} entry */
  const append = (entry) => {
    writeFileSync(outboxPath, JSON.stringify({ ts: Date.now(), ...entry }) + '\n', { flag: 'a', mode: 0o600 });
  };

  return {
    id: 'simulated',
    async sendMessage({ chatId, text }) {
      counter += 1;
      const message_id = 'sim-' + String(counter);
      append({ kind: 'send', chatId, text, messageId: message_id });
      return { message_id };
    },
    async sendDocument({ chatId, path, caption }) {
      counter += 1;
      const message_id = 'sim-doc-' + String(counter);
      append({ kind: 'document', chatId, path, ...(caption === undefined ? {} : { caption }), messageId: message_id });
      return { message_id };
    },
    async downloadFile({ fileId }) {
      const file = files.get(fileId);
      if (file === undefined) throw new Error('channel-wecom: 占位符里没有这个媒体 ' + fileId);
      return file;
    },
    async probe() {
      return { ok: true, detail: '占位符传输（' + inboxPath + '）' };
    },
    /**
     * 读出尚未处理的行；每条都补上稳定的 `id` 与可下载的附件 URL。
     * @returns {Promise<any[]>}
     */
    async pull() {
      const lines = readFileSync(inboxPath, 'utf8').split('\n').filter((line) => line.trim() !== '');
      const start = index;
      const fresh = lines.slice(start);
      index = lines.length;
      return fresh.map((line, offset) => {
        /** @type {any} */
        let parsed;
        try {
          parsed = JSON.parse(line);
        } catch {
          return { id: 'sim-invalid-' + String(start + offset), userId: '', text: '' };
        }
        const id = typeof parsed?.id === 'string' && parsed.id !== '' ? parsed.id : 'sim-' + String(start + offset);
        /** @type {any[]} */
        const attachments = [];
        for (const [position, attachment] of (Array.isArray(parsed?.attachments) ? parsed.attachments : []).entries()) {
          const bytes = typeof attachment?.data_base64 === 'string' ? Buffer.from(attachment.data_base64, 'base64') : undefined;
          if (bytes === undefined) {
            if (typeof attachment?.url === 'string') attachments.push({ kind: attachment.kind, url: attachment.url, ...(attachment.name === undefined ? {} : { name: attachment.name }) });
            continue;
          }
          const key = 'sim://' + id + '/' + String(position);
          files.set(key, { bytes, ...(attachment.name === undefined ? {} : { name: attachment.name }) });
          attachments.push({
            kind: attachment.kind,
            url: key,
            ...(attachment.name === undefined ? {} : { name: attachment.name }),
            // 占位符里也可以直接给转写（模拟企业微信的 Recognition），归一化会原样带过去。
            ...(typeof attachment.transcript === 'string' ? { transcript: attachment.transcript } : {})
          });
        }
        return {
          id,
          userId: parsed?.userId,
          ...(parsed?.chatId === undefined ? {} : { chatId: parsed.chatId }),
          text: parsed?.text ?? '',
          ...(attachments.length === 0 ? {} : { attachments }),
          ...(typeof parsed?.ts === 'number' ? { ts: parsed.ts } : {})
        };
      });
    }
  };
}

/**
 * 企业微信自建应用传输。
 *
 * access_token 是**进程级共享**的：企业微信对该接口有频控，所有出站请求复用同一份缓存，
 * 并且用 single-flight 的 promise 避免并发首调打出多次 gettoken。
 * @param {object} options
 * @param {import('./config.js').WecomConfig} options.config
 * @param {typeof fetch} [options.fetchImpl]
 * @param {{ now: () => number }} [options.clock]
 * @param {{ warn?: (m: string) => void }} [options.logger]
 * @param {() => 'text'|'markdown'} [options.msgFormat] 动态读取当前格式：控制台切换后下一条消息即生效
 * @returns {WecomTransport & { invalidateToken: () => void }}
 */
export function createWecomTransport({ config, fetchImpl, clock = { now: () => Date.now() }, logger,
  msgFormat = () => config.msgFormat }) {
  // 未显式传入 fetchImpl 时按配置决定：有代理走代理，没有代理就是原来的全局 fetch。
  const requests = stoppableFetch(fetchImpl ?? createProxyFetch(config.proxy));
  const doFetch = requests.fetch;
  const base = config.apiBase.replace(/\/$/u, '');
  /** @type {{ token: string, expiresAt: number } | undefined} */
  let cached;
  /** @type {Promise<string> | undefined} */
  let inflight;

  /**
   * @param {string} path
   * @param {{ method?: string, body?: any, headers?: Record<string, string>, raw?: boolean }} [init]
   * @returns {Promise<any>}
   */
  async function call(path, init = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), config.timeoutMs);
    timer.unref?.();
    try {
      const response = await doFetch(base + path, {
        method: init.method ?? 'GET',
        ...(init.body === undefined ? {} : { body: init.body }),
        ...(init.headers === undefined ? {} : { headers: init.headers }),
        signal: controller.signal
      });
      if (init.raw === true) return response;
      const text = await response.text();
      // 4xx 是平台明确拒收（可安全重发）；5xx 可能已经处理过，按"未确认"处理。
      if (!response.ok) throw Object.assign(
        new Error('channel-wecom: HTTP ' + String(response.status) + '：' + clip(text)),
        { published: /** @type {'no'|'unknown'} */ (response.status >= 400 && response.status < 500 ? 'no' : 'unknown') });
      try {
        return JSON.parse(text);
      } catch {
        // 拿到了响应但读不懂：结果未知，绝不当成"没发出去"。
        throw Object.assign(new Error('channel-wecom: 接口返回的不是 JSON：' + clip(text)), { published: /** @type {const} */ ('unknown') });
      }
    } finally {
      clearTimeout(timer);
    }
  }

  /** @returns {Promise<string>} */
  async function getToken() {
    if (cached !== undefined && cached.expiresAt > clock.now()) return cached.token;
    if (inflight !== undefined) return await inflight;
    inflight = (async () => {
      const url = '/cgi-bin/gettoken?corpid=' + encodeURIComponent(config.corpId) + '&corpsecret=' + encodeURIComponent(config.corpSecret);
      const result = await call(url);
      if (result?.errcode !== 0 || typeof result?.access_token !== 'string') {
        // 取 token 失败发生在任何消息出站之前：平台明确拒绝，没发出任何东西。
        throw Object.assign(
          new Error('channel-wecom: gettoken 失败：' + String(result?.errcode) + ' ' + String(result?.errmsg ?? '')),
          { published: /** @type {const} */ ('no') });
      }
      const expiresIn = typeof result.expires_in === 'number' ? result.expires_in : 7200;
      // 提前两分钟过期：宁可多取一次，也不要在时钟/网络抖动时用到刚失效的 token。
      cached = { token: result.access_token, expiresAt: clock.now() + Math.max(60, expiresIn - 120) * 1000 };
      return cached.token;
    })();
    try {
      return await inflight;
    } finally {
      inflight = undefined;
    }
  }

  /**
   * 带 token 的 JSON 调用；token 失效时清缓存重试一次。
   * @param {string} path
   * @param {any} body
   * @returns {Promise<any>}
   */
  async function callWithToken(path, body) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const token = await getToken();
      const result = await call(path + (path.includes('?') ? '&' : '?') + 'access_token=' + encodeURIComponent(token), {
        method: 'POST',
        body: JSON.stringify(body),
        headers: { 'content-type': 'application/json' }
      });
      // 回执必须是有限数值型 errcode：Number(null)/Number(false) 都会变成 0，
      // 直接 Number() 会把"读不懂的回执"误判成发送成功。
      if (typeof result?.errcode !== 'number' || !Number.isFinite(result.errcode)) {
        throw Object.assign(new Error('channel-wecom: 接口回执缺少 errcode，发送结果无法确认'), { published: /** @type {const} */ ('unknown') });
      }
      if (result.errcode === 0) return result;
      const errcode = result.errcode;
      if (attempt === 0 && TOKEN_ERRCODES.has(errcode)) {
        cached = undefined;
        logger?.warn?.('channel-wecom: access_token 失效（' + String(errcode) + '），已刷新后重试');
        continue;
      }
      throw apiError(errcode, result?.errmsg);
    }
    throw new Error('channel-wecom: 接口调用重试后仍然失败');
  }

  return {
    id: 'wecom',
    stop: requests.stop,
    async sendMessage({ chatId, text }) {
      // 每次发送都重新读取格式：Web 控制台切换后不需要重启进程或重建传输。
      // markdown 不支持表格/代码块，渲染层仍按纯文本生成正文，这里只换 msgtype。
      const format = msgFormat() === 'markdown' ? 'markdown' : 'text';
      const result = await callWithToken('/cgi-bin/message/send', {
        touser: chatId,
        msgtype: format,
        agentid: config.agentId,
        [format]: { content: text }
      });
      return { message_id: String(result.msgid ?? 'wecom-' + String(clock.now())) };
    },
    async sendDocument({ chatId, path, sha256 }) {
      const bytes = readFileSync(path);
      if (sha256 && createHash('sha256').update(bytes).digest('hex') !== sha256) {
        throw Object.assign(Error('channel-wecom: 附件内容已变更'), { published: 'no', code: 'WECOM_DOCUMENT_CHANGED' });
      }
      const FormDataCtor = /** @type {any} */ (globalThis).FormData;
      const BlobCtor = /** @type {any} */ (globalThis).Blob;
      const token = await getToken();
      const form = new FormDataCtor();
      form.append('media', new BlobCtor([/** @type {any} */ (bytes)]), basename(path));
      const response = await call('/cgi-bin/media/upload?access_token=' + encodeURIComponent(token) + '&type=file', { method: 'POST', body: form, raw: true });
      const upload = JSON.parse(await response.text());
      if (upload?.errcode !== 0 || typeof upload?.media_id !== 'string') {
        throw apiError(Number(upload?.errcode), upload?.errmsg);
      }
      const result = await callWithToken('/cgi-bin/message/send', {
        touser: chatId,
        msgtype: 'file',
        agentid: config.agentId,
        file: { media_id: upload.media_id }
      });
      return { message_id: String(result.msgid ?? 'wecom-file-' + String(clock.now())) };
    },
    async downloadFile({ fileId }) {
      const token = await getToken();
      const response = await call('/cgi-bin/media/get?access_token=' + encodeURIComponent(token) + '&media_id=' + encodeURIComponent(fileId), { raw: true });
      const type = response.headers.get('content-type') ?? '';
      if (type.includes('application/json')) {
        const text = await response.text();
        let payload;
        try {
          payload = JSON.parse(text);
        } catch {
          throw new Error('channel-wecom: media/get 返回了无法解析的 JSON：' + clip(text));
        }
        throw apiError(Number(payload?.errcode), payload?.errmsg);
      }
      const bytes = Buffer.from(await response.arrayBuffer());
      const disposition = response.headers.get('content-disposition') ?? '';
      const name = /filename="?([^";]+)"?/iu.exec(disposition)?.[1];
      return { bytes, ...(name === undefined ? {} : { name }) };
    },
    async probe() {
      try {
        await getToken();
        return { ok: true, detail: '企业微信 corpId=' + config.corpId + ' agentId=' + String(config.agentId) };
      } catch (error) {
        return { ok: false, detail: error instanceof Error ? error.message : String(error) };
      }
    },
    invalidateToken() {
      cached = undefined;
    }
  };
}

/**
 * 桥接传输：把出站请求 POST 给本机桥接进程；附件按 URL 取回。
 * @param {object} options
 * @param {import('./config.js').WecomConfig} options.config
 * @param {typeof fetch} [options.fetchImpl]
 * @returns {WecomTransport}
 */
export function createBridgeTransport({ config, fetchImpl }) {
  const requests = stoppableFetch(fetchImpl ?? createProxyFetch(config.proxy));
  const doFetch = requests.fetch;
  const sendUrl = config.bridge.sendUrl;
  const headers = {
    'content-type': 'application/json',
    ...(config.bridge.key === '' ? {} : { authorization: 'Bearer ' + config.bridge.key })
  };

  /** @param {any} body @returns {Promise<any>} */
  async function post(body) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), config.timeoutMs);
    timer.unref?.();
    try {
      const response = await doFetch(sendUrl, { method: 'POST', headers, body: JSON.stringify(body), signal: controller.signal });
      const text = await response.text();
      // 桥接进程就是"平台"的代言人：4xx 明确没发；5xx 可能已经投给企业微信，按未确认算。
      if (!response.ok) throw Object.assign(
        new Error('channel-wecom: 桥接进程返回 HTTP ' + String(response.status) + '：' + clip(text)),
        { published: /** @type {'no'|'unknown'} */ (response.status >= 400 && response.status < 500 ? 'no' : 'unknown') });
      if (text.trim() === '') return {};
      try {
        return JSON.parse(text);
      } catch {
        throw Object.assign(new Error('channel-wecom: 桥接进程返回的不是 JSON：' + clip(text)), { published: /** @type {const} */ ('unknown') });
      }
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    id: 'bridge',
    stop: requests.stop,
    async sendMessage({ chatId, text }) {
      const result = await post({ kind: 'text', chatId, text });
      return { message_id: String(result?.id ?? 'bridge-' + String(Date.now())) };
    },
    async sendDocument({ chatId, path, caption }) {
      const result = await post({ kind: 'file', chatId, path, ...(caption === undefined ? {} : { caption }) });
      return { message_id: String(result?.id ?? 'bridge-file-' + String(Date.now())) };
    },
    async downloadFile({ fileId }) {
      let parsed;
      try {
        parsed = new URL(fileId);
      } catch {
        throw new Error('channel-wecom: 桥接附件不是合法 URL：' + fileId);
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('channel-wecom: 桥接附件只支持 http(s)：' + fileId);
      }
      const response = await doFetch(parsed, {
        headers: config.bridge.key === '' ? {} : { authorization: 'Bearer ' + config.bridge.key }
      });
      if (!response.ok) throw new Error('channel-wecom: 附件下载失败 HTTP ' + String(response.status));
      const bytes = Buffer.from(await response.arrayBuffer());
      const disposition = response.headers.get('content-disposition') ?? '';
      const name = /filename="?([^";]+)"?/iu.exec(disposition)?.[1] ?? basename(parsed.pathname);
      return { bytes, name };
    },
    async probe() {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), config.timeoutMs);
      timer.unref?.();
      try {
        const response = await doFetch(sendUrl, { method: 'GET', headers, signal: controller.signal });
        return response.status < 500
          ? { ok: true, detail: '桥接进程可达（' + sendUrl + '）' }
          : { ok: false, detail: '桥接进程 HTTP ' + String(response.status) };
      } catch (error) {
        return { ok: false, detail: error instanceof Error ? error.message : String(error) };
      } finally {
        clearTimeout(timer);
      }
    }
  };
}

/** Bound every request, including downloads and probes, to this transport instance.
 * @param {typeof fetch} fetcher */
function stoppableFetch(fetcher) {
  const lifetime=new AbortController();
  return {
    stop:()=>lifetime.abort(),
    /** @type {typeof fetch} */
    fetch:async(input,init={})=>{
      lifetime.signal.throwIfAborted();
      return await fetcher(input,{...init,signal:AbortSignal.any([lifetime.signal,...(init.signal ? [init.signal]:[])])});
    }
  };
}

/**
 * 企业微信错误码 → 异常。频控类错误带上 `retryAfterMs`，core 的限速器会据此重排队。
 * @param {number} errcode
 * @param {unknown} errmsg
 * @returns {Error}
 */
export function apiError(errcode, errmsg) {
  const message = 'channel-wecom: 接口错误 ' + String(errcode) + ' ' + String(errmsg ?? '');
  const error = new Error(message);
  // 业务错误码 = 平台明确拒绝这次调用：这条消息没发出去，core 可以安全重发。
  // 没有数值型 errcode 时不是"明确拒绝"，只能按回执未确认处理（不能标 'no' 后盲目重发）。
  // 只接受有限数值型 errcode：null/false/'0' 之类不是平台业务码，不能标成"明确拒绝"。
  const finite = typeof errcode === 'number' && Number.isFinite(errcode);
  Object.assign(error, { published: /** @type {'no'|'unknown'} */ (finite ? 'no' : 'unknown') });
  if (finite && RETRYABLE_ERRCODES.has(errcode)) {
    Object.assign(error, { code: 'WECOM_RATE_LIMITED', retryAfterMs: errcode === 45033 ? 5000 : 1000 });
  }
  return error;
}

/** @param {string} text @returns {string} */
function clip(text) {
  const trimmed = text.trim();
  return trimmed.length <= 200 ? trimmed : trimmed.slice(0, 200) + '…';
}
