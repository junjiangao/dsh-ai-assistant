import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { createReceiver } from '../src/receiver.js';
import { createTelegramBudget } from '../src/budget.js';
import { createTopicManager } from '../src/topics.js';
import { createTelegramAdapter } from '../src/adapter.js';
import { threadForSend } from '../src/normalize.js';

function location(t) {
  const dir = mkdtempSync(join(tmpdir(), 'telegram-workflow-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const event = (id, chatId = '42', more = {}) => ({ rawId: String(id), channel: 'telegram', account: 'default',
  userId: '7', chatId, kind: 'message', text: 'hello', nextCursor: id + 1, receivedAt: 100, ...more });
const flush = () => delay(10);

test('durable reception restores pending updates and another chat proceeds while one waits', async (t) => {
  const path = join(location(t), 'receiver.json');
  const seen = [];
  let release;
  const stalled = new Promise((done) => { release = done; });
  const first = createReceiver({ path, error() {}, ingest: async (input) => {
    if (input.chatId === '42') await stalled;
    seen.push(input.rawId); return { status: 'accepted' };
  } });
  first.accept([event(1), event(2, '43')], 3);
  assert.equal(JSON.parse(readFileSync(path)).offset, 3);
  first.pump();
  await flush();
  assert.deepEqual(seen, ['2']);
  release();
  await first.stop();
  const restored = createReceiver({ path, error() {}, ingest: async () => { throw Error('should already be complete'); } });
  assert.equal(restored.offset(), 3);
  assert.equal(restored.size(), 0);
  restored.accept([event(1)], 3);
  assert.equal(restored.size(), 0);
});

test('albums persist ordered attachments and submit once after the quiet interval', async (t) => {
  let now = 1000;
  const path = join(location(t), 'receiver.json');
  const seen = [];
  const receiver = createReceiver({ path, now: () => now, error() {}, ingest: async (input) => { seen.push(input); return { status: 'accepted' }; } });
  const album = { telegram: { mediaGroupId: 'album' }, attachments: [{ fileId: 'one' }] };
  receiver.accept([event(1, '42', album)], 2);
  receiver.pump(); await flush();
  assert.equal(seen.length, 0);
  now += 500;
  receiver.accept([event(2, '42', { ...album, text: 'caption', attachments: [{ fileId: 'two' }] })], 3);
  now += 800;
  receiver.pump(); await flush();
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].attachments.map((file) => file.fileId), ['one', 'two']);
  assert.match(seen[0].text, /caption/u);
  receiver.accept([event(2, '42', album)], 3);
  assert.equal(receiver.size(), 0);
  await receiver.stop();
});

test('a recoverable intake failure retains its request id across a receiver restart', async (t) => {
  const path = join(location(t), 'receiver.json');
  let now = 1000;
  const receiver = createReceiver({ path, now: () => now, error() {}, ingest: async () => ({ status: 'failed', error: Error('offline') }) });
  receiver.accept([event(10)], 11); receiver.pump(); await flush(); await receiver.stop();
  assert.equal(receiver.size(), 1);
  const seen = [];
  const restored = createReceiver({ path, now: () => now, error() {}, ingest: async (input) => { seen.push(input.rawId); return { status: 'duplicate' }; } });
  restored.pump(); await flush(); assert.equal(seen.length, 0);
  now += 60000; restored.pump(); await flush(); await restored.stop();
  assert.deepEqual(seen, ['10']);
});

test('draft and typing share a physical-chat budget without holding back a final message', async () => {
  let now = 100;
  const budget = createTelegramBudget({ now: () => now, sleep: async (ms) => { now += ms; } });
  let sent = 0;
  for (let i = 0; i < 20; i += 1) await budget.run('42', 'preview', async () => { sent++; return true; });
  assert.equal(await budget.run('42', 'typing', async () => { sent++; }), undefined);
  assert.equal(await budget.run('42', 'preview', async () => true), undefined);
  await budget.run('42', 'send', async () => { sent++; });
  await budget.run('43', 'preview', async () => { sent++; });
  assert.equal(sent, 22);
  assert.equal(now, 100);
});

test('Telegram retry-after cools all outgoing actions in the same chat', async () => {
  let now = 100;
  const budget = createTelegramBudget({ now: () => now, sleep: async (ms) => { now += ms; } });
  await assert.rejects(budget.run('42', 'preview', async () => { throw Object.assign(Error('wait'), { retryAfterMs: 5000 }); }));
  assert.equal(await budget.run('42', 'typing', async () => true), undefined);
  await budget.run('42', 'send', async () => true);
  assert.equal(now, 5100);
});

test('group mention mode accepts a mention or reply and keeps a separate dedicated-topic option', async () => {
  const adapter = createTelegramAdapter({ transport: { getMe: async () => ({ id: 123, username: 'my_bot' }) }, groupTrigger: 'mention' });
  const view = { policy: { trigger: 'legacy' }, source: { trigger: '默认' } };
  assert.equal(await adapter.admit(event(1, '-42', { chatType: 'supergroup', telegram: { mentions: ['my_bot'] } }), view), true);
  assert.equal(await adapter.admit(event(2, '-42', { chatType: 'supergroup', telegram: { replyToBot: '123' } }), view), true);
  assert.equal(await adapter.admit(event(3, '-42', { chatType: 'supergroup' }), view), false);
  // text_mention（点了人变成纯文本）没有 @username，只能按 user id 认自己。
  assert.equal(await adapter.admit(event(5, '-42', { chatType: 'supergroup', telegram: { mentions: [], mentionIds: ['123'] } }), view), true);
  assert.equal(await adapter.admit(event(6, '-42', { chatType: 'supergroup', telegram: { mentions: [], mentionIds: ['999'] } }), view), false);
  // all 模式也照样过滤"显式点名了别人"的消息：否则助理会抢答别人的问题。
  const allView = { policy: { trigger: 'all' }, source: { trigger: '入口覆盖' } };
  assert.equal(await adapter.admit(event(7, '-42', { chatType: 'supergroup', telegram: { mentions: ['someone_else'] } }), allView), false);
  assert.equal(await adapter.admit(event(8, '-42', { chatType: 'supergroup', telegram: { mentions: [], mentionIds: ['999'] } }), allView), false);
  assert.equal(await adapter.admit(event(9, '-42', { chatType: 'supergroup', telegram: { mentions: ['my_bot', 'someone_else'] } }), allView), true);
  assert.equal(await adapter.admit(event(4, '-42', { chatType: 'supergroup' }), { policy: { trigger: 'all' }, source: { trigger: '入口覆盖' } }), true);
  assert.equal(threadForSend('1', true), 1);
  assert.equal(threadForSend('1'), undefined);
});

test('private-topic creation saves the platform result for a stable command receipt', async (t) => {
  const path = join(location(t), 'topics.json');
  let calls = 0;
  const api = { getMe: async () => ({ has_topics_enabled: true }), createForumTopic: async () => { calls++; return { message_thread_id: 9 }; } };
  const command = event(1, '42', { chatType: 'private', text: '/topic new 运维' });
  const manager = createTopicManager(path, api);
  assert.match(await manager.command(command), /运维/u);
  const restored = createTopicManager(path, api);
  await restored.command(command);
  assert.equal(calls, 1);
  assert.match(await restored.command({ ...command, text: '/topic list' }), /9 · 运维/u);
});

test('an unknown topic-create response remains inspectable without automatically creating a second topic', async (t) => {
  let calls = 0;
  const path = join(location(t), 'topics.json');
  const api = { getMe: async () => ({ has_topics_enabled: true }), createForumTopic: async () => { calls++; throw Error('response lost'); } };
  const command = event(1, '42', { chatType: 'private', text: '/topic new 工作' });
  await createTopicManager(path, api).command(command);
  assert.match(await createTopicManager(path, api).command(command), /待核对/u);
  assert.equal(calls, 1);
});

test('rich final edits reuse the draft message and native images fall back to a document on format rejection', async () => {
  const calls = [];
  const transport = { editRichMessage: async (request) => calls.push(request), sendMedia: async () => { throw Object.assign(Error('format'), { telegramCode: 400 }); }, sendDocument: async (input) => { calls.push(input); return { message_id: 5 }; } };
  const adapter = createTelegramAdapter({ transport });
  await adapter.edit({ chatId: '-42' }, '7', '| a | b |', { markdown: true });
  assert.equal(calls[0].messageId, 7);
  assert.equal(calls[0].markdown, '| a | b |');
  assert.deepEqual(await adapter.sendDocument({ chatId: '-42', threadId: '9' }, { path: '/tmp/figure.png' }), { messageId: '5' });
  assert.equal(calls[1].threadId, 9);
});

test('an album uses the original topic and returns each confirmed message id', async () => {
  const calls = [];
  const adapter = createTelegramAdapter({ transport: { sendAlbum: async (input) => {
    calls.push(input); return [{ message_id: 11 }, { message_id: 12 }];
  } } });
  const result = await adapter.sendAlbum({ chatId: '42', threadId: '1' }, [{ path: '/tmp/a.png' }, { path: '/tmp/b.png' }]);
  assert.deepEqual(result.messageIds, ['11', '12']);
  assert.equal(calls[0].threadId, 1);
});

test('weekly update-id generation refresh leaves pending work and recent cursors intact', async (t) => {
  let now = 1;
  const path = join(location(t), 'receiver.json');
  const options = { path, initialOffset: 100, now: () => now, error() {}, ingest: async () => ({ status: 'accepted' }) };
  const receiver = createReceiver(options);
  receiver.accept([event(100)], 101);
  now += 8 * 86400000;
  receiver.refreshGeneration();
  assert.equal(receiver.offset(), 101);
  receiver.pump(); await flush(); await receiver.stop();
  now += 8 * 86400000;
  const restored = createReceiver(options);
  restored.refreshGeneration();
  assert.equal(restored.offset(), 0);
});

test('a late album sibling becomes an explicit additional input with its own stable receipt', async (t) => {
  let now = 1;
  const seen = [];
  const receiver = createReceiver({ path: join(location(t), 'receiver.json'), now: () => now, error() {}, ingest: async (input) => { seen.push(input); return { status: 'accepted' }; } });
  const album = { telegram: { mediaGroupId: 'same' }, attachments: [{ fileId: 'first' }] };
  receiver.accept([event(1, '42', album)], 2);
  now += 1000; receiver.pump(); await flush();
  receiver.accept([event(2, '42', { ...album, attachments: [{ fileId: 'late' }] })], 3);
  now += 1000; receiver.pump(); await flush(); await receiver.stop();
  assert.equal(seen.length, 2);
  assert.equal(seen[1].attachments[0].fileId, 'late');
  assert.match(seen[1].text, /追加附件/u);
});
