import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { resolveWecomConfig } from '../src/config.js';
import { createWecomTransport } from '../src/transport.js';

const AES_KEY = 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG';

/** @param {'text'|'markdown'} [msgFormat] */
const httpConfig = (msgFormat = 'text') => resolveWecomConfig('ww-corp:1000002',
  JSON.stringify({ corpSecret: 'secret', token: 'token', encodingAESKey: AES_KEY }),
  { mode: 'wecom', msgFormat });

/** @param {any} payload @param {number} [status] */
const json = (payload, status = 200) => new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });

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
  it('应用返回 errcode=0 但无消息编号时只标记受理，不重复发送', async () => {
    const api = fakeApi({onSend:()=>({errcode:0})});
    const transport = createWecomTransport({config:httpConfig(),fetchImpl:api.fetchImpl});
    await assert.rejects(transport.sendMessage({chatId:'owner',text:'终稿'}),
      {published:'unknown',acceptedWithoutId:true});
    assert.equal(api.calls.filter(call=>call.url.includes('/cgi-bin/message/send')).length,1);
  });

  it('access_token 实例内缓存：两次出站只取一次 token', async () => {
    const api = fakeApi();
    let now = 1000;
    const transport = createWecomTransport({ config: httpConfig(), fetchImpl: api.fetchImpl, clock: { now: () => now } });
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

  it('按 Connector 的 msgFormat 发送', async () => {
    const api = fakeApi();
    const config = httpConfig('markdown');
    const transport = createWecomTransport({ config, fetchImpl: api.fetchImpl });
    await transport.sendMessage({ chatId: 'zhangsan', text: '你好' });
    const body = JSON.parse(String(api.calls.filter((call) => call.url.includes('/message/send')).at(-1)?.init.body));
    assert.equal(body.msgtype, 'markdown');
    assert.deepEqual(body.markdown, { content: '你好' });
  });

  it('token 失效（42001）时清缓存重试一次', async () => {
    const api = fakeApi({ onSend: (_body, token, count) => (count === 1 ? { errcode: 42001, errmsg: 'access_token expired' } : undefined) });
    const transport = createWecomTransport({ config: httpConfig(), fetchImpl: api.fetchImpl });
    const sent = await transport.sendMessage({ chatId: 'zhangsan', text: '你好' });
    assert.equal(sent.message_id, 'msg-2');
    assert.equal(api.tokenCalls(), 2);
  });

  it('频控错误带上 retryAfterMs，交给 core 的限速器重排', async () => {
    const api = fakeApi({ onSend: () => ({ errcode: 45009, errmsg: 'api freq out of limit' }) });
    const transport = createWecomTransport({ config: httpConfig(), fetchImpl: api.fetchImpl });
    await assert.rejects(transport.sendMessage({ chatId: 'zhangsan', text: 'x' }), (error) => {
      assert.equal(/** @type {any} */ (error).code, 'WECOM_RATE_LIMITED');
      assert.equal(/** @type {any} */ (error).retryAfterMs, 1000);
      return true;
    });
  });


  it('出站错误的发布判定：业务拒绝标 published=no，5xx 与读不懂的响应标 unknown', async () => {
    const rejected = createWecomTransport({ config: httpConfig(), fetchImpl: fakeApi({ onSend: () => ({ errcode: 81013, errmsg: 'user & party & tag all invalid' }) }).fetchImpl });
    await assert.rejects(async () => await rejected.sendMessage({ chatId: 'zhangsan', text: 'x' }), (error) => {
      assert.equal(/** @type {any} */ (error).published, 'no', '平台明确拒绝就是没发出去，可以安全重发');
      return true;
    });

    const limited = createWecomTransport({ config: httpConfig(), fetchImpl: fakeApi({ onSend: () => ({ errcode: 45009, errmsg: 'api freq out of limit' }) }).fetchImpl });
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
    const failing = createWecomTransport({ config: httpConfig(), fetchImpl: serverError });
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
    const transport = createWecomTransport({ config: httpConfig(), fetchImpl: emptyBody });
    await assert.rejects(async () => await transport.sendMessage({ chatId: 'zhangsan', text: 'x' }), (error) => {
      assert.equal(/** @type {any} */ (error).published, 'unknown', '读不懂的回执不能标成没发出去');
      return true;
    });

  });


  it('errcode 不是有限数值时既不算成功也不算明确拒绝', async () => {
    for (const errcode of [null, false, undefined, '0']) {
      /** @type {any} */
      const reply = async (/** @type {any} */ input) => String(input).includes('/gettoken')
        ? json({ errcode: 0, access_token: 'T', expires_in: 7200 })
        : json({ errcode });
      const transport = createWecomTransport({ config: httpConfig(), fetchImpl: reply });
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
    const transport = createWecomTransport({ config: httpConfig(), fetchImpl: failing });
    await assert.rejects(async () => await transport.sendMessage({ chatId: 'zhangsan', text: 'x' }), (error) => {
      assert.equal(/** @type {any} */ (error).published, 'unknown');
      return true;
    });
  });

  it('发送文件：先 media/upload 再 file 消息', async () => {
    const api = fakeApi();
    const dir = mkdtempSync(join(tmpdir(), 'wecom-file-'));
    const path = join(dir, 'report.pdf');
    writeFileSync(path, 'pdf-bytes');
    const transport = createWecomTransport({ config: httpConfig(), fetchImpl: api.fetchImpl });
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
    const transport = createWecomTransport({ config: httpConfig(), fetchImpl: api.fetchImpl });
    const file = await transport.downloadFile({ fileId: 'ok' });
    assert.equal(file.bytes.toString('utf8'), 'audio-bytes');
    assert.equal(file.name, 'voice.amr');
    await assert.rejects(transport.downloadFile({ fileId: 'bad' }), /40007/u);
  });

});
