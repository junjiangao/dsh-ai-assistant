import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { apply } from '../src/index.js';
import { createMemoryHost } from './support/fake.js';

function start(openAt = 'first-search') {
  const host = createMemoryHost();
  const calls = [];
  const signal = new AbortController().signal;
  const text = { type: 'text', text: '上次讨论' };
  const messages = [
    { type: 'user/message', data: { content: [text], source: { kind: 'user' } } },
    { type: 'user/message', data: { content: [text], source: { kind: 'runtime-context' } } },
    { type: 'assistant/message', data: { message: { content: [text, { type: 'tool-call' }] } } },
    { type: 'assistant/message', data: { message: { content: [text] } } }
  ];
  const session = { id: 'local', inheritedEventCount: 2, async readEvents(from, to) {
    assert.equal(to, from + 1);
    return [{ ...messages[from - 2], seq: from }];
  } };
  const exec = { agent: { session }, signal };
  host.services.set('agents', { turnBoundaryOf(target) { assert.equal(target, session); return { openTurnStartSeq: 6 }; } });
  host.services.set('sessionQuery', { config: { openAt }, async searchEvents(request, options) {
    assert.equal(options.signal, signal);
    calls.push(request);
    const item = { seq: 2, type: 'user/message', sessionId: 'local', snippet: '不可见', surface: 'current' };
    return { session: { id: 'local', cwd: '/shared' }, items: [
      { ...item, sessionId: 'same-cwd' }, { ...item, seq: 1 }, { ...item, seq: 6 }, { ...item, surface: 'shadowed' },
      ...messages.map((message, index) => ({ ...item, seq: index + 2, type: message.type, snippet: '上次讨论' }))
    ] };
  } });
  let observe;
  host.ctx.on = (name, callback) => { assert.equal(name, 'session/event'); observe = callback; };
  apply(host.ctx, { home: host.base });
  observe?.(session, messages[0]);
  return { host, calls, exec, observe, messages, tool: host.tool('session_history_search') };
}

test('只查本会话已有对话；跳过父会话、当前轮次、工具参数及注入消息', async () => {
  const { host, calls, tool, exec, observe } = start();
  assert.deepEqual((await tool.execute({ query: ' 上次 ' }, exec)).matches, [
    { seq: 2, role: 'user', snippet: '上次讨论' }, { seq: 5, role: 'assistant', snippet: '上次讨论' }
  ]);
  assert.equal(calls[0].sessionId, 'local');
  assert.equal(calls[0].query, '上次');
  assert.deepEqual(calls[0].filters[0], { kind: 'seq', from: 2, to: 5 });
  await assert.rejects(tool.execute({ query: '上次', session_id: 'other' }, exec), /仅接受/u);
  await assert.rejects(tool.execute({ query: '上次' }, {}), /私有会话/u);
  observe(exec.agent.session, { type: 'user/message', data: { source: { kind: 'user', principal: { kind: 'guest' } } } });
  await assert.rejects(tool.execute({ query: '上次' }, exec), /私有会话/u);
  observe(exec.agent.session, { type: 'turn/start' });
  observe(exec.agent.session, { type: 'user/message', data: { source: { kind: 'user' } } });
  const dir = join(host.base, 'channels', 'telegram');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'routes.json'), JSON.stringify({ version: 1,
    routes: { 'telegram:bot:42:': { chatType: 'group', sessionId: 'local' } } }));
  await assert.rejects(tool.execute({ query: '上次' }, exec), /私有会话/u);
  assert.equal(calls.length, 1);
  host.disposeAll();
  assert.equal(host.tools.length, 0);
});

test('DSH 禁用搜索时不注册历史工具，不另建索引或停用长期记忆', () => {
  const { host, tool } = start('never');
  assert.equal(tool, undefined);
  assert.ok(host.tool('memory_read'));
});

test('混合内容只从可见正文截取；不回传索引摘要或仅命中思考内容的记录', async () => {
  const { tool, exec, messages } = start();
  messages[3].data.message.content = [
    { type: 'reasoning', text: '上次讨论的内部草稿' },
    { type: 'text', text: '已完成 A+B.md\n更新' }
  ];
  assert.deepEqual((await tool.execute({ query: 'a+b.md  更新' }, exec)).matches, [
    { seq: 5, role: 'assistant', snippet: '已完成 A+B.md 更新' }
  ]);
  assert.deepEqual((await tool.execute({ query: '上次讨论' }, exec)).matches, [
    { seq: 2, role: 'user', snippet: '上次讨论' }
  ]);
});
