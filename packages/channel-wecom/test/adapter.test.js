import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createWecomAdapter } from '../src/adapter.js';
import { normalizeBridgeMessage } from '../src/normalize.js';
import { createSimulatedTransport } from '../src/transport.js';
import { createFakeHost, sleep } from './support/fake-host.js';

/** 起一个跑在占位符传输上的适配器。 */
async function harness({ pollIntervalMs = 10, maxTextBytes = 2048, failIngest = 0, entries = [] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'wecom-adapter-'));
  if (entries.length > 0) {
    writeFileSync(join(dir, 'inbox.jsonl'), entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n');
  }
  const transport = createSimulatedTransport({ dir });
  const adapter = createWecomAdapter({
    transport,
    pollIntervalMs,
    maxTextBytes,
    normalize: (/** @type {any} */ json) => normalizeBridgeMessage(json, { channel: 'wecom', account: 'default' }),
    logger: { info: () => {}, warn: () => {}, error: () => {} }
  });
  const host = createFakeHost({ failIngest });
  await adapter.start(host);
  return { dir, transport, adapter, host };
}

/**
 * 往占位符 inbox 追加一条（用于"先出站、再入站"的场景）。
 * @param {string} dir
 * @param {any} entry
 */
function appendInbox(dir, entry) {
  writeFileSync(join(dir, 'inbox.jsonl'), readFileSync(join(dir, 'inbox.jsonl'), 'utf8') + JSON.stringify(entry) + '\n');
}

/** @param {string} dir */
function outbox(dir) {
  return readFileSync(join(dir, 'outbox.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

describe('企业微信适配器', () => {
  it('声明不能编辑消息、不用键盘：core 因此只发终稿', async () => {
    const h = await harness();
    try {
      assert.equal(h.adapter.capabilities.edit, false);
      assert.equal(h.adapter.capabilities.buttons, false);
      assert.equal(h.adapter.id, 'wecom');
    } finally {
      await h.adapter.stop();
    }
  });

  it('占位符入站：归一化后交给 core，语音附件下载落盘并带上转写', async () => {
    const h = await harness({
      entries: [
        { userId: 'zhangsan', text: '你好' },
        { userId: 'zhangsan', attachments: [{ kind: 'voice', name: 'v.amr', data_base64: Buffer.from('voice!').toString('base64'), transcript: '平台给的转写' }] }
      ]
    });
    try {
      await sleep(60);
      assert.equal(h.host.ingested.length, 2);
      assert.equal(h.host.ingested[0].text, '你好');
      const voice = h.host.ingested[1];
      assert.equal(voice.attachments[0].path, '/tmp/inbox/v.amr');
      assert.equal(voice.attachments[0].transcript, '平台给的转写');
      assert.equal(h.host.saved[0].bytes.toString('utf8'), 'voice!');
      assert.ok(h.host.polls.length >= 1);
    } finally {
      await h.adapter.stop();
    }
  });

  it('出站：按钮翻成编号列表，长文本按字节分条', async () => {
    const h = await harness({ maxTextBytes: 200 });
    try {
      const sent = await h.adapter.send({ chatId: 'zhangsan' }, '要发布吗？', {
        buttons: [[{ label: '批准一次', data: 'ap:nonce:y' }, { label: '拒绝', data: 'ap:nonce:n' }]]
      });
      assert.ok(sent.messageId.startsWith('sim-'));
      const first = outbox(h.dir)[0];
      assert.match(first.text, /1\. 批准一次/u);
      assert.match(first.text, /2\. 拒绝/u);
      assert.deepEqual(h.adapter.choicesFor('zhangsan').map((/** @type {any} */ option) => option.data), ['ap:nonce:y', 'ap:nonce:n']);

      await h.adapter.send({ chatId: 'zhangsan' }, '中'.repeat(200));
      for (const entry of outbox(h.dir)) assert.ok(Buffer.byteLength(entry.text, 'utf8') <= 200);
    } finally {
      await h.adapter.stop();
    }
  });

  it('数字回复被还原成 callback 事件（审批/提问只认 callback）', async () => {
    const h = await harness();
    try {
      // 先发出带选项的消息（记住这一轮的按钮），再让用户回数字。
      await h.adapter.send({ chatId: 'zhangsan' }, '要发布吗？', { buttons: [[{ label: '批准一次', data: 'ap:n:y' }], [{ label: '拒绝', data: 'ap:n:n' }]] });
      appendInbox(h.dir, { userId: 'zhangsan', text: '2' });
      await sleep(60);
      const event = h.host.ingested.at(-1);
      assert.equal(event.kind, 'callback');
      assert.equal(event.callback.data, 'ap:n:n');
      assert.equal(event.text, '');
      assert.equal(event.chatId, 'zhangsan');
    } finally {
      await h.adapter.stop();
    }
  });

  it('没有待选按钮时数字仍是普通文本', async () => {
    const h = await harness({ entries: [{ userId: 'zhangsan', text: '2' }] });
    try {
      await sleep(60);
      assert.equal(h.host.ingested.at(-1).kind, 'message');
      assert.equal(h.host.ingested.at(-1).text, '2');
    } finally {
      await h.adapter.stop();
    }
  });

  it('入站失败会重试，连续失败才放弃并上报错误', async () => {
    const retried = await harness({ entries: [{ userId: 'zhangsan', text: '一' }], failIngest: 2 });
    try {
      await sleep(700);
      assert.equal(retried.host.ingested.length, 3, '失败两次后第三次成功');
      assert.equal(retried.host.errors.length, 0);
    } finally {
      await retried.adapter.stop();
    }

    const broken = await harness({ entries: [{ userId: 'zhangsan', text: '二' }], failIngest: 9 });
    try {
      await sleep(700);
      assert.equal(broken.host.ingested.length, 3, '最多尝试三次');
      assert.equal(broken.host.errors.length, 1, '连续失败要上报错误（平台没有回退游标）');
    } finally {
      await broken.adapter.stop();
    }
  });

  it('不支持的消息只记日志，不进管线', async () => {
    // 第一行缺 userId：归一化只能判成 unsupported，不该进管线。
    const h = await harness({ entries: [{ id: 'b-broken' }, { userId: 'zhangsan', text: 'ok' }] });
    try {
      await sleep(60);
      assert.equal(h.host.ingested.length, 1);
      assert.equal(h.host.ingested[0].text, 'ok');
    } finally {
      await h.adapter.stop();
    }
  });

  it('edit 是兜底：不支持的通道照样能把内容发出去；空文本不发送', async () => {
    const h = await harness();
    try {
      assert.equal(await h.adapter.edit({ chatId: 'zhangsan' }, 'm-1', ''), 'unchanged');
      assert.equal(await h.adapter.edit({ chatId: 'zhangsan' }, 'm-1', '补发一条'), 'ok');
      assert.equal(outbox(h.dir).at(-1).text, '补发一条');
      const doc = await h.adapter.sendDocument({ chatId: 'zhangsan' }, { path: '/tmp/a.pdf', caption: '报告' });
      assert.ok(doc.messageId.startsWith('sim-doc-'));
      assert.equal(outbox(h.dir).at(-1).kind, 'document');
      assert.equal((await h.adapter.probe()).ok, true);
    } finally {
      await h.adapter.stop();
    }
  });
});
