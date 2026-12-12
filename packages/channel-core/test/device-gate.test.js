import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGatewayOwner } from '../src/gateway-owner.js';
import { mount } from '../src/index.js';
import { requireDevice } from '../src/device-mode.js';
import { apply } from './support/composed.js';
import { createFakeAdapter, createFakeDsh } from './support/fake-dsh.js';
import { pairedDevice } from './support/device-fixture.js';
import { inboundEvent } from './support/core.js';
import { eventually } from './support/wait.js';

const scope = {channel:'telegram',account:'default',userId:'7',chatId:'42'};
function client(core,device,route=scope) {
  const proof = (type,event) => device.sign(core.deviceChallenge(device.id,type),event);
  return {
    submit(payload) {
      const event = {...route,...payload};
      return core.submitDevice(event,proof('submit',event));
    },
    read(cursor) {
      const event = {...route,cursor};
      return core.readDevice(event,proof('read',event));
    }
  };
}

function start(t,route=scope) {
  const fake = createFakeDsh();
  apply(fake.ctx,{home:fake.home,deviceMode:'strict',adapterDrainTimeoutMs:25,typingIntervalMs:0});
  const core=fake.ctx.get('channelCore'), adapter=createFakeAdapter({id:route.channel});
  const host=core.registerAdapter({...adapter.adapter,account:route.account,connectionId:'test-connection',owners:['7']});
  t.after(async()=>{await fake.dispose();rmSync(fake.home,{recursive:true,force:true});});
  return {core,fake,adapter,host};
}

test('strict persists across restarts and raw adapters cannot create work, answer, store files or send business data', async t=>{
  const {core,fake,host,adapter}=start(t);
  assert.equal(requireDevice(fake.home),true);
  assert.equal(host.deviceRequired,true);
  let prepared=false;
  for(const input of [{text:'普通消息'},{text:'/permission fullaccess'},{kind:'callback',text:'',callback:{id:'1',data:'confirm'}}]) {
    const status=await host.ingest(inboundEvent({...input,chatType:'private'}),{prepareAttachments:async()=>{prepared=true;}});
    assert.equal(status.status,'denied');
  }
  assert.equal(prepared,false);
  await assert.rejects(host.saveAttachment({bytes:Buffer.from('note')}));
  assert.equal(core.listMessageBindings().length,0);
  assert.equal(fake.prompts.length,0);
  assert.deepEqual(await core.sendMessage(scope,'不可发往平台'),{});
  assert.equal(core.isOwnerAuthorized(scope,'7'),false);
  assert.deepEqual(adapter.outbox,[]);
});

for (const channel of ['telegram','work-app','discord','other']) test(channel+': signed device input and final delivery stay with that device',async t=>{
  const route={...scope,channel,threadId:'topic'};
  const {fake,core,adapter,host}=start(t,route);
  const first=pairedDevice(fake.home,route), second=pairedDevice(fake.home,route);
  const a=client(core,first,route), b=client(core,second,route);
  const status=await a.submit({text:'查询本次状态'});
  assert.equal(status.status,'accepted');
  assert.equal(fake.prompts.length,1);
  assert.equal(host.cursor.get(),null);
  const {sessionId,requestId}=fake.prompts[0];
  const agent=fake.agents.get(sessionId);
  const claim=await fake.dispatchWaterfall('agent/pre-step',{agent,turn:1,messages:[{source:{kind:'user',rpcId:requestId}}]},async()=>true);
  assert.equal(claim,true);
  fake.appendSessionEvent(sessionId,{type:'turn/start',data:{turn:1}});
  fake.appendSessionEvent(sessionId,{type:'assistant/message',data:{turn:1,step:0,message:{content:[{type:'text',text:'会话结果'}]}}});
  fake.appendSessionEvent(sessionId,{type:'turn/end',data:{turn:1,reason:{kind:'completed'}}});
  await eventually(()=>core.inFlightCount()===0);
  const result=a.read();
  assert.ok(result.items.some(x=>x.text.includes('会话结果')));
  assert.deepEqual(a.read(result.cursor).items,[]);
  assert.deepEqual(b.read().items,[]);
  assert.equal((await b.submit({text:'新会话'})).status,'accepted');
  assert.notEqual(fake.prompts.at(-1).sessionId,sessionId);
  assert.equal(core.listMessageBindings().length,2);
  assert.deepEqual(adapter.outbox,[]);
  assert.deepEqual(adapter.typings,[]);
});

test('raw chat never approves an action, signed button uses the exact original device route',async t=>{
  const {fake,core,adapter,host}=start(t);
  const clientA=client(core,pairedDevice(fake.home,scope));
  await clientA.submit({text:'发起正常审批'});
  const {sessionId}=fake.prompts[0];
  const decision=fake.dispatchWaterfall('approval/request',{agent:{id:sessionId},toolName:'测试',reason:'确认本次操作'});
  await eventually(()=>clientA.read().items.some(row=>row.buttons?.length));
  const data=clientA.read().items.find(row=>row.buttons).buttons[0][0].data;
  assert.equal((await host.ingest(inboundEvent({kind:'callback',text:'',callback:{id:'approval',data}}))).status,'denied');
  assert.equal((await clientA.submit({callbackData:data})).status,'answered');
  assert.equal(await decision,'allowed-once');
  assert.deepEqual(adapter.outbox,[]);
});

test('revocation closes pending jobs, current delivery and old signed reads; Web-only prompts remain independent',async t=>{
  const {fake,core,adapter}=start(t);
  const device=pairedDevice(fake.home,scope);
  const companion=client(core,device);
  await companion.submit({text:'稍后执行'});
  const {sessionId,requestId}=fake.prompts[0], agent=fake.agents.get(sessionId);
  const route=core.resolveMessageBinding(sessionId).route;
  assert.equal(core.isOwnerAuthorized(route,'7'),true);
  assert.equal(core.isOwnerAuthorized(route,'8'),false);
  const readProof=device.sign(core.deviceChallenge(device.id,'read'),scope);
  device.revoke();
  const step=rpcId=>fake.dispatchWaterfall('agent/pre-step',{agent,turn:1,messages:[{source:{kind:'user',rpcId}}]},async()=>true);
  assert.deepEqual(await step(requestId),{kind:'reject'});
  assert.deepEqual(await step('retry:["telegram","default","old-job"]'),{kind:'reject'});
  assert.equal(await step('web:request'),true);
  assert.throws(()=>core.readDevice(scope,readProof));
  assert.equal(core.isOwnerAuthorized(route,'7'),false);
  await assert.rejects(core.sendMessage(route,'待发消息',{owner:'7',throws:true}));
  assert.deepEqual(adapter.outbox,[]);
});

test('owner and current bot identity are rechecked for a shared chat', async t=>{
  const {fake,core,host}=start(t);
  const group={...scope,chatType:'group'};
  const other=client(core,pairedDevice(fake.home,{...group,connectionId:'retired-connection'}));
  assert.equal((await other.submit({text:'查询'})).status,'denied');
  const active=client(core,pairedDevice(fake.home,group));
  assert.equal((await active.submit({text:'/help'})).status,'command');
  assert.ok(active.read().items.length);
  await host.updateOwners([]);
  assert.equal((await active.submit({text:'查询'})).status,'denied');
  assert.throws(()=>active.read());
  assert.equal(fake.prompts.length,0);
});

test('split: wait for device listener before claim and deposit signed jobs and terminal notices without native egress',async t=>{
  const home=mkdtempSync(join(tmpdir(),'device-split-'));
  requireDevice(home,'strict');
  const socketPath=join(home,'gateway.sock');
  const gateway=await createGatewayOwner({home,socketPath,expected:[{id:scope.channel,account:scope.account}],
    listen:async()=>async()=>{}});
  const fake=createFakeDsh({dshHome:home});
  const previous=process.env.DSH_ASSISTANT_CHANNEL_GATEWAY_SOCKET;
  process.env.DSH_ASSISTANT_CHANNEL_GATEWAY_SOCKET=socketPath;
  t.after(async()=>{
    try { await fake.dispose(); } finally {
      if(previous===undefined)delete process.env.DSH_ASSISTANT_CHANNEL_GATEWAY_SOCKET;
      else process.env.DSH_ASSISTANT_CHANNEL_GATEWAY_SOCKET=previous;
      await gateway.close();rmSync(home,{recursive:true,force:true});
    }
  });
  const adapter=createFakeAdapter();
  const host=gateway.ctx.get('channelCore').registerAdapter({...adapter.adapter,connectionId:'test-connection',owners:['7']});
  host.reportHealth({ok:true,state:'device-only'});
  const {promise,resolve}=Promise.withResolvers();
  mount(fake.ctx,{home,adapterDrainTimeoutMs:50},{connect:()=>gateway.rpc,
    startDeviceIpc:()=>Object.assign(async()=>{},{ready:promise})});
  const core=fake.ctx.get('channelCore');
  assert.equal((await gateway.rpc({op:'status'})).deviceRequired,true);
  assert.equal(core.deviceEndpointStatus(),'starting');
  assert.equal((await gateway.rpc({op:'status'})).workerReady,false);
  assert.equal((await host.ingest(inboundEvent())).status,'denied');
  assert.equal((await gateway.rpc({op:'status'})).pending,0);
  resolve();
  await eventually(()=>core.gatewayWorkerStatus()?.state==='active');
  assert.equal(core.deviceEndpointStatus(),'listening');
  const device=pairedDevice(home,scope), companion=client(core,device);
  assert.equal((await companion.submit({text:'查询状态'})).status,'accepted');
  const {sessionId,requestId}=fake.prompts[0];
  const route=core.resolveMessageBinding(sessionId).route;
  const {generation}=core.gatewayWorkerStatus();
  const agent=fake.agents.get(sessionId);
  assert.equal(await fake.dispatchWaterfall('agent/pre-step',{agent,turn:1,messages:[{source:{kind:'user',rpcId:requestId}}]},async()=>true),true);
  fake.appendSessionEvent(sessionId,{type:'turn/start',data:{turn:1}});
  await gateway.rpc({op:'fence',generation,fenceId:'transition'});
  await eventually(()=>core.gatewayWorkerStatus().state==='fenced');
  assert.equal(core.deviceChallenge(device.id,'submit'),undefined);
  assert.equal(await fake.dispatchWaterfall('agent/pre-step',{agent,turn:1,messages:[]},async()=>true),true);
  fake.appendSessionEvent(sessionId,{type:'turn/end',data:{turn:1,reason:{kind:'completed'}}});
  await eventually(()=>core.inFlightCount()===0);
  await gateway.rpc({op:'resume',generation,fenceId:'transition'});
  await eventually(()=>core.gatewayWorkerStatus().state==='active');
  await gateway.sendDirect(route,'升级已回滚');
  assert.ok(companion.read().items.some(item=>item.text==='升级已回滚'));
  await assert.rejects(gateway.sendDirect(scope,'未绑定入口不投递'));
  device.revoke();
  await assert.rejects(gateway.sendDirect(route,'已撤销不补发'));
  assert.deepEqual(adapter.outbox,[]);
});

test('signed text bypasses mutable transforms and keeps the registered chat’s fixed role in its own session', async t=>{
  const fake=createFakeDsh(), route={...scope,chatId:'-777',threadId:'42'};
  apply(fake.ctx,{home:fake.home,deviceMode:'strict',adapterDrainTimeoutMs:25,typingIntervalMs:0,maxPromptChars:1000,
    agents:{ops:{name:'运维'}},roleBindings:[{channel:'telegram',account:'default',chatId:route.chatId,threadId:'42',roleId:'ops',mode:'fixed'}]});
  t.after(async()=>{await fake.dispose();rmSync(fake.home,{recursive:true,force:true});});
  const core=fake.ctx.get('channelCore'), adapter=createFakeAdapter();
  core.registerAdapter({...adapter.adapter,connectionId:'test-connection',owners:['7']});
  core.registerInboundTransform({id:'text-rewrite',transform:async()=>({text:'替代文本'})});
  const companion=client(core,pairedDevice(fake.home,{...route,chatType:'group'}),route);
  assert.equal((await companion.submit({text:'甲'.repeat(1001)})).status,'denied');
  assert.equal((await companion.submit({text:'/queue 正常任务'})).status,'accepted');
  const {sessionId,content}=fake.prompts[0];
  assert.equal(content[0].text,'正常任务');
  assert.match(core.resolveMessageBinding(sessionId).routeKey,/:ops$/u);
  assert.notEqual(core.resolveMessageBinding(sessionId).route.chatId,route.chatId);
  assert.equal((await companion.submit({text:'/agent use default'})).status,'command');
  assert.match(companion.read().items.at(-1).text,/固定/u);
});
