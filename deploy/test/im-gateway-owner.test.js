import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, appendFileSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import { createGatewayOwner } from '../../packages/channel-core/src/gateway-owner.js';
import { createGatewayClient } from '../../packages/channel-core/src/gateway-rpc.js';
import { gatewayPlan } from '../im-gateway.mjs';
import { apply as telegram } from '../../packages/channel-telegram/src/index.js';
import { apply as wecom } from '../../packages/channel-wecom/src/index.js';
import { mount as discord } from '../../packages/channel-discord/src/index.js';

const quiet={info(){},warn(){},error(){}}, noSocket=async()=>async()=>{};
async function until(fn){for(let i=0;i<200;i++){const value=await fn();if(value)return value;await wait(20);}throw Error('timed out');}
function homeFor(t){const home=mkdtempSync(join(tmpdir(),'im-owner-'));t.after(()=>rmSync(home,{recursive:true,force:true}));return home;}
function envFor(t,patch){for(const [k,v] of Object.entries(patch)){const old=process.env[k];process.env[k]=v;t.after(()=>{if(old===undefined)delete process.env[k];else process.env[k]=old;});}}
const rpcFor=(owner,generation)=>(op,extra={})=>owner.rpc({op,generation,...extra});

test('operator --check resolves exact enabled accounts; creates no transport or files',t=>{
  const home=homeFor(t), file=join(home,'config.json');
  writeFileSync(file,JSON.stringify({channels:['wecom'], 'channel-wecom':{mode:'simulated',account:'qa',allowedUsers:['alice']}}));
  const checked=JSON.parse(execFileSync(process.execPath,['deploy/im-gateway.mjs','--check','--config',file],{env:{DSH_HOME:home},encoding:'utf8'}));
  assert.deepEqual(checked.channels,[{id:'wecom',account:'qa'}]);assert.equal(existsSync(join(home,'run')),false);
  assert.throws(()=>gatewayPlan({channels:['wecom'],'channel-wecom':{mode:'simulated',allowedUsers:['owner']}},{DSH_HOME:home,DISCORD_BOT_TOKEN:'fixture',DSH_DISCORD_APPLICATION_ID:'101'}),/未包含/);
  assert.throws(()=>gatewayPlan({channels:['discord']},{DSH_HOME:home}),/没有可用/);
});

test('existing Telegram, WeCom and Discord plugins keep ingress through a fenced worker replacement',async t=>{
  const home=homeFor(t), raw={channels:['telegram','wecom','discord'],'channel-telegram':{transport:'simulated',pollIntervalMs:20,simulateDir:join(home,'tg')},
    'channel-wecom':{mode:'simulated',allowedUsers:['alice'],simulateDir:join(home,'wx')}};
  envFor(t,{DSH_HOME:home,TELEGRAM_OWNER_ID:'21',DISCORD_BOT_TOKEN:'fixture',DSH_DISCORD_APPLICATION_ID:'100',DSH_DISCORD_OWNER_IDS:'200'});
  const plan=gatewayPlan(raw,process.env);
  const owner=await createGatewayOwner({...plan,expected:plan.channels,logger:quiet,listen:noSocket});
  try {
    telegram(owner.ctx,raw['channel-telegram']);wecom(owner.ctx,raw['channel-wecom']);
    let emit;const calls=[];
    discord(owner.ctx,process.env,{gateway:async(signal,dispatch,report)=>{emit=dispatch;dispatch('READY',{user:{id:'100'}});report(true,'Ready');
      await new Promise(done=>signal.addEventListener('abort',done,{once:true}));},rest:async(method,path)=>{calls.push([method,path]);return {id:'333'};}});
    await until(()=>owner.readyChannels().length===3);
    const old=rpcFor(owner,'old'),next=rpcFor(owner,'new');
    await old('claim',{pid:process.pid});await old('ready');await old('active');
    const {fenceId}=await old('fence',{fenceId:'upgrade-1'});await old('drained',{fenceId});
    await old('release');await next('claim',{pid:process.pid});await next('ready');
    await assert.rejects(next('call',{channel:'telegram',method:'setCommandMenu',args:[[]]}),e=>e.code==='GATEWAY_FENCED');
    for(const i of [1,2]){
      appendFileSync(join(home,'tg/inbox.jsonl'),JSON.stringify({userId:21,chatId:21,text:'tg'+i})+'\n');
      appendFileSync(join(home,'wx/inbox.jsonl'),JSON.stringify({id:'w'+i,userId:'alice',text:'wx'+i})+'\n');
      emit('MESSAGE_CREATE',{id:'90'+i,channel_id:'400',type:0,author:{id:'200'},content:'dc'+i});
    }
    await until(async()=>(await next('status')).pending>=4);
    assert.deepEqual(await next('next'),{fenced:true,fenceId});
    assert.equal((await old('status')).generation,'new');
    await assert.rejects(next('active'),/冻结/);
    assert.equal((await next('resume',{fenceId})).workerActive,false);
    assert.equal(await next('next'),null);await next('active');
    const texts=[];
    for(let i=0;i<6;i++){
      const item=await until(()=>next('next'));texts.push(item.event.text);
      await next('settle',{id:item.id,status:'accepted'});
    }
    assert.deepEqual(texts.sort(),['dc1','dc2','tg1','tg2','wx1','wx2']);
    assert.deepEqual(calls,[]);
    const stopGate=await next('fence',{fenceId:'operator-stop'});
    await assert.rejects(owner.rpc({op:'disarm',fenceId:stopGate.fenceId}),/工作进程/);
    await next('release');await assert.rejects(owner.rpc({op:'disarm',fenceId:'wrong'}));
    assert.equal((await owner.rpc({op:'disarm',fenceId:stopGate.fenceId})).fenced,false);
    assert.equal((await owner.rpc({op:'status'})).workerPid,null);
    await owner.sendDirect({channel:'telegram',account:'default',chatId:'21'},'rollback');
    assert.match(readFileSync(join(home,'tg/outbox.jsonl'),'utf8'),/rollback/);
  }finally{await owner.close();}
});

test('interrupted worker call is quarantined durably without blocking the next event',async t=>{
  const home=homeFor(t), opts={home,socketPath:join(home,'run','im-gateway','control.sock'),expected:[{id:'gateway-test',account:'default'}],listen:noSocket,logger:quiet};
  const dead=execFileSync(process.execPath,['-e','console.log(process.pid)'],{encoding:'utf8'}).trim();
  const a=await createGatewayOwner(opts);
  const adapter={id:'gateway-test',owners:['u'],stop:async()=>{}};
  const h=a.ctx.get('channelCore').registerAdapter(adapter);
  const event={channel:adapter.id,account:'default',userId:'u',rawId:'1',chatId:'c',nextCursor:1};
  const old=rpcFor(a,'old');
  await old('claim',{pid:process.pid});await old('ready');await old('active');
  const running=h.ingest(event);
  assert.equal((await old('next')).event.rawId,'1');await a.close();await running;
  // A dead, formerly valid PID in the on-disk checkpoint. No real service/process is killed.
  const path=join(home,'run','im-gateway','journal.json'), j=JSON.parse(readFileSync(path));j.owner.pid=Number(dead);writeFileSync(path,JSON.stringify(j));
  const b=await createGatewayOwner(opts);
  try{
    const host=b.ctx.get('channelCore').registerAdapter(adapter), next=rpcFor(b,'new');
    await next('claim',{pid:process.pid});await next('ready');await next('active');
    assert.equal((await next('status')).quarantined,1);
    assert.deepEqual(await host.ingest(event),{status:'denied',detail:'gateway-uncertain'});
    const good=host.ingest({...event,rawId:'2'}), row=await next('next');assert.equal(row.event.rawId,'2');
    await next('settle',{id:row.id,status:'accepted'});await good;
  }finally{await b.close();}
});

test('Unix socket is private and a second gateway cannot own the same instance',async t=>{
  const home=homeFor(t),socketPath=join(home,'run','im-gateway','control.sock'),options={home,socketPath,expected:[]};
  let owner;
  try{owner=await createGatewayOwner(options);}catch(error){if(error.code==='EPERM'||error.code==='EACCES'){t.skip('Unix listen unavailable in sandbox');return;}throw error;}
  try{
    assert.equal(statSync(socketPath).mode&0o777,0o600);
    const status=await createGatewayClient(socketPath)({op:'status'});assert.equal(status.version,1);
    await assert.rejects(createGatewayOwner(options),/已在运行/);
  }finally{await owner.close();}
});

test('WeCom bot keeps a single subscribed socket and the original passive reply across generations',async t=>{
  const home=homeFor(t), raw={channels:['wecom']};
  envFor(t,{DSH_HOME:home,DSH_WECOM_MODE:'bot',DSH_WECOM_BOT_ID:'fixture-id',DSH_WECOM_BOT_SECRET:'fixture',
    DSH_WECOM_ALLOWED_USERS:'owner',DSH_WECOM_STREAMING:'stream'});
  const frames=[],peers=[];
  class OfflineSocket extends EventTarget {
    constructor(){super();peers.push(this);queueMicrotask(()=>this.dispatchEvent(new Event('open')));}
    send(text){const frame=JSON.parse(text);frames.push(frame);
      queueMicrotask(()=>this.receive({headers:frame.headers,errcode:0}));}
    receive(frame){this.dispatchEvent(new MessageEvent('message',{data:JSON.stringify(frame)}));}
    close(){}
  }
  const prior=globalThis.WebSocket;globalThis.WebSocket=OfflineSocket;t.after(()=>{globalThis.WebSocket=prior;});
  const plan=gatewayPlan(raw,process.env), owner=await createGatewayOwner({...plan,expected:plan.channels,listen:noSocket,logger:quiet});
  try {
    wecom(owner.ctx);
    await until(()=>owner.readyChannels().includes('wecom'));
    const old=rpcFor(owner,'old'), current=rpcFor(owner,'new');
    await old('claim',{pid:process.pid});await old('ready');await old('active');
    const {fenceId}=await old('fence');await old('drained',{fenceId});await old('release');
    peers[0].receive({cmd:'aibot_msg_callback',headers:{req_id:'original-request'},
      body:{msgid:'evt',chattype:'single',from:{userid:'owner'},text:{content:'正常业务测试'}}});
    await until(async()=>(await current('status')).pending===1);
    await current('claim',{pid:process.pid});await current('ready');await current('resume',{fenceId});await current('active');
    const {id,event}=await current('next');
    const rpc=(method,args)=>current('call',{channel:'wecom',method,args});
    const reply=await rpc('nativeOpen',[event,false,{effectiveReply:'stream',policy:{progress:'off'}}]);
    await current('settle',{id,status:'accepted'});
    await rpc('nativeFinish',[reply.id,'已完成']);
    assert.equal(peers.length,1);
    assert.equal(frames.filter(f=>f.cmd==='aibot_subscribe').length,1);
    const response=frames.find(f=>f.cmd==='aibot_respond_msg' && f.body.markdown?.content==='已完成');
    assert.equal(response?.headers.req_id,'original-request');
    await current('release');
  }finally{await owner.close();}
});
