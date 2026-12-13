import assert from 'node:assert/strict';
import { createCipheriv } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { createBotReply } from '../src/bot-reply.js';
import { createWecomBotTransport } from '../src/bot-transport.js';
import { resolveWecomConfig } from '../src/config.js';

test('智能机器人以订阅和发送回执结算，只有授权用户能进入收件箱', async () => {
  const frames = [];
  let ws;
  class Socket extends EventTarget {
    constructor() {
      super();
      ws = this;
    }
    send(text) {
      const frame = JSON.parse(text);
      frames.push(frame);
      queueMicrotask(() => this.receive({ headers: frame.headers, errcode: 0 }));
    }
    receive(data) {
      this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(data) }));
    }
    close() {}
  }
  const config = resolveWecomConfig({}, {
    DSH_WECOM_MODE: 'bot', DSH_WECOM_BOT_ID: 'example', DSH_WECOM_BOT_SECRET: 'test-key',
    DSH_WECOM_ALLOWED_USERS: 'owner'
  });
  const accepted = [];
  const health = [];
  const transport = createWecomBotTransport({ config, WebSocketImpl: Socket });
  try {
    transport.start(async (event) => accepted.push(event), (state) => health.push(state));
    ws.dispatchEvent(new Event('open'));
    await setImmediate();
    assert.equal(health.at(-1).ok, true);
    assert.equal(frames[0].cmd, 'aibot_subscribe');
    for (const userid of ['other', 'owner']) {
      ws.receive({ cmd: 'aibot_msg_callback', headers: { req_id: 'request' },
        body: { msgid: 'message', chattype: 'single', from: { userid }, text: { content: '/status' } } });
    }
    assert.equal(accepted.length, 1);
    assert.equal(accepted[0].chatId, 'owner');
    assert.equal(accepted[0].text, '/status');
    const sent = await transport.sendMessage({ chatId: 'owner', text: '状态正常' });
    assert.equal(frames.at(-1).cmd, 'aibot_send_msg');
    assert.equal(sent.message_id, frames.at(-1).headers.req_id);
  } finally {
    transport.stop();
  }
});


test('智能机器人回执错误码是明确的"没发出去"，限流另带 retryAfterMs', async () => {
  let ws;
  class Socket extends EventTarget {
    constructor() { super(); ws = this; }
    send(text) {
      const frame = JSON.parse(text);
      const errcode = frame.body?.msgtype === undefined ? 0 : 846607;
      queueMicrotask(() => this.receive({ headers: frame.headers, errcode }));
    }
    receive(data) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(data) })); }
    close() {}
  }
  const config = resolveWecomConfig({}, {
    DSH_WECOM_MODE: 'bot', DSH_WECOM_BOT_ID: 'example', DSH_WECOM_BOT_SECRET: 'test-key',
    DSH_WECOM_ALLOWED_USERS: 'owner'
  });
  const transport = createWecomBotTransport({ config, WebSocketImpl: Socket });
  try {
    transport.start(async () => {}, () => {});
    ws.dispatchEvent(new Event('open'));
    await setImmediate();
    await assert.rejects(transport.sendMessage({ chatId: 'owner', text: '状态正常' }), (error) => {
      assert.equal(/** @type {any} */ (error).published, 'no');
      assert.equal(/** @type {any} */ (error).code, 'WECOM_RATE_LIMITED');
      assert.equal(/** @type {any} */ (error).retryAfterMs, 2000);
      return true;
    });
  } finally {
    transport.stop();
  }
});
test('智能机器人媒体回调解密，分片上传完成后发送文件回执', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'wecom-media-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'result.txt');
  const outgoing = Buffer.alloc(512 * 1024 + 7, 65);
  await writeFile(file, outgoing);
  const bytes = Buffer.from('fixture media');
  const key = Buffer.alloc(32, 42);
  const pad = 32 - bytes.length;
  const cipher = createCipheriv('aes-256-cbc', key, key.subarray(0, 16));
  cipher.setAutoPadding(false);
  const ciphertext = Buffer.concat([cipher.update(Buffer.concat([bytes, Buffer.alloc(pad, pad)])), cipher.final()]);
  const frames = [];
  let socket;
  class Socket extends EventTarget {
    constructor() { super(); socket = this; }
    receive(frame) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(frame) })); }
    send(text) {
      const frame = JSON.parse(text);
      frames.push(frame);
      const body = frame.cmd === 'aibot_upload_media_init' ? { upload_id: 'upload-fixture' }
        : frame.cmd === 'aibot_upload_media_finish' ? { media_id: 'media-fixture' } : {};
      queueMicrotask(() => this.receive({ headers: frame.headers, errcode: 0, body }));
    }
    close() {}
  }
  const config = resolveWecomConfig({ mode: 'bot', botId: 'example', botSecret: 'fixture', allowedUsers: ['owner'] });
  const transport = createWecomBotTransport({ config, WebSocketImpl: Socket,
    async fetchImpl(url, opts) {
      assert.equal(url.hostname, 'ww-aibot-img-1258476243.cos.ap-guangzhou.myqcloud.com');
      assert.equal(opts.redirect, 'error');
      return new Response(ciphertext, { headers: { 'Content-Disposition': "attachment; filename*=UTF-8''report.txt" } });
    }
  });
  const accepted = [];
  transport.start(async (event) => accepted.push(event), () => {});
  t.after(() => transport.stop());
  socket.dispatchEvent(new Event('open'));
  await setImmediate();
  const image = {
    url: 'https://ww-aibot-img-1258476243.cos.ap-guangzhou.myqcloud.com/example',
    aeskey: key.toString('base64')
  };
  socket.receive({ cmd: 'aibot_msg_callback', headers: { req_id: 'group-request' },
    body: { msgid: 'media-message', chattype: 'group', chatid: 'group-room', from: { userid: 'owner' },
      msgtype: 'mixed', mixed: { msg_item: [{ msgtype: 'image', image }] } } });
  assert.equal(accepted[0].attachments[0].kind, 'photo');
  assert.deepEqual(await transport.downloadFile({ fileId: accepted[0].attachments[0].fileId }), { bytes, name: 'report.txt' });
  const result = await transport.sendDocument({ chatId: 'group-room', path: file });
  assert.equal(result.message_id, 'group-request');
  assert.deepEqual(frames.slice(1).map(({ cmd }) => cmd), [
    'aibot_upload_media_init', 'aibot_upload_media_chunk', 'aibot_upload_media_chunk',
    'aibot_upload_media_finish', 'aibot_respond_msg'
  ]);
  assert.equal(frames[1].body.total_size, outgoing.length);
  assert.equal(frames[1].body.total_chunks, 2);
  assert.deepEqual(Buffer.concat(frames.slice(2, 4).map(({ body }) => Buffer.from(body.base64_data, 'base64'))), outgoing);
  assert.deepEqual(frames.at(-1).body, { msgtype: 'file', file: { media_id: 'media-fixture' } });
});

test('同群两个入站各自建立回复流，丢失终帧回执时不补发第二份终稿', async (t) => {
  const frames = [];
  const accepted = [];
  let socket;
  class Socket extends EventTarget {
    constructor() { super(); socket = this; }
    receive(frame) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(frame) })); }
    send(text) {
      const frame = JSON.parse(text);
      frames.push(frame);
      if (frame.headers.req_id === 'r2' && frame.body.stream?.finish) return;
      queueMicrotask(() => this.receive({ headers: frame.headers, errcode: 0 }));
    }
    close() {}
  }
  const config = resolveWecomConfig({ mode: 'bot', botId: 'example', botSecret: 'fixture', allowedUsers: ['owner'], timeoutMs: 100 },
    { DSH_WECOM_STREAMING: 'stream' });
  const transport = createWecomBotTransport({ config, WebSocketImpl: Socket, replyTiming: { updateMs: 10 } });
  t.after(() => transport.stop());
  transport.start(async (event) => accepted.push(event), () => {});
  socket.dispatchEvent(new Event('open'));
  await setImmediate();
  for (const i of [1, 2]) socket.receive({
    cmd: 'aibot_msg_callback', headers: { req_id: 'r' + i },
    body: { msgid: 'm' + i, chattype: 'group', chatid: 'shared', from: { userid: 'owner' }, text: { content: '题目 ' + i } }
  });
  const first = transport.openReply(accepted[0], false);
  const second = transport.openReply(accepted[1], true);
  assert.equal(transport.openReply(accepted[0], false), undefined);
  first.update('部分正文', '正在执行 check');
  await new Promise((resolve) => setTimeout(resolve, 28));
  const pending = second.finish('二号终稿');
  const checked = assert.rejects(pending, { code: 'WECOM_ACK_UNKNOWN', published: 'unknown' });
  await first.finish('一号终稿');
  await Promise.all([checked, new Promise((resolve) => setTimeout(resolve, 120))]);
  const one = frames.filter((row) => row.headers.req_id === 'r1').map((row) => row.body.stream);
  const two = frames.filter((row) => row.headers.req_id === 'r2').map((row) => row.body.stream);
  assert.equal(one[0].content, '正在处理…');
  assert.ok(one.some((row) => row.content === '部分正文'));
  assert.equal(one.some((row) => row.content.includes('正在执行 check')), false);
  assert.equal(one.at(-1).content, '一号终稿');
  assert.equal(two[0].content, '排队中…');
  assert.equal(two.at(-1).content, '二号终稿');
  assert.ok(one.every((row) => row.id === one[0].id));
  assert.ok(two.every((row) => row.id === two[0].id));
  assert.notEqual(one[0].id, two[0].id);
  assert.equal(frames.some((row) => row.cmd === 'aibot_send_msg'), false);
});

test('隐藏思考与进度时只用正文打开流，多次更新共用一个流', async () => {
  const frames = [];
  const reply = createBotReply({
    mode: 'stream', showThinking: false, receivedAt: Date.now(), queued: true, maxBytes: 2048,
    active: () => true,
    respond: async (frame) => { frames.push(frame); return 'passive'; },
    proactive: async () => { throw new Error('不应降级'); }
  });
  reply.update('', '正在分析…');
  assert.deepEqual(frames, []);
  reply.update('部分正文', '正在执行 check');
  reply.update('更新正文', '正在执行 check');
  assert.equal((await reply.finish('终稿')).messageId, 'passive');
  assert.deepEqual(frames.map(({ msgtype, stream }) => [msgtype, stream.content, stream.finish]), [
    ['stream', '部分正文', false],
    ['stream', '终稿', true]
  ]);
  assert.equal(frames[0].stream.id, frames[1].stream.id);
});

test('关闭提示时，窗口内的进度模式仍用被动回复等待终稿', async () => {
  const frames = [];
  const reply = createBotReply({
    mode: 'status', receivedAt: Date.now(), showThinking: false, queued: false, maxBytes: 2048,
    active: () => true,
    respond: async (frame) => { frames.push(frame); return 'passive'; },
    proactive: async () => { throw new Error('窗口内不应使用主动发送'); }
  });
  reply.update('', '正在分析…');
  reply.update('部分正文', '');
  assert.deepEqual(frames, []);
  assert.equal((await reply.finish('终稿')).messageId, 'passive');
  assert.deepEqual(frames, [{ msgtype: 'markdown', markdown: { content: '终稿' } }]);
});

test('被动回复只传剩余窗口，且窗口内 limit 是有限正数', async () => {
  /** @type {Array<number|undefined>} */
  const limits = [];
  const receivedAt = Date.now() - 4000;
  const reply = createBotReply({
    mode: 'status', receivedAt, showThinking: false, queued: false, maxBytes: 2048, timing: { firstMs: 5000 },
    active: () => true,
    respond: async (_frame, limit) => { limits.push(limit); return 'passive'; },
    proactive: async () => { throw new Error('窗口内不应使用主动发送'); }
  });
  await reply.finish('终稿');
  assert.equal(limits.length, 1, '窗口内仍走被动回复');
  const limit = limits[0];
  assert.equal(typeof limit, 'number');
  assert.ok(Number.isFinite(limit) && limit > 0, '必须传有限正数的剩余窗口');
  assert.ok(/** @type {number} */ (limit) <= 5000, '不能超过首帧窗口');
});

test('超过首帧窗口后不再拿过期 req_id 发被动回复，改走主动发送', async () => {
  const frames = [];
  /** @type {string[]} */
  const proactive = [];
  const reply = createBotReply({
    mode: 'stream', receivedAt: Date.now() - 6000, showThinking: false, queued: false, maxBytes: 2048,
    active: () => true,
    respond: async (frame) => { frames.push(frame); return 'passive'; },
    proactive: async (text) => { proactive.push(text); return 'sent'; }
  });
  reply.update('', '正在分析…');
  reply.update('部分正文', '');
  assert.deepEqual(frames, [], '过期窗口内一条被动回复都不该发出');
  assert.equal((await reply.finish('终稿')).messageId, 'sent');
  assert.deepEqual(proactive, ['终稿']);
  assert.deepEqual(frames, []);
});

test('核心语义的未知回执不能从被动回复再降级为主动发送', async () => {
  let attempts = 0;
  const reply = createBotReply({
    mode: 'stream', receivedAt: Date.now(), showThinking: false, queued: false, maxBytes: 2048,
    active: () => true,
    respond: async () => { attempts++; throw Object.assign(Error('回执待核对'), { published: 'unknown' }); },
    proactive: async () => assert.fail('不得重发')
  });
  await assert.rejects(reply.finish('终稿'), {published:'unknown'});
  await assert.rejects(reply.finish('终稿'), {published:'unknown'});
  assert.equal(attempts, 1);
});

test('关闭流式（mode=off）时所有分段都走主动发送的同一条串行队列，严格按顺序发出', async () => {
  /** @type {string[]} */
  const proactive = [];
  /** @type {string[]} */
  const passive = [];
  /** @type {Promise<void>} */
  let queue = Promise.resolve();
  // 主动发送在同一 chat 上是串行的（与 bot-transport 的 sends 链一致）。
  const send = async (text) => {
    const previous = queue;
    let release = () => {};
    queue = new Promise((resolve) => { release = () => resolve(undefined); });
    await previous;
    proactive.push(text);
    release();
    return 'sent-' + String(proactive.length);
  };
  /** @type {Array<{messageId:string}>} */
  const finished = [];
  const make = () => createBotReply({
    mode: 'off', receivedAt: Date.now(), showThinking: false, queued: false, maxBytes: 2048,
    active: () => true,
    respond: async (frame) => { passive.push(JSON.stringify(frame)); return 'passive'; },
    proactive: async (text) => await send(text)
  });
  // 长终稿被拆成两段时，每段各自 finish 一次。
  const first = make();
  const second = make();
  finished.push(await first.finish('第 1 段'));
  finished.push(await second.finish('第 2 段'));
  assert.deepEqual(proactive, ['第 1 段', '第 2 段'], '两段都要发出且顺序不变');
  assert.deepEqual(passive, [], 'mode=off 不得走被动回复');
  assert.deepEqual(finished.map((item) => item.messageId), ['sent-1', 'sent-2']);
});
