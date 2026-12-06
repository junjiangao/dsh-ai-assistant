import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { resolveWecomConfig } from '../src/config.js';
import { createBridgeTransport, createSimulatedTransport, createWecomTransport } from '../src/transport.js';

const AES_KEY = 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG';

/** @param {Record<string, string>} env */
const env = (env) => /** @type {any} */ (env);
const WECOM_ENV = env({
  DSH_WECOM_MODE: 'wecom',
  DSH_WECOM_CORP_ID: 'ww-corp',
  DSH_WECOM_CORP_SECRET: 'secret',
  DSH_WECOM_AGENT_ID: '1000002',
  DSH_WECOM_TOKEN: 'token',
  DSH_WECOM_ENCODING_AES_KEY: AES_KEY,
  DSH_WECOM_ALLOWED_USERS: 'zhangsan'
});

/** @param {any} payload @param {number} [status] */
const json = (payload, status = 200) => new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });

for(const mode of ['wecom','bridge'])it(mode+' stop 取消在途发送/下载并拒绝旧传输新请求',async()=>{
  const config=resolveWecomConfig({mode,bridgeSendUrl:'http://127.0.0.1:9/send'},WECOM_ENV,'/tmp');
  let count=0,ready;const started=new Promise(resolve=>{ready=resolve;});
  const fetchImpl=async(input,init)=>{
    if(String(input).includes('/gettoken'))return json({errcode:0,access_token:'fixture',expires_in:7200});
    count++;if(count===2)ready();
    return await new Promise((resolve,reject)=>{init.signal.addEventListener('abort',()=>reject(init.signal.reason),{once:true});});
  };
  const transport=(mode==='wecom' ? createWecomTransport:createBridgeTransport)({config,fetchImpl});
  const sending=assert.rejects(transport.sendMessage({chatId:'zhangsan',text:'in flight'}),{name:'AbortError'});
  const downloading=assert.rejects(transport.downloadFile({fileId:mode==='wecom' ? 'fixture':'http://127.0.0.1:9/file'}),{name:'AbortError'});
  await started;transport.stop();await Promise.all([sending,downloading]);
  await assert.rejects(transport.sendMessage({chatId:'zhangsan',text:'too late'}),{name:'AbortError'});assert.equal(count,2);
  const healthy=createWecomTransport({config:resolveWecomConfig({},WECOM_ENV,'/tmp'),fetchImpl:fakeApi().fetchImpl});
  assert.ok((await healthy.sendMessage({chatId:'zhangsan',text:'other instance'})).message_id);
});

/**
 * 一个可编排的企业微信 API 桩。
 * @param {{ tokenExpires?: number, onSend?: (body: any, token: string, count: number) => any }} [options]
 */
function fakeApi(options = {}) {
  /** @type {{ url: string, init: any }[]} */
  const calls = [];
  let tokenCalls = 0;
  let sendCalls = 0;
  const fetchImpl = async (/** @type {any} */ input, /** @type {any} */ init = {}) => {
    const url = String(input);
    calls.push({ url, init });
    const parsed = new URL(url);
    if (parsed.pathname.endsWith('/cgi-bin/gettoken')) {
      tokenCalls += 1;
      return json({ errcode: 0, access_token: 'TOKEN-' + String(tokenCalls), expires_in: options.tokenExpires ?? 7200 });
    }
    if (parsed.pathname.endsWith('/cgi-bin/message/send')) {
      sendCalls += 1;
      const body = JSON.parse(String(init.body));
      const override = options.onSend?.(body, parsed.searchParams.get('access_token') ?? '', sendCalls);
      return json(override ?? { errcode: 0, msgid: 'msg-' + String(sendCalls) });
    }
    if (parsed.pathname.endsWith('/cgi-bin/media/upload')) return json({ errcode: 0, media_id: 'MEDIA-1' });
    if (parsed.pathname.endsWith('/cgi-bin/media/get')) {
      if (parsed.searchParams.get('media_id') === 'bad') return json({ errcode: 40007, errmsg: 'invalid media_id' });
      return new Response(Buffer.from('audio-bytes'), {
        status: 200,
        headers: { 'content-type': 'audio/amr', 'content-disposition': 'attachment; filename="voice.amr"' }
      });
    }
    throw new Error('unexpected url ' + url);
  };
  return { fetchImpl: /** @type {typeof fetch} */ (/** @type {unknown} */ (fetchImpl)), calls, tokenCalls: () => tokenCalls };
}

describe('企业微信传输', () => {
  it('access_token 进程内缓存：两次出站只取一次 token', async () => {
    const api = fakeApi();
    let now = 1000;
    const transport = createWecomTransport({ config: resolveWecomConfig({}, WECOM_ENV, '/home/me'), fetchImpl: api.fetchImpl, clock: { now: () => now } });
    await transport.sendMessage({ chatId: 'zhangsan', text: '一' });
    await transport.sendMessage({ chatId: 'zhangsan', text: '二' });
    assert.equal(api.tokenCalls(), 1);
    const sends = api.calls.filter((call) => call.url.includes('/cgi-bin/message/send'));
    assert.equal(sends.length, 2);
    for (const send of sends) assert.match(send.url, /access_token=TOKEN-1/u);
    const body = JSON.parse(String(sends[0]?.init.body));
    assert.deepEqual(body, { touser: 'zhangsan', msgtype: 'text', agentid: 1000002, text: { content: '一' } });
    // 过期（提前两分钟）后自动重取。
    now += 7200 * 1000;
    await transport.sendMessage({ chatId: 'zhangsan', text: '三' });
    assert.equal(api.tokenCalls(), 2);
  });

  it('markdown 格式发 msgtype=markdown，运行期切换后下一条立即生效', async () => {
    const api = fakeApi();
    const config = resolveWecomConfig({}, WECOM_ENV, '/home/me');
    let format = 'text';
    const transport = createWecomTransport({ config, fetchImpl: api.fetchImpl, msgFormat: () => format });
    const lastBody = () => JSON.parse(String(api.calls.filter((call) => call.url.includes('/message/send')).at(-1)?.init.body));

    await transport.sendMessage({ chatId: 'zhangsan', text: '**粗**' });
    assert.deepEqual(lastBody(), { touser: 'zhangsan', msgtype: 'text', agentid: 1000002, text: { content: '**粗**' } });

    // 同一个传输实例，只换配置来源：不需要重启或重建。
    format = 'markdown';
    await transport.sendMessage({ chatId: 'zhangsan', text: '**粗**' });
    assert.deepEqual(lastBody(), { touser: 'zhangsan', msgtype: 'markdown', agentid: 1000002, markdown: { content: '**粗**' } });

    // 附件消息不受格式影响。
    const dir = mkdtempSync(join(tmpdir(), 'wecom-md-file-'));
    const path = join(dir, 'a.txt');
    writeFileSync(path, 'bytes');
    await transport.sendDocument({ chatId: 'zhangsan', path });
    assert.equal(lastBody().msgtype, 'file');
  });

  it('未注入 getter 时按配置里的 DSH_WECOM_MSG_FORMAT 发送', async () => {
    const api = fakeApi();
    const config = resolveWecomConfig({}, env({ ...WECOM_ENV, DSH_WECOM_MSG_FORMAT: 'markdown' }), '/home/me');
    const transport = createWecomTransport({ config, fetchImpl: api.fetchImpl });
    await transport.sendMessage({ chatId: 'zhangsan', text: '你好' });
    const body = JSON.parse(String(api.calls.filter((call) => call.url.includes('/message/send')).at(-1)?.init.body));
    assert.equal(body.msgtype, 'markdown');
    assert.deepEqual(body.markdown, { content: '你好' });
  });

  it('token 失效（42001）时清缓存重试一次', async () => {
    const api = fakeApi({ onSend: (_body, token, count) => (count === 1 ? { errcode: 42001, errmsg: 'access_token expired' } : undefined) });
    const transport = createWecomTransport({ config: resolveWecomConfig({}, WECOM_ENV, '/home/me'), fetchImpl: api.fetchImpl });
    const sent = await transport.sendMessage({ chatId: 'zhangsan', text: '你好' });
    assert.equal(sent.message_id, 'msg-2');
    assert.equal(api.tokenCalls(), 2);
  });

  it('频控错误带上 retryAfterMs，交给 core 的限速器重排', async () => {
    const api = fakeApi({ onSend: () => ({ errcode: 45009, errmsg: 'api freq out of limit' }) });
    const transport = createWecomTransport({ config: resolveWecomConfig({}, WECOM_ENV, '/home/me'), fetchImpl: api.fetchImpl });
    await assert.rejects(transport.sendMessage({ chatId: 'zhangsan', text: 'x' }), (error) => {
      assert.equal(/** @type {any} */ (error).code, 'WECOM_RATE_LIMITED');
      assert.equal(/** @type {any} */ (error).retryAfterMs, 1000);
      return true;
    });
  });


  it('出站错误的发布判定：业务拒绝标 published=no，5xx 与读不懂的响应标 unknown', async () => {
    const rejected = createWecomTransport({ config: resolveWecomConfig({}, WECOM_ENV, '/home/me'), fetchImpl: fakeApi({ onSend: () => ({ errcode: 81013, errmsg: 'user & party & tag all invalid' }) }).fetchImpl });
    await assert.rejects(async () => await rejected.sendMessage({ chatId: 'zhangsan', text: 'x' }), (error) => {
      assert.equal(/** @type {any} */ (error).published, 'no', '平台明确拒绝就是没发出去，可以安全重发');
      return true;
    });

    const limited = createWecomTransport({ config: resolveWecomConfig({}, WECOM_ENV, '/home/me'), fetchImpl: fakeApi({ onSend: () => ({ errcode: 45009, errmsg: 'api freq out of limit' }) }).fetchImpl });
    await assert.rejects(async () => await limited.sendMessage({ chatId: 'zhangsan', text: 'x' }), (error) => {
      assert.equal(/** @type {any} */ (error).published, 'no');
      return true;
    });

    const calls = [];
    /** @type {any} */
    const serverError = async (/** @type {any} */ input) => {
      calls.push(String(input));
      if (String(input).includes('/gettoken')) return json({ errcode: 0, access_token: 'T', expires_in: 7200 });
      return new Response('<html>502</html>', { status: 502 });
    };
    const failing = createWecomTransport({ config: resolveWecomConfig({}, WECOM_ENV, '/home/me'), fetchImpl: serverError });
    await assert.rejects(async () => await failing.sendMessage({ chatId: 'zhangsan', text: 'x' }), (error) => {
      assert.equal(/** @type {any} */ (error).published, 'unknown', '5xx 可能已经投给企业微信');
      return true;
    });
    assert.ok(calls.length >= 2);
  });


  it('回执不是有限数值 errcode 时不算"明确拒绝"：POST 返回 {} 标 unknown', async () => {
    /** @type {any} */
    const emptyBody = async (/** @type {any} */ input) => {
      if (String(input).includes('/gettoken')) return json({ errcode: 0, access_token: 'T', expires_in: 7200 });
      return json({});
    };
    const transport = createWecomTransport({ config: resolveWecomConfig({}, WECOM_ENV, '/home/me'), fetchImpl: emptyBody });
    await assert.rejects(async () => await transport.sendMessage({ chatId: 'zhangsan', text: 'x' }), (error) => {
      assert.equal(/** @type {any} */ (error).published, 'unknown', '读不懂的回执不能标成没发出去');
      return true;
    });

    const bridgeConfig = resolveWecomConfig({ mode: 'bridge', bridgeSendUrl: 'http://127.0.0.1:9/send' }, WECOM_ENV, '/tmp');
    // 桥接通道对空回执的既有语义是"已转发"，这里只锁定不误判为没发出去。
    const bridge = createBridgeTransport({ config: bridgeConfig, fetchImpl: async () => new Response('{}', { status: 200 }) });
    const sent = await bridge.sendMessage({ chatId: 'zhangsan', text: 'x' });
    assert.match(sent.message_id, /^bridge-/u);
  });


  it('errcode 不是有限数值时既不算成功也不算明确拒绝', async () => {
    for (const errcode of [null, false, undefined, '0']) {
      /** @type {any} */
      const reply = async (/** @type {any} */ input) => String(input).includes('/gettoken')
        ? json({ errcode: 0, access_token: 'T', expires_in: 7200 })
        : json({ errcode });
      const transport = createWecomTransport({ config: resolveWecomConfig({}, WECOM_ENV, '/home/me'), fetchImpl: reply });
      await assert.rejects(async () => await transport.sendMessage({ chatId: 'zhangsan', text: 'x' }), (error) => {
        assert.equal(/** @type {any} */ (error).published, 'unknown', 'errcode=' + String(errcode));
        return true;
      });
    }
  });

  it('HTTP 5xx 一律按回执未确认，不能被 body 里的业务错误码覆盖', async () => {
    /** @type {any} */
    const failing = async (/** @type {any} */ input) => {
      if (String(input).includes('/gettoken')) return json({ errcode: 0, access_token: 'T', expires_in: 7200 });
      return json({ errcode: 81013, errmsg: 'user invalid' }, 502);
    };
    const transport = createWecomTransport({ config: resolveWecomConfig({}, WECOM_ENV, '/home/me'), fetchImpl: failing });
    await assert.rejects(async () => await transport.sendMessage({ chatId: 'zhangsan', text: 'x' }), (error) => {
      assert.equal(/** @type {any} */ (error).published, 'unknown');
      return true;
    });
  });

  it('桥接传输同样区分 4xx 与 5xx 的发布判定', async () => {
    const config = resolveWecomConfig({ mode: 'bridge', bridgeSendUrl: 'http://127.0.0.1:9/send' }, WECOM_ENV, '/tmp');
    const withStatus = (/** @type {number} */ status) => createBridgeTransport({
      config,
      fetchImpl: async () => new Response('bridge says ' + String(status), { status })
    });
    await assert.rejects(async () => await withStatus(400).sendMessage({ chatId: 'zhangsan', text: 'x' }), (error) => {
      assert.equal(/** @type {any} */ (error).published, 'no');
      return true;
    });
    await assert.rejects(async () => await withStatus(503).sendMessage({ chatId: 'zhangsan', text: 'x' }), (error) => {
      assert.equal(/** @type {any} */ (error).published, 'unknown');
      return true;
    });
  });

  it('发送文件：先 media/upload 再 file 消息', async () => {
    const api = fakeApi();
    const dir = mkdtempSync(join(tmpdir(), 'wecom-file-'));
    const path = join(dir, 'report.pdf');
    writeFileSync(path, 'pdf-bytes');
    const transport = createWecomTransport({ config: resolveWecomConfig({}, WECOM_ENV, '/home/me'), fetchImpl: api.fetchImpl });
    const sent = await transport.sendDocument({ chatId: 'zhangsan', path });
    assert.equal(sent.message_id, 'msg-1', 'upload 不是 message/send，msgid 计数只算消息');
    const upload = api.calls.find((call) => call.url.includes('/cgi-bin/media/upload'));
    assert.match(upload?.url ?? '', /type=file/u);
    const form = /** @type {FormData} */ (upload?.init.body);
    assert.equal(/** @type {File} */ (form.get('media')).name, 'report.pdf');
    const fileMessage = JSON.parse(String(api.calls.filter((call) => call.url.includes('/message/send')).at(-1)?.init.body));
    assert.equal(fileMessage.msgtype, 'file');
    assert.equal(fileMessage.file.media_id, 'MEDIA-1');
  });

  it('下载媒体：二进制直返；错误 JSON 变成异常', async () => {
    const api = fakeApi();
    const transport = createWecomTransport({ config: resolveWecomConfig({}, WECOM_ENV, '/home/me'), fetchImpl: api.fetchImpl });
    const file = await transport.downloadFile({ fileId: 'ok' });
    assert.equal(file.bytes.toString('utf8'), 'audio-bytes');
    assert.equal(file.name, 'voice.amr');
    await assert.rejects(transport.downloadFile({ fileId: 'bad' }), /40007/u);
  });

  it('probe 报告 corpId/agentId；取 token 失败则 ok=false', async () => {
    const ok = createWecomTransport({ config: resolveWecomConfig({}, WECOM_ENV, '/home/me'), fetchImpl: fakeApi().fetchImpl });
    const healthy = await ok.probe();
    assert.equal(healthy.ok, true);
    assert.match(healthy.detail ?? '', /ww-corp/u);
    assert.match(healthy.detail ?? '', /1000002/u);

    const broken = createWecomTransport({
      config: resolveWecomConfig({}, WECOM_ENV, '/home/me'),
      fetchImpl: /** @type {any} */ (async () => json({ errcode: 40013, errmsg: 'invalid corpid' }))
    });
    const unhealthy = await broken.probe();
    assert.equal(unhealthy.ok, false);
    assert.match(unhealthy.detail ?? '', /40013/u);
  });
});

describe('占位符传输', () => {
  it('pull 读出未处理的行，附件走 sim:// 协议取回；出站写 outbox', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wecom-sim-'));
    const transport = createSimulatedTransport({ dir });
    const inbox = [
      JSON.stringify({ userId: 'zhangsan', text: '第一条' }),
      JSON.stringify({ userId: 'zhangsan', text: '', attachments: [{ kind: 'voice', name: 'v.amr', data_base64: Buffer.from('voice!').toString('base64') }] })
    ].join('\n') + '\n';
    writeFileSync(join(dir, 'inbox.jsonl'), inbox);

    const first = await transport.pull();
    assert.equal(first.length, 2);
    assert.equal(first[0].id, 'sim-0', '缺省 id 用行号，且不受后续行数影响');
    assert.equal(first[0].text, '第一条');
    assert.match(first[1].attachments[0].url, /^sim:\/\//u);
    const file = await transport.downloadFile({ fileId: first[1].attachments[0].url });
    assert.equal(file.bytes.toString('utf8'), 'voice!');
    assert.equal(file.name, 'v.amr');
    assert.deepEqual(await transport.pull(), [], '同一个 index 只读一次');

    const sent = await transport.sendMessage({ chatId: 'zhangsan', text: '回你' });
    await transport.sendDocument({ chatId: 'zhangsan', path: '/tmp/a.pdf', caption: '报告' });
    const outbox = readFileSync(join(dir, 'outbox.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(outbox[0].kind, 'send');
    assert.equal(outbox[0].text, '回你');
    assert.equal(outbox[0].messageId, sent.message_id);
    assert.equal(outbox[1].kind, 'document');
    assert.equal((await transport.probe()).ok, true);
  });
});

describe('桥接传输', () => {
  /** @param {{ status?: number, body?: any }} [options] */
  function fakeBridge(options = {}) {
    /** @type {{ url: string, init: any }[]} */
    const calls = [];
    const fetchImpl = async (/** @type {any} */ input, /** @type {any} */ init = {}) => {
      const url = String(input);
      calls.push({ url, init });
      if (url.startsWith('http://bridge.local/file')) {
        return new Response(Buffer.from('file-bytes'), { status: 200, headers: { 'content-type': 'audio/amr' } });
      }
      if (init.method === 'GET') return new Response('{"ok":true}', { status: options.status ?? 200 });
      return new Response(JSON.stringify(options.body ?? { id: 'bridge-1' }), { status: options.status ?? 200, headers: { 'content-type': 'application/json' } });
    };
    return { fetchImpl: /** @type {typeof fetch} */ (/** @type {unknown} */ (fetchImpl)), calls };
  }

  /** @param {Record<string, string>} [overrides] */
  const bridgeConfig = (overrides = {}) => resolveWecomConfig({}, env({
    DSH_WECOM_MODE: 'bridge',
    DSH_WECOM_ALLOWED_USERS: 'zhangsan',
    DSH_WECOM_BRIDGE_URL: 'http://127.0.0.1:9000/send',
    DSH_WECOM_BRIDGE_KEY: 'shared',
    ...overrides
  }), '/home/me');

  it('出站把文本/文件 POST 给桥接进程，并带上共享密钥', async () => {
    const bridge = fakeBridge();
    const transport = createBridgeTransport({ config: bridgeConfig(), fetchImpl: bridge.fetchImpl });
    assert.equal((await transport.sendMessage({ chatId: 'zhangsan', text: '你好' })).message_id, 'bridge-1');
    await transport.sendDocument({ chatId: 'zhangsan', path: '/tmp/a.pdf', caption: '报告' });
    const text = JSON.parse(String(bridge.calls[0]?.init.body));
    assert.deepEqual(text, { kind: 'text', chatId: 'zhangsan', text: '你好' });
    assert.equal(bridge.calls[0]?.init.headers.authorization, 'Bearer shared');
    const file = JSON.parse(String(bridge.calls[1]?.init.body));
    assert.equal(file.kind, 'file');
    assert.equal(file.path, '/tmp/a.pdf');
  });

  it('附件按 URL 取回；只允许 http(s)', async () => {
    const bridge = fakeBridge();
    const transport = createBridgeTransport({ config: bridgeConfig(), fetchImpl: bridge.fetchImpl });
    const file = await transport.downloadFile({ fileId: 'http://bridge.local/file/a.amr' });
    assert.equal(file.bytes.toString('utf8'), 'file-bytes');
    assert.equal(file.name, 'a.amr');
    await assert.rejects(transport.downloadFile({ fileId: 'ftp://x/y' }), /只支持 http\(s\)/u);
  });

  it('probe 区分可达与 5xx', async () => {
    const ok = createBridgeTransport({ config: bridgeConfig(), fetchImpl: fakeBridge().fetchImpl });
    assert.equal((await ok.probe()).ok, true);
    const bad = createBridgeTransport({ config: bridgeConfig(), fetchImpl: fakeBridge({ status: 503 }).fetchImpl });
    assert.equal((await bad.probe()).ok, false);
  });
});
