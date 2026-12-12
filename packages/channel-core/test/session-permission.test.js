import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import test from 'node:test';
import { join } from 'node:path';
import { mountPermissionInputGuard } from '../src/permission-input.js';
import { createSessionPermission } from '../src/session-permission.js';
import { createSessionControls } from '../src/session-controls.js';
import { apply } from './support/composed.js';
import { inboundEvent } from './support/core.js';
import { pairedDevice } from './support/device-fixture.js';
import { createFakeAdapter, createFakeDsh } from './support/fake-dsh.js';

// Mirrors the RC.1 permission service, command definition and native inbox.
function nativeHost(t) {
  const fake = createFakeDsh();
  t.after(async () => {
    try { await fake.dispose(); } finally { rmSync(fake.home, { recursive:true, force:true }); }
  });
  const { ctx } = fake;
  const writes = [];
  const presets = {
    names: ['workspace-write', 'read-only', 'danger-full-access'],
    resolve: name => ({ sandbox:name, approval:name === 'danger-full-access' ? 'never' : 'ask' }),
    current: session => session.setting ?? 'workspace-write'
  };
  ctx.provide('permissionPresets', presets);
  ctx.provide('commands', {
    find: () => ({ definitionId:'@deepseek-ai/dsh-permission-presets' }),
    async execute(agent, line, attachments) {
      assert.deepEqual(attachments, []);
      if (line !== '/permission') {
        writes.push([agent.session.id,line]);
        agent.session.setting = line.split(' ')[1];
      }
      return { result: { kind:'success', text:presets.current(agent.session) } };
    }
  });
  const controller = ctx.get('sessionController');
  const resolveAgent = controller.resolveAgent;
  controller.resolveAgent = async id => {
    const result = await resolveAgent(id);
    if (result.agent) {
      result.agent.status ??= 'idle';
      result.agent.inbox ??= { nextTurn:[], nextStep:[] };
    }
    return result;
  };
  ctx.get('schedule').catalog = async () => [];
  return { fake, ctx, controller, presets, writes };
}

for (const channel of ['telegram', 'wecom', 'discord', 'example']) {
  test(channel + ': a chat account cannot grant Full access, even with the feature enabled', async t => {
    const { fake, ctx, writes } = nativeHost(t);
    apply(ctx, { home:fake.home, owners:{ [channel]:['7'] }, allowSessionFullAccess:true, rate:{burst:10} });
    const adapter = createFakeAdapter({ id:channel });
    adapter.adapter.account = 'default';
    const host = ctx.get('channelCore').registerAdapter(adapter.adapter);
    await adapter.adapter.start(host);
    const send = text => host.ingest(inboundEvent({ channel, text, chatType:'private' }));
    await send('/new');
    await send('/permission');
    assert.equal(adapter.lastText(), 'workspace-write');
    await send('/permission fullaccess');
    assert.match(adapter.lastText(), /配对设备/u);
    assert.deepEqual(writes, []);
    assert.equal(fake.prompts.length, 0);
    await send('/permission read-only');
    assert.deepEqual(writes, [['session-1','/permission read-only']]);
    await send('/permission workspace-write');
    assert.equal(writes.length,1); // no new escalation path from read-only
  });
}

async function scenario(t, enabled = true) {
  const native = nativeHost(t);
  const { ctx, controller } = native;
  const {sessionId} = await controller.create();
  const {agent} = await controller.resolveAgent(sessionId);
  const binding = { sessionId, userId:'7', updatedAt:0 };
  const context = { routeKey:'route', stores:{ routes:{ get:()=>binding } } };
  const state = { device:{id:'pair',epoch:1}, owner:true, role:'default', time:0 };
  const change = createSessionPermission(ctx, {
    enabled, markDeviceSession:()=>{}, verifiedDeviceFor:()=>state.device, isAuthorized:()=>true, canManageOwner:()=>state.owner,
    agentRouting:{current:()=>({key:'route',role:{id:state.role}})}, roleSessionMatches:async()=>true,
    sessionAllowed:()=>true, shared:()=>false, inFlight:()=>false,
    sessionControls:createSessionControls(ctx), now:()=>state.time
  });
  const send = (args, overrides={}) => change(inboundEvent({
    text:'/permission '+args, chatType:'private', command:{name:'permission',args}, ...overrides
  }),context);
  return { ...native, agent, binding, state, send };
}

const confirmation = reply => {
  assert.match(reply, /60 秒内/u);
  return reply.split('/permission ').at(-1);
};

test('device, owner, route, role and session must still match; confirmations expire and cannot be reused', async t => {
  const { send, state, binding, writes } = await scenario(t);
  assert.match(await send('fullaccess',{chatType:'group'}), /配对设备/u);
  assert.match(await send('fullaccess',{kind:'callback',callback:{}}), /配对设备/u);
  state.owner = false;
  assert.match(await send('fullaccess'), /配对设备/u);
  state.owner = true;
  const expired = confirmation(await send('full-access'));
  state.time += 60_000;
  assert.match(await send(expired), /已过期/u);
  const replaced = confirmation(await send('danger-full-access'));
  state.device.epoch++;
  assert.match(await send(replaced), /确认无效/u);
  assert.match(await send(replaced), /确认无效/u);
  const rebound = confirmation(await send('fullaccess'));
  binding.updatedAt++;
  assert.match(await send(rebound), /确认无效/u);
  const role = confirmation(await send('fullaccess'));
  state.role = 'other';
  assert.match(await send(role), /绑定已变化/u);
  assert.deepEqual(writes, []);
});

test('busy, scheduled or queued sessions and revocation during native lookup never defer an elevation', async t => {
  const { send, state, ctx, agent, writes } = await scenario(t);
  const token = confirmation(await send('fullaccess'));
  agent.status = 'running';
  assert.match(await send(token), /空闲/u);
  agent.status = 'idle';
  assert.match(await send(token), /确认无效/u);
  agent.inbox.nextTurn.push({});
  assert.match(await send('fullaccess'), /排队/u);
  agent.inbox.nextTurn.length = 0;
  const schedule = ctx.get('schedule');
  schedule.catalog = async () => [{ target:{kind:'session',sessionId:agent.session.id} }];
  assert.match(await send('fullaccess'), /定时任务/u);
  schedule.catalog = async () => [];
  const pending = confirmation(await send('fullaccess'));
  schedule.catalog = async () => { state.device = undefined; return []; };
  assert.match(await send(pending), /确认无效/u);
  assert.deepEqual(writes, []);
});

test('switch-back needs no opt-in; persistence and effective readback are both required for success', async t => {
  const { send, ctx, agent, presets, writes } = await scenario(t, false);
  assert.match(await send('fullaccess'), /未启用/u);
  agent.session.setting = 'danger-full-access';
  assert.match(await send('workspace-write'), /权限已保存/u);
  assert.equal(presets.current(agent.session),'workspace-write');
  ctx.get('sessions').flush = async () => false;
  assert.match(await send('read-only'), /未能确认/u);
  agent.session.setting = 'workspace-write';
  ctx.get('sessions').flush = async session => { session.setting = 'workspace-write'; return true; };
  assert.match(await send('read-only'), /未能确认/u);
  assert.equal(writes.length, 3);
});

test('a signed device switches one bound session via native commands, without leaking confirmation or inheriting the grant', async t => {
  const { fake, ctx, presets, writes } = nativeHost(t);
  const route = { channel:'example', account:'default', userId:'7', chatId:'42' };
  const device = pairedDevice(fake.home,route);
  apply(ctx, { home:fake.home, owners:{ example:['7'] }, rate:{burst:20},
    deviceMode:'strict', allowSessionFullAccess:true });
  const core = ctx.get('channelCore');
  const adapter = createFakeAdapter({ id:route.channel });
  Object.assign(adapter.adapter, { account:route.account, connectionId:'test-connection' });
  const host = core.registerAdapter(adapter.adapter);
  await adapter.adapter.start(host);
  const send = async text => {
    const event = { ...route, text };
    const proof = device.sign(core.deviceChallenge(device.id,'submit'),event);
    assert.equal((await core.submitDevice(event,proof)).status,'command');
    const read = device.sign(core.deviceChallenge(device.id,'read'),route);
    return (await core.readDevice(route,read)).items.at(-1).text;
  };
  await send('/new');
  const original = fake.agents.get('session-1').session;
  assert.equal(await send('/permission'), 'workspace-write');
  const confirm = '/permission ' + confirmation(await send('/permission fullaccess'));
  assert.equal(writes.length,0);
  assert.match(await send(confirm), /已保存：danger-full-access/u);
  assert.equal(presets.current(original),'danger-full-access');
  assert.equal(await send('/permission'), 'danger-full-access');
  assert.match(await send(confirm), /无效/u);
  await send('/new');
  assert.equal(await send('/permission'), 'workspace-write');
  assert.equal(presets.current(original),'danger-full-access');
  // New schedules can appear after elevation. Check the actual session,
  // including retained device history, without interfering with Web-only work.
  const offerSchedule = session => fake.dispatchWaterfall('agent/pre-step', {
    agent:{session}, turn:1, messages:[{source:{kind:'schedule'}}]
  }, async () => ({ kind:'enter' }));
  assert.equal((await offerSchedule(original)).kind,'reject');
  assert.equal((await offerSchedule({id:'web-only',setting:'danger-full-access'})).kind,'enter');
  const second = '/permission ' + confirmation(await send('/permission full-access'));
  assert.match(await send(second), /已保存/u);
  assert.equal((await offerSchedule(fake.agents.get('session-2').session)).kind,'reject');
  assert.match(await send('/permission workspace-write'), /已保存：workspace-write/u);
  assert.equal((await offerSchedule(fake.agents.get('session-2').session)).kind,'enter');
  assert.equal(presets.current(original),'danger-full-access');
  assert.equal(presets.current(fake.agents.get('session-2').session),'workspace-write');
  assert.deepEqual(writes, [
    ['session-1','/permission danger-full-access'],
    ['session-2','/permission danger-full-access'],
    ['session-2','/permission workspace-write']
  ]);
  assert.equal(fake.prompts.length,0);
  assert.equal(adapter.outbox.length,0);

  // A cold process need not have a live adapter, route or parent agent.
  const cold = createFakeDsh({ dshHome:fake.home });
  t.after(() => cold.dispose());
  cold.ctx.provide('permissionPresets', presets);
  mountPermissionInputGuard(cold.ctx, join(fake.home, 'channels'), () => false);
  const scheduled = session => cold.dispatchWaterfall('agent/pre-step', {
    agent:{session}, turn:2, messages:[{source:{kind:'schedule'}}]
  }, async () => ({ kind:'enter' }));
  assert.equal((await scheduled(original)).kind,'reject');
  assert.equal((await scheduled(fake.agents.get('session-2').session)).kind,'enter');
  const spawn = (parentSession,setting) => cold.dispatchWaterfall('agent/created', {
    source:'startup', agent:{session:{setting,header:{origin:'subagent',parentSession}}}
  });
  await assert.rejects(spawn(original.id,'danger-full-access'), /assistant_delegate/u);
  await assert.doesNotReject(spawn(original.id,'workspace-write'));
  await assert.doesNotReject(spawn('web-only','danger-full-access'));
});
