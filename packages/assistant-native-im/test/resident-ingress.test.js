import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { Context, Satori, h } from '@deepseek-ai/cordis-plugin-im-core';
import { buildTelegram } from '../../channel-telegram/src/platform.js';
import { buildDiscord } from '../../channel-discord/src/platform.js';
import { buildWecom } from '../../channel-wecom/src/platform.js';
import { encryptMessage } from '../../channel-wecom/src/crypto.js';
import { buildXml } from '../../channel-wecom/src/xml.js';
import { createResidentIngress, residentBuild } from '../src/resident-ingress.js';
import { registerNativePlatform, z } from '../src/transport.js';

const tg={source:'im-connector:t',bot:'telegram:101',revision:'v1'};
const telegramBot={id:'t',appId:'101',satoriId:tg.bot,enabled:true,externalTransport:true};
const dc={source:'im-connector:d',bot:'discord:202',revision:'v1'};
const wc={source:'im-connector:w',bot:'wecom:ww-corp:1000002',revision:'v1'};
const chat={id:'42',type:'direct'};
const message=id=>({id,chat,sender:{id:'42'},text:'查看进度'});
const ack=({source,bot},event)=>({source,bot,eventId:event.eventId ?? event.id});
function fixture(t,accounts,options={}) {
  const directory=mkdtempSync(join(tmpdir(),'native-ingress-'));
  const config={directory,accounts,retentionMs:60000,...options};
  const instances=[];
  t.after(async()=>{
    for (const instance of instances) await instance.close();
    rmSync(directory,{recursive:true,force:true});
  });
  return (overrides={})=>{
    const instance=createResidentIngress({...config,...overrides});
    instances.push(instance);
    return instance;
  };
}

async function start(ingress,account,send=async()=>[]) {
  let emit;
  await ingress.start(account,hooks=>{
    emit=hooks.emit;
    return {async start(){hooks.status('online');},async stop(){},send};
  });
  return emit;
}

test('native ingress keeps one owner, stages during drain, and can restore the original generation',async t=>{
  const ingress=fixture(t,[tg,dc])();
  const received=[],sent=[];
  const gate=Promise.withResolvers(), outgoing=Promise.withResolvers();
  const a=await start(ingress,tg,async(target,input)=>{
    sent.push(input.text);
    if (input.text==='in progress') await outgoing.promise;
    return [{id:'42:71'}];
  });
  const b=await start(ingress,dc);
  let ready=false;
  const attach=(id,account)=>ingress.attach(id,{account,ready:()=>id==='old' || ready,async accept(event){
    received.push([id,account.bot,event.id]);
    if (event.id==='1') await gate.promise;
    return ack(account,event);
  }});
  const old=attach('old',tg), next=attach('new',tg);
  assert.throws(()=>ingress.resume('old'));
  attach('old',dc);
  attach('new',dc);
  ingress.resume('old');
  await a(message('1'));
  await setImmediate();
  assert.equal(ingress.snapshot().inflight,1);
  ingress.pause('old');
  const waiting=ingress.waitAccepted('old');
  await a(message('2'));
  await b(message('2'));
  assert.equal(ingress.snapshot().pending,3);
  assert.deepEqual(received,[['old',tg.bot,'1']]);
  await assert.rejects(next.send({chat},{text:'standby'}),{published:'no'});
  gate.resolve();
  await waiting;
  const sending=old.send({chat},{text:'in progress'});
  const drain=ingress.drain('old');
  assert.throws(()=>ingress.resume('new'));
  assert.equal(ingress.snapshot().drained,false);
  outgoing.resolve();
  assert.deepEqual(await sending,[{id:'42:71'}]);
  await drain;
  assert.equal(ingress.snapshot().drained,true);
  assert.throws(()=>ingress.resume('new'));
  assert.equal(ingress.snapshot().generation,'old');
  ingress.resume('old');
  await setImmediate();
  assert.deepEqual(received,[['old',tg.bot,'1'],['old',tg.bot,'2'],['old',dc.bot,'2']]);
  ingress.pause('old');
  await ingress.waitAccepted('old');
  ingress.resume('old'); // business drain cancelled before fencing old sends
  ready=true;
  ingress.pause('old');
  await a(message('3'));
  await ingress.drain('old');
  ingress.resume('new');
  assert.equal(ingress.snapshot().generation,'new');
  await assert.rejects(old.send({chat},{text:'late'}),{published:'no'});
  await next.send({chat},{text:'current'});
  ingress.detach('old');
  await setImmediate();
  assert.deepEqual(received.at(-1),['new',tg.bot,'3']);
  assert.deepEqual(sent,['in progress','current']);
  assert.equal(ingress.snapshot().pending,0);
});

test('every standby reports its status and passes final inventory before any account can pump',async t=>{
  const ingress=fixture(t,[tg,dc])();
  const statuses=[],seen=[];
  for (const account of [tg,dc]) {
    const emit=await start(ingress,account);
    await emit(message('1'));
    ingress.attach('held',{account,ready:()=>true,status:value=>statuses.push(value),
      async accept(event){seen.push(event);return ack(account,event);}});
  }
  let verification;
  assert.throws(()=>ingress.resume('held',()=>{
    verification={statuses:statuses.slice(),fenced:ingress.snapshot().fenced};
    return false;
  }));
  assert.deepEqual(verification,{statuses:['online','online'],fenced:true});
  await setImmediate();
  assert.equal(ingress.snapshot().paused,true);
  assert.equal(ingress.snapshot().fenced,true);
  assert.equal(ingress.snapshot().pending,2);
  assert.deepEqual(seen,[]);
});

test('staging survives process ownership release, is exclusive and bounded, and never changes connector revision',async t=>{
  const open=fixture(t,[tg],{maxFrames:1});
  const original=open();
  assert.throws(()=>open(),/locked/u);
  const emit=await start(original,tg);
  const originalFrame={...message('1'),chat:{...chat,extra:'internal'},sender:{id:'42',extra:'internal'},
    attachments:[{kind:'img',id:'file',extra:'internal'}],referrer:{chat:'42',message:'42:1',extra:'internal'}};
  await emit(originalFrame);
  await emit({...message('1'),text:'duplicate'});
  await assert.rejects(emit(message('2')),/full/u);
  await original.close();
  assert.throws(()=>open({accounts:[{...tg,revision:'v2'}]}),/revision/u);
  const fresh=open();
  const seen=[];
  await start(fresh,tg);
  fresh.attach('restore',{account:tg,ready:()=>true,async accept(e){seen.push(e);return ack(tg,e);}});
  fresh.resume('restore');
  await setImmediate();
  assert.deepEqual(seen,[{...message('1'),attachments:[{kind:'img',id:'file'}],referrer:{chat:'42',message:'42:1'}}]);
  assert.equal(fresh.snapshot().pending,0);
});

test('ambiguous receive or retention expiry holds the frame instead of replaying into a new worker',async t=>{
  t.mock.timers.enable({apis:['Date'],now:100000});
  const open=fixture(t,[tg]);
  const ingress=open();
  const emit=await start(ingress,tg);
  ingress.attach('old',{account:tg,ready:()=>true,async accept(){throw Error('receipt unavailable');}});
  ingress.resume('old');
  await emit(message('1'));
  await setImmediate();
  assert.equal(ingress.snapshot().uncertain,1);
  assert.equal(ingress.snapshot().paused,true);
  await emit(message('2'));
  t.mock.timers.tick(60001);
  await ingress.close();
  const fresh=open();
  assert.equal(fresh.snapshot().uncertain,2);
  await start(fresh,tg);
  fresh.attach('new',{account:tg,ready:()=>true,accept:assert.fail});
  assert.throws(()=>fresh.resume('new'));
});

// Cordis Adapter contexts expose optional capabilities via get(), not
// uninjected properties such as ctx.im. A receipt still needs live policy.
test('resident adapter resolves IM services dynamically and verifies the current source before ACK',async()=>{
  let endpoint;
  const key=tg.bot+'|one';
  const stored={key,via:'platform',sender:{id:'42',self:false},
    chat:{bot:tg.bot,source:tg.source,key:tg.bot+'|42',ref:chat}};
  const source={bot:tg.bot,dispatch:{},users:['42']};
  const services={
    im:{getReceivedEvent:()=>({receivedAt:1,message:key}),history:new Map([[key,stored]]),
      sources:new Map([[tg.source,source]])},
    imConnector:{list:()=>[telegramBot]},
  };
  const build=residentBuild({
    snapshot:()=>({accounts:[tg]}),
    attach(_generation,value){endpoint=value;return {async stop(){}};},
  },'profile',()=>true);
  const transport=build({...tg,ctx:{get:name=>services[name]},status:()=>{},emit:async()=>{}});
  await transport.start();
  try {
    assert.deepEqual(await endpoint.accept(message('one')),ack(tg,message('one')));
    source.users=['other'];
    assert.equal(await endpoint.accept(message('one')),undefined);
    source.users=['42'];
    services.imConnector=undefined;
    assert.equal(await endpoint.accept(message('one')),undefined);
  } finally {await transport.stop();}
});

test('real Telegram adapter and Satori: one poller ACKs durable staging before a replacement native adapter is attached',async t=>{
  const ingress=fixture(t,[tg])();
  const staged=Promise.withResolvers(),second=Promise.withResolvers(),more=Promise.withResolvers();
  const offsets=[],sent=[],seen=[];
  let stops=0;
  const update=id=>({update_id:id,message:{message_id:id,from:{id:42},chat:{id:42,type:'private'},
    message_thread_id:7,text:'/task list'}});
  await ingress.start(tg,hooks=>buildTelegram({...hooks,appId:'101',secret:'101:fixture'},{transport:{
    async getMe(){return {id:101,is_bot:true,username:'testbot'};},
    async getUpdates({offset,signal}) {
      offsets.push(offset);
      if (offset===0) return [update(8)];
      if (offset===9) {staged.resolve();return second.promise;}
      more.resolve();
      return new Promise(resolve=>signal.addEventListener('abort',()=>resolve([]),{once:true}));
    },
    async sendMessage(payload){sent.push(payload);return {message_id:61};},
    stop(){stops++;}
  }}));
  async function worker(id) {
    const ctx=new Context();
    await ctx.plugin(Satori);
    const history=new Map();
    ctx.provide('im',{history,sources:{get:source=>source===tg.source ? {bot:tg.bot,dispatch:{},users:['42']} : undefined},
      getReceivedEvent(bot,id){
        const message=bot+'|'+id;
        if (history.has(message)) return {receivedAt:Date.now(),message};
      }});
    ctx.provide('imConnector',{list:()=>[telegramBot]});
    ctx.on('satori/receive',session=>{
      const {message}=session;
      seen.push([id,session.bot.id,message.id,message.chat.rootMessageId,message.content.children[0].attrs.content]);
      const key=tg.bot+'|'+message.id;
      history.set(key,{via:'platform',key,chat:{key:tg.bot+'|'+message.chat.id,source:tg.source,bot:tg.bot,ref:message.chat},
        sender:{id:message.sender.id,self:false}});
    });
    let connector;
    registerNativePlatform({effect:fn=>fn(),imConnector:{registerPlatform(value){connector=value;return ()=>{};}}},{
      platform:'telegram',options:z.object({}),build:assert.fail,externalBuild:residentBuild(ingress,id,()=>true)
    });
    const {adapter,configure}=connector.externalTransport;
    const config=await configure(telegramBot,{},new AbortController().signal);
    assert.equal('secret' in config,false);
    const bot=new adapter(ctx,config);
    await bot.start();
    ingress.resume(id);
    await setImmediate();
    return bot;
  }
  await staged.promise;
  assert.equal(ingress.snapshot().pending,1);
  const old=await worker('old');
  assert.deepEqual(seen,[['old',tg.bot,'42:8','7','/task list']]);
  ingress.pause('old');
  await ingress.drain('old');
  await old.dispose();
  assert.equal(ingress.snapshot().generation,'old');
  assert.equal(ingress.snapshot().drained,true);
  assert.equal(stops,0);
  second.resolve([update(9)]);
  await more.promise;
  assert.equal(ingress.snapshot().pending,1);
  const next=await worker('new');
  assert.deepEqual(seen.at(-1),['new',tg.bot,'42:9','7','/task list']);
  const receipt=await next.send({chat:{id:'42#7',type:'thread',parent:{id:'42',type:'direct'},rootMessageId:'7'}},h('message',h('p','结果')));
  assert.deepEqual(receipt.handle.parts.map(p=>p.id),['42:61']);
  assert.equal(sent[0].threadId,7);
  assert.deepEqual(offsets,[0,9,10]);
  ingress.pause('new');
  await ingress.drain('new');
  await next.dispose();
  await ingress.close();
  assert.equal(stops,1);
});

test('a resolved Satori receive without a live native listener is not a durable IM receipt',async t=>{
  const ingress=fixture(t,[tg])();
  const emit=await start(ingress,tg);
  const ctx=new Context();
  await ctx.plugin(Satori);
  const im={history:new Map(),sources:{get:()=>({bot:tg.bot,dispatch:{}})}};
  ctx.provide('im',im);
  ctx.provide('imConnector',{list:()=>[telegramBot]});
  let connector;
  registerNativePlatform({effect:fn=>fn(),imConnector:{registerPlatform(value){connector=value;return ()=>{};}}},{
    platform:'telegram',options:z.object({}),build:assert.fail,externalBuild:residentBuild(ingress,'old',()=>true)
  });
  const {adapter,configure}=connector.externalTransport;
  const bot=new adapter(ctx,await configure(telegramBot,{},new AbortController().signal));
  await bot.start();
  assert.throws(()=>ingress.resume('old')); // stock rc.1 cannot prove a receive ACK
  im.getReceivedEvent=(bot,id)=>bot===tg.bot && id==='42:0' ? {receivedAt:Date.now()} : undefined;
  ingress.resume('old');
  await emit(message('42:0')); // ignored by the host; no history message exists
  await setImmediate();
  assert.equal(ingress.snapshot().pending,0);
  assert.equal(ingress.snapshot().uncertain,0);
  await emit(message('42:1'));
  await setImmediate();
  assert.equal(ingress.snapshot().uncertain,1);
  assert.throws(()=>ingress.resume('old'));
  ingress.fence('old');
  await bot.dispose();
});

test('lost takeover confirmation fences new sends and reads, preserving an uncertain outgoing result',async t=>{
  const ingress=fixture(t,[tg])();
  const result=Promise.withResolvers();
  let calls=0;
  await start(ingress,tg,async()=>{calls++;return result.promise;});
  const current=ingress.attach('old',{account:tg,ready:()=>true,accept:assert.fail});
  ingress.resume('old');
  const pending=current.send({chat},{text:'答复'});
  await setImmediate();
  ingress.fence('old');
  assert.equal(ingress.snapshot().fenced,true);
  await assert.rejects(current.send({chat},{text:'下一条'}),{published:'no'});
  await assert.rejects(current.readResource('voice'),{published:'no'});
  result.reject(Object.assign(Error('unconfirmed'),{published:'unknown',parts:[{id:'42:60'}]}));
  await assert.rejects(pending,{published:'unknown',parts:[{id:'42:60'}]});
  await ingress.drain('old');
  assert.equal(calls,1);
});

test('WeCom encrypted HTTP acknowledges persisted rows; a full stage leaves the callback retryable',async t=>{
  const open=fixture(t,[wc],{maxFrames:1});
  const ingress=open();
  let listener;
  const encodingAESKey='abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG';
  await ingress.start(wc,hooks=>buildWecom({...hooks,appId:'ww-corp:1000002',
    secret:JSON.stringify({encodingAESKey,corpSecret:'fixture',token:'test'})},{
    serverFactory(callback) {
      listener=callback;
      return Object.assign(new EventEmitter(),{listen(port,host,done){done();},address:()=>null});
    }
  }));
  async function callback(id) {
    const {encrypt,msgSignature}=encryptMessage({encodingAESKey,receiveId:'ww-corp',message:buildXml({
      FromUserName:'alice',AgentID:'1000002',MsgId:id,MsgType:'text',Content:'检查进度'
    })});
    const signature=msgSignature({token:'test',timestamp:'111',nonce:'abc'});
    const request=Object.assign(new EventEmitter(),{
      method:'POST',url:'/wecom/callback?timestamp=111&nonce=abc&msg_signature='+signature
    });
    const response={writeHead(status){this.status=status;},end(){}};
    listener(request,response);
    request.emit('data',Buffer.from(buildXml({Encrypt:encrypt})));
    request.emit('end');
    await setImmediate();
    return response.status;
  }
  assert.equal(await callback('m1'),200);
  assert.equal(await callback('m1'),200);
  assert.equal(await callback('m2'),500);
  assert.equal(ingress.snapshot().pending,1);
  await ingress.close();
  const restored=open(), delivered=[];
  await start(restored,wc);
  restored.attach('restore',{account:wc,ready:()=>true,async accept(event){delivered.push(event);return ack(wc,event);}});
  restored.resume('restore');
  await setImmediate();
  assert.equal(delivered[0].id,'m1');
  assert.equal(delivered[0].chat.id,'alice');
});

test('WeCom WS and Discord keep original group channels during pause, without replaying Discord buttons',async t=>{
  const ws={source:'im-connector:ws',bot:'wecom:one',revision:'v1'};
  const ingress=fixture(t,[ws,dc])();
  const received=[],sent=[];
  let socket, receive;
  class FakeSocket extends EventTarget {
    constructor() {super();socket=this;}
    send(data) {
      const frame=JSON.parse(data);
      queueMicrotask(()=>this.receive({headers:frame.headers,errcode:0}));
    }
    receive(frame) {this.dispatchEvent(new MessageEvent('message',{data:JSON.stringify(frame)}));}
    close() {}
  }
  await ingress.start(ws,hooks=>buildWecom({...hooks,appId:'one',secret:'{"botSecret":"fixture"}'},
    {WebSocketImpl:FakeSocket}));
  socket.dispatchEvent(new Event('open'));
  await ingress.start(dc,hooks=>buildDiscord({...hooks,appId:'202',secret:'fixture'},{
    async gateway(_,dispatch,report) {receive=dispatch;report(true);},
    async rest(method,path,body) {
      if (method==='GET') return {id:'202'};
      sent.push({path,body});
      return {id:'702'};
    }
  }));
  const attach=(id,account)=>ingress.attach(id,{account,ready:()=>true,
    async accept(event){received.push([id,event.id,event.chat?.id]);return ack(account,event);}});
  attach('old',ws);
  const original=attach('old',dc);
  ingress.resume('old');
  await original.send({chat:{id:'501'}},{text:'选择',buttons:[{id:'option',label:'一'}]});
  ingress.pause('old');
  socket.receive({cmd:'aibot_msg_callback',headers:{req_id:'original'},body:{
    msgid:'msg',from:{userid:'bob'},chattype:'group',chatid:'room',msgtype:'text',text:{content:'@one 你好'}
  }});
  await receive('MESSAGE_CREATE',{type:0,id:'701',author:{id:'42'},guild_id:'500',channel_id:'501',
    mentions:[{id:'202'}],content:'<@202> hello'});
  const custom_id=sent[0].body.components[0].components[0].custom_id;
  await receive('INTERACTION_CREATE',{type:3,id:'900',application_id:'202',channel_id:'501',guild_id:'500',
    message:{id:'702'},member:{user:{id:'42'}},token:'test',data:{component_type:2,custom_id}});
  assert.equal(sent[1].body.type,4);
  assert.equal(sent[1].body.data.flags,64);
  assert.equal(ingress.snapshot().pending,2);
  assert.equal(received.length,0);
  await ingress.drain('old');
  attach('next',ws);
  attach('next',dc);
  ingress.resume('next');
  await setImmediate();
  assert.deepEqual(received,[['next','msg','room'],['next','701','501']]);
  assert.equal(ingress.snapshot().pending,0);
});
