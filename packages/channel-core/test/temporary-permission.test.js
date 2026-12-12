import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { test } from 'node:test';
import { apply } from './support/composed.js';
import { inboundEvent } from './support/core.js';
import { eventually } from './support/wait.js';
import { createFakeAdapter, createFakeDsh } from './support/fake-dsh.js';

function installPolicy(fake) {
  const sandbox = { resolve: ({ mode, session } = {}) =>
    ({ mode: mode ?? 'workspace-write', workspaceRoot: session?.header?.cwd ?? '/workspace', additionalWritableRoots: ['/existing-grant'] }) };
  fake.ctx.provide('sandboxPolicy', sandbox);
  fake.ctx.provide('tools', {});
  fake.ctx.provide('permissionPresets', {
    names: ['read-only', 'workspace-write', 'danger-full-access'],
    resolve: name => ({ sandbox: name, approval: 'ask' })
  });
  return sandbox;
}

const msg = rpcId => ({ role:'user', source:{ kind:'user', rpcId } });
const preStep = (fake, agent, turn, messages, next = async () => ({kind:'enter',messages})) =>
  fake.dispatchWaterfall('agent/pre-step', {agent, turn, step:1, messages}, next);

async function start(t, { enabled = true, channel = 'telegram', account = 'default' } = {}) {
  const fake = createFakeDsh();
  const sandbox = installPolicy(fake);
  apply(fake.ctx, { home:fake.home, owners:{ [channel]:['7'] }, typingIntervalMs:0,
    temporaryPermissionPresets: enabled ? ['read-only','workspace-write'] : [] });
  const adapter = createFakeAdapter();
  adapter.adapter.id = channel;
  adapter.adapter.account = account;
  const host = fake.ctx.get('channelCore').registerAdapter(adapter.adapter);
  await adapter.adapter.start(host);
  t.after(async () => {
    try { await fake.dispose(); } finally { rmSync(fake.home,{recursive:true,force:true}); }
  });
  const send = (text, overrides = {}) => host.ingest(inboundEvent({channel,account,chatType:'private',text,...overrides}));
  return { fake,sandbox,send,adapter };
}

for (const channel of ['telegram','wecom','discord']) test(channel + ' retires one-turn grants without submitting the attached task', async t => {
  const { fake, sandbox, send, adapter } = await start(t,{channel});
  assert.equal((await send('/permission temp read-only 只读检查')).status,'command');
  assert.match(adapter.lastText(),/单轮临时权限已停用/u);
  assert.equal(fake.prompts.length,0);
  const { sessionId } = await send('普通问题');
  const agent = fake.agents.get(sessionId);
  assert.equal((await send('/permission temp workspace-write 保存笔记')).status,'command');
  assert.match(adapter.lastText(),/任务未执行/u);
  assert.equal(fake.prompts.length,1);
  assert.equal((await preStep(fake,agent,2,[msg(fake.prompts[0].requestId)])).kind,'enter');
  assert.deepEqual(sandbox.resolve({session:agent.session}).additionalWritableRoots,['/existing-grant']);
  await send('/help');
  assert.doesNotMatch(adapter.lastText(),/permission temp|单轮临时权限/u);
});

test('restored temporary input reports the blocked result, and /retry keeps ordinary semantics without replaying a temporary task', async t => {
  const {fake,send,adapter}=await start(t);
  const {sessionId}=await send('普通问题');
  const agent=fake.agents.get(sessionId);
  // Native Inbox restored this queued request, while process memory has been cleared.
  const recovered=msg(':assistant-im-permission:v1:telegram:90');
  const result=await preStep(fake,agent,1,[recovered]);
  assert.equal(result.kind,'reject');
  fake.appendSessionEvent(sessionId,{type:'turn/end',data:{turn:1,reason:{kind:'blocked'}}});
  await eventually(()=>adapter.lastText().includes('单轮临时权限已停用'),{label:'临时权限阻断回执'});
  fake.appendSessionEvent(sessionId,{type:'user/message',data:{...recovered,content:[{type:'text',text:'写临时笔记'}]}});
  assert.equal((await send('/retry')).status,'command');
  assert.match(adapter.lastText(),/单轮临时权限已停用/u);
  assert.equal(fake.prompts.length,1);
});
