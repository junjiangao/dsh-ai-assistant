import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { createProxyFetch } from '@junjiangao/assistant-runtime/proxy';

/** 企业微信频控/限流错误码：可重试，带 retryAfterMs 交给 core 的限速器。 */
const RETRYABLE_ERRCODES = new Set([45009, 45033, 45047, -1]);
/** access_token 失效。 */
const TOKEN_ERRCODES = new Set([40014, 42001, 40001]);

/**
 * @typedef {object} WecomTransport
 * @property {(input: { chatId: string, text: string, group?:boolean }) => Promise<{ message_id: string }>} sendMessage
 * @property {(input: { chatId: string, path: string, name?: string, group?:boolean, sha256?:string }) => Promise<{ message_id: string }>} sendDocument
 * @property {(input: { fileId: string }) => Promise<{ bytes: Buffer, name?: string, mime?:string }>} downloadFile
 * @property {() => void} stop
 */

/**
 * 企业微信自建应用传输。
 *
 * access_token 是单个 Connector 实例内共享的：企业微信对该接口有频控，所有出站请求复用同一份缓存，
 * 并且用 single-flight 的 promise 避免并发首调打出多次 gettoken。
 * @param {object} options
 * @param {import('./config.js').WecomConfig} options.config
 * @param {typeof fetch} [options.fetchImpl]
 * @param {{ now: () => number }} [options.clock]
 * @returns {WecomTransport}
 */
export function createWecomTransport({ config, fetchImpl, clock = { now: () => Date.now() } }) {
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
        signal: controller.signal, redirect: 'error'
      });
      if (init.raw === true && response.ok) return response;
      const text = await response.text();
      // 4xx 是平台明确拒收（可安全重发）；5xx 可能已经处理过，按"未确认"处理。
      if (!response.ok) throw Object.assign(
        new Error('channel-wecom: HTTP ' + String(response.status)),
        { published: /** @type {'no'|'unknown'} */ (response.status >= 400 && response.status < 500 ? 'no' : 'unknown') });
      try {
        return JSON.parse(text);
      } catch {
        // 拿到了响应但读不懂：结果未知，绝不当成"没发出去"。
        throw Object.assign(new Error('channel-wecom: 接口返回的不是 JSON'), { published: /** @type {const} */ ('unknown') });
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
          new Error('channel-wecom: gettoken 失败：' + String(result?.errcode)),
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
        continue;
      }
      throw apiError(errcode);
    }
    throw new Error('channel-wecom: 接口调用重试后仍然失败');
  }

  return {
    stop: requests.stop,
    async sendMessage({ chatId, text }) {
      const format = config.msgFormat;
      const result = await callWithToken('/cgi-bin/message/send', {
        touser: chatId,
        msgtype: format,
        agentid: config.agentId,
        [format]: { content: text }
      });
      return receipt(result);
    },
    async sendDocument({ chatId, path, sha256, name }) {
      const bytes = readFileSync(path);
      if (sha256 && createHash('sha256').update(bytes).digest('hex') !== sha256) {
        throw Object.assign(Error('channel-wecom: 附件内容已变更'), { published: 'no', code: 'WECOM_DOCUMENT_CHANGED' });
      }
      const FormDataCtor = /** @type {any} */ (globalThis).FormData;
      const BlobCtor = /** @type {any} */ (globalThis).Blob;
      const token = await getToken();
      const form = new FormDataCtor();
      form.append('media', new BlobCtor([/** @type {any} */ (bytes)]), basename(name || path));
      const response = await call('/cgi-bin/media/upload?access_token=' + encodeURIComponent(token) + '&type=file', { method: 'POST', body: form, raw: true });
      const upload = JSON.parse(await response.text());
      if (upload?.errcode !== 0 || typeof upload?.media_id !== 'string') {
        throw apiError(upload?.errcode);
      }
      const result = await callWithToken('/cgi-bin/message/send', {
        touser: chatId,
        msgtype: 'file',
        agentid: config.agentId,
        file: { media_id: upload.media_id }
      });
      return receipt(result);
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
          throw new Error('channel-wecom: media/get 返回了无法解析的 JSON');
        }
        throw apiError(payload?.errcode);
      }
      const bytes = Buffer.from(await response.arrayBuffer());
      const disposition = response.headers.get('content-disposition') ?? '';
      const name = /filename="?([^";]+)"?/iu.exec(disposition)?.[1];
      return { bytes, mime: type.split(';')[0], ...(name === undefined ? {} : { name }) };
    },
  };
}

/** Bound every request, including downloads, to this transport instance.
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
 * @returns {Error}
 */
export function apiError(errcode) {
  const message = 'channel-wecom: 接口错误 ' + String(errcode);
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

/** @param {any} result */
function receipt(result) {
  if (result.invaliduser || result.unlicenseduser) {
    throw Object.assign(new Error('企业微信拒收：接收人不可用'), { published: 'no' });
  }
  if (typeof result.msgid !== 'string' || !result.msgid.trim()) {
    throw Object.assign(new Error('企业微信未返回消息编号'), { published: 'unknown', acceptedWithoutId:true });
  }
  return { message_id: result.msgid };
}
