import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { afterEach, describe, it } from 'node:test';
import { resolveWecomConfig } from '../src/config.js';
import { computeSignature, encryptMessage } from '../src/crypto.js';
import { WecomInbox } from '../src/inbox-store.js';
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
 * @param {{ mode?: 'wecom'|'bridge', extraEnv?: Record<string, string>, accept?: (payload: any) => Promise<any>, key?: string }} [options]
 */
async function startServer({ mode = 'wecom', extraEnv = {}, accept, key } = {}) {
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
  const accepted = [];
  const inbox = new WecomInbox({ dir: mkdtempSync(join(tmpdir(), 'wecom-server-inbox-')) });
  inbox.load();
  const server = createInboundServer({
    mode,
    config,
    accept: accept ?? (async (payload) => {
      accepted.push(payload);
      const result = inbox.enqueue({ id: String(payload.MsgId ?? payload.id ?? 'x'), event: payload });
      return { ok: true, ...(result.duplicate ? { duplicate: true } : {}) };
    }),
    logger: { info: () => {}, warn: () => {}, error: () => {} }
  });
  const address = await server.start();
  cleanups.push(async () => { await server.stop(); });
  return { server, address, config, accepted, inbox };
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

/** @param {string} msgId @param {string} [agentId] */
function innerText(msgId, agentId = '1000002') {
  return '<xml><FromUserName><![CDATA[zhangsan]]></FromUserName><MsgType><![CDATA[text]]></MsgType><Content><![CDATA[你好]]></Content><MsgId>' + msgId + '</MsgId><AgentID>' + agentId + '</AgentID></xml>';
}

/** @param {string} url @param {string} body @param {URLSearchParams} [query] */
const post = (url, body, query) => fetch(query === undefined ? url : url + '?' + query.toString(), { method: 'POST', body });

it('stop 与 start 并发也释放监听，停止后不会重新打开旧服务',async()=>{
  const config=resolveWecomConfig({mode:'bridge',port:0,bridgeSendUrl:'http://127.0.0.1:9/send',allowedUsers:['7']},env({}),'/tmp');
  const make=()=>createInboundServer({mode:'bridge',config,accept:async()=>({})});
  const neverStarted=make();await neverStarted.stop();await assert.rejects(neverStarted.start(),/已停止/u);
  const server=make(),starting=server.start(),stopping=server.stop();
  const address=await starting;await stopping;await server.stop();
  const replacement=createServer();
  try {await new Promise((resolve,reject)=>{replacement.once('error',reject);replacement.listen(address.port,address.host,resolve);});}
  finally {await new Promise(resolve=>replacement.close(resolve));}
  await assert.rejects(server.start(),/已停止/u);
});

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

  it('POST 先落盘再回 success（accept 在响应之前完成）', async () => {
    /** @type {string[]} */
    const order = [];
    const { address } = await startServer({
      accept: async () => {
        order.push('persist');
        return { ok: true };
      }
    });
    const { body, query } = encryptedCallback(innerText('42'));
    const response = await post('http://127.0.0.1:' + String(address.port) + address.path, body, query);
    order.push('acked');
    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'success');
    assert.deepEqual(order, ['persist', 'acked'], 'ACK 必须晚于落盘');
  });

  it('落盘失败返回 500，让平台重试（不是 success）', async () => {
    const { address, accepted } = await startServer({
      accept: async () => {
        throw new Error('disk full');
      }
    });
    const { body, query } = encryptedCallback(innerText('43'));
    const response = await post('http://127.0.0.1:' + String(address.port) + address.path, body, query);
    assert.equal(response.status, 500);
    assert.equal(accepted.length, 0);
  });

  it('重复回调（同一 MsgId）只入队一次，但仍回 success', async () => {
    const { address, inbox } = await startServer();
    const first = encryptedCallback(innerText('44'));
    const target = 'http://127.0.0.1:' + String(address.port) + address.path;
    assert.equal((await post(target, first.body, first.query)).status, 200);
    assert.equal((await post(target, first.body, first.query)).status, 200, '重复投递也要 ACK，避免平台无休止重发');
    assert.equal(inbox.pendingCount, 1);
  });

  it('发往其它 AgentID 的消息被忽略（仍回 success）', async () => {
    const { address, accepted } = await startServer();
    const { body, query } = encryptedCallback(innerText('45', '999'));
    const response = await post('http://127.0.0.1:' + String(address.port) + address.path, body, query);
    assert.equal(await response.text(), 'success');
    assert.equal(accepted.length, 0);
  });

  it('POST 验签失败返回 403 且不落盘', async () => {
    const { address, accepted } = await startServer();
    const { body } = encryptedCallback(innerText('46'));
    const response = await post('http://127.0.0.1:' + String(address.port) + address.path, body, new URLSearchParams({ msg_signature: 'bad', timestamp: '1', nonce: 'n' }));
    assert.equal(response.status, 403);
    assert.equal(accepted.length, 0);
  });

  it('未知路径 404、错误方法 405', async () => {
    const { address } = await startServer();
    assert.equal((await fetch('http://127.0.0.1:' + String(address.port) + '/nope')).status, 404);
    assert.equal((await fetch('http://127.0.0.1:' + String(address.port) + address.path, { method: 'PUT' })).status, 405);
  });
});

describe('入站 HTTP 服务（桥接）', () => {
  it('POST JSON 先落盘再 200；配了密钥就必须带对', async () => {
    const { address, accepted } = await startServer({ mode: 'bridge', key: 'shared-secret', extraEnv: { DSH_WECOM_BRIDGE_URL: 'http://127.0.0.1:9000/send' } });
    const url = 'http://127.0.0.1:' + String(address.port) + address.path;
    const payload = { id: 'b-1', userId: 'zhangsan', text: '在吗' };
    assert.equal((await post(url, JSON.stringify(payload))).status, 401);
    const ok = await post(url, JSON.stringify(payload));
    assert.equal(ok.status, 401, '没有密钥不应通过');
    const authorized = await fetch(url, { method: 'POST', body: JSON.stringify(payload), headers: { 'x-bridge-key': 'shared-secret' } });
    assert.equal(authorized.status, 200);
    assert.equal((await authorized.json()).ok, true);
    assert.equal(accepted.length, 1);
    const bearer = await fetch(url, { method: 'POST', body: JSON.stringify({ ...payload, id: 'b-2' }), headers: { authorization: 'Bearer shared-secret' } });
    assert.equal(bearer.status, 200);
  });

  it('桥接落盘失败返回 500，重复 id 回 duplicate', async () => {
    const failing = await startServer({
      mode: 'bridge',
      extraEnv: { DSH_WECOM_BRIDGE_URL: 'http://127.0.0.1:9000/send' },
      accept: async () => {
        throw new Error('disk full');
      }
    });
    const url = 'http://127.0.0.1:' + String(failing.address.port) + failing.address.path;
    assert.equal((await post(url, JSON.stringify({ id: 'b-9', userId: 'zhangsan', text: 'x' }))).status, 500);

    const dedup = await startServer({ mode: 'bridge', extraEnv: { DSH_WECOM_BRIDGE_URL: 'http://127.0.0.1:9000/send' } });
    const dedupUrl = 'http://127.0.0.1:' + String(dedup.address.port) + dedup.address.path;
    const body = JSON.stringify({ id: 'b-10', userId: 'zhangsan', text: 'x' });
    assert.equal((await post(dedupUrl, body)).status, 200);
    const again = await post(dedupUrl, body);
    assert.deepEqual(await again.json(), { ok: true, duplicate: true });
    assert.equal(dedup.inbox.pendingCount, 1);
  });

  it('GET 提供健康回显；坏 JSON 返回 400', async () => {
    const { address } = await startServer({ mode: 'bridge', extraEnv: { DSH_WECOM_BRIDGE_URL: 'http://127.0.0.1:9000/send' } });
    const url = 'http://127.0.0.1:' + String(address.port) + address.path;
    const health = await fetch(url);
    assert.equal(health.status, 200);
    assert.match(await health.text(), /bridge/u);
    assert.equal((await post(url, 'not json')).status, 400);
  });
});
