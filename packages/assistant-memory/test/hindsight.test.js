import { attachIm } from './support/im.js';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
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
  t.mock.method(globalThis,'fetch',async (url,request)=>{
    const body=JSON.parse(request.body);
    const [,bank,recall]=new URL(url).pathname.match(/^\/v1\/default\/banks\/(dsh-[a-f0-9]{48})\/memories(\/recall)?$/);
    assert.equal(request.method,'POST');
    assert.equal(request.headers.authorization,'Bearer test-only');
    calls.push({bank,recall:!!recall,body});
    if(fail)return new Response('test-only error body',{status:503});
    if(recall)return Response.json({results:(documents.get(bank) ?? []).map(text=>({text,metadata:{notForPrompt:'IGNORE-METADATA'}}))});
    documents.set(bank,[...new Set([...(documents.get(bank) ?? []),body.items[0].content])]);
    return Response.json({success:true,async:false,bank_id:bank,items_count:body.items.length});
  });
  setEnv(t, { DSH_HINDSIGHT_URL: 'https://memory.example', DSH_HINDSIGHT_NAMESPACE: 'test-instance',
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
  const host=boot(home);
  const {bind}=attachIm(host);
  for (const id of ['old','new','other']) {
    const a=agent(id);
    const {relay}=bind(id,{chat:id==='other'?'two':'one',type:'group'});
    await host.step(a,[relay]);
    await host.tool('hindsight_recall').execute({query:'hi'},{agent:a});
    host.end(a);
    await assert.rejects(host.tool('hindsight_recall').execute({query:'hi'},{agent:a}),/作用域/);
  }
  await host.step(agent('web'),[message('hi')]);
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

test('无有效 IM 认领时不触发自动召回，也不能回退至个人 bank', async t=>{
  const remote=await service(t),host=boot(mkdtempSync(join(tmpdir(),'dsh-hindsight-group-')));
  host.services.set('im',{sessions:{of:id=>({sessionId:id,bindings:[]})}});
  const group=agent('im-group');
  await host.step(group,[message('留在群聊',{kind:'im'})]);
  await assert.rejects(host.tool('hindsight_recall').execute({query:'方案'},{agent:group}),/作用域/);
  assert.equal(remote.calls.length,0);
});


test('显式开启自动召回后只使用当前私聊原文，群、混合输入及换人不可继承',async t=>{
  const remote=await service(t),host=boot(mkdtempSync(join(tmpdir(),'dsh-private-')));
  t.after(()=>host.disposeAll());
  const {bind,routes}=attachIm(host);
  const a=agent('im-a');
  const {relay}=bind(a.id,{text:'用哪个构建系统？'});
  await host.step(a,[relay]);
  assert.deepEqual(remote.calls.map(c=>c.body.query),['用哪个构建系统？']);
  await host.tool('hindsight_retain').execute({fact:'使用 Ninja。'},{agent:a});
  host.end(a);
  const b=agent('im-b');
  await host.step(b,[bind(b.id).relay]);
  assert.equal(remote.calls[0].bank,remote.calls[2].bank);
  assert.match(host.context(b),/Ninja/u);
  const next=bind(b.id,{sender:'u2'});
  assert.equal(host.context(b),'');
  await assert.rejects(host.tool('hindsight_recall').execute({query:'构建'},{agent:b}),/作用域/u);
  await host.step(b,[next.relay]);
  assert.notEqual(remote.calls[0].bank,remote.calls[3].bank);
  assert.equal(host.context(b),'');
  const count=remote.calls.length;
  await host.step(b,[next.relay,message('计划',{kind:'schedule'})]);
  await host.step(b,[next.relay,message('Web 任务')]);
  await host.step(b,[bind(b.id,{type:'group'}).relay]);
  await host.step(b,[bind(b.id,{text:''}).relay]);
  const retry=bind(b.id,{text:'/retry'});
  retry.message.command={name:'retry'};
  await host.step(b,[retry.relay]);
  routes.delete(b.id);
  await host.step(b,[next.relay]);
  assert.equal(remote.calls.length,count);
});
