import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createTelegramAdapter } from '../src/adapter.js';
import { normalizeUpdate } from '../src/normalize.js';
import { createReceiver } from '../src/receiver.js';

/** @param {number} ms */
const sleep = async (ms) => await new Promise((resolve) => setTimeout(resolve, ms));

/** @param {Record<string, any>} [overrides] */
function inboundEvent(overrides = {}) {
  return {
    channel: 'telegram',
    account: 'default',
    rawId: '10',
    userId: '1000',
    chatId: '42',
    kind: 'message',
    text: '原始内容',
    nextCursor: 11,
    receivedAt: 1000,
    ...overrides
  };
}

describe('持久接收队列：重复投递', () => {
  it('内容漂移时告警，但保留首次记录', () => {
    const dir = mkdtempSync(join(tmpdir(), 'receiver-drift-'));
    try {
      const path = join(dir, 'receiver-1.json');
      /** @type {string[]} */
      const warns = [];
      const receiver = createReceiver({
        path,
        ingest: async () => ({ status: 'accepted' }),
        error: () => {},
        warn: (message) => warns.push(message)
      });
      receiver.accept([inboundEvent()], 11);
      receiver.accept([inboundEvent({ text: '被编辑过的内容' })], 11);
      assert.equal(warns.length, 1);
      assert.match(warns[0], /重复投递 10 的内容与首次入队不一致/u);
      assert.equal(receiver.size(), 1, '只保留首次那一条');
      assert.equal(JSON.parse(readFileSync(path, 'utf8')).items[0].event.text, '原始内容');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('内容一致的重投静默忽略', () => {
    const dir = mkdtempSync(join(tmpdir(), 'receiver-same-'));
    try {
      /** @type {string[]} */
      const warns = [];
      const receiver = createReceiver({
        path: join(dir, 'receiver-1.json'),
        ingest: async () => ({ status: 'accepted' }),
        error: () => {},
        warn: (message) => warns.push(message)
      });
      receiver.accept([inboundEvent()], 11);
      receiver.accept([inboundEvent()], 11);
      assert.deepEqual(warns, []);
      assert.equal(receiver.size(), 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('旧格式队列没有摘要：跳过比对，不制造假告警', () => {
    const dir = mkdtempSync(join(tmpdir(), 'receiver-legacy-'));
    try {
      const path = join(dir, 'receiver-1.json');
      writeFileSync(path, JSON.stringify({ version: 1, offset: 11, lastPoll: Date.now(), items: [], seen: { 10: Date.now() } }));
      /** @type {string[]} */
      const warns = [];
      const receiver = createReceiver({
        path,
        ingest: async () => ({ status: 'accepted' }),
        error: () => {},
        warn: (message) => warns.push(message)
      });
      receiver.accept([inboundEvent({ text: '完全不同的内容' })], 11);
      assert.deepEqual(warns, []);
      assert.equal(receiver.size(), 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('轮询中止与游标推进', () => {
  it('中止落在批次中间时只推进已消费的那几条，未落盘的消息不认领', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adapter-abort-'));
    try {
      const updates = [
        { update_id: 0, message: { message_id: 1, from: { id: 1000 }, chat: { id: 42, type: 'private' }, text: '第一条' } },
        { update_id: 1, message: { message_id: 2, from: { id: 1000 }, chat: { id: 42, type: 'private' }, text: '第二条' } }
      ];
      /** @type {any} */
      let adapter;
      /** @type {any[]} */
      const ingested = [];
      const transport = {
        id: 'stub',
        longPoll: false,
        async getMe() { return { id: 99, username: 'stub-bot' }; },
        async getUpdates() { return updates; },
        async sendMessage() { return { message_id: 1 }; }
      };
      adapter = createTelegramAdapter({
        transport,
        // 第一条归一化之后立刻中止：第二条既没归一化也没入队。
        normalize: (update, context) => {
          const event = normalizeUpdate(update, context);
          if (update.update_id === 0) adapter.pause();
          return event;
        },
        stateDir: dir,
        pollIntervalMs: 5,
        initialBackoffMs: 5
      });
      const host = {
        ingested,
        cursor: { get: () => 0 },
        async ingest(/** @type {any} */ event) { ingested.push(event); return { status: 'accepted' }; },
        async advanceCursor() { return { advanced: true }; },
        reportPoll() {},
        reportError() {},
        reportHealth() {},
        async saveAttachment() { return '/tmp/inbox/x'; },
        log: { info() {}, warn() {} }
      };
      await adapter.start(host);
      await sleep(60);
      await adapter.stop();
      const state = JSON.parse(readFileSync(join(dir, 'receiver-99.json'), 'utf8'));
      assert.equal(state.offset, 1, '只认领已消费的第一条：第二条留给平台重投');
      assert.deepEqual(state.items.map((/** @type {any} */ row) => row.event.text), ['第一条']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
