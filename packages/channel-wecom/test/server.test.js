import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { resolveWecomConfig } from '../src/config.js';
import { computeSignature, encryptMessage } from '../src/crypto.js';
import { createInboundServer } from '../src/server.js';

const AES_KEY = 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG';
const TOKEN = 'callback-token';
const CORP_ID = 'ww-corp';

/** @param {Record<string, string>} env */
const env = (env) => /** @type {any} */ (env);

/** @type {Array<() => Promise<void>>} */
const cleanups = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

/**
 * 起一个只监听 loopback、端口由内核分配的入站服务。
 * @param {{ mode: 'wecom'|'bridge', extraEnv?: Record<string, string>, onMessage?: (payload: any) => void, key?: string }} [options]
 */
async function startServer({ mode = 'wecom', extraEnv = {}, onMessage = () => {}, key } = {}) {
  const config = resolveWecomConfig({
    mode,
    port: 0,
    ...(key === undefined ? {} : { bridgeKey: key }),
    allowedUsers: ['zhangsan']
  }, env({
    DSH_WECOM_MODE: mode,
    DSH_WECOM_CORP_ID: CORP_ID,
    DSH_WECOM_CORP_SECRET: 'secret',
    DSH_WECOM_AGENT_ID: '1000002',
    DSH_WECOM_TOKEN: TOKEN,
    DSH_WECOM_ENCODING_AES_KEY: AES_KEY,
    DSH_WECOM_ALLOWED_USERS: 'zhangsan',
    ...extraEnv
  }), '/home/me');
  /** @type {any[]} */
  const received = [];
  const server = createInboundServer({
    mode,
    config,
    onMessage: (payload) => {
      received.push(payload);
      onMessage(payload);
    },
    logger: { info: () => {}, warn: () => {}, error: () => {} }
  });
  const address = await server.start();
  cleanups.push(async () => { await server.stop(); });
  return { server, address, received, config };
}

/** @param {string} innerXml @param {string} [timestamp] @param {string} [nonce] */
function encryptedCallback(innerXml, timestamp = '1700000000', nonce = 'n-1') {
  const { encrypt, msgSignature } = encryptMessage({ encodingAESKey: AES_KEY, message: innerXml, receiveId: CORP_ID });
  return {
    body: '<xml><ToUserName><![CDATA[' + CORP_ID + ']]></ToUserName><Encrypt><![CDATA[' + encrypt + ']]></Encrypt></xml>',
    query: new URLSearchParams({
      msg_signature: msgSignature({ token: TOKEN, timestamp, nonce }),
      timestamp,
      nonce
    })
  };
}

describe('入站 HTTP 服务（企业微信）', () => {
  it('GET 回调解密 echostr 并原样返回', async () => {
    const { address } = await startServer();
    const { encrypt } = encryptMessage({ encodingAESKey: AES_KEY, message: 'echo-12345', receiveId: CORP_ID });
    const query = new URLSearchParams({
      msg_signature: computeSignature({ token: TOKEN, timestamp: '1700000000', nonce: 'n-1', encrypt }),
      timestamp: '1700000000',
      nonce: 'n-1',
      echostr: encrypt
    });
    const response = await fetch('http://127.0.0.1:' + String(address.port) + address.path + '?' + query.toString());
    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'echo-12345');
  });

  it('GET 签名不对返回 403', async () => {
    const { address } = await startServer();
    const query = new URLSearchParams({ msg_signature: 'deadbeef', timestamp: '1', nonce: 'n', echostr: 'x' });
    const response = await fetch('http://127.0.0.1:' + String(address.port) + address.path + '?' + query.toString());
    assert.equal(response.status, 403);
  });

  it('POST 验签解密后把字段交给 onMessage，并立刻回 success', async () => {
    const { address, received } = await startServer();
    const inner = '<xml><ToUserName><![CDATA[' + CORP_ID + ']]></ToUserName><FromUserName><![CDATA[zhangsan]]></FromUserName><MsgType><![CDATA[text]]></MsgType><Content><![CDATA[你好]]></Content><MsgId>42</MsgId><AgentID>1000002</AgentID></xml>';
    const { body, query } = encryptedCallback(inner);
    const response = await fetch('http://127.0.0.1:' + String(address.port) + address.path + '?' + query.toString(), { method: 'POST', body });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'success');
    // onMessage 是异步的：等一拍。
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(received.length, 1);
    assert.equal(received[0].Content, '你好');
    assert.equal(received[0].MsgId, '42');
  });

  it('发往其它 AgentID 的消息被忽略（仍回 success）', async () => {
    const { address, received } = await startServer();
    const inner = '<xml><FromUserName><![CDATA[zhangsan]]></FromUserName><MsgType><![CDATA[text]]></MsgType><Content><![CDATA[x]]></Content><MsgId>43</MsgId><AgentID>999</AgentID></xml>';
    const { body, query } = encryptedCallback(inner);
    const response = await fetch('http://127.0.0.1:' + String(address.port) + address.path + '?' + query.toString(), { method: 'POST', body });
    assert.equal(await response.text(), 'success');
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(received.length, 0);
  });

  it('POST 验签失败返回 403 且不投递', async () => {
    const { address, received } = await startServer();
    const inner = '<xml><FromUserName><![CDATA[zhangsan]]></FromUserName><MsgType><![CDATA[text]]></MsgType><Content><![CDATA[x]]></Content><MsgId>44</MsgId></xml>';
    const { body } = encryptedCallback(inner);
    const response = await fetch('http://127.0.0.1:' + String(address.port) + address.path + '?msg_signature=bad&timestamp=1&nonce=n', { method: 'POST', body });
    assert.equal(response.status, 403);
    assert.equal(received.length, 0);
  });

  it('未知路径 404、错误方法 405', async () => {
    const { address } = await startServer();
    assert.equal((await fetch('http://127.0.0.1:' + String(address.port) + '/nope')).status, 404);
    assert.equal((await fetch('http://127.0.0.1:' + String(address.port) + address.path, { method: 'PUT' })).status, 405);
  });
});

describe('入站 HTTP 服务（桥接）', () => {
  it('POST JSON 交给 onMessage；配了密钥就必须带对', async () => {
    const { address, received } = await startServer({ mode: 'bridge', key: 'shared-secret', extraEnv: { DSH_WECOM_BRIDGE_URL: 'http://127.0.0.1:9000/send' } });
    const url = 'http://127.0.0.1:' + String(address.port) + address.path;
    const payload = { id: 'b-1', userId: 'zhangsan', text: '在吗' };
    assert.equal((await fetch(url, { method: 'POST', body: JSON.stringify(payload) })).status, 401);
    const ok = await fetch(url, { method: 'POST', body: JSON.stringify(payload), headers: { 'x-bridge-key': 'shared-secret' } });
    assert.equal(ok.status, 200);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(received.length, 1);
    assert.equal(received[0].text, '在吗');
    // 也支持 Authorization: Bearer
    const bearer = await fetch(url, { method: 'POST', body: JSON.stringify({ ...payload, id: 'b-2' }), headers: { authorization: 'Bearer shared-secret' } });
    assert.equal(bearer.status, 200);
  });

  it('GET 提供健康回显；坏 JSON 返回 400', async () => {
    const { address } = await startServer({ mode: 'bridge', extraEnv: { DSH_WECOM_BRIDGE_URL: 'http://127.0.0.1:9000/send' } });
    const url = 'http://127.0.0.1:' + String(address.port) + address.path;
    const health = await fetch(url);
    assert.equal(health.status, 200);
    assert.match(await health.text(), /bridge/u);
    assert.equal((await fetch(url, { method: 'POST', body: 'not json' })).status, 400);
  });
});
