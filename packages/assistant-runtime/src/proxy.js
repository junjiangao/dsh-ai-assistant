import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { connect as tlsConnect } from 'node:tls';

/**
 * 校验并规范化代理 URL；空值返回 undefined。
 * 仅允许 http:// 与 https:// 代理。
 *
 * @param {unknown} raw
 * @param {string} [envName]
 * @returns {string | undefined}
 */
export function parseProxyUrl(raw, envName = 'proxy') {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') {
    throw new Error(`${envName} 必须是字符串`);
  }
  const trimmed = raw.trim();
  if (trimmed === '') return undefined;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${envName} 不是有效的代理 URL`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`${envName} 仅支持 http:// 或 https:// 代理（收到 ${parsed.protocol}）`);
  }
  return parsed.toString();
}

/**
 * 隐藏代理 URL 中的认证信息，用于日志和诊断展示。
 * @param {string | undefined} proxyUrl
 * @returns {string}
 */
export function maskProxyUrl(proxyUrl) {
  if (!proxyUrl) return '';
  try {
    const parsed = new URL(proxyUrl);
    const hasAuth = parsed.username !== '' || parsed.password !== '';
    return `${parsed.protocol}//${hasAuth ? '[REDACTED]@' : ''}${parsed.host}`;
  } catch {
    return '[REDACTED]';
  }
}

/** @param {URL} proxy */
function proxyAuthHeader(proxy) {
  if (proxy.username === '' && proxy.password === '') return undefined;
  const user = decodeURIComponent(proxy.username);
  const pass = decodeURIComponent(proxy.password);
  return 'Basic ' + Buffer.from(`${user}:${pass}`).toString('base64');
}

/** @param {URL} url */
function defaultPortFor(url) {
  if (url.port !== '') return Number(url.port);
  return url.protocol === 'https:' || url.protocol === 'wss:' ? 443 : 80;
}

/**
 * 给发生在“任何 HTTP 请求字节写入之前”的错误打上只读标记 `beforeRequestWrite: true`。
 * 一旦进入发送 HTTP 请求阶段，绝不调用此函数。
 *
 * @param {unknown} err
 * @returns {Error}
 */
function markBeforeRequestWrite(err) {
  const base = err instanceof Error ? err : new Error(String(err));
  const target = Object.isExtensible(base) ? base : new Error(base.message, { cause: base });
  if (!Object.prototype.hasOwnProperty.call(target, 'beforeRequestWrite')) {
    Object.defineProperty(target, 'beforeRequestWrite', {
      value: true,
      enumerable: true,
      writable: false,
      configurable: false
    });
  }
  return target;
}

/**
 * 判断错误是否明确发生在任何 HTTP 请求字节写入之前。
 * @param {unknown} error
 * @returns {boolean}
 */
export function isBeforeRequestWrite(error) {
  return typeof error === 'object' && error !== null && /** @type {any} */ (error).beforeRequestWrite === true;
}

/**
 * 通过 HTTP/HTTPS 代理向目标 `host:port` 建立 CONNECT 隧道。
 * @param {URL} proxy
 * @param {string} authority
 * @param {AbortSignal} [signal]
 * @returns {Promise<import('node:net').Socket>}
 */
function openConnectTunnel(proxy, authority, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(markBeforeRequestWrite(signal.reason instanceof Error ? signal.reason : new Error('aborted')));
      return;
    }
    const requester = proxy.protocol === 'https:' ? httpsRequest : httpRequest;
    const auth = proxyAuthHeader(proxy);
    const req = requester({
      host: proxy.hostname,
      port: defaultPortFor(proxy),
      method: 'CONNECT',
      path: authority,
      headers: {
        Host: authority,
        ...(auth === undefined ? {} : { 'Proxy-Authorization': auth })
      }
    });
    let settled = false;
    const fail = (/** @type {unknown} */ err) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      reject(markBeforeRequestWrite(err));
    };
    const onAbort = () => {
      if (settled) return;
      const reason = signal?.reason instanceof Error ? signal.reason : new Error('aborted');
      req.destroy(reason);
      fail(reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    req.once('connect', (response, socket, head) => {
      signal?.removeEventListener('abort', onAbort);
      if (settled) {
        socket.destroy();
        return;
      }
      if (response.statusCode !== 200) {
        socket.destroy();
        fail(new Error(`代理 CONNECT 失败：HTTP ${String(response.statusCode)}`));
        return;
      }
      settled = true;
      if (head.length > 0) socket.unshift(head);
      resolve(socket);
    });
    req.once('error', fail);
    req.once('close', () => {
      fail(new Error('代理 CONNECT 隧道在建立前已关闭'));
    });
    req.end();
  });
}

/**
 * 在已建立的 CONNECT 隧道上完成 TLS 握手；握手完成前尚未写入任何目标 HTTP 请求字节。
 * @param {import('node:net').Socket} tunnel
 * @param {string} hostname
 * @param {AbortSignal} [signal]
 * @param {import('node:tls').ConnectionOptions} [tlsOptions]
 * @returns {Promise<import('node:tls').TLSSocket>}
 */
function openTlsOverTunnel(tunnel, hostname, signal, tlsOptions) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      tunnel.destroy();
      reject(markBeforeRequestWrite(signal.reason instanceof Error ? signal.reason : new Error('aborted')));
      return;
    }
    /** @type {import('node:tls').TLSSocket} */
    let tlsSocket;
    try {
      tlsSocket = tlsConnect({
        ...tlsOptions,
        socket: tunnel,
        ...(isIP(hostname) ? {} : { servername: hostname })
      });
    } catch (err) {
      tunnel.destroy();
      reject(markBeforeRequestWrite(err));
      return;
    }
    let settled = false;
    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
      tlsSocket.removeListener('secureConnect', onSecureConnect);
      tlsSocket.removeListener('error', onError);
      tlsSocket.removeListener('close', onClose);
    };
    const fail = (/** @type {unknown} */ err) => {
      if (settled) return;
      settled = true;
      cleanup();
      tlsSocket.destroy();
      reject(markBeforeRequestWrite(err));
    };
    const onAbort = () => fail(signal?.reason instanceof Error ? signal.reason : new Error('aborted'));
    const onError = (/** @type {Error} */ err) => fail(err);
    const onClose = () => fail(new Error('TLS 握手完成前连接已关闭'));
    const onSecureConnect = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(tlsSocket);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    tlsSocket.once('secureConnect', onSecureConnect);
    tlsSocket.once('error', onError);
    tlsSocket.once('close', onClose);
  });
}

/**
 * @param {any} initHeaders
 * @returns {Record<string, string>}
 */
function normalizeHeaders(initHeaders) {
  /** @type {Record<string, string>} */
  const out = {};
  if (!initHeaders) return out;
  new Headers(initHeaders).forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

/**
 * @param {any} body
 * @param {Record<string, string>} headers
 * @returns {Promise<Buffer | undefined>}
 */
async function serializeBody(body, headers) {
  if (body === undefined || body === null) return undefined;
  if (typeof body === 'string') return Buffer.from(body);
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  const probe = new Response(body);
  const contentType = probe.headers.get('content-type');
  if (contentType !== null && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
    headers['content-type'] = contentType;
  }
  return Buffer.from(await probe.arrayBuffer());
}

/**
 * @param {Record<string, string | string[] | undefined>} rawHeaders
 * @returns {Headers}
 */
function toFetchHeaders(rawHeaders) {
  const headers = new Headers();
  for (const [key, value] of Object.entries(rawHeaders)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else {
      headers.set(key, value);
    }
  }
  return headers;
}

/**
 * 构造走指定 HTTP/HTTPS 代理的 `fetch` 实现；未配置代理时直接返回 `fallbackFetch`。
 *
 * @param {string | undefined} proxyUrl
 * @param {{ fallbackFetch?: typeof fetch, tlsOptions?: import('node:tls').ConnectionOptions }} [options]
 * @returns {typeof fetch}
 */
export function createProxyFetch(proxyUrl, { fallbackFetch = fetch, tlsOptions } = {}) {
  const normalized = parseProxyUrl(proxyUrl);
  if (normalized === undefined) return fallbackFetch;
  const proxy = new URL(normalized);

  /** @type {typeof fetch} */
  return async function proxyFetch(input, init = {}) {
    const reqObj = input instanceof Request ? input : undefined;
    const url = new URL(reqObj ? reqObj.url : String(input));
    const method = (init.method ?? reqObj?.method ?? 'GET').toUpperCase();
    const signal = init.signal ?? reqObj?.signal;
    const redirect = init.redirect ?? 'follow';
    const headers = normalizeHeaders(init.headers ?? reqObj?.headers);
    const bodyBuffer = await serializeBody(init.body ?? (reqObj && reqObj.body !== null ? await reqObj.arrayBuffer() : undefined), headers);
    if (bodyBuffer !== undefined && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-length')) {
      headers['content-length'] = String(bodyBuffer.byteLength);
    }

    if (url.protocol === 'http:') {
      const requester = proxy.protocol === 'https:' ? httpsRequest : httpRequest;
      const auth = proxyAuthHeader(proxy);
      if (auth !== undefined) headers['proxy-authorization'] = auth;
      if (!Object.keys(headers).some((k) => k.toLowerCase() === 'host')) {
        headers.host = url.host;
      }
      return await new Promise((resolve, reject) => {
        const req = requester({
          host: proxy.hostname,
          port: defaultPortFor(proxy),
          method,
          path: url.toString(),
          headers,
          signal: signal ?? undefined
        }, (res) => {
          const status = res.statusCode ?? 500;
          if (redirect === 'error' && status >= 300 && status < 400) {
            res.resume();
            reject(new Error(`unexpected redirect: HTTP ${String(status)}`));
            return;
          }
          /** @type {Buffer[]} */
          const chunks = [];
          res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
          res.on('end', () => {
            resolve(new Response(Buffer.concat(chunks), {
              status,
              statusText: res.statusMessage ?? '',
              headers: toFetchHeaders(res.headers)
            }));
          });
          res.on('error', reject);
        });
        req.once('error', reject);
        if (bodyBuffer !== undefined) req.write(bodyBuffer);
        req.end();
      });
    }

    if (url.protocol !== 'https:') {
      throw new Error(`createProxyFetch: 不支持的目标协议 ${url.protocol}`);
    }
    const authority = `${url.hostname}:${String(defaultPortFor(url))}`;
    const tunnel = await openConnectTunnel(proxy, authority, signal ?? undefined);
    const tlsSocket = await openTlsOverTunnel(tunnel, url.hostname, signal ?? undefined, tlsOptions);
    if (signal?.aborted) {
      tlsSocket.destroy();
      throw markBeforeRequestWrite(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
    }

    return await new Promise((resolve, reject) => {
      let settled = false;
      const fail = (/** @type {unknown} */ err) => {
        if (settled) return;
        settled = true;
        tlsSocket.destroy();
        reject(err);
      };
      tlsSocket.once('error', fail);
      const req = httpsRequest({
        host: url.hostname,
        port: defaultPortFor(url),
        method,
        path: url.pathname + url.search,
        headers,
        createConnection: () => tlsSocket,
        signal: signal ?? undefined
      }, (res) => {
        const status = res.statusCode ?? 500;
        if (redirect === 'error' && status >= 300 && status < 400) {
          res.resume();
          fail(new Error(`unexpected redirect: HTTP ${String(status)}`));
          return;
        }
        /** @type {Buffer[]} */
        const chunks = [];
        res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on('end', () => {
          if (settled) return;
          settled = true;
          tlsSocket.destroy();
          resolve(new Response(Buffer.concat(chunks), {
            status,
            statusText: res.statusMessage ?? '',
            headers: toFetchHeaders(res.headers)
          }));
        });
        res.on('error', fail);
      });
      req.once('error', fail);
      if (bodyBuffer !== undefined) req.write(bodyBuffer);
      req.end();
    });
  };
}

/**
 * 兼容 Node 22/24（undici v6：`onConnect`/`onUpgrade`/`onError`）与
 * Node 26（undici v7：`onRequestStart`/`onRequestUpgrade`/`onResponseError`）的 WebSocket dispatcher handler。
 *
 * @param {any} handler
 * @param {(error?: any) => void} onAbort
 * @returns {{ upgrade: (response: import('node:http').IncomingMessage, socket: import('node:net').Socket) => void, error: (err: unknown) => void }}
 */
export function bindUpgradeHandler(handler, onAbort) {
  if (typeof handler.onRequestStart === 'function') {
    const controller = {
      aborted: false,
      paused: false,
      /** @type {any} */
      reason: undefined,
      /** @type {Buffer[]} */
      rawHeaders: [],
      /** @param {any} [reason] */
      abort(reason) {
        this.aborted = true;
        this.reason = reason;
        onAbort(reason);
      },
      pause() { this.paused = true; },
      resume() { this.paused = false; }
    };
    handler.onRequestStart(controller, null);
    return {
      upgrade(response, socket) {
        controller.rawHeaders = response.rawHeaders.map((h) => Buffer.from(h));
        handler.onRequestUpgrade(controller, response.statusCode, response.headers, socket);
      },
      error(err) {
        handler.onResponseError(controller, err);
      }
    };
  }
  handler.onConnect(onAbort);
  return {
    upgrade(response, socket) {
      handler.onUpgrade(response.statusCode, response.rawHeaders.map((h) => Buffer.from(h)), socket);
    },
    error(err) {
      handler.onError(err);
    }
  };
}

/**
 * 构造走 HTTP/HTTPS 代理的 WebSocket 握手 dispatcher；未配置代理时直接返回 `fallbackDispatcher`。
 *
 * @param {string | undefined} proxyUrl
 * @param {any} fallbackDispatcher
 * @returns {any}
 */
export function createProxyUpgradeDispatcher(proxyUrl, fallbackDispatcher) {
  const normalized = parseProxyUrl(proxyUrl);
  if (normalized === undefined) return fallbackDispatcher;
  const proxy = new URL(normalized);

  return {
    dispatch(/** @type {any} */ options, /** @type {any} */ handler) {
      const url = new URL(options.path, options.origin);
      const isTls = url.protocol === 'https:' || url.protocol === 'wss:';
      const authority = `${url.hostname}:${String(defaultPortFor(url))}`;
      const abortSignal = new AbortController();
      /** @type {import('node:http').ClientRequest | undefined} */
      let req;
      const bridge = bindUpgradeHandler(handler, (error) => {
        abortSignal.abort(error);
        req?.destroy(error);
      });

      openConnectTunnel(proxy, authority, abortSignal.signal).then((tunnel) => {
        const requester = isTls ? httpsRequest : httpRequest;
        const transportSocket = isTls
          ? tlsConnect({ socket: tunnel, servername: url.hostname })
          : tunnel;
        req = requester({
          host: url.hostname,
          port: defaultPortFor(url),
          method: 'GET',
          path: url.pathname + url.search,
          headers: {
            Connection: 'Upgrade',
            Upgrade: 'websocket',
            'Sec-WebSocket-Key': options.headers['sec-websocket-key'],
            'Sec-WebSocket-Version': '13'
          },
          createConnection: () => transportSocket
        });
        req.once('upgrade', (response, socket, head) => {
          if (head.length > 0) socket.unshift(head);
          bridge.upgrade(response, socket);
        });
        req.once('response', (response) => {
          response.destroy();
          bridge.error(new Error('WebSocket upgrade HTTP ' + String(response.statusCode)));
        });
        req.once('error', (error) => bridge.error(error));
        req.end();
      }).catch((error) => {
        bridge.error(error);
      });
      return true;
    }
  };
}
