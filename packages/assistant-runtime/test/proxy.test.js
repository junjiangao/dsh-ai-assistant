import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { connect as netConnect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createProxyFetch, isBeforeRequestWrite } from '../src/proxy.js';

/**
 * @param {import('node:http').Server | import('node:https').Server} server
 * @returns {Promise<number>}
 */
function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('unexpected server address'));
        return;
      }
      resolve(address.port);
    });
  });
}

/** @param {import('node:http').Server | import('node:https').Server} server */
function close(server) {
  return new Promise((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve(undefined));
  });
}

describe('createProxyFetch 握手前/发包后断连边界', () => {
  /** @type {string} */
  let certDir;
  /** @type {Buffer} */
  let key;
  /** @type {Buffer} */
  let cert;

  before(() => {
    certDir = mkdtempSync(join(tmpdir(), 'proxy-tls-test-'));
    const keyPath = join(certDir, 'key.pem');
    const certPath = join(certDir, 'cert.pem');
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', keyPath, '-out', certPath,
      '-days', '1', '-subj', '/CN=127.0.0.1',
      '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost'
    ], { stdio: 'ignore' });
    key = readFileSync(keyPath);
    cert = readFileSync(certPath);
  });

  after(() => {
    if (certDir) rmSync(certDir, { recursive: true, force: true });
  });

  it('CONNECT 隧道失败（HTTP 502 与握手前断连）均标只读 beforeRequestWrite=true', async () => {
    const rejectProxy = createHttpServer();
    rejectProxy.on('connect', (_req, socket) => {
      socket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      socket.destroy();
    });
    const rejectPort = await listen(rejectProxy);
    try {
      const proxyFetch = createProxyFetch(`http://127.0.0.1:${String(rejectPort)}`);
      await assert.rejects(
        () => proxyFetch('https://127.0.0.1:443/bot/sendMessage', { method: 'POST', body: '{}' }),
        (error) => {
          assert.equal(isBeforeRequestWrite(error), true);
          assert.equal(Object.getOwnPropertyDescriptor(error, 'beforeRequestWrite')?.writable, false);
          return true;
        }
      );
    } finally {
      await close(rejectProxy);
    }

    const resetProxy = createHttpServer();
    resetProxy.on('connect', (_req, socket) => {
      socket.destroy();
    });
    const resetPort = await listen(resetProxy);
    try {
      const proxyFetch = createProxyFetch(`http://127.0.0.1:${String(resetPort)}`);
      await assert.rejects(
        () => proxyFetch('https://127.0.0.1:443/bot/sendMessage', { method: 'POST', body: '{}' }),
        (error) => {
          assert.equal(isBeforeRequestWrite(error), true);
          return true;
        }
      );
    } finally {
      await close(resetProxy);
    }
  });

  it('TLS 握手完成前隧道断连标 beforeRequestWrite=true', async () => {
    const proxy = createHttpServer();
    proxy.on('connect', (_req, socket) => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      // 模拟代理在 TLS ClientHello 阶段瞬时断连，未转发给目标服务器
      socket.once('data', () => {
        socket.destroy();
      });
    });
    const proxyPort = await listen(proxy);
    try {
      const proxyFetch = createProxyFetch(`http://127.0.0.1:${String(proxyPort)}`, {
        tlsOptions: { ca: cert }
      });
      await assert.rejects(
        () => proxyFetch('https://127.0.0.1:443/bot/sendMessage', { method: 'POST', body: '{}' }),
        (error) => {
          assert.equal(isBeforeRequestWrite(error), true);
          return true;
        }
      );
    } finally {
      await close(proxy);
    }
  });

  it('TLS 握手完成后发包成功、服务端回包前断连或超时绝不标 beforeRequestWrite', async () => {
    let mode = 'reset';
    let receivedBody = '';
    const target = createHttpsServer({ key, cert }, (req, res) => {
      /** @type {Buffer[]} */
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        receivedBody = Buffer.concat(chunks).toString('utf8');
        if (mode === 'reset') {
          req.socket.destroy();
          return;
        }
        if (mode === 'hang') {
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result: { message_id: 99 } }));
      });
    });
    const targetPort = await listen(target);

    /** @type {Set<import('node:net').Socket>} */
    const openSockets = new Set();
    const proxy = createHttpServer();
    proxy.on('connect', (req, clientSocket, head) => {
      openSockets.add(clientSocket);
      clientSocket.once('close', () => openSockets.delete(clientSocket));
      const [host, portText] = String(req.url).split(':');
      const upstream = netConnect(Number(portText), host, () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length > 0) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      openSockets.add(upstream);
      upstream.once('close', () => openSockets.delete(upstream));
      upstream.on('error', () => clientSocket.destroy());
      clientSocket.on('error', () => upstream.destroy());
    });
    const proxyPort = await listen(proxy);

    try {
      const proxyFetch = createProxyFetch(`http://127.0.0.1:${String(proxyPort)}`, {
        tlsOptions: { ca: cert }
      });
      const url = `https://127.0.0.1:${String(targetPort)}/bot/sendMessage`;

      // 1) 发包后断连：请求体已到达服务端，绝不能标 beforeRequestWrite
      mode = 'reset';
      await assert.rejects(
        () => proxyFetch(url, { method: 'POST', body: JSON.stringify({ text: 'once' }) }),
        (error) => {
          assert.equal(isBeforeRequestWrite(error), false);
          assert.equal(/** @type {any} */ (error).beforeRequestWrite, undefined);
          return true;
        }
      );
      assert.equal(receivedBody, JSON.stringify({ text: 'once' }));

      // 2) 发包后超时：绝不能标 beforeRequestWrite
      mode = 'hang';
      await assert.rejects(
        () => proxyFetch(url, {
          method: 'POST',
          body: JSON.stringify({ text: 'timeout' }),
          signal: AbortSignal.timeout(120)
        }),
        (error) => {
          assert.equal(isBeforeRequestWrite(error), false);
          return true;
        }
      );

      // 3) 正常路径：经 CONNECT + TLS 握手后完成 HTTPS POST 并返回 JSON
      mode = 'ok';
      const response = await proxyFetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'hello' })
      });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { ok: true, result: { message_id: 99 } });
    } finally {
      for (const socket of openSockets) socket.destroy();
      await close(proxy);
      await close(target);
    }
  });
});
