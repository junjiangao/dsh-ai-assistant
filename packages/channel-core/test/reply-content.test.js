import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { inboundEvent, startCore } from './support/core.js';
import { eventually } from './support/wait.js';

test('真实入站到持久终稿：工具调用、步骤旁白、推理和工具结果都不进入普通聊天消息', async t => {
  const { fake, core, adapter, host } = await startCore({ config: { typingIntervalMs: 0 } });
  t.after(async () => { await fake.dispose(); rmSync(fake.home, { recursive: true, force: true }); });
  for (const command of ['/display reply stream', '/display steps detailed']) {
    assert.equal((await host.ingest(inboundEvent({ text: command }))).status, 'command');
  }
  adapter.outbox.length = 0;
  const { sessionId } = await host.ingest(inboundEvent({ text: '检查并总结' }));
  const append = (type, data) => fake.appendSessionEvent(sessionId, { type, data: { turn: 0, ...data } });
  const stream = frame => fake.dispatchAgentEvent('agent/assistant-stream', { agent: { id: sessionId }, frame: { turn: 0, ...frame } });
  const chunk = value => stream({ type: 'chunk', chunk: value });
  append('turn/start', {});
  stream({ type: 'start', step: 0 });
  chunk({ type: 'reasoning-delta', text: 'PRIVATE_REASONING' });
  chunk({ type: 'text-delta', text: '我先查一下。' });
  chunk({ type: 'block-start', blockType: 'tool-call' });
  chunk({ type: 'tool-call-delta', argumentsDelta: 'PRIVATE_ARGUMENT' });
  const tool = { type: 'tool-call', name: 'internal_check', id: 'call-1', arguments: { key: 'PRIVATE_ARGUMENT' } };
  append('assistant/message', { step: 0, message: { content: [{ type: 'text', text: '我先查一下。' }, tool] } });
  append('tool/result', { step: 0, message: { source: { kind: 'tool', callId: 'call-1' }, content: [{ type: 'text', text: 'PRIVATE_RESULT' }] } });
  // 普通 send/edit 没有可靠的临时状态面板；等完整刷新窗口，而不是仅断言第一拍。
  await new Promise(resolve => setTimeout(resolve, 330));
  assert.deepEqual(adapter.outbox, []);
  const answer = '公开回答：文档里的 `<think>` 和 tool-call 是普通示例。';
  stream({ type: 'start', step: 1 });
  chunk({ type: 'text-delta', text: answer });
  await eventually(() => adapter.lastText() === answer, { label: '有效正文仍正常流式显示' });
  append('assistant/message', { step: 1, message: { content: [{ type: 'reasoning', text: 'PRIVATE_REASONING' }, { type: 'text', text: answer }] } });
  append('turn/end', { reason: { kind: 'completed' } });
  await eventually(() => core.inFlightCount() === 0, { label: '终稿确认' });
  assert.ok(adapter.outbox.every(entry => entry.text === answer));
  const ledger = fake.readJson(join(fake.home, 'channels/telegram/ledger.json')).entries.find(row => row.sessionId === sessionId && row.turn === 0);
  assert.equal(ledger.state, 'final');
  assert.equal(ledger.text, answer);
});
