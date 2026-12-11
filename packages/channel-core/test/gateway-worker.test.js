import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createGatewayOwner } from '../src/gateway-owner.js';
import { createGatewayWorker, gatewayWorkerConfig } from '../src/gateway-worker.js';
import { mount } from '../src/index.js';
import { apply as runtime } from '../../assistant-runtime/src/index.js';
import { apply as roles } from '../../assistant-roles/src/index.js';
import { apply as tasks } from '../../assistant-tasks/src/index.js';
import { createFakeDsh } from './support/fake-dsh.js';
import { eventually } from './support/wait.js';
import { inboundEvent } from './support/core.js';
import { apply as telegram } from '../../channel-telegram/src/index.js';
import { apply as wecom } from '../../channel-wecom/src/index.js';
import { apply as discord } from '../../channel-discord/src/index.js';

test('direct and split roles cannot accidentally compete for a platform listener',()=>{
  assert.equal(gatewayWorkerConfig({}),undefined);
  assert.throws(()=>gatewayWorkerConfig({DSH_ASSISTANT_WORKER_GENERATION:'alone'}),/socket/);
  const env={DSH_ASSISTANT_CHANNEL_GATEWAY_SOCKET:'/tmp/test.sock'};
  assert.notEqual(gatewayWorkerConfig(env).generation,gatewayWorkerConfig(env).generation);
  const before=process.env.DSH_ASSISTANT_CHANNEL_GATEWAY_SOCKET;
  try {
    process.env.DSH_ASSISTANT_CHANNEL_GATEWAY_SOCKET=env.DSH_ASSISTANT_CHANNEL_GATEWAY_SOCKET;
    for(const plugin of [telegram,wecom,discord])plugin({get:name=>{assert.equal(name,'channelGatewayOwner');return undefined;}});
  } finally {
    if(before===undefined)delete process.env.DSH_ASSISTANT_CHANNEL_GATEWAY_SOCKET;else process.env.DSH_ASSISTANT_CHANNEL_GATEWAY_SOCKET=before;
  }
});

for(const transport of ['in-process','unix'])test('all adapters: fenced successor, ordered recovery, media and dispatch ('+transport+')',async t=>{
  const home=mkdtempSync(join(tmpdir(),'dsh-im-'));
  const socket=join(home,'gateway.sock');
  const ids=['telegram','work-app','work-bot','discord'];
  const expected=ids.map(id=>({id,account:id+'-bot'}));
  let handle,gateway;
  try {
    gateway=await createGatewayOwner({home,socketPath:socket,expected,...(transport==='in-process'?{
      listen:async(_path,handler)=>{handle=handler;return async()=>{};}
    }:{})});
  } catch(error){
    if(transport==='unix' && ['EACCES','EPERM'].includes(error.code)){rmSync(home,{recursive:true,force:true});t.skip('kernel does not allow local Unix listen');return;}
    throw error;
  }
  const host=new Map(),calls=[];
  for(const {id,account} of expected){
    const adapter={id,account,owners:['7','8'],capabilities:{streaming:false,typing:false},
      start:async()=>{},stop:async()=>{},send:async(_chat,text)=>{calls.push([id,'send',text]);return {messageId:'sent'};},
      edit:async()=>'ok',probe:async()=>({ok:true}),splitFinal:(text)=>[text],
      ...(id==='telegram'?{setCommandMenu:async()=>{calls.push([id,'menu']);},
        prepareAttachments:async(h,event)=>{
          calls.push([id,'media',event.rawId]);event.attachments[0].path=await h.saveAttachment({name:'fixture.txt',bytes:Buffer.from('normal fixture')});
        }}:{}),
      ...(id==='work-bot'?{openReply:event=>{
        calls.push([id,'nativeOpen',event.rawId]);
        return {mode:'off',update:()=>{},finish:async text=>{calls.push([id,'nativeFinish',text]);return {messageId:'native'};},cancel:async()=>{calls.push([id,'cancel']);}};
      }}:{})};
    host.set(id,gateway.ctx.get('channelCore').registerAdapter(adapter));
    host.get(id).reportHealth({ok:true,state:'ready'});
  }
  const admin=(op,generation,extra={})=>gateway.rpc({op,generation,...extra});
  await admin('claim','previous',{pid:process.pid});
  await admin('ready','previous');
  const {fenceId}=await admin('fence','previous',{fenceId:'upgrade-fixture'});
  await admin('release','previous');
  const fake=createFakeDsh({dshHome:home});
  const previous=process.env.DSH_ASSISTANT_CHANNEL_GATEWAY_SOCKET,oldGeneration=process.env.DSH_ASSISTANT_WORKER_GENERATION;
  process.env.DSH_ASSISTANT_CHANNEL_GATEWAY_SOCKET=socket;
  delete process.env.DSH_ASSISTANT_WORKER_GENERATION;
  let closed=false;
  t.after(async()=>{
    try{if(!closed)await fake.dispose();} finally {
      if(previous===undefined)delete process.env.DSH_ASSISTANT_CHANNEL_GATEWAY_SOCKET;else process.env.DSH_ASSISTANT_CHANNEL_GATEWAY_SOCKET=previous;
      if(oldGeneration!==undefined)process.env.DSH_ASSISTANT_WORKER_GENERATION=oldGeneration;
      await gateway.close();rmSync(home,{recursive:true,force:true});
    }
  });
  // Tighten the worker's ACL: transport accepts 8, but the business side
  // must not fetch media or run any model/tool on its behalf.
  const config={home,owners:Object.fromEntries(ids.map(id=>[id,['7']])),typingIntervalMs:0,adapterDrainTimeoutMs:500};
  runtime(fake.ctx,config);roles(fake.ctx,config);
  if(transport==='in-process')mount(fake.ctx,config,{connect:()=>async req=>{
    const reply=await handle(JSON.parse(JSON.stringify(req)));return JSON.parse(JSON.stringify(reply??null));
  }});else mount(fake.ctx,config);
  tasks(fake.ctx);
  const core=fake.ctx.get('channelCore');
  const event=(id,over={})=>inboundEvent({channel:id,account:id+'-bot',...over});
  const media=event('telegram',{attachments:[{kind:'document',fileId:'local-fixture',name:'fixture.txt'}]});
  // Existing gateway can receive while old and new workers exchange ownership.
  const queued=host.get('telegram').ingest(media);
  await eventually(()=>core.gatewayWorkerStatus()?.state==='standby');
  const generation=core.gatewayWorkerStatus().generation;
  assert.deepEqual(core.gatewayWorkerStatus().channels,ids);
  const standby=await admin('status');
  assert.equal(standby.pending,1);assert.equal(standby.workerReady,true);
  assert.equal(standby.workerActive,false);
  assert.deepEqual(calls,[]);assert.equal(fake.prompts.length,0);
  await admin('resume',generation,{fenceId});
  assert.equal((await queued).status,'accepted');
  assert.equal((await admin('status')).workerActive,true);
  assert.equal((await host.get('telegram').ingest(media)).status,'duplicate');
  assert.equal(calls.filter(c=>c[1]==='media').length,1);
  assert.equal(calls.some(c=>c[1]==='menu'),true);
  // Exercise the same worker-side owner/receipt ordering independent of the transport's own ACL.
  assert.equal((await host.get('telegram').ingest(event('telegram',{userId:'8',attachments:media.attachments}))).status,'denied');
  assert.equal(calls.filter(c=>c[1]==='media').length,1);
  for(const id of ids.slice(1))assert.equal((await host.get(id).ingest(event(id))).status,'accepted');
  assert.equal(fake.prompts.length,ids.length);
  const held=await admin('fence',generation,{fenceId:'handoff'});
  await delay(300);
  assert.equal((await admin('status')).workerDrained,false,'An open model turn is not an idle generation');
  for(const req of fake.prompts){
    const sid=req.sessionId;
    fake.dispatchAgentEvent('agent/inbox/claimed',{agent:{id:sid},message:{source:{kind:'user',rpcId:req.requestId}},turn:1});
    fake.appendSessionEvent(sid,{type:'assistant/message',data:{turn:1,message:{content:[{type:'text',text:'完成'}]}}});
    fake.appendSessionEvent(sid,{type:'turn/end',data:{turn:1,reason:{kind:'completed'}}});
  }
  await eventually(async()=>(await admin('status')).workerDrained,{timeoutMs:4000,label:'all dispatched turns settled and native reply finalized'});
  assert.equal(calls.some(c=>c[0]==='work-bot'&&c[1]==='nativeFinish'),true);
  assert.equal(held.fenceId,'handoff');
  await fake.dispose();closed=true;
  const end=await admin('status');
  assert.equal(end.generation,null);
  assert.equal(end.fenceId,'handoff','release must not drop the transaction fence');
});

test('a restarted local gateway cannot leave a live but orphaned worker silently polling',async t=>{
  const fake=createFakeDsh();
  const prev=process.env.DSH_ASSISTANT_CHANNEL_GATEWAY_SOCKET;
  process.env.DSH_ASSISTANT_CHANNEL_GATEWAY_SOCKET=join(fake.home,'gateway.sock');
  t.after(async()=>{
    try{await fake.dispose();}finally{
      if(prev===undefined)delete process.env.DSH_ASSISTANT_CHANNEL_GATEWAY_SOCKET;else process.env.DSH_ASSISTANT_CHANNEL_GATEWAY_SOCKET=prev;
      rmSync(fake.home,{recursive:true,force:true});
    }
  });
  const actions=[],id='work-bot',account='normal-bot',config={home:fake.home};
  runtime(fake.ctx,config);
  mount(fake.ctx,config,{connect:()=>async({op})=>{
    actions.push(op);
    if(op==='status')return {version:1,channels:[{id,account}],fenced:false};
    if(op==='list')return [{id,account,owners:['7'],methods:['send','edit','probe']}];
    if(op==='next')throw Object.assign(Error('gateway restarted'),{code:'GATEWAY_NOT_READY'});
  }});
  await eventually(()=>fake.exits.includes(1));
  assert.equal(actions.filter(x=>x==='next').length,1);
  assert.ok(actions.indexOf('ready') < actions.indexOf('active') && actions.indexOf('active') < actions.indexOf('next'));
  assert.equal(actions.includes('settle'),false);
  assert.equal(actions.includes('release'),true);
});


test('unfencing alone does not report active or start intake until core recovery finishes',async t=>{
  const id='telegram',account='fixture-bot',generation='candidate';
  let fenced=true, recovering=false, coreReady=false;
  const calls=[];
  const worker=createGatewayWorker({generation,
    rpc:async({op})=>{
      calls.push(op);
      if(op==='status')return {version:1,generation,workerReady:calls.includes('ready'),fenced,channels:[{id,account}]};
      if(op==='list')return [{id,account,methods:['send','edit','probe']}];
      return null;
    },
    registerAdapter:(_adapter,defer)=>{
      defer(()=>{recovering=true;});
      return {unregister:async()=>{},lifecycle:()=>({phase:'stopped',leases:0})};
    },
    isReady:()=>coreReady,
    report:error=>assert.fail(String(error)),idleMs:5
  });
  t.after(()=>worker.stop());
  await worker.start();
  assert.equal(worker.status().state,'standby');
  fenced=false;
  await eventually(()=>recovering);
  assert.equal(calls.includes('active'),false);
  assert.equal(calls.includes('next'),false);
  coreReady=true;
  await eventually(()=>calls.includes('next'));
  assert.ok(calls.indexOf('ready') < calls.indexOf('active') && calls.indexOf('active') < calls.indexOf('next'));
});
