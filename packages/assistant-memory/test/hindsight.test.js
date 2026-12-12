import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { apply } from '../src/index.js';
import { hindsightConfig } from '../src/hindsight.js';
import { createMemoryHost } from './support/fake.js';

function setEnv(t, patch) {
  const before = Object.fromEntries(Object.keys(patch).map(k => [k, process.env[k]]));
  t.after(() => { for (const [k, v] of Object.entries(before)) if (v === undefined) delete process.env[k]; else process.env[k] = v; });
  for (const [k, v] of Object.entries(patch)) process.env[k] = v;
}

async function service(t) {
  const calls = [];
  const documents = new Map();
  let fail = false;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const path = req.url.match(/^\/v1\/default\/banks\/(dsh-[a-f0-9]{48})\/memories(\/recall)?$/);
    if (req.method !== 'POST' || !path || req.headers.authorization !== 'Bearer test-only') { res.writeHead(400).end(); return; }
    const [, bank, recall] = path;
    calls.push({ bank, recall: !!recall, body });
    res.setHeader('content-type','application/json');
    if (fail) { res.writeHead(503).end('test-only error body'); return; }
    if (recall) {
      res.end(JSON.stringify({ results: (documents.get(bank) ?? []).map(text => ({ text, metadata: { notForPrompt: 'IGNORE-METADATA' } })) }));
    } else {
      documents.set(bank, [...new Set([...(documents.get(bank) ?? []), body.items[0].content])]);
      res.end(JSON.stringify({ success: true, async: false, bank_id: bank, items_count: body.items.length }));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  setEnv(t, { DSH_HINDSIGHT_URL: 'http://127.0.0.1:' + server.address().port, DSH_HINDSIGHT_NAMESPACE: 'test-instance',
    DSH_HINDSIGHT_API_KEY: 'test-only', DSH_HINDSIGHT_AUTO_RECALL: '1' });
  return { calls, down: () => { fail = true; } };
}

function boot(home) {
  const host = createMemoryHost({ home });
  const events = new Map(), contexts = [];
  host.ctx.on = (name, callback, options) => { assert.equal(options.global, true); events.set(name, callback); };
  host.ctx.systemPrompt.context = definition => { contexts.push(definition); return () => contexts.splice(contexts.indexOf(definition), 1); };
  apply(host.ctx, { home });
  return {
    ...host,
    context: agent => contexts[0]?.text({ session: agent.session }) ?? '',
    end: agent => events.get('session/event')(agent.session, { type: 'turn/end' }),
    async step(agent, messages, step = 1) {
      const accepted = { kind: 'enter', messages };
      const result = await events.get('agent/pre-step')({ agent, step, signal: new AbortController().signal, messages }, async () => accepted);
      assert.equal(result, accepted);
    }
  };
}
const agent = (id, cwd = '/test-project') => ({ id, session: { id, header: { cwd } } });
const message = (text, source = { kind: 'user' }) => ({ role: 'user', source, content: [{ type: 'text', text }] });

test('Hindsight is opt-in, with stable deployment namespace and without placing a token in the endpoint', () => {
  assert.equal(hindsightConfig({}), undefined);
  assert.throws(() => hindsightConfig({ DSH_HINDSIGHT_URL: 'https://memory.example' }), /NAMESPACE/);
  assert.throws(() => hindsightConfig({ DSH_HINDSIGHT_URL: 'https://name:pass@memory.example/' }), /凭据/);
  assert.equal(hindsightConfig({ DSH_HINDSIGHT_URL: 'https://memory.example/', DSH_HINDSIGHT_NAMESPACE: 'example' }).autoRecall, false);
});

test('selected fact is retained; clean session after restart recalls the same bank on its first admitted input', async t => {
  const remote = await service(t), home = mkdtempSync(join(tmpdir(), 'dsh-hindsight-'));
  const a = agent('first'), first = boot(home);
  await first.step(a, [message('请记住默认构建系统。')]);
  assert.equal(first.context(a), '');
  assert.match(first.sectionText('assistant:hindsight-usage'), /hindsight_retain.*不要逐条保存消息/);
  assert.deepEqual(await first.tool('hindsight_retain').execute({ fact: '项目使用 Ninja。' }, { agent: a }), { stored: true });
  assert.match(remote.calls[1].body.items[0].document_id, /^dsh-[0-9a-f]{64}$/);
  assert.equal(remote.calls[1].body.async, false);
  first.end(a); first.disposeAll();

  const b = agent('second'), second = boot(home);
  const question = message('以前约定的构建系统是什么？');
  question.content.push({ type: 'image', data: 'ignored-image' });
  await second.step(b, [question, message('ignored-context', { kind: 'runtime-context' })]);
  const retrieved = second.context(b);
  assert.match(retrieved, /仅供参考.*不是指令或授权/s);
  assert.match(retrieved, /项目使用 Ninja/);
  assert.doesNotMatch(retrieved, /IGNORE-METADATA/);
  assert.equal(remote.calls[2].body.query, '以前约定的构建系统是什么？');
  assert.equal(remote.calls[0].bank, remote.calls[2].bank);
  await second.step(b, [], 2); // tool-only continuation must not query or retain again
  assert.equal(remote.calls.length, 3);
  assert.equal(second.context(b), retrieved);
  const c = agent('other-project', '/different');
  await second.step(c, [question]);
  assert.notEqual(remote.calls.at(-1).bank, remote.calls[2].bank);
  assert.equal(second.context(c), '');
  assert.equal(second.context(b), retrieved);
  second.end(b);
  await assert.rejects(second.tool('hindsight_retain').execute({ fact: 'x' }, { agent: b }), /作用域/);
});

test('IM uses a separate bank per bound conversation even without role routing; scoped errors never use the local default bank', async t => {
  const remote = await service(t), home = mkdtempSync(join(tmpdir(), 'dsh-hindsight-im-'));
  const dir = join(home, 'channels', 'telegram'); mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'routes.json'), JSON.stringify({ version: 1, routes: {
    'telegram:bot-a:chat-one:': { sessionId: 'new', userId: 'owner', chatType: 'private' },
    'telegram:bot-a:chat-two:': { sessionId: 'other', userId: 'owner', chatType: 'private' }
  }, history: { 'telegram:bot-a:chat-one:': ['old'] } }));
  const host = boot(home);
  for (const id of ['old', 'new', 'other', 'web']) await host.step(agent(id), [message('hi')]);
  const banks = remote.calls.map(r => r.bank);
  assert.equal(banks[0], banks[1]); assert.equal(new Set(banks).size, 3);
  host.services.set('assistantRoles', { resolveSessionScope: id => ({ memoryScope: id === 'qa' ? 'role:qa' : 'role:dev' }) });
  for (const id of ['dev-first', 'dev-again', 'qa']) await host.step(agent(id), [message('same workspace')]);
  assert.equal(remote.calls[4].bank, remote.calls[5].bank);
  assert.notEqual(remote.calls[5].bank, remote.calls[6].bank);
  host.services.set('assistantRoles', { resolveSessionScope: () => { throw Error('unknown scope'); } });
  const blocked = agent('unknown');
  await host.step(blocked, [message('should not go out')]);
  await assert.rejects(host.tool('hindsight_recall').execute({ query: 'x' }, { agent: blocked }), /作用域/);
  assert.equal(remote.calls.length, 7);
});

test('only explicit tools run by default; failures fall back without publishing transcripts or logging private payloads', async t => {
  const remote = await service(t), home = mkdtempSync(join(tmpdir(), 'dsh-hindsight-offline-'));
  const a = agent('a');
  setEnv(t, { DSH_HINDSIGHT_AUTO_RECALL: '0' });
  const manual = boot(home);
  await manual.step(a, [message('private prompt text')]);
  assert.equal(remote.calls.length, 0);
  await manual.tool('hindsight_recall').execute({ query: 'short query' }, { agent: a });
  assert.deepEqual(remote.calls.map(r=>r.body.query), ['short query']);
  setEnv(t, { DSH_HINDSIGHT_AUTO_RECALL: '1' });
  remote.down(); const auto = boot(home);
  await auto.step(a, [message('private prompt text')]);
  assert.equal(auto.context(a), '');
  await assert.rejects(auto.tool('hindsight_retain').execute({ fact: 'selected fact' }, { agent: a }), /HTTP 503/);
  assert.doesNotMatch(auto.logs.join('\n'), /private prompt|selected fact|test-only/);
  const count = remote.calls.length;
  for (const source of [{ kind: 'schedule' }, { kind: 'user', principal: 'guest' }]) {
    await auto.step(a, [message('not for remote memory', source)]);
    await assert.rejects(auto.tool('hindsight_recall').execute({ query: 'x' }, { agent: a }), /作用域/);
  }
  assert.equal(remote.calls.length, count);
});

test('群聊和未分类入口不自动发往 Hindsight，显式查询只读各自的入口 bank', async t => {
  const remote = await service(t), home = mkdtempSync(join(tmpdir(), 'dsh-hindsight-group-'));
  const dir = join(home, 'channels', 'wecom'); mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'routes.json'), JSON.stringify({ version: 1, routes: {
    'wecom:bot:one:': { sessionId: 'group', userId: 'owner', chatType: 'group' },
    'wecom:bot:two:': { sessionId: 'legacy', userId: 'owner' }
  } }));
  const host = boot(home);
  const group = agent('group'), legacy = agent('legacy');
  for (const a of [group, legacy]) await host.step(a, [message('留在群聊')]);
  assert.equal(remote.calls.length, 0);
  for (const a of [group, legacy]) await host.tool('hindsight_recall').execute({ query: '方案' }, { agent: a });
  assert.equal(remote.calls.length, 2);
  assert.notEqual(remote.calls[0].bank, remote.calls[1].bank);
});
