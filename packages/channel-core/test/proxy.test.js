import assert from 'node:assert/strict';
import { createServer as createHttpServer } from 'node:http';
import { createConnection } from 'node:net';
import { test } from 'node:test';
import { bindUpgradeHandler, createProxyFetch, createProxyUpgradeDispatcher, maskProxyUrl, parseProxyUrl } from '../src/proxy.js';

test('parseProxyUrl 与 maskProxyUrl 校验协议并脱敏凭据', () => {
  assert.equal(parseProxyUrl(undefined), undefined);
  assert.equal(parseProxyUrl('   '), undefined);
  assert.equal(parseProxyUrl('http://127.0.0.1:7890', 'DSH_TEST_PROXY'), 'http://127.0.0.1:7890/');
  assert.equal(maskProxyUrl('http://user:secret@127.0.0.1:7890'), 'http://[REDACTED]@127.0.0.1:7890');
  assert.throws(() => parseProxyUrl('socks5://127.0.0.1:1080', 'DSH_TEST_PROXY'), /DSH_TEST_PROXY 仅支持 http:\/\/ 或 https:\/\//);
  assert.throws(() => parseProxyUrl('not-a-url', 'DSH_TEST_PROXY'), /DSH_TEST_PROXY 不是有效的代理 URL/);
});

test('createProxyFetch 未配置代理时直接返回 fallbackFetch', async () => {
  const sentinel = async () => new Response('fallback');
  const resolved = createProxyFetch(undefined, { fallbackFetch: /** @type {any} */ (sentinel) });
  assert.equal(resolved, sentinel);
  const blank = createProxyFetch('  ', { fallbackFetch: /** @type {any} */ (sentinel) });
  assert.equal(blank, sentinel);
});

test('createProxyFetch 通过 HTTP 代理转发请求并携带 Proxy-Authorization', async () => {
  /** @type {{ method?: string, url?: string, proxyAuth?: string | string[] }} */
  let seen = {};
  const proxy = createHttpServer((req, res) => {
    seen = { method: req.method, url: req.url, proxyAuth: req.headers['proxy-authorization'] };
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, echo: Buffer.concat(chunks).toString('utf8') }));
    });
  });
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', () => resolve(undefined)));
  try {
    const addr = /** @type {import('node:net').AddressInfo} */ (proxy.address());
    const proxyFetch = createProxyFetch(`http://alice:s3cr3t@127.0.0.1:${String(addr.port)}`);
    const response = await proxyFetch('http://example.test/api/test?a=1', {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: 'hello-proxy'
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, echo: 'hello-proxy' });
    assert.equal(seen.method, 'POST');
    assert.equal(seen.url, 'http://example.test/api/test?a=1');
    assert.equal(seen.proxyAuth, 'Basic ' + Buffer.from('alice:s3cr3t').toString('base64'));
  } finally {
    proxy.close();
  }
});

test('createProxyUpgradeDispatcher 通过 CONNECT 隧道建立 WebSocket 升级', async () => {
  const target = createHttpServer();
  target.on('upgrade', (req, socket) => {
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    socket.end();
  });
  const proxy = createHttpServer();
  /** @type {string[]} */
  const connects = [];
  proxy.on('connect', (req, clientSocket, head) => {
    connects.push(req.url ?? '');
    const [host, port] = (req.url ?? '').split(':');
    const upstream = createConnection(Number(port), host, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on('error', () => clientSocket.destroy());
  });
  await Promise.all([
    new Promise((resolve) => target.listen(0, '127.0.0.1', () => resolve(undefined))),
    new Promise((resolve) => proxy.listen(0, '127.0.0.1', () => resolve(undefined)))
  ]);
  try {
    const targetAddr = /** @type {import('node:net').AddressInfo} */ (target.address());
    const proxyAddr = /** @type {import('node:net').AddressInfo} */ (proxy.address());
    const dispatcher = createProxyUpgradeDispatcher(`http://127.0.0.1:${String(proxyAddr.port)}`, {});
    const status = await new Promise((resolve, reject) => {
      dispatcher.dispatch(
        {
          origin: `http://127.0.0.1:${String(targetAddr.port)}`,
          path: '/ws',
          headers: { 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' }
        },
        {
          onConnect() {},
          onUpgrade(/** @type {number} */ code, /** @type {unknown} */ _headers, /** @type {import('node:net').Socket} */ socket) {
            socket.destroy();
            resolve(code);
          },
          onError: reject
        }
      );
    });
    assert.equal(status, 101);
    assert.deepEqual(connects, [`127.0.0.1:${String(targetAddr.port)}`]);

    // 额外验证 undici v7（Node 26）handler 签名：onRequestStart / onRequestUpgrade / controller.rawHeaders
    /** @type {any} */
    let capturedController;
    const v7Status = await new Promise((resolve, reject) => {
      dispatcher.dispatch(
        {
          origin: `http://127.0.0.1:${String(targetAddr.port)}`,
          path: '/ws',
          headers: { 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' }
        },
        {
          onRequestStart(/** @type {any} */ controller) {
            capturedController = controller;
          },
          onRequestUpgrade(/** @type {any} */ controller, /** @type {number} */ code, /** @type {any} */ _headers, /** @type {import('node:net').Socket} */ socket) {
            assert.equal(controller, capturedController);
            assert.ok(Array.isArray(controller.rawHeaders) && controller.rawHeaders.length > 0);
            socket.destroy();
            resolve(code);
          },
          onResponseError: (_controller, err) => reject(err)
        }
      );
    });
    assert.equal(v7Status, 101);
    assert.equal(typeof bindUpgradeHandler, 'function');
  } finally {
    target.close();
    proxy.close();
  }
});
