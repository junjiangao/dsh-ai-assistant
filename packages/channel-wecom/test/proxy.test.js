import assert from 'node:assert/strict';
import { createServer as createHttpServer } from 'node:http';
import { test } from 'node:test';
import { createWecomBotTransport } from '../src/bot-transport.js';
import { resolveWecomConfig } from '../src/config.js';
import { createBridgeTransport, createWecomTransport } from '../src/transport.js';

/** @param {Record<string, string>} value */
const env = (value) => /** @type {any} */ (value);

const WECOM_ENV = {
  DSH_WECOM_MODE: 'wecom',
  DSH_WECOM_CORP_ID: 'ww-corp',
  DSH_WECOM_CORP_SECRET: 'secret',
  DSH_WECOM_AGENT_ID: '1000002',
  DSH_WECOM_TOKEN: 'token',
  DSH_WECOM_ENCODING_AES_KEY: 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG',
  DSH_WECOM_ALLOWED_USERS: 'zhangsan'
};

const BOT_ENV = {
  DSH_WECOM_MODE: 'bot',
  DSH_WECOM_BOT_ID: 'bot-id',
  DSH_WECOM_BOT_SECRET: 'bot-secret',
  DSH_WECOM_ALLOWED_USERS: 'zhangsan'
};

/** 启动一个只监听 loopback 的假 HTTP 代理：绝对 URL 请求原样记录，按路径回 JSON。 */
async function startProxy(/** @type {(url: string) => any} */ respond) {
  /** @type {{ url: string, method: string }[]} */
  const seen = [];
  const server = createHttpServer((req, res) => {
    seen.push({ url: String(req.url), method: String(req.method) });
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(respond(String(req.url))));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const addr = /** @type {import('node:net').AddressInfo} */ (server.address());
  return { server, seen, url: 'http://127.0.0.1:' + String(addr.port) };
}

test('DSH_WECOM_PROXY 解析为规范化地址，空串表示未配置', () => {
  assert.equal(resolveWecomConfig({}, env(WECOM_ENV), '/home/me').proxy, undefined);
  assert.equal(resolveWecomConfig({}, env({ ...WECOM_ENV, DSH_WECOM_PROXY: '   ' }), '/home/me').proxy, undefined);
  assert.equal(resolveWecomConfig({}, env({ ...WECOM_ENV, DSH_WECOM_PROXY: 'http://127.0.0.1:7890' }), '/home/me').proxy, 'http://127.0.0.1:7890/');
  // raw.proxy 优先于环境变量，https 代理同样接受。
  assert.equal(
    resolveWecomConfig({ proxy: 'https://proxy.local:8443' }, env({ ...WECOM_ENV, DSH_WECOM_PROXY: 'http://127.0.0.1:7890' }), '/home/me').proxy,
    'https://proxy.local:8443/'
  );
});

test('无效代理地址在解析阶段报错，未启用模式也不静默', () => {
  assert.throws(
    () => resolveWecomConfig({}, env({ ...WECOM_ENV, DSH_WECOM_PROXY: 'socks5://127.0.0.1:1080' }), '/home/me'),
    /DSH_WECOM_PROXY 仅支持 http:\/\/ 或 https:\/\//u
  );
  assert.throws(
    () => resolveWecomConfig({}, env({ DSH_WECOM_PROXY: 'not-a-url' }), '/home/me'),
    /DSH_WECOM_PROXY 不是有效的代理 URL/u
  );
});

test('未配置代理时 wecom 传输直接使用默认 fetch', async () => {
  /** @type {string[]} */
  const seen = [];
  const api = createHttpServer((req, res) => {
    seen.push(String(req.url));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ errcode: 0, access_token: 'tok', expires_in: 7200 }));
  });
  await new Promise((resolve) => api.listen(0, '127.0.0.1', () => resolve(undefined)));
  try {
    const addr = /** @type {import('node:net').AddressInfo} */ (api.address());
    const config = resolveWecomConfig({ apiBase: 'http://127.0.0.1:' + String(addr.port) }, env(WECOM_ENV), '/home/me');
    assert.equal(config.proxy, undefined);
    const transport = createWecomTransport({ config });
    assert.deepEqual(await transport.probe(), { ok: true, detail: '企业微信 corpId=ww-corp agentId=1000002' });
    assert.equal(seen.length, 1);
    assert.match(seen[0] ?? '', /^\/cgi-bin\/gettoken\?corpid=ww-corp/u);
  } finally {
    api.close();
  }
});

test('配置代理后 wecom 与桥接出站请求都经过 HTTP 代理', async () => {
  const proxy = await startProxy((url) =>
    url.includes('/cgi-bin/gettoken')
      ? { errcode: 0, access_token: 'tok', expires_in: 7200 }
      : { id: 'proxy-msg-1' }
  );
  try {
    const wecom = createWecomTransport({
      config: resolveWecomConfig(
        { apiBase: 'http://api.example.test' },
        env({ ...WECOM_ENV, DSH_WECOM_PROXY: proxy.url }),
        '/home/me'
      )
    });
    assert.equal((await wecom.probe()).ok, true);

    const bridge = createBridgeTransport({
      config: resolveWecomConfig(
        { bridgeSendUrl: 'http://bridge.example.test/send' },
        env({ DSH_WECOM_MODE: 'bridge', DSH_WECOM_ALLOWED_USERS: 'u1', DSH_WECOM_PROXY: proxy.url }),
        '/home/me'
      )
    });
    assert.deepEqual(await bridge.sendMessage({ chatId: 'u1', text: 'hi' }), { message_id: 'proxy-msg-1' });

    assert.equal(proxy.seen.length, 2);
    // 代理模式下请求行是绝对 URL，说明流量确实交给了代理而不是直连。
    assert.match(proxy.seen[0]?.url ?? '', /^http:\/\/api\.example\.test\/cgi-bin\/gettoken\?/u);
    assert.equal(proxy.seen[1]?.url, 'http://bridge.example.test/send');
    assert.equal(proxy.seen[1]?.method, 'POST');
  } finally {
    proxy.server.close();
  }
});

test('智能机器人长连接在有代理时改用隧道 dispatcher，无代理时保持内置实现', () => {
  /** @type {{ url: string, options: any }[]} */
  const sockets = [];
  class FakeWebSocket {
    /** @param {string} url @param {any} options */
    constructor(url, options) {
      sockets.push({ url, options });
    }
    addEventListener() {}
    send() {}
    close() {}
  }

  /** @param {Readonly<import('../src/config.js').WecomConfig>} config */
  const dispatcherFor = (config) => {
    sockets.length = 0;
    const transport = createWecomBotTransport({ config, WebSocketImpl: /** @type {any} */ (FakeWebSocket) });
    transport.start(() => Promise.resolve(), () => {});
    transport.stop();
    assert.equal(sockets.length, 1);
    assert.equal(sockets[0]?.url, 'wss://openws.work.weixin.qq.com');
    return sockets[0]?.options.dispatcher;
  };

  const direct = dispatcherFor(resolveWecomConfig({}, env(BOT_ENV), '/home/me'));
  const directAgain = dispatcherFor(resolveWecomConfig({}, env(BOT_ENV), '/home/me'));
  const proxied = dispatcherFor(resolveWecomConfig({}, env({ ...BOT_ENV, DSH_WECOM_PROXY: 'http://127.0.0.1:7890' }), '/home/me'));

  // 未配置代理时复用模块内的内置 dispatcher（同一引用），配置后换成新建的隧道实现。
  assert.equal(direct, directAgain);
  assert.notEqual(proxied, direct);
  assert.equal(typeof proxied.dispatch, 'function');
});
