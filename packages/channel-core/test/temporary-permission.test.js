import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { mountTemporaryPermissions, temporaryRequestId } from '../src/temporary-permission.js';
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
const tools = (fake, agent, work, overrides = {}) =>
  fake.dispatchWaterfall('tools/execute', {agent, toolStep:{}, name:'write', ...overrides}, work);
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

for (const channel of ['telegram','wecom','discord']) test(channel + ' one private IM turn selects the temporary mode, normal turns do not inherit it', async t => {
  const { fake, sandbox, send } = await start(t,{channel});
  const { sessionId } = await send('普通问题');
  const agent = fake.agents.get(sessionId);
  await send('/permission temp read-only 只读检查当前设置', {rawId:'123'});
  const request = fake.prompts.at(-1);
  assert.equal(request.sessionId,sessionId);
  assert.equal(request.mode,'queue');
  assert.equal(request.content[0].text,'只读检查当前设置');
  assert.equal(request.requestId,temporaryRequestId(channel + ':123'));
  assert.equal(sandbox.resolve({session:agent.session}).mode,'workspace-write');
  const tested = await preStep(fake,agent,2,[msg(request.requestId)],async () => sandbox.resolve({session:agent.session}));
  assert.equal(tested.mode,'read-only');
  assert.equal(tested.additionalWritableRoots,undefined);
  assert.equal((await tools(fake,agent,async () => sandbox.resolve({session:agent.session}))).mode,'read-only');
  // Programmatic same-session use (not an admitted model step) and other sessions retain the standing mode.
  assert.equal((await tools(fake,agent,async () => sandbox.resolve({session:agent.session}),{toolStep:undefined})).mode,'workspace-write');
  assert.equal(sandbox.resolve({session:{id:'other'}}).mode,'workspace-write');
  fake.appendSessionEvent(sessionId,{type:'turn/end',data:{turn:2,reason:{kind:'completed'}}});
  assert.equal((await tools(fake,agent,async () => sandbox.resolve({session:agent.session}))).mode,'workspace-write');
  await send('/permission temp read-only 只读检查当前设置', {rawId:'123'});
  assert.equal(fake.prompts.length,2);
});

test('group, unknown preset, missing current session and disabled configuration never submit a task', async t => {
  const { fake,send }=await start(t);
  assert.equal((await send('/permission temp workspace-write 保存笔记')).detail,'permission-temp-unavailable');
  await send('打开会话');
  assert.equal((await send('/permission temp workspace-write 保存笔记',{chatType:'group'})).detail,'permission-temp-unavailable');
  assert.equal((await send('/permission temp danger-full-access 保存笔记')).detail,'permission-temp-unavailable');
  assert.equal(fake.prompts.length,1);
  const disabled=await start(t,{enabled:false});
  await disabled.send('打开会话');
  assert.equal((await disabled.send('/permission temp workspace-write 保存笔记')).detail,'permission-temp-unavailable');
  assert.equal(disabled.fake.prompts.length,1);
});

test('orphan request, expiry and a mixed turn never fall back to original privileges', async t => {
  const fake = createFakeDsh({dshHome:mkdtempSync(join(tmpdir(),'dsh-temp-perm-'))});
  t.after(async () => {try {await fake.dispose();} finally {rmSync(fake.home,{recursive:true,force:true});}});
  installPolicy(fake);
  let now = 0;
  const controller=mountTemporaryPermissions(fake.ctx,{presets:['read-only'],now:()=>now,warn:()=>{}});
  const agent = {session:{id:'s'}};
  const stale = temporaryRequestId('telegram:1');
  const mixed = temporaryRequestId('telegram:2');
  const live = temporaryRequestId('telegram:3');
  const grant={sessionId:'s',preset:'read-only',valid:()=>true};
  assert.equal(controller.stage(stale,grant),true);
  now=300_001;
  assert.deepEqual(await preStep(fake,agent,1,[msg(stale)]),{kind:'reject'});
  assert.match(controller.takeBlock(agent.session,1),/临时权限已失效/u);
  assert.deepEqual(await preStep(fake,agent,2,[msg(temporaryRequestId('discord:restored'))]),{kind:'reject'});
  controller.stage(mixed,grant);
  assert.deepEqual(await preStep(fake,agent,3,[msg(mixed),msg('web:question')]),{kind:'reject'});
  controller.stage(live,grant);
  await preStep(fake,agent,4,[msg(live)]);
  await assert.rejects(tools(fake,agent,async()=>false,{name:'bash',definition:{parameters:{sandbox_permissions:{}}},arguments:{run_in_background:true}}),/后台任务/u);
  await assert.rejects(tools(fake,agent,async()=>false,{name:'bash',definition:{parameters:{}}}),/持久终端/u);
  assert.deepEqual(await preStep(fake,agent,4,[msg('web:follow-up')]),{kind:'reject'});
  assert.match(controller.takeBlock(agent.session,4),/未混入其他消息/u);
});

test('temporary workspace mode grants only the root; explicit native approval mode is not overwritten', async t => {
  const fake = createFakeDsh();
  t.after(async()=>{try {await fake.dispose();} finally {rmSync(fake.home,{recursive:true,force:true});}});
  const sandbox=installPolicy(fake);
  const base=sandbox.resolve;
  sandbox.resolve=request=>base({...request,mode:request?.mode??'read-only'});
  let authorized = true;
  const controller=mountTemporaryPermissions(fake.ctx,{presets:['workspace-write'],now:()=>0,warn:()=>{}});
  const session={id:'s',header:{cwd:'/workspace'}};
  const agent={session};
  const requestId=temporaryRequestId('wecom:1');
  controller.stage(requestId,{sessionId:'s',preset:'workspace-write',valid:()=>authorized});
  await preStep(fake,agent,1,[msg(requestId)]);
  assert.deepEqual(await tools(fake,agent,async()=>sandbox.resolve({session})),
    {mode:'workspace-write',workspaceRoot:'/workspace',additionalWritableRoots:undefined});
  assert.equal((await tools(fake,agent,async()=>sandbox.resolve({session,mode:'read-only'}))).mode,'read-only');
  assert.equal(sandbox.resolve({session}).mode,'read-only');
  authorized=false;
  await assert.rejects(tools(fake,agent,async()=>sandbox.resolve({session})),/临时权限已失效/u);
});

test('a temporary turn stays local under the DSH execution-host contract', async t => {
  const { fake, sandbox, send } = await start(t);
  const { sessionId } = await send('普通问题');
  const agent = fake.agents.get(sessionId);
  const host = { id: 'example-host', cwd: '/workspace' };
  let selected;
  fake.ctx.provide('workingDirectory', { host: () => selected });

  selected = host;
  await send('/permission temp workspace-write 保存笔记', { rawId: 'remote-selected' });
  let request = fake.prompts.at(-1);
  assert.deepEqual(await preStep(fake, agent, 2, [msg(request.requestId)]), { kind: 'reject' });
  assert.equal(await tools(fake, agent, async () => '普通权限仍生效', { host }), '普通权限仍生效');

  selected = undefined;
  await send('/permission temp read-only 检查本地笔记', { rawId: 'local-selected' });
  request = fake.prompts.at(-1);
  await preStep(fake, agent, 3, [msg(request.requestId)]);
  assert.equal((await tools(fake, agent, async () => sandbox.resolve({ session: agent.session }))).mode, 'read-only');
  const tool = t.mock.fn(async () => '不应运行');
  await assert.rejects(tools(fake, agent, tool, { host }), /仅用于本机/u);
  await assert.rejects(tools(fake, agent, tool, { definition: { host: 'explicit' } }), /仅用于本机/u);
  assert.equal(tool.mock.callCount(), 0);
});

test('restored temporary input reports the blocked result, and /retry keeps ordinary semantics without replaying a temporary task', async t => {
  const {fake,send,adapter}=await start(t);
  const {sessionId}=await send('普通问题');
  const agent=fake.agents.get(sessionId);
  // Native Inbox restored this queued request, while process memory has been cleared.
  const recovered=msg(temporaryRequestId('telegram:90'));
  const result=await preStep(fake,agent,1,[recovered]);
  assert.equal(result.kind,'reject');
  fake.appendSessionEvent(sessionId,{type:'turn/end',data:{turn:1,reason:{kind:'blocked'}}});
  await eventually(()=>adapter.lastText().includes('临时权限已失效'),{label:'临时权限阻断回执'});
  fake.appendSessionEvent(sessionId,{type:'user/message',data:{...recovered,content:[{type:'text',text:'写临时笔记'}]}});
  assert.equal((await send('/retry')).status,'command');
  assert.match(adapter.lastText(),/临时权限任务/u);
  assert.equal(fake.prompts.length,1);
});
