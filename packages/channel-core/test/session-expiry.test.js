import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { resolveCoreConfig } from '../src/config.js';
import { inboundEvent, startCore } from './support/core.js';
import { eventually } from './support/wait.js';

const ttl = 600_000;

async function fixture(t, sessionIdleTimeoutMs = ttl) {
  const wallNow = Date.now.bind(Date);
  let elapsed = 0;
  t.mock.method(Date, 'now', () => wallNow() + elapsed);
  const fixture = await startCore({config:{ sessionIdleTimeoutMs, typingIntervalMs: 0 }});
  const { core, fake, host } = fixture;
  t.after(async () => {
    try { await fake.dispose(); }
    finally { rmSync(fake.home, { recursive: true, force: true }); }
  });
  async function finish(id, turn, remaining = 0) {
    fake.appendSessionEvent(id, { type: 'assistant/message', data: { turn, message: { content: [{ type: 'text', text: '完成' }] } } });
    fake.appendSessionEvent(id, { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } });
    await eventually(() => core.inFlightCount() === remaining, { label: '结算会话回合' });
  }
  return { ...fixture, finish, advance: (ms) => { elapsed += ms; }, send: (text, overrides = {}) =>
    host.ingest(inboundEvent({ text, ...overrides })) };
}

test('长回合和排队消息不轮换，终稿完成后重新开始计时', async (t) => {
  const { send, finish, advance, fake } = await fixture(t);
  const { sessionId } = await send('开始长任务');
  advance(ttl * 2);
  assert.equal((await send('/queue 补充一个问题')).sessionId, sessionId);
  assert.equal(fake.creates.length, 1);
  await finish(sessionId, 1, 1);
  await finish(sessionId, 2);
  advance(ttl / 2);
  assert.equal((await send('终稿后续聊')).sessionId, sessionId);
  await finish(sessionId, 3);
  advance(ttl + 1);
  assert.notEqual((await send('闲置后开始新问题')).sessionId, sessionId);
});

test('状态、无效回调和空输入不换会话；手动接回则重新起算', async (t) => {
  const { send, finish, advance, core, fake } = await fixture(t);
  const old = (await send('旧会话')).sessionId;
  await finish(old, 1);
  advance(ttl + 1);
  assert.equal((await send('/status')).status, 'command');
  assert.equal((await send('', { callback: { id: 'unused', data: 'unknown' } })).detail, 'callback-unhandled');
  assert.equal((await send('')).detail, 'empty');
  assert.equal(fake.creates.length, 1);
  const next = (await send('新会话')).sessionId;
  assert.notEqual(next, old);
  assert.equal(core.resolveMessageBinding(old), undefined);
  assert.equal(core.resolveMessageBinding(old, { history: true }).route.chatId, '42');
  await finish(next, 1);
  advance(ttl + 1);
  assert.equal((await send('/resume ' + old)).status, 'command');
  assert.equal((await send('人工接回的会话')).sessionId, old);
});

test('禁用超时继续沿用会话；默认配置为六小时', async (t) => {
  assert.equal(resolveCoreConfig().sessionIdleTimeoutMs, 6 * 60 * 60 * 1000);
  assert.throws(() => resolveCoreConfig({ sessionIdleTimeoutMs: -1 }), /sessionIdleTimeoutMs/u);
  const { send, finish, advance } = await fixture(t, 0);
  const { sessionId } = await send('首轮');
  await finish(sessionId, 1);
  advance(ttl * 500);
  assert.equal((await send('隔几天也继续')).sessionId, sessionId);
});

test('换绑时宿主刚开始运行，保留旧会话；自动建会话失败同样不阻断', async (t) => {
  const { send, finish, advance, fake, core } = await fixture(t);
  const { sessionId } = await send('旧会话');
  await finish(sessionId, 1);
  advance(ttl + 1);
  fake.failNextCreate(new Error('暂时无法建会话'));
  assert.equal((await send('建会话失败仍然继续')).sessionId, sessionId);
  await finish(sessionId, 2);
  advance(ttl + 1);
  const agent = fake.agents.get(sessionId);
  const create = fake.sessionController.create;
  t.mock.method(fake.sessionController, 'create', async function (request) {
    const created = await create.call(this, request);
    agent.status = 'running';
    return created;
  });
  assert.equal((await send('宿主正在运行时仍然继续')).sessionId, sessionId);
  assert.equal(core.resolveMessageBinding(sessionId).route.chatId, '42');
});

test('Telegram 回执未知时保留原会话，逐份核对后恢复闲置轮换', async (t) => {
  const { send, finish, advance, fake, adapter } = await fixture(t);
  const ledger = () => fake.readJson(join(fake.home, 'channels', 'telegram', 'ledger.json')).entries;
  const { sessionId } = await send('第一份报告');
  for (const turn of [1, 2]) {
    if (turn === 2) {
      advance(ttl + 1);
      assert.equal((await send('第二份报告')).sessionId, sessionId);
    }
    fake.appendSessionEvent(sessionId, { type: 'turn/start', data: { turn } });
    adapter.failNextSend(Object.assign(Error('未收到回执'), { published: 'unknown' }));
    await finish(sessionId, turn);
  }
  await send('/delivery status');
  const [first, second] = adapter.lastText().match(/\/delivery resolve \w+ 1 received/gu);
  assert.notEqual(first, second);
  await send(first.replace('received', 'discard'));
  await send(first);
  assert.deepEqual(ledger().map(row => row.state), ['aborted', 'open']);
  await send(second);
  assert.deepEqual(ledger().map(row => row.state), ['aborted', 'final']);
  assert.equal(ledger()[1].messageId, null);
  assert.deepEqual(ledger()[1].messageIds, []);
  assert.equal(fake.prompts.length, 2);
  assert.ok(!adapter.outbox.some(row => row.text === '完成'));
  advance(ttl + 1);
  assert.notEqual((await send('新问题')).sessionId, sessionId);
});

test('宿主预设投影优先于历史绑定和话题默认；闲置轮换延续真实选择', async t => {
  const { send, advance, fake, adapter, core } = await fixture(t);
  const topic = { name: '测试', preset: 'standard' };
  await send('/new', { topic });
  await send('/preset minimal', { topic });
  assert.equal(core.resolveMessageBinding('session-1').entry.agentPreset, 'minimal');
  const presets = fake.ctx.get('agentPresets');
  presets.presetForSession = session => session.id === 'session-1' ? 'chat' : session.header.agentPreset;
  await send('/whoami', { topic });
  assert.match(adapter.lastText(), /预设 chat/u);
  advance(ttl + 1);
  await send('新问题', { topic });
  assert.equal(fake.creates.at(-1).agentPreset, 'chat');
});

test('读取归档预设只读投影，不恢复 Agent 并释放读取句柄', async t => {
  const { send, fake, adapter } = await fixture(t);
  await send('/new standard');
  let disposed = false;
  fake.ctx.get('sessions').get = () => undefined;
  fake.ctx.provide('sessionQuery', { async observeSession() {
    return { projections: { values: { agentPreset: 'minimal' } }, [Symbol.dispose]() { disposed = true; } };
  } });
  fake.sessionController.resolveAgent = () => assert.fail('查询不应恢复 Agent');
  await send('/whoami');
  assert.match(adapter.lastText(), /预设 minimal/u);
  assert.equal(disposed, true);
});
