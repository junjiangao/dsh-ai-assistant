import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { installImInteractions, parseAnswers } from '../src/interactions.js';

const origin = {key:'telegram:5|1:8',chat:{source:'source-a',bot:'telegram:5',key:'telegram:5|1',ref:{id:'1'}},
  thread:{id:'9'},sender:{id:'7'},addressed:true};
const agent = {session:{id:'session-1'}};
function fixture(home,late) {
  const listeners = new Map(), prompts = [], replies = [];
  let admitted = true;
  const ctx = {
    assistantStartup:{config:{dshHome:home}}, logger:{warn(){ }},
    im:{async send(chat,text,options){prompts.push({chat,text,options}); return {status:'confirmed'};},
      sessions:{async agent(id){assert.equal(id,agent.session.id); return agent;}}},
    on(name,fn){listeners.set(name,fn);},effect(){},
    get(name){ assert.equal(name,'userQuestions'); return late ? {answer:late} : undefined;}
  };
  installImInteractions(ctx, id => id === agent.session.id ? origin : undefined,
    (id,message) => admitted && id === agent.session.id && message.key === origin.key);
  const command = (name,rawInput,message=origin) => listeners.get('im/message')({
    message:{...message,command:{name,rawInput}},source:{id:message.chat.source,writable:true},
    async reply(value){replies.push(value);}
  }, () => {throw new Error('interaction command reached dispatcher');});
  return {ask:(name,req,next)=>listeners.get(name)(req,next),prompts,replies,command,revoke(){admitted=false;}};
}
const idIn = (text) => /\/answer ([a-f0-9]{12})/u.exec(text)?.[1];
const questions = [{id:'q',question:'选定输出格式',options:[{label:'文本'},{label:'表格'}]}];

test('native approvals return the upstream one-shot outcome to the exact admitted turn', async () => {
  const f = fixture();
  const pending = f.ask('approval/request',{agent,toolName:'write_file',reason:'保存本轮输出'},()=> 'unavailable');
  await setImmediate();
  const code = idIn(f.prompts[0].text);
  assert.equal(f.prompts[0].options.session,agent.session.id);
  assert.equal(f.prompts[0].options.thread,'9');
  await f.command('answer',code + ' 1',{...origin,thread:{id:'10'}});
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
