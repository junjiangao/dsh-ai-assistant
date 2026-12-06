import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { AuditLog } from '../src/audit.js';
import { resolveCoreConfig } from '../src/config.js';
import { Heartbeat } from '../src/heartbeat.js';
import { createInbound } from '../src/inbound.js';
import { createReactions } from '../src/reactions.js';
import { RuntimeState } from '../src/runtime.js';
import { ChannelStores } from '../src/stores.js';

/** 等到条件成立（回执句柄是 fire-and-forget，需要让微任务跑完）。 */
async function eventually(check, label) {
  for (let index = 0; index < 50; index += 1) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  assert.fail('等待超时：' + String(label));
}

/**
 * 最小入站装配：只观察「回执表情」这一路。
 * @param {{ create?: () => Promise<any>, prompt?: (request: any) => Promise<unknown>, react?: (chat: any, messageId: string, emoji: string|null) => Promise<unknown>, adapterFor?: (channel: string) => any, isAuthorized?: (event: any) => boolean, tryAnswer?: () => Promise<any> }} [options]
 */
function harness(options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'inbound-reaction-'));
  const clock = { now: () => 1000 };
  const config = resolveCoreConfig({ home: dir, owners: { telegram: ['7'] } });
  const stores = new ChannelStores({ dir: join(dir, 'channels', 'telegram'), channel: 'telegram', clock });
  /** @type {string[]} */
  const warns = [];
  /** @type {any[]} */
  const prompts = [];
  /** @type {Array<[string, string, string|null]>} */
  const reacted = [];
  const adapter = {
    react: async (/** @type {any} */ chat, /** @type {string} */ messageId, /** @type {string|null} */ emoji) => {
      reacted.push([chat.chatId, messageId, emoji]);
      if (options.react !== undefined) await options.react(chat, messageId, emoji);
    }
  };
  const reactions = createReactions({
    adapterFor: options.adapterFor ?? (() => adapter),
    ...(options.isAuthorized === undefined ? {} : { isAuthorized: options.isAuthorized }),
    warn: (message) => warns.push(message)
  });
  const inbound = createInbound({
    config,
    clock,
    logger: { debug: () => {}, info: () => {}, warn: (message) => warns.push(message), error: () => {} },
    audit: new AuditLog({ dir: join(dir, 'audit') }),
    state: new RuntimeState({ clock }),
    heartbeat: new Heartbeat({ path: join(dir, 'run', 'heartbeat.json'), clock }),
    storeFor: () => stores,
    reactions,
    sessionController: {
      create: options.create ?? (async () => ({ sessionId: 'session-1' })),
      prompt: options.prompt ?? (async (/** @type {any} */ request) => { prompts.push(request); return { accepted: true }; })
    },
    ...(options.isAuthorized === undefined ? {} : { isAuthorized: options.isAuthorized }),
    questions: { tryAnswer: options.tryAnswer ?? (async () => ({ handled: false })) },
    commands: { parse: () => undefined, handle: async () => ({ handled: false }) }
  });
  return { inbound, warns, prompts, reactions, reacted };
}

/** @param {{ messageId?: string, text?: string }} [options] */
function event({ messageId = '99', text = '你好' } = {}) {
  return {
    channel: 'telegram',
    account: 'default',
    rawId: 'm-1',
    userId: '7',
    chatId: '42',
    kind: /** @type {const} */ ('message'),
    text,
    telegram: { messageId },
    nextCursor: 1,
    receivedAt: 1000
  };
}

describe('入站回执表情', () => {
  it('确定提交模型时贴一次 👀', async () => {
    const h = harness();
    await h.inbound.ingest(event());
    assert.equal(h.prompts.length, 1);
    await eventually(() => h.reacted.length === 1, '贴 👀');
    assert.deepEqual(h.reacted, [['42', '99', '👀']]);
  });

  it('建会话失败时把贴出去的 👀 自己撤掉（👀 → null）', async () => {
    const h = harness({ create: async () => ({ error: new Error('boom') }) });
    const result = await h.inbound.ingest(event());
    assert.equal(result.status, 'failed');
    await eventually(() => h.reacted.length === 2, '撤 👀');
    assert.deepEqual(h.reacted.map(([, , emoji]) => emoji), ['👀', null], 'final 必须撤掉，且不能倒序');
  });

  it('prompt 被拒绝时也撤掉 👀，且不留在队列里', async () => {
    const h = harness({ prompt: async () => { throw new Error('rejected'); } });
    const result = await h.inbound.ingest(event());
    assert.equal(result.status, 'failed');
    await eventually(() => h.reacted.length === 2, '撤 👀');
    assert.deepEqual(h.reacted.map(([, , emoji]) => emoji), ['👀', null]);
    assert.equal(h.reactions.take('session-1', 'telegram:m-1'), undefined, '句柄不能挂在队列里');
  });

  it('await 期间撤权：返回 denied，平台看不到任何表情动作', async () => {
    let allowed = true;
    const h = harness({
      isAuthorized: () => allowed,
      // 模拟"处理到一半 owner 被撤"：等待点之后这次入站已经不再被授权。
      tryAnswer: async () => { allowed = false; return { handled: false }; }
    });
    const result = await h.inbound.ingest(event());
    assert.equal(result.status, 'denied');
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(h.reacted, [], '既不贴 👀 也不发多余的 null');
    assert.equal(h.reactions.size(), 0, '句柄不能留在注册表里');
  });

  it('没有平台消息 ID 或适配器不支持 react 时静默跳过', async () => {
    const withoutId = harness();
    await withoutId.inbound.ingest({ ...event(), telegram: { replyToBot: undefined, mentions: [] } });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(withoutId.reacted, [], '没有 messageId 就不贴');

    const unsupported = harness({ adapterFor: () => undefined });
    const result = await unsupported.inbound.ingest(event());
    assert.equal(result.status, 'accepted');
    assert.equal(unsupported.prompts.length, 1);
    assert.deepEqual(unsupported.reacted, []);
  });

  it('贴表情失败只记一次 warn，绝不阻断入站', async () => {
    const h = harness({ react: async () => { throw new Error('reaction unavailable'); } });
    const first = await h.inbound.ingest(event());
    assert.equal(first.status, 'accepted');
    assert.equal(h.prompts.length, 1, '消息照常提交模型');
    const second = await h.inbound.ingest({ ...event({ messageId: '100', text: '再来一条' }), rawId: 'm-2', nextCursor: 2 });
    assert.equal(second.status, 'accepted');
    assert.equal(h.prompts.length, 2);
    await eventually(() => h.warns.some((line) => line.includes('入站回执表情失败')), '告警');
    assert.equal(h.warns.filter((line) => line.includes('入站回执表情失败')).length, 1, '同一路由只告警一次');
  });
});
