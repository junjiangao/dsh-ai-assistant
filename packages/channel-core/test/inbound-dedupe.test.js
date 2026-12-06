import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { AuditLog } from '../src/audit.js';
import { resolveCoreConfig } from '../src/config.js';
import { Heartbeat } from '../src/heartbeat.js';
import { contentDigest, createInbound } from '../src/inbound.js';
import { RuntimeState } from '../src/runtime.js';
import { ChannelStores } from '../src/stores.js';

/**
 * 最小入站装配：只关心「重复投递」这一路。
 * @param {string} prefix
 * @param {{ parse?: (text: string) => any }} [options]
 */
function harness(prefix, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const clock = { now: () => 1000 };
  const config = resolveCoreConfig({ home: dir, owners: { telegram: ['7'] } });
  const stores = new ChannelStores({ dir: join(dir, 'channels', 'telegram'), channel: 'telegram', clock });
  /** @type {string[]} */
  const warns = [];
  /** @type {any[]} */
  const prompts = [];
  const inbound = createInbound({
    config,
    clock,
    logger: { debug: () => {}, info: () => {}, warn: (message) => warns.push(message), error: () => {} },
    audit: new AuditLog({ dir: join(dir, 'audit') }),
    state: new RuntimeState({ clock }),
    heartbeat: new Heartbeat({ path: join(dir, 'run', 'heartbeat.json'), clock }),
    storeFor: () => stores,
    sessionController: {
      create: async () => ({ sessionId: 'session-1' }),
      prompt: async (/** @type {any} */ request) => { prompts.push(request); return { accepted: true }; }
    },
    questions: { tryAnswer: async () => ({ handled: false }) },
    commands: { parse: options.parse ?? (() => undefined), handle: async () => ({ handled: false }) }
  });
  return { inbound, warns, prompts, stores };
}

/** @param {{ text?: string, quote?: string, rawId?: string }} [options] */
function event({ text = '你好', quote, rawId = 'm-1' } = {}) {
  return {
    channel: 'telegram',
    account: 'default',
    rawId,
    userId: '7',
    chatId: '42',
    kind: /** @type {const} */ ('message'),
    text,
    ...(quote === undefined ? {} : { telegram: { quote } }),
    nextCursor: 1,
    receivedAt: 1000
  };
}

describe('入站重复投递', () => {
  it('内容一致的重投静默忽略，只提交一次', async () => {
    const { inbound, warns, prompts } = harness('inbound-dedupe-same-');
    await inbound.ingest(event());
    const again = await inbound.ingest(event());
    assert.equal(again.status, 'duplicate');
    assert.equal(prompts.length, 1);
    assert.deepEqual(warns, []);
  });

  it('同一条 id 内容漂移时告警，但仍按首次记录处理并 ACK', async () => {
    const { inbound, warns, prompts, stores } = harness('inbound-dedupe-drift-');
    await inbound.ingest(event({ text: '原始内容' }));
    const again = await inbound.ingest(event({ text: '被编辑过的内容' }));
    assert.equal(again.status, 'duplicate', '必须 ACK，否则平台会无限重投');
    assert.equal(prompts.length, 1, '不得二次提交模型');
    assert.equal(warns.length, 1);
    assert.match(warns[0], /重复事件/);
    assert.match(warns[0], /内容与首次落盘不一致/);
    const [first, second] = [contentDigest(event({ text: '原始内容' })), contentDigest(event({ text: '被编辑过的内容' }))];
    assert.ok(warns[0].includes(first) && warns[0].includes(second), '告警里要能看出两边摘要');
    assert.equal(stores.receipts.digest('telegram:default:m-1'), first, '保留首次摘要');
  });

  it('旧格式收据（只有 [key, ts]）跳过摘要比对，不制造假告警', async () => {
    const { inbound, warns, prompts, stores } = harness('inbound-dedupe-legacy-');
    await stores.receipts.add('telegram:default:m-1');
    const result = await inbound.ingest(event());
    assert.equal(result.status, 'duplicate');
    assert.equal(prompts.length, 0);
    assert.deepEqual(warns, []);
  });

  it('/queue 改写正文后重投同一原文，不误报内容漂移', async () => {
    const parse = (/** @type {string} */ text) => /^\/queue\s+/u.test(text)
      ? { name: 'queue', args: text.replace(/^\/queue\s+/u, '') } : undefined;
    const { inbound, warns, prompts } = harness('inbound-queue-digest-', { parse });
    const first = await inbound.ingest(event({ text: '/queue 你好' }));
    assert.equal(first.status, 'accepted');
    assert.equal(/** @type {any} */ (prompts[0]).content[0].text, '你好', '提交给模型的是去掉前缀的正文');
    const again = await inbound.ingest(event({ text: '/queue 你好' }));
    assert.equal(again.status, 'duplicate');
    assert.deepEqual(warns, [], '摘要必须在去前缀之前固定，否则会误报漂移');
  });

  it('转发来源会作为一行前缀进入正文，和引用一样只是上下文', async () => {
    const { inbound, prompts } = harness('inbound-forward-');
    await inbound.ingest({ ...event({ text: '看看这个', quote: '被引用的原话' }), telegram: { quote: '被引用的原话', forwardFrom: '运维频道' } });
    assert.equal(prompts.length, 1);
    const content = /** @type {any} */ (prompts[0]).content[0].text;
    assert.match(content, /^\[转发自 运维频道\]/u);
    assert.match(content, /\[用户引用的消息\]\n被引用的原话\n\[引用结束\]/u);
    assert.ok(content.endsWith('看看这个'));
  });

  it('转发来源与引用参与摘录，但下载路径与转写不参与', () => {
    const base = contentDigest(event());
    assert.notEqual(base, contentDigest(event({ quote: '引用的一句话' })));
    const withForward = { ...event(), telegram: { forwardFrom: '@someone' } };
    assert.notEqual(base, contentDigest(withForward));
    const withPath = { ...event(), attachments: [{ kind: /** @type {const} */ ('voice'), name: 'a.ogg', size: 10, fileId: 'f-1', path: '/tmp/x.ogg', transcript: '话', downloadError: 'x' }] };
    const otherPath = { ...event(), attachments: [{ kind: /** @type {const} */ ('voice'), name: 'a.ogg', size: 10, fileId: 'f-1', path: '/tmp/y.ogg', transcript: '别的话' }] };
    assert.equal(contentDigest(withPath), contentDigest(otherPath), '处理产物变化不该触发漂移告警');
  });
});
