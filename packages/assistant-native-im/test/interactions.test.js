import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { installImInteractions, parseAnswers } from '../src/interactions.js';

const origin = {key:'telegram:5|1:8',chat:{source:'source-a',bot:'telegram:5',key:'telegram:5|1#9',ref:{id:'9',type:'thread'},parent:'telegram:5|1'},
  sender:{id:'7'},addressed:true};
const agent = {session:{id:'session-1'}};
function fixture(home,late) {
  const listeners = new Map(), prompts = [], replies = [];
  let admitted = true, dispose, seq = 1;
  const ctx = {
    assistantStartup:{config:{dshHome:home}}, logger:{warn(){ }},
    im:{async send(chat,text,options){prompts.push({chat,text,options}); return {status:'confirmed',message:{seq:++seq}};},
      sessions:{async agent(id){assert.equal(id,agent.session.id); return agent;}}},
    on(name,fn){listeners.set(name,fn);},effect(start){dispose=start();},
    get(name){return name==='userQuestions' && late ? {answer:late} : undefined;}
  };
  const hasUnsettled = installImInteractions(ctx, id => id === agent.session.id ? origin : undefined,
    (id,message) => admitted && id === agent.session.id && message.key === origin.key);
  const command = (name,rawInput,message=origin) => listeners.get('im/message')({
    message:{seq:++seq,...message,command:{name,rawInput}},source:{id:message.chat.source,writable:true},
    async reply(value){replies.push(value);}
  }, () => {throw new Error('interaction command reached dispatcher');});
  return {ask:(name,req,next)=>listeners.get(name)(req,next),ctx,dispose,prompts,replies,command,listeners,hasUnsettled,
    button:event=>listeners.get('im/button')(event),revoke(){admitted=false;}};
}
const idIn = (text) => /\/answer ([a-f0-9]{12})/u.exec(text)?.[1];
const questions = [{id:'q',question:'选定输出格式',options:[{label:'文本'},{label:'表格'}]}];

test('native approvals return the upstream one-shot outcome to the exact admitted turn', async () => {
  const f = fixture();
  const pending = f.ask('approval/request',{agent,toolName:'write_file',reason:'保存本轮输出'},()=> 'unavailable');
  await setImmediate();
  const code = idIn(f.prompts[0].text);
  assert.equal(f.prompts[0].chat,origin.chat.key);
  assert.equal(f.prompts[0].options.session,agent.session.id);
  assert.match(f.prompts[0].text,/^DSH 审批：write_file/u);
  assert.match(f.prompts[0].text,/批准本次请求涉及的全部调用/u);
  assert.match(f.prompts[0].text,/保存本轮输出/u);
  assert.match(f.prompts[0].text,/\/answer [a-f0-9]{12} 1 批准全部；\/skip [a-f0-9]{12} 拒绝/u);
  await f.command('answer',code + ' 1',{...origin,chat:{...origin.chat,key:'telegram:5|1#10',ref:{id:'10',type:'thread'}}});
  assert.match(f.replies.at(-1),/没有匹配/u);
  await f.command('answer',code + ' 同意');
  assert.match(f.replies.at(-1),/原选项/u);
  await f.command('answer',code + ' 1');
  assert.equal(await pending,'allowed-once');
  await f.command('answer',code + ' 1');
  assert.match(f.replies.at(-1),/没有匹配/u);
});

test('skip maps to rejection or original approval option; web and withdrawn turns are not claimed', async () => {
  const f = fixture();
  assert.equal(f.ask('approval/request',{agent:{session:{id:'web-1'}}},()=> 'web'), 'web');
  const approval = f.ask('approval/request',{agent,toolName:'create_file'},()=> 'unavailable');
  const qa = [{id:'approval',question:'允许本次操作？',detail:'一次性审阅',
    options:[{label:'允许一次'},{label:'拒绝本次'}],intent:{kind:'approval',reject:'拒绝本次'}}];
  const ask = f.ask('user-questions/request',{agent,questions:qa},()=> {throw new Error('not routed to IM');});
  await setImmediate();
  await f.command('skip','');
  assert.match(f.replies.at(-1),/多个待答/u);
  await f.command('skip','all');
  assert.equal(await approval,'rejected');
  assert.deepEqual(await ask,{answers:[{id:'approval',selected:['拒绝本次']}]});
  const ab = new AbortController();
  const withdrawn = f.ask('approval/request',{agent,toolName:'read_file',signal:ab.signal},()=> 'unavailable');
  await setImmediate();
  const id = idIn(f.prompts.at(-1).text);
  ab.abort();
  assert.equal(await withdrawn,'cancelled');
  await f.command('answer',id + ' 1');
  assert.match(f.replies.at(-1),/没有匹配/u);
});

test('timed question survives in the original scope and only DSH can accept its late answer', async t => {
  const home = mkdtempSync(join(tmpdir(),'native-question-test-'));
  t.after(() => rmSync(home,{recursive:true,force:true}));
  const f = fixture(home), c = new AbortController();
  const awaiting = f.ask('user-questions/request',{agent,questions,wait:{callId:'call-44',timed:true},signal:c.signal},()=> {throw new Error('fallback');});
  await setImmediate();
  const code = idIn(f.prompts[0].text);
  const completed = assert.rejects(awaiting,/native timer elapsed/u);
  c.abort(new Error('native timer elapsed'));
  await completed;
  let received;
  const reloaded = fixture(home,(agent,id,answer) => {received={agent,id,answer}; return true;});
  await reloaded.command('answer',code + ' 2',{...origin,chat:{...origin.chat,key:'telegram:5|2'}});
  assert.equal(received,undefined);
  await reloaded.command('answer',code + ' 2');
  assert.deepEqual(received,{agent,id:'call-44',answer:{answers:[{id:'q',selected:['表格']}]}});
  received = undefined;
  await reloaded.command('answer',code + ' 2');
  assert.equal(received,undefined);
});

test('batches preserve the exact question IDs and structured choices', () => {
  const qs = [{...questions[0],multiSelect:true},{id:'brief',question:'需求',options:[]}];
  assert.deepEqual(parseAnswers(qs,'[[1,2],"格式简短"]'),{answers:[
    {id:'q',selected:['文本','表格']},{id:'brief',selected:[],custom:'格式简短'}]});
});

test('redelivered /skip and /skip all cannot resolve a later approval',async()=>{
  const f=fixture();
  const first=f.ask('approval/request',{agent},()=> 'fallback');
  await setImmediate();
  const command={...origin,key:'telegram:5|1:10',seq:3};
  await f.command('skip','all',command);
  assert.equal(await first,'rejected');
  const second=f.ask('approval/request',{agent},()=> 'fallback');
  await setImmediate();
  for(const ref of ['', 'all']) {
    await f.command('skip',ref,command);
    assert.match(f.replies.at(-1),/请使用 \/skip/u);
  }
  await f.command('answer',idIn(f.prompts.at(-1).text)+' 1');
  assert.equal(await second,'allowed-once');
});

test('worker disposal before dispatch and while awaiting ACK cannot publish or resurrect routes',async t=>{
  const home=mkdtempSync(join(tmpdir(),'native-withdraw-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const f=fixture(home);
  const first=f.ask('approval/request',{agent},()=> 'fallback');
  f.dispose();
  assert.equal(await first,'cancelled');
  assert.equal(f.prompts.length,0);
  const g=fixture(home);
  let ack;
  g.ctx.im.send=()=>new Promise(resolve=>{ack=resolve;});
  const second=g.ask('user-questions/request',{agent,questions,wait:{callId:'call-2',timed:true}},()=> 'fallback');
  await setImmediate();
  g.dispose();
  await assert.rejects(second,/withdrawn/u);
  ack({status:'confirmed',message:{seq:5}});
  await setImmediate();
  assert.equal(existsSync(join(home,'run','native-im-question-routes.json')),false);
});

test('late answers recheck the native projection and route after agent lookup',async t=>{
  const home=mkdtempSync(join(tmpdir(),'native-continued-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const c=new AbortController(), f=fixture(home);
  const request=f.ask('user-questions/request',{agent,questions,wait:{callId:'call-1',timed:true},signal:c.signal},()=> 'fallback');
  await setImmediate();
  const raw=idIn(f.prompts[0].text)+' 1';
  c.abort(new Error('elapsed'));
  await assert.rejects(request,/elapsed/u);
  let received=0;
  const g=fixture(home,()=>{received++;return true;});
  const get=g.ctx.get;
  const active=[];
  g.ctx.get=name=>name==='sessions'?{get:()=>agent.session}:name==='sessionProjections'?
    {getProjections:()=>({values:{userQuestions:{active}}})}:get(name);
  await g.command('answer',raw);
  assert.equal(received,0);
  active.push({callId:'call-1',state:'continued'});
  await Promise.all([g.command('answer',raw),g.command('answer',raw)]);
  assert.equal(received,1);
  // 已结算后再次回答给出失效反馈，不再调用宿主。
  await g.command('answer',raw);
  assert.match(g.replies.at(-1),/没有匹配|未接受/u);
});

test('unloaded userQuestions projection keeps the route for host arbitration; confirmed empty expires it',async t=>{
  const home=mkdtempSync(join(tmpdir(),'native-projection-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const c=new AbortController(), f=fixture(home);
  const request=f.ask('user-questions/request',{agent,questions,wait:{callId:'call-9',timed:true},signal:c.signal},()=> 'fallback');
  await setImmediate();
  const raw=idIn(f.prompts[0].text)+' 1';
  c.abort(new Error('elapsed'));
  await assert.rejects(request,/elapsed/u);
  let received=0;
  const g=fixture(home,()=>{received++;return true;});
  const get=g.ctx.get;
  g.ctx.get=name=>name==='sessions'?{get:()=>agent.session}:name==='sessionProjections'?
    {getProjections:()=>({values:{}})}:get(name);
  assert.equal(g.hasUnsettled(agent.session.id),true);
  await g.command('answer',raw);
  assert.equal(received,1);
  const home2=mkdtempSync(join(tmpdir(),'native-projection-empty-'));
  t.after(()=>rmSync(home2,{recursive:true,force:true}));
  const c2=new AbortController(), f2=fixture(home2);
  const request2=f2.ask('user-questions/request',{agent,questions,wait:{callId:'call-10',timed:true},signal:c2.signal},()=> 'fallback');
  await setImmediate();
  const raw2=idIn(f2.prompts[0].text)+' 1';
  c2.abort(new Error('elapsed'));
  await assert.rejects(request2,/elapsed/u);
  const h=fixture(home2,()=>{received++;return true;});
  const getH=h.ctx.get;
  h.ctx.get=name=>name==='sessions'?{get:()=>agent.session}:name==='sessionProjections'?
    {getProjections:()=>({values:{userQuestions:{active:[]}}})}:getH(name);
  assert.equal(h.hasUnsettled(agent.session.id),false);
  await h.command('answer',raw2);
  assert.equal(received,1);
  assert.match(h.replies.at(-1),/没有匹配/u);
});

test('continued questions accept original-entrance buttons exactly once and refuse unverifiable or expired cards',async t=>{
  const home=mkdtempSync(join(tmpdir(),'native-button-continued-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const cardKey='telegram:5|1:19';
  const c=new AbortController(), f=fixture(home);
  f.ctx.imConnector={list:()=>[{enabled:true,satoriId:origin.chat.bot,platform:'telegram'}]};
  f.ctx.im.send=async(chat,text,options)=>{f.prompts.push({chat,text,options});return {status:'confirmed',message:{key:cardKey,seq:5}};};
  const request=f.ask('user-questions/request',{agent,questions,wait:{callId:'call-77',timed:true},signal:c.signal},()=> 'fallback');
  await setImmediate();
  const code=idIn(f.prompts[0].text);
  c.abort(new Error('elapsed'));
  await assert.rejects(request,/elapsed/u);
  let received=0, asked;
  const g=fixture(home,(a,id,answer)=>{received++;asked={a,id,answer};return true;});
  const get=g.ctx.get;
  const active=[{callId:'call-77',state:'continued'}];
  g.ctx.get=name=>name==='sessions'?{get:()=>agent.session}:name==='sessionProjections'?
    {getProjections:()=>({values:{userQuestions:{active}}})}:get(name);
  // 缺少卡片键或会话无法核对时拒绝按钮并提示原入口命令。
  await g.button({id:'assistant-answer:'+code+':1',session:agent.session.id,message:{key:'other'},chat:origin.chat,user:origin.sender,
    async reply(text){g.replies.push(text);}});
  assert.equal(received,0);
  assert.match(g.replies.at(-1),/\/answer/);
  // 匹配卡片后只接受一次。
  const event={id:'assistant-answer:'+code+':1',session:agent.session.id,message:{key:cardKey},chat:origin.chat,user:origin.sender,
    async reply(text){g.replies.push(text);}};
  await Promise.all([g.button(event),g.button(event)]);
  assert.equal(received,1);
  assert.deepEqual(asked.answer,{answers:[{id:'q',selected:['文本']}]});
  // 已结算后的按钮明确反馈失效。
  await g.button(event);
  assert.match(g.replies.at(-1),/失效|已结算/u);
  // 投影确认已失效时，按钮不调用宿主并清理路由。
  const h=fixture(home,()=>{received++;return true;});
  const getH=h.ctx.get;
  h.ctx.get=name=>name==='sessions'?{get:()=>agent.session}:name==='sessionProjections'?
    {getProjections:()=>({values:{userQuestions:{active:[]}}})}:getH(name);
  await h.button({id:'assistant-answer:'+code+':1',session:agent.session.id,message:{key:cardKey},chat:origin.chat,user:origin.sender,
    async reply(text){h.replies.push(text);}});
  assert.equal(received,1);
  assert.match(h.replies.at(-1),/失效|已结算/u);
});

test('answer keeps line breaks and indentation in text and JSON values',async()=>{
  const f=fixture();
  const ask=f.ask('user-questions/request',{agent,questions:[{id:'q',question:'格式？'}]},()=> 'fallback');
  await setImmediate();
  const custom='first line\n  second  line';
  await f.command('answer',idIn(f.prompts[0].text)+' '+custom);
  assert.deepEqual(await ask,{answers:[{id:'q',selected:[],custom}]});
  const pair=f.ask('user-questions/request',{agent,questions:[...questions,{id:'q2',question:'示例？'}]},()=> 'fallback');
  await setImmediate();
  await f.command('answer',idIn(f.prompts[1].text)+' [1,"keep   spaces"]');
  assert.equal((await pair).answers[1].custom,'keep   spaces');
});

test('a native Telegram action is attributed to the exact stored prompt and settles once', async () => {
  const listeners=new Map(),prompts=[];
  const cardKey='telegram:5|1:19';
  const ctx={
    imConnector:{list:()=>[{enabled:true,satoriId:origin.chat.bot,platform:'telegram'}]},
    im:{async send(_chat,content){prompts.push(content);return {status:'confirmed',message:{key:cardKey}};}},
    on(name,fn){listeners.set(name,fn);},effect(){},logger:{warn(){}}
  };
  installImInteractions(ctx,()=>origin,()=>true);
  const waiting=listeners.get('approval/request')({agent,toolName:'write_file'},()=> 'unavailable');
  await setImmediate();
  const elements=prompts[0].children.find(x=>x.type==='button-group').children;
  assert.deepEqual(elements.map(x=>x.attrs.type),['action','action']);
  const event={id:elements[0].attrs.id,session:agent.session.id,message:{key:cardKey,thread:origin.thread},chat:origin.chat,user:origin.sender};
  listeners.get('im/button')({...event,message:{...event.message,key:'different'}});
  listeners.get('im/button')(event);
  listeners.get('im/button')(event);
  assert.equal(await waiting,'allowed-once');
});

test('single unrestricted questions keep numeric text verbatim; approval still requires an original option',async()=>{
  const f=fixture();
  const pending=f.ask('user-questions/request',{agent,questions:[{id:'room',question:'房间编号？',options:[]}]},()=>{throw new Error('fallback');});
  await setImmediate();
  await f.command('answer',idIn(f.prompts[0].text)+' 0032');
  assert.deepEqual(await pending,{answers:[{id:'room',selected:[],custom:'0032'}]});
  assert.deepEqual(parseAnswers([{id:'room',question:'房间编号？'}],'1,2'),{answers:[{id:'room',selected:[],custom:'1,2'}]});
  assert.equal(parseAnswers([{id:'ask',question:'批准？',options:[{label:'允许一次'}],intent:{kind:'approval'}}],'0032'),undefined);
});

test('workspace/session-deleted cleans persisted continued question routes (single, batch, idempotent)', async t => {
  const { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dshHome = mkdtempSync(join(tmpdir(), 'dsh-interactions-del-'));
  t.after(() => rmSync(dshHome, { recursive: true, force: true }));
  mkdirSync(join(dshHome, 'run'), { recursive: true });
  const file = join(dshHome, 'run', 'native-im-question-routes.json');
  const future = Date.now() + 3_600_000;
  writeFileSync(file, JSON.stringify([
    { id: 'q-1', callId: 'c1', sessionId: 'sess-1', origin, questions: [{ id: 'a', question: '' }], expires: future },
    { id: 'q-2', callId: 'c2', sessionId: 'sess-2', origin, questions: [{ id: 'b', question: '' }], expires: future },
    { id: 'q-3', callId: 'c3', sessionId: 'sess-3', origin, questions: [{ id: 'c', question: '' }], expires: future }
  ]));
  const listeners = new Map();
  let dispose;
  const ctx = {
    assistantStartup: { config: { dshHome } },
    on(name, fn, opts) { listeners.set(name, { fn, opts }); return () => listeners.delete(name); },
    effect(start) { dispose = start(); },
    logger: { warn() {} }
  };
  const hasUnsettled = installImInteractions(ctx, () => origin, () => true);
  const deleted = listeners.get('workspace/session-deleted');
  assert.ok(deleted);
  assert.equal(deleted.opts?.global, true);
  assert.equal(hasUnsettled('sess-1'), true);

  // single delete
  deleted.fn({ sessionIds: ['sess-1'] });
  assert.equal(hasUnsettled('sess-1'), false);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).map(r => r.sessionId), ['sess-2', 'sess-3']);

  // batch delete + idempotent replay
  deleted.fn({ sessionIds: ['sess-2', 'missing'] });
  assert.equal(hasUnsettled('sess-2'), false);
  assert.equal(hasUnsettled('sess-3'), true);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).map(r => r.sessionId), ['sess-3']);
  deleted.fn({ sessionIds: ['sess-1', 'sess-2'] });
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).map(r => r.sessionId), ['sess-3']);

  dispose();
  assert.equal(listeners.has('workspace/session-deleted'), false);
});
