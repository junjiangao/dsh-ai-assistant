import assert from 'node:assert/strict';
import {rmSync} from 'node:fs';
import {test} from 'node:test';
import {mount} from '../src/index.js';
import {createDiscordAdapter,splitText} from '../src/adapter.js';
import {configuration} from '../src/config.js';
import {createRest} from '../src/rest.js';
import {startCore} from '../../channel-core/test/support/core.js';
import {eventually,settle} from '../../channel-core/test/support/wait.js';
const env={DISCORD_BOT_TOKEN:'fixture',DSH_DISCORD_APPLICATION_ID:'101',DSH_DISCORD_OWNER_IDS:'201',DSH_DISCORD_ALLOWED_CHANNEL_IDS:'401,402'};
const config=configuration(env);

test('Discord 线程的每个终稿账本段（含序号）对应一次平台发送和一个回执',async()=>{
  const sent=[];
  const adapter=createDiscordAdapter(config,()=>['201'],{rest:async(method,path,body)=>{
    if(method==='GET')return {id:'101'};
    sent.push({path,text:body.content});return {id:String(700+sent.length)};
  }});
  const text='项目进展🚀'.repeat(1100);
  const chunks=await adapter.splitFinal(text,3984);
  assert.equal(chunks.join(''),text);
  assert.equal(adapter.splitFinal('字'.repeat(2000),3984).length,1);
  for(const [i,part] of chunks.entries()){
    const body=i?'（'+(i+1)+'/'+chunks.length+'）\n'+part:part;
    const receipt=await adapter.send({chatId:'guild-402'},body);
    assert.equal(receipt.messageId,String(701+i));
    assert.deepEqual(sent[i],{path:'/channels/402/messages',text:body});
  }
  assert.equal(sent.length,chunks.length);
});

test('Discord 插件入口：owner 私聊、获准频道和线程分别创建会话，终稿逐一回原处，未授权不触发',async t=>{
  const {fake,core}=await startCore({config:{typingIntervalMs:0,rate:{perMinute:6000,burst:100},pushIdentityDiff:false}});
  t.after(async()=>{await fake.dispose();rmSync(fake.home,{recursive:true,force:true});});
  let emit, mid=500;const sent=[];
  const io={gateway:async(signal,dispatch)=>{emit=dispatch;dispatch('READY',{user:{id:'101'}});await new Promise(r=>signal.addEventListener('abort',r,{once:true}));},
    rest:async(method,path,body)=>{sent.push({method,path,body});return {id:String(++mid)};}};
  mount(fake.ctx,env,io);await eventually(()=>emit);
  function message(id,channel,text,opts={}){
    emit('MESSAGE_CREATE',{id,channel_id:channel,type:0,author:{id:'201'},content:text,...opts});
  }
  const guild={guild_id:'301',mentions:[{id:'101'}]};
  message('501','401','<@101> 嗨',{...guild,author:{id:'202'}});
  message('502','403','<@101> 嗨',guild);message('503','401','闲聊',{guild_id:'301'});
  message('504','401','<@101> 嗨',{...guild,author:{id:'201',bot:true}});
  message('505','401','<@101> 嗨',{...guild,webhook_id:'505'});
  await settle();assert.equal(fake.prompts.length,0);
  for(const [id,ch,txt,opts] of [['506','204','私聊',{}],['507','401','<@101> 公共频道',guild],['508','402','<@!101> 分帖',guild]]){
    message(id,ch,txt,opts);
    const expected=Number(id)-505;
    await eventually(()=>fake.prompts.length===expected);
    const sid=fake.creates.at(-1).id??[...fake.sessions.keys()].at(-1);
    fake.appendSessionEvent(sid,{type:'assistant/message',data:{turn:1,message:{content:[{type:'text',text:'答复 '+ch+' @everyone'}]}}});
    fake.appendSessionEvent(sid,{type:'turn/end',data:{turn:1,reason:{kind:'completed'}}});
    await eventually(()=>sent.some(m=>m.path==='/channels/'+ch+'/messages'&&m.body.content.includes('答复 '+ch)));
    message(id,ch,txt,opts);await settle();assert.equal(fake.prompts.length,expected);
  }
  assert.equal(new Set([...fake.sessions.keys()]).size,3);
  assert.equal(sent.filter(x=>x.body?.content?.includes('@everyone')).length,3);
  for(const m of sent.filter(x=>x.body?.content?.includes('@everyone')))assert.deepEqual(m.body.allowed_mentions,{parse:[],replied_user:false});
  message('509','402','<@101> /sessions',guild);await eventually(()=>sent.filter(m=>m.path==='/channels/402/messages').length>=2);
  assert.equal(fake.prompts.length,3);assert.equal(core.inFlightCount(),0);
});

test('组件回执单独可见，只有授权用户可把原按钮送给 core；长答保持完整',async()=>{
  const sent=[],events=[];let emit;
  const adapter=createDiscordAdapter(config,()=>['201'],{
    gateway:async(signal,fn)=>{emit=fn;fn('READY',{});await new Promise(r=>signal.addEventListener('abort',r,{once:true}));},
    rest:async(method,path,body,auth)=>{sent.push({method,path,body,auth});return {id:'791'};}
  });
  const host={withLease:fn=>fn(),ingest:async e=>{events.push(e);await adapter.ackCallback(e.callback.id,'已确认');return {status:'answered'};},reportError:assert.fail,reportPoll(){},reportHealth(){}};
  await adapter.start(host);
  try {
    const chat={chatId:'guild-401'};
    const text='文'.repeat(1999)+'😀'+'z'.repeat(159);
    const parts=splitText(text);assert.equal(parts.join(''),text);assert.ok(parts.every(x=>x.length<=2000&&x.isWellFormed()));
    await adapter.send(chat,text,{buttons:[[{label:'选择',data:'decision'}]]});
    assert.equal(sent.at(-1).body.components[0].components[0].custom_id,'dsh:decision');
    const click={id:'789',application_id:'101',type:3,channel_id:'401',guild_id:'301',member:{user:{id:'201'}},token:'synthetic',data:{component_type:2,custom_id:'dsh:decision'}};
    emit('INTERACTION_CREATE',{...click,member:{user:{id:'202'}}});await settle();assert.equal(events.length,0);
    emit('INTERACTION_CREATE',click);await eventually(()=>sent.some(x=>x.body.content==='已确认'));
    assert.equal(events.length,1);assert.equal(events[0].chatId,'guild-401');assert.equal(events[0].callback.data,'decision');
    assert.deepEqual(sent.at(-2).body,{type:5,data:{flags:64}});assert.equal(sent.at(-2).auth,false);
    assert.ok(!JSON.stringify(events[0]).includes('synthetic'));
  } finally {await adapter.stop();}
});

test('设备专用模式不把原生私聊交给助手',async()=>{
  const sent=[],events=[];let emit;
  const adapter=createDiscordAdapter(config,()=>['201'],{
    gateway:async(signal,fn)=>{emit=fn;fn('READY',{});await new Promise(r=>signal.addEventListener('abort',r,{once:true}));},
    rest:async(...data)=>{sent.push(data);return {id:'791'};}
  });
  const host={deviceRequired:true,withLease:fn=>fn(),ingest:async e=>{events.push(e);return {status:'accepted'};},reportError:assert.fail,reportPoll(){},reportHealth(){}};
  await adapter.start(host);
  try {
    emit('MESSAGE_CREATE',{id:'501',channel_id:'203',type:0,author:{id:'201'},content:'你好'});
    await settle();assert.deepEqual(events,[]);assert.deepEqual(sent,[]);
  } finally {await adapter.stop();}
});

test('不开通、不在 daemon 中时不启动；429 和未确认送达分开处理',async()=>{
  const ctx={get:s=>{if(s==='assistantStartup')return {mode:'doctor'};throw Error('unexpected service');}};
  mount(ctx,env);mount({get:()=>undefined},{});
  assert.throws(()=>configuration({...env,DSH_DISCORD_APPLICATION_ID:''}),/APPLICATION_ID/);
  const rate=createRest('x',async()=>Response.json({retry_after:1.5},{status:429}));
  await assert.rejects(rate('POST','/channels/1/messages',{}),e=>e.retryAfterMs===1500&&e.published==='no');
  const uncertain=createRest('x',async()=>{throw Error('network');});
  await assert.rejects(uncertain('POST','/channels/1/messages',{}),e=>e.published==='unknown');
});
