import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { AuditLog } from '../src/audit.js';
import { resolveCoreConfig } from '../src/config.js';
import { Heartbeat } from '../src/heartbeat.js';
import { createInbound } from '../src/inbound.js';
import { RuntimeState } from '../src/runtime.js';
import { ChannelStores } from '../src/stores.js';

/**
 * 直接装配入站管线，只观察「正在输入」这一路：会话控制器与命令面都是桩。
 * @param {{ typingIntervalMs?: number, typing?: (route: any) => Promise<unknown>, commands?: any, hasActiveTurn?: (key: string) => boolean, entryPolicy?: (route: any) => any }} [options]
 */
function harness({ typingIntervalMs, typing, commands, hasActiveTurn, entryPolicy } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'inbound-typing-'));
  const clock = { now: () => 1000 };
  const config = resolveCoreConfig({
    home: dir,
    owners: { telegram: ['7'] },
    ...(typingIntervalMs === undefined ? {} : { typingIntervalMs })
  });
  const stores = new ChannelStores({ dir: join(dir, 'channels', 'telegram'), channel: 'telegram', clock });
  /** @type {any[]} */
  const prompts = [];
  /** @type {any[]} */
  const typings = [];
  /** @type {string[]} */
  const warns = [];
  const inbound = createInbound({
    config,
    clock,
    logger: { debug: () => {}, info: () => {}, warn: (m) => warns.push(m), error: () => {} },
    audit: new AuditLog({ dir: join(dir, 'audit') }),
    state: new RuntimeState({ clock }),
    heartbeat: new Heartbeat({ path: join(dir, 'run', 'heartbeat.json'), clock }),
    storeFor: () => stores,
    sessionController: {
      create: async () => ({ sessionId: 'session-1' }),
      prompt: async (/** @type {any} */ request) => { prompts.push(request); return { accepted: true }; }
    },
    ...(hasActiveTurn === undefined ? {} : { hasActiveTurn }),
    ...(entryPolicy === undefined ? {} : { entryPolicy }),
    typing: typing ?? (async (/** @type {any} */ route) => { typings.push(route); }),
    questions: { tryAnswer: async () => ({ handled: false }) },
    commands: commands ?? { parse: () => undefined, handle: async () => ({ handled: false }) }
  });
  return { inbound, prompts, typings, warns, stores };
}

/** @param {{ text?: string, rawId?: string, threadId?: string, callback?: any }} [options] */
function message({ text = '你好', rawId = 'm-1', threadId, callback } = {}) {
  return {
    channel: 'telegram',
    account: 'default',
    rawId,
    userId: '7',
    chatId: '42',
    kind: 'message',
    text,
    ...(threadId === undefined ? {} : { threadId }),
    ...(callback === undefined ? {} : { callback }),
    nextCursor: 2,
    receivedAt: 1
  };
}

describe('入站「正在输入」', () => {
  it('用户消息在建会话/提交之前先打一次 typing', async () => {
    const h = harness();
    const result = await h.inbound.ingest(message({ threadId: '7' }));
    assert.equal(result.status, 'accepted');
    assert.equal(h.prompts.length, 1);
    assert.deepEqual(h.typings, [{ channel: 'telegram', account: 'default', chatId: '42', threadId: '7' }]);
  });

  it('被命令拦截的消息不打 typing', async () => {
    const h = harness({
      commands: {
        parse: () => ({ name: 'help', args: '' }),
        handle: async () => ({ handled: true })
      }
    });
    const result = await h.inbound.ingest(message({ text: '/help' }));
    assert.equal(result.status, 'command');
    assert.deepEqual(h.typings, []);
  });

  it('非白名单用户不打 typing', async () => {
    const h = harness();
    const result = await h.inbound.ingest({ ...message(), userId: '999' });
    assert.equal(result.status, 'denied');
    assert.deepEqual(h.typings, []);
  });

  it('typingIntervalMs 为 0 时完全不打 typing', async () => {
    const h = harness({ typingIntervalMs: 0 });
    await h.inbound.ingest(message());
    assert.equal(h.prompts.length, 1);
    assert.deepEqual(h.typings, []);
  });

  it('steer 插话不提前打 typing：那一回合本来就在跑', async () => {
    const h = harness({
      hasActiveTurn: () => true,
      commands: {
        parse: (/** @type {string} */ text) => (text.startsWith('/steer ') ? { name: 'steer', args: text.slice(7) } : undefined),
        handle: async () => ({ handled: false })
      }
    });
    const result = await h.inbound.ingest(message({ text: '/steer 补充一句' }));
    assert.equal(result.status, 'accepted');
    assert.deepEqual(h.typings, []);
  });

  it('typing 失败只记一次 warn，入站照常受理', async () => {
    const h = harness({ typing: async () => { throw new Error('chat action boom'); } });
    const first = await h.inbound.ingest(message({ rawId: 'm-1' }));
    const second = await h.inbound.ingest(message({ rawId: 'm-2' }));
    assert.equal(first.status, 'accepted');
    assert.equal(second.status, 'accepted');
    assert.equal(h.prompts.length, 2);
    assert.equal(h.warns.filter((line) => line.includes('正在输入')).length, 1, '同一路由只记一次');
  });

  it('慢速 typing 不会阻塞入站受理（fire-and-forget）', async () => {
    /** @type {(() => void) | undefined} */
    let release;
    const h = harness({ typing: async () => { await new Promise((resolve) => { release = () => resolve(undefined); }); } });
    const started = Date.now();
    const result = await h.inbound.ingest(message());
    const elapsed = Date.now() - started;
    assert.equal(result.status, 'accepted');
    assert.equal(h.prompts.length, 1, '提交模型不受 typing 影响');
    assert.ok(elapsed < 500, `typing 挂起时不能拖住入站，实际 ${elapsed}ms`);
    assert.equal(typeof release, 'function', 'typing 请求已经发出');
    /** @type {() => void} */ (release)();
  });

  it('入口 input=steer 但当前没有活跃回合时，仍按新回合打 typing', async () => {
    const policy = {
      effectiveReply: 'stream',
      policy: { reply: 'stream', replies: 'stream', progress: 'on', steps: 'standard', usage: 'off', input: 'steer' }
    };
    const h = harness({ entryPolicy: () => policy, hasActiveTurn: () => false });
    const result = await h.inbound.ingest(message());
    assert.equal(result.status, 'accepted');
    assert.equal(h.typings.length, 1, '没有活跃回合就不是插话，这一条是新回合');
    assert.equal(h.prompts[0]?.mode, 'queue');
  });

  it('空内容消息（无文本也无附件）不打 typing', async () => {
    const h = harness();
    const result = await h.inbound.ingest(message({ text: '' }));
    assert.equal(result.status, 'accepted');
    assert.equal(h.typings.length, 0);
    assert.equal(h.prompts.length, 0, '空内容不会提交模型');
  });

  it('附件消息与纯文本一样先打 typing', async () => {
    const h = harness();
    await h.inbound.ingest({
      ...message({ text: '' }),
      attachments: [{ kind: 'photo', fileId: 'f-1', name: 'a.png', size: 10 }]
    });
    assert.equal(h.typings.length, 1, '附件下载前的空窗同样要有反馈');
  });
});