import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { apply } from '../../channel-core/test/support/composed.js';
import { createFakeDsh } from '../../channel-core/test/support/fake-dsh.js';
import { eventually } from '../../channel-core/test/support/wait.js';
import { createTelegramAdapter } from '../src/adapter.js';
import { normalizeUpdate } from '../src/normalize.js';

test('Telegram 论坛只轮换闲置话题的 DSH 会话，终稿仍投递到原话题', { timeout: 10_000 }, async (t) => {
  const ttl = 60_000;
  const wallNow = Date.now.bind(Date);
  let offsetMs = 0;
  t.mock.method(Date, 'now', () => wallNow() + offsetMs);

  const fake = createFakeDsh();
  t.after(async () => {
    await fake.dispose();
    rmSync(fake.home, { recursive: true, force: true });
  });
  apply(fake.ctx, { home: fake.home, owners: { telegram: ['7'] }, sessionIdleTimeoutMs: ttl, typingIntervalMs: 0 });
  const core = fake.ctx.get('channelCore');
  const stateDir = join(fake.home, 'telegram-fixture');
  mkdirSync(stateDir);
  const updates = [];
  const updateReady = new EventEmitter();
  const ingests = new EventEmitter();
  const sends = [];
  let topicCreates = 0;
  const transport = {
    longPoll: true,
    async getMe() { return { id: 123, username: 'fixture_bot', has_topics_enabled: true }; },
    async getUpdates({ signal }) {
      while (!updates.length) await once(updateReady, 'update', { signal });
      return updates.splice(0);
    },
    async setMyCommands() { return true; },
    async deleteMyCommands() { return true; },
    async createForumTopic() { topicCreates += 1; return { message_thread_id: 999 }; },
    async sendMessage(request) {
      sends.push(request);
      return { message_id: 500 + sends.length };
    }
  };
  const adapter = createTelegramAdapter({ transport, stateDir, normalize: normalizeUpdate, groupTrigger: 'all', streaming: 'off' });
  const host = core.registerAdapter(adapter);
  await adapter.start({ ...host, async ingest(event, options) {
    const result = await host.ingest(event, options);
    ingests.emit(event.rawId, result);
    return result;
  } });

  let updateId = 0;
  async function send(thread, text) {
    const id = ++updateId;
    const result = once(ingests, String(id), { signal: AbortSignal.timeout(2000) });
    updates.push({ update_id: id, message: {
      message_id: id, from: { id: 7 }, chat: { id: -10042, type: 'supergroup', is_forum: true },
      is_topic_message: true, ...(thread === 1 ? {} : { message_thread_id: thread }), text
    } });
    updateReady.emit('update');
    return (await result)[0];
  }

  async function finish(sessionId, turn, text) {
    fake.appendSessionEvent(sessionId, { type: 'assistant/message', data: { turn, message: { content: [{ type: 'text', text }] } } });
    fake.appendSessionEvent(sessionId, { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } });
    await eventually(() => core.inFlightCount() === 0, { label: 'Telegram 终稿发送完成' });
  }

  const first = await send(17, '话题内第一次提问');
  assert.equal(first.status, 'accepted');
  assert.ok(first.sessionId);
  await finish(first.sessionId, 1, '话题旧终稿');

  offsetMs += ttl * 0.8;
  const general = await send(1, 'General 内第一次提问');
  assert.equal(general.status, 'accepted');
  assert.ok(general.sessionId);
  assert.notEqual(general.sessionId, first.sessionId);
  await finish(general.sessionId, 1, 'General 首轮终稿');

  offsetMs += ttl * 0.4;
  const fresh = await send(17, '闲置后的新提问');
  assert.equal(fresh.status, 'accepted');
  assert.ok(fresh.sessionId);
  assert.notEqual(fresh.sessionId, first.sessionId);
  assert.notEqual(fresh.sessionId, general.sessionId);
  await finish(fresh.sessionId, 1, '话题新终稿');

  const followup = await send(1, 'General 仍然接着聊');
  assert.equal(followup.status, 'accepted');
  assert.equal(followup.sessionId, general.sessionId);
  await finish(followup.sessionId, 2, 'General 续聊终稿');

  assert.equal(core.resolveMessageBinding(first.sessionId), undefined);
  assert.equal(core.resolveMessageBinding(first.sessionId, { history: true })?.route.threadId, '17');
  assert.deepEqual(sends.filter((row) => row.text === '话题新终稿' || row.text === 'General 续聊终稿')
    .map((row) => [row.chatId, row.threadId, row.text]), [
    [-10042, 17, '话题新终稿'],
    [-10042, undefined, 'General 续聊终稿']
  ]);
  assert.equal(topicCreates, 0, '轮换 DSH 会话不能创建 Telegram 话题');
});
