import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildTelegram } from '../src/platform.js';
import { createPreviews } from '../src/preview.js';
import { createButtons } from '../src/buttons.js';
import { topicCommand } from '../src/topics.js';
import { createTelegramBudget } from '../src/budget.js';
import { menuCommands } from '../src/command-menus.js';

const config = {appId:'101',secret:'101:fixture',status(){},emit:async()=>{}};
function trigger(id='42',thread='9') {
  const bot='telegram:101',baseType=id[0]==='-'?'group':'direct';
  const ref=thread ? {id:id+'#'+thread,type:'thread',parent:{id,type:baseType},rootMessageId:thread} : {id,type:baseType};
  return {key:bot+'|'+id+':17',chat:{bot,ref,key:bot+'|'+ref.id,...(thread ? {parent:bot+'|'+id} : {})},sender:{id:'42'},
    referrer:{chat:id,message:id+':17'}};
}
function fixture(overrides={},options={},display={}) {
  const calls=[];
  const api={
    async sendChatAction(input){calls.push(['typing',input]);},
    async setMessageReaction(input){calls.push(['reaction',input]);},
    async sendMessageDraft(input){calls.push(['draft',input]);return true;},
    async sendMessage(input){calls.push(['send',input]);return {message_id:51};},
    async editMessageText(input){calls.push(['edit',input]);return {message_id:input.messageId};},
    async deleteMessage(input){calls.push(['delete',input]);return true;},
    ...overrides
  };
  const previews=createPreviews((_,defaults)=>({...defaults,...display}));
  const detach=previews.attach(config.appId,api,{reaction:false,...options});
  const transport=buildTelegram({...config,previews,options},{transport:api});
  const preview=(message,segments,canPublish=()=>true)=>previews.preview({sessionId:'s1',turn:2,trigger:message,
    change:'delta',canPublish,activity:{segments,startedAt:Date.now()-2000}});
  const finish=message=>previews.finish(message,2,'s1');
  const cancel=message=>previews.cancel(message,2,'s1');
  const send=(message,referrer,text)=>transport.send({chat:message.chat.ref,referrer},
    {text,quote:message.referrer.message});
  return {api,previews,detach,calls,transport,preview,finish,cancel,send};
}

test('入站立即显示 typing 和默认回执，执行沿用同一回执，显式关闭时不贴表情',async()=>{
  for (const reaction of [undefined,false]) {
    const {previews,calls,preview,cancel,detach}=fixture({},{reaction});
    const message=trigger();
    await previews.preview({sessionId:'s1',turn:2,trigger:message,change:'inbox',activity:{segments:[]},canPublish:()=>true});
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(calls.map(([name])=>name).sort(),reaction===false ? ['typing'] : ['reaction','typing']);
    await preview(message,[{kind:'text',text:'正文'}]);
    await cancel(message);
    await detach();
    assert.deepEqual(calls.filter(([name])=>name==='reaction').map(([,v])=>v.emoji),reaction===false ? [] : ['👀',null]);
  }
});

test('private auto streams ephemeral drafts on the original thread and sends one physical final',async t=>{
  t.mock.timers.enable({apis:['Date'],now:2000});
  const {preview,finish,calls,send}=fixture({},{reaction:true});
  const message=trigger('42','1');
  await preview(message,[{kind:'reasoning',text:'private deliberation'}]);
  t.mock.timers.tick(1600);
  await preview(message,[{kind:'tool',name:'run',args:'private input',result:'private result',status:'running'}]);
  t.mock.timers.tick(1200);
  await preview(message,[{kind:'text',text:'半句'}]);
  const ref=await finish(message);
  assert.equal(ref,undefined);
  assert.deepEqual(await send(message,ref,'已完成'),[{id:'42:51'}]);
  assert.deepEqual(calls.filter(([name])=>name==='reaction').map(([,input])=>input),[
    {chatId:42,messageId:17,emoji:'👀'},{chatId:42,messageId:17,emoji:null}
  ]);
  const other=calls.filter(([name])=>name!=='reaction');
  assert.deepEqual(other.map(call=>call[0]),['typing','draft','draft','draft','send']);
  assert.equal(other[1][1].draftId,other[3][1].draftId);
  assert.equal(other[3][1].text,'⏳ 半句');
  assert.equal(other[4][1].text,'已完成');
  assert.equal(other[4][1].threadId,1);
  assert.ok(!JSON.stringify(calls).includes('private'));
});

test('cancel and disconnect drain one in-flight reaction, without blocking the body or adding a late mark',async()=>{
  const gate=Promise.withResolvers(), reaction=[];
  const {preview,cancel,detach}=fixture({async setMessageReaction({emoji}) {
    reaction.push(emoji);
    if (emoji) await gate.promise;
  }},{reaction:true});
  const message=trigger();
  await preview(message,[{kind:'text',text:'正在处理'}]);
  await cancel(message);
  assert.deepEqual(reaction,['👀']);
  const done=detach();
  gate.resolve();
  await done;
  assert.deepEqual(reaction,['👀',null]);
  const skipped=fixture({},{reaction:true,streaming:'off'},{typing:'off'});
  skipped.preview(message,[]);
  await skipped.detach();
  assert.deepEqual(skipped.calls,[]);
});

test('an explicit stream override can use drafts with default off; false switches to one edit, malformed ACK never duplicates',async()=>{
  const message=trigger();
  for (const result of [false,undefined]) {
    const {preview,calls,finish,send}=fixture({async sendMessageDraft(input){calls.push(['draft',input]);return result;}},
      {streaming:'off',showThinking:false},{typing:'off',reply:'stream'});
    await preview(message,[{kind:'reasoning',text:'private'}]);
    assert.deepEqual(calls,[]);
    await preview(message,[{kind:'text',text:'开头'}]);
    await send(message,await finish(message),'完成');
    assert.deepEqual(calls.map(([name])=>name),result===false ? ['draft','send','edit'] : ['draft','send']);
    assert.equal(calls[0][1].threadId,9);
    assert.equal(calls.at(-1)[1].text,'完成');
  }
});

test('slow Telegram preview keeps only the latest snapshot and drops pending deltas after final',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:2000});
  const gate=Promise.withResolvers(), texts=[];
  const {preview,finish}=fixture({async sendMessageDraft({text}) {
    texts.push(text);
    if (texts.length===1) await gate.promise;
    return true;
  }});
  const message=trigger();
  const first=preview(message,[{kind:'text',text:'一'}]);
  await new Promise(resolve=>setImmediate(resolve));
  preview(message,[{kind:'text',text:'二'}]);
  preview(message,[{kind:'text',text:'三'}]);
  gate.resolve();
  await first;
  t.mock.timers.tick(1000);
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(texts,['⏳ 一','⏳ 三']);
  preview(message,[{kind:'text',text:'终稿之前'}]);
  await finish(message);
  t.mock.timers.tick(1000);
  assert.deepEqual(texts,['⏳ 一','⏳ 三']);
});

test('General retains typing thread 1, edits one placeholder, and consumes its physical id once',async t=>{
  t.mock.timers.enable({apis:['Date'],now:2000});
  const {preview,finish,calls,send}=fixture();
  const message=trigger('-100','1');
  await preview(message,[{kind:'text',text:'开始'}]);
  t.mock.timers.tick(1200);
  await preview(message,[{kind:'text',text:'继续'}]);
  const ref=await finish(message);
  assert.equal(calls[0][1].threadId,1);
  assert.equal(calls[1][1].replyTo,'17');
  assert.equal(calls[1][1].threadId,undefined);
  await assert.rejects(send(trigger('-100','9'),ref,'不应发布'),error=>error.published==='no');
  const [receipt]=await send(message,ref,'终稿');
  assert.deepEqual(receipt,{id:'-100:51',referrer:{chat:'-100',message:'-100:51',thread:'1'}});
  await assert.rejects(send(message,ref,'不重发'),error=>error.published==='no');
  assert.deepEqual(calls.map(call=>call[0]),['typing','send','edit','edit']);
  assert.equal(calls[3][1].messageId,51);
  assert.equal(calls[3][1].text,'终稿');
});

test('streaming off, status-only, disabled typing, explicit edit and permission changes are respected',async()=>{
  const message=trigger();
  const off=fixture({},{streaming:'off'},{typing:'off'});
  await off.preview(message,[{kind:'text',text:'partial'}]);
  assert.equal(await off.finish(message),undefined);
  assert.equal(off.calls.length,0);
  const edit=fixture({},{streaming:'edit'},{reply:'stream',replies:'final',typing:'off',anchor:'off'});
  await edit.preview(message,[{kind:'text',text:'must not leak'}],()=>false);
  assert.equal(edit.calls.length,0);
  await edit.preview(message,[{kind:'text',text:'must not leak'}]);
  assert.equal(edit.calls[0][0],'send');
  assert.equal(edit.calls[0][1].replyTo,undefined);
  assert.equal(edit.calls[0][1].text,'正在处理… · 2s');
  await edit.cancel(message);
  assert.deepEqual(edit.calls[1],['delete',{chatId:42,messageId:51}]);
});

test('a late group preview settles before cleanup and cannot replace an explicit IM publication',async()=>{
  const gate=Promise.withResolvers();
  const {preview,cancel,calls}=fixture({sendMessage:()=>gate.promise});
  const message=trigger('-100');
  const inFlight=preview(message,[{kind:'text',text:'处理中'}]);
  await new Promise(resolve=>setImmediate(resolve));
  const cleanup=cancel(message);
  gate.resolve({message_id:199});
  await Promise.all([inFlight,cleanup]);
  assert.deepEqual(calls.map(call=>call[0]),['typing','delete']);
  assert.equal(calls[1][1].messageId,199);
});

test('explicit unsupported draft falls back to editing; an uncertain final edit never sends another message',async()=>{
  const {preview,finish,calls,send}=fixture({
    async sendMessageDraft(){throw Object.assign(Error(),{published:'no',telegramCode:400});},
    async editMessageText(){throw Object.assign(Error(),{published:'unknown'});}
  });
  const message=trigger();
  await preview(message,[{kind:'text',text:'稿'}]);
  const ref=await finish(message);
  await assert.rejects(send(message,ref,'定稿'),error=>error.published==='unknown');
  assert.deepEqual(calls.map(call=>call[0]),['typing','send']);
});

test('rich markdown downgrade requires a definite refusal; unknown is terminal even if the description resembles a refusal',async()=>{
  const seen=[];
  let uncertain=false;
  const {send,calls}=fixture({
    async sendRichMessage(input){
      seen.push(input);
      throw Object.assign(Error('bad formatting'),{telegramCode:400,published:uncertain?'unknown':'no'});
    }
  });
  const message=trigger();
  await send(message,undefined,'**结果**');
  assert.equal(seen[0].markdown,'**结果**');
  assert.equal(calls[0][1].text,'结果');
  assert.equal(calls[0][1].entities[0].type,'bold');
  uncertain=true;
  await assert.rejects(send(message,undefined,'**未知**'),error=>error.published==='unknown');
  assert.equal(calls.length,1);
  assert.equal(seen.length,2);
});

test('Telegram action token matches only its bot, message and topic, and is consumed after native intake',async()=>{
  const actions=createButtons('101');
  const prepared=actions.prepare([{id:'answer',label:'选项',data:'opaque-question-id'}],-100,'9');
  const [{callback_data:data}]=prepared.keyboard.inline_keyboard[0];
  assert.ok(Buffer.byteLength(data)<=64 && !data.includes('answer'));
  const message={message_id:53,message_thread_id:9,from:{id:101},chat:{type:'supergroup',id:-100}};
  const query={id:'click1',message,data,from:{id:42}};
  const accepted=[];
  const emit=async event=>accepted.push(event);
  assert.equal(await actions.accept(query,emit),false);
  prepared.confirm(53);
  for (const patch of [{message_thread_id:10},{message_id:55},{from:{id:102}}]) {
    assert.equal(await actions.accept({...query,message:{...message,...patch}},emit),false);
  }
  await assert.rejects(actions.accept(query,async()=>{throw Error('intake not ready');}));
  assert.equal(await actions.accept(query,emit),true);
  assert.equal(accepted[0].button.user.id,'42');
  assert.equal(accepted[0].button.message.id,'-100:53');
  assert.equal(accepted[0].button.data,'opaque-question-id');
  assert.equal(accepted[0].text,undefined);
  assert.equal(await actions.accept(query,emit),false);
  assert.equal(await actions.accept({...query,id:'click2',from:{id:41}},emit),true);
  assert.equal(accepted[1].button.user.id,'41');
});

test('private /topic creates and lists once, keeps unknown pending, and restores only through the scoped DSH hook',async t=>{
  const dshHome=mkdtempSync(join(tmpdir(),'tg-topics-'));
  t.after(()=>rmSync(dshHome,{recursive:true,force:true}));
  const message=trigger();
  const creates=[],resumes=[];
  const api={async getMe(){return {has_topics_enabled:true};},
    async createForumTopic(input){creates.push(input);if (input.name==='待核对') throw Error('unknown');return {message_thread_id:91};}};
  const native={commandTrigger:()=>message,canNotify:()=>true,
    resume(...args){resumes.push(args);return {kind:'success',text:'恢复'};}};
  const ctx={get:id=>id==='assistantRuntime'?{dshHome}:native};
  const topic=topicCommand(ctx,new Map([[message.chat.bot,api]]));
  const run=async rawInput=>{
    message.command={name:'topic',rawInput};
    return (await topic({agent:{id:'s1'}})).text;
  };
  assert.match(await run('status'),/已启用/u);
  assert.match(await run('new 研究'),/91/u);
  assert.match(await run('new 研究'),/91/u);
  message.key+='b';
  assert.match(await run('new 待核对'),/待核对/u);
  assert.match(await run('new 待核对'),/待核对/u);
  assert.equal(creates.length,2);
  assert.match(await run('list'),/91 · 研究/u);
  message.sender.id='43';
  assert.match(await run('list'),/尚无/u);
  message.sender.id='42';
  await run('restore old-session');
  assert.deepEqual(resumes,[['s1','old-session',{fromTopic:true}]]);
  message.chat.ref.type='group';
  assert.match(await run('new 其他'),/群话题/u);
  assert.equal(creates.length,2);
});

test('BotFather menu includes known IM passthrough only, never arbitrary Web or unregistered commands',()=>{
  const names=menuCommands(['topic','task','shell','help']).map(c=>c.name);
  assert.deepEqual(names,['help','status','stop','new','clear','topic','task']);
});

test('trigger and reply anchors apply to each physical Telegram topic without changing sender identity',async()=>{
  const ready=Promise.withResolvers(), input=[],output=[];
  const base={from:{id:42},chat:{id:-12,type:'supergroup',is_forum:true},text:'hello'};
  const transport={
    getMe:async()=>({id:101,is_bot:true,username:'fixturebot'}),
    async getUpdates({offset,signal}) {
      if (!offset) return [
        {...base,message_thread_id:3},
        {...base,message_thread_id:4},
        {...base,message_thread_id:5},
        {...base,message_thread_id:5,text:'/status@fixturebot'},
        {...base,message_thread_id:3,text:'@other hi',entities:[{type:'mention',offset:0,length:6}]}
      ].map((message,i)=>({update_id:i+1,message:{...message,message_id:i+1}}));
      ready.resolve();
      return new Promise(resolve=>signal.addEventListener('abort',()=>resolve([]),{once:true}));
    },
    async sendMessage(body){output.push(body);return {message_id:output.length+7};},
    stop(){}
  };
  const bot=buildTelegram({...config,emit:async event=>input.push(event),
    display:(chat,thread)=>({trigger:{3:'all',4:'off',5:'mention'}[thread],anchor:thread==='3'?'all':'off'})
  },{transport});
  await bot.start();
  try {
    await ready.promise;
    assert.deepEqual(input.map(e=>[e.id,e.sender.id,e.mentionsSelf]),[['-12:1','42',true],['-12:4','42',true]]);
    for (const event of input) await bot.send({chat:event.chat},{text:'a'.repeat(4100),quote:event.id});
    assert.deepEqual(output.map(r=>[r.threadId,r.replyTo]),[[3,'1'],[3,'1'],[5,undefined],[5,undefined]]);
  } finally {await bot.stop();}
});
test('draft and typing share a physical-chat budget without holding back a final message', async () => {
  let now = 100;
  const budget = createTelegramBudget({ now: () => now, sleep: async (ms) => { now += ms; } });
  let sent = 0;
  for (let i = 0; i < 20; i += 1) await budget.run('42', 'preview', async () => { sent++; return true; });
  assert.equal(await budget.run('42', 'typing', async () => { sent++; }), undefined);
  assert.equal(await budget.run('42', 'preview', async () => true), undefined);
  await budget.run('42', 'send', async () => { sent++; });
  await budget.run('43', 'preview', async () => { sent++; });
  assert.equal(sent, 22);
  assert.equal(now, 100);
});

test('Telegram retry-after cools all outgoing actions in the same chat', async () => {
  let now = 100;
  const budget = createTelegramBudget({ now: () => now, sleep: async (ms) => { now += ms; } });
  await assert.rejects(budget.run('42', 'preview', async () => { throw Object.assign(Error('wait'), { retryAfterMs: 5000 }); }));
  assert.equal(await budget.run('42', 'typing', async () => true), undefined);
  await budget.run('42', 'send', async () => true);
  assert.equal(now, 5100);
});

test('cooldown is shared across topics; only a rejected first edit can be retried by the native sender',async()=>{
  const previews=createPreviews((_,defaults)=>({...defaults,typing:'off'}));
  const delays=[],edits=[];
  const api={
    async getMe(){return {id:101,is_bot:true,username:'fixturebot'};},
    async getUpdates({signal}){return new Promise(resolve=>signal.addEventListener('abort',()=>resolve([]),{once:true}));},
    async sendMessage(){return {message_id:31};},
    async editMessageText(input){
      edits.push(input.messageId);
      if (edits.length===1) throw Object.assign(Error('rate-limited'),{published:'no',retryAfterMs:5000});
      return {message_id:input.messageId};
    },
    stop(){}
  };
  const bot=buildTelegram({...config,previews,options:{markdown:false}},{transport:api,sleep:async ms=>delays.push(ms)});
  await bot.start();
  try {
    const event=trigger('-100','9');
    await previews.preview({trigger:event,sessionId:'s1',turn:1,canPublish:()=>true,activity:{startedAt:Date.now()-2000,segments:[{kind:'text',text:'进度'}]}});
    const referrer=await previews.finish(event,1,'s1');
    const target={chat:event.chat.ref,thread:'9',referrer};
    await assert.rejects(bot.send(target,{text:'终稿'}),error=>error.published==='no');
    assert.deepEqual(edits,[31]);
    const other=trigger('-100','8');
    await previews.preview({trigger:other,sessionId:'s2',turn:2,canPublish:()=>true,activity:{startedAt:Date.now()-2000,segments:[{kind:'text',text:'次要进度'}]}});
    assert.equal(await previews.finish(other,2,'s2'),undefined);
    assert.equal((await bot.send(target,{text:'终稿'}))[0].id,'-100:31');
    assert.deepEqual(edits,[31,31]);
    assert.equal(delays.length,1);
    assert.ok(delays[0]>0 && delays[0]<=5000);
    await assert.rejects(bot.send(target,{text:'不重放'}),error=>error.published==='no');
    assert.deepEqual(edits,[31,31]);
  } finally {await bot.stop();}
});

test('Telegram album waits at the original offset for native intake, preserves member identities, and keeps late siblings separate',async()=>{
  const ready=Promise.withResolvers(),seen=[],offsets=[],persisted=new Set();
  const item=(update_id,file_id,caption='',thread=9)=>({update_id,message:{
    media_group_id:'album',chat:{id:42,type:'private'},from:{id:42},message_id:update_id,
    message_thread_id:thread,photo:[{file_id}],caption
  }});
  const one=item(31,'first'), two=item(32,'second','图片说明'), other=item(33,'other','',10), late=item(34,'late');
  const transport={
    async getMe(){return {id:101,is_bot:true,username:'fixturebot'};},
    async getUpdates({offset,signal}){
      offsets.push(offset);
      if (offset===0) return offsets.length===1 ? [one] : [one,two,other];
      if (offset===34) return [late];
      ready.resolve();
      return new Promise(resolve=>signal.addEventListener('abort',()=>resolve([]),{once:true}));
    },
    stop(){}
  };
  const bot=buildTelegram({...config,known:id=>persisted.has(id),async emit(event){
    seen.push(event);
    if (seen.length===1) throw Error('host is not ready');
    for (const id of [event.id,...(event.aliases??[])]) persisted.add(id);
  }},{transport,sleep:async()=>{}});
  await bot.start();
  try {
    await ready.promise;
    assert.deepEqual(offsets,[0,0,0,0,0,34,34,35]);
    assert.deepEqual(seen[0],seen[1]);
    assert.deepEqual(seen[1].aliases,['42:32']);
    assert.deepEqual(seen[1].attachments.map(item=>item.id),['first','second']);
    assert.equal(seen[1].text,'图片说明');
    assert.equal(seen[2].chat.rootMessageId,'10');
    assert.equal(seen[2].attachments.length,1);
    assert.equal(seen[3].id,'42:34');
    assert.match(seen[3].text,/追加附件/u);
  } finally {await bot.stop();}
});

test('an idle polling cursor can follow a new update generation without changing message identities',async t=>{
  t.mock.timers.enable({apis:['Date'],now:5000});
  const ready=Promise.withResolvers(),events=[],offsets=[];
  const update=(id,messageId)=>({update_id:id,message:{chat:{id:42,type:'private'},from:{id:42},message_id:messageId,text:'hi'}});
  const transport={
    async getMe(){return {id:101,is_bot:true};},
    async getUpdates({offset,signal}){
      offsets.push(offset);
      if (offsets.length===1) return [update(99,12)];
      if (offsets.length===2) {t.mock.timers.tick(7*86400000);return [];}
      if (offsets.length===3) return [update(4,13)];
      ready.resolve();
      return new Promise(resolve=>signal.addEventListener('abort',()=>resolve([]),{once:true}));
    },
    stop(){}
  };
  const bot=buildTelegram({...config,emit:async event=>events.push(event.id)},{transport});
  await bot.start();
  try {
    await ready.promise;
    assert.deepEqual(offsets,[0,100,0,5]);
    assert.deepEqual(events,['42:12','42:13']);
  } finally {await bot.stop();}
});

test('群聊长正文截断后不重复编辑，操作和最终答复仍复用同一条消息',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:10000});
  const {preview,finish,send,calls}=fixture({}, {}, {typing:'off'});
  const message=trigger('-100','9');
  const long='文'.repeat(4100);
  await preview(message,[{kind:'text',text:long}]);
  t.mock.timers.tick(1000);
  await preview(message,[{kind:'text',text:long+'后续'}]);
  assert.deepEqual(calls.map(([method])=>method),['send']);
  t.mock.timers.tick(1600);
  await preview(message,[{kind:'text',text:long},{kind:'tool',name:'bash',status:'running'}]);
  assert.match(calls[1][1].text,/● 执行命令/);
  await send(message,await finish(message),'已完成');
  t.mock.timers.tick(20000);
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(calls.map(([method])=>method),['send','edit','edit']);
  assert.equal(calls[2][1].messageId,51);
  assert.equal(calls[2][1].text,'已完成');
});

test('短回合只发终稿，不创建或残留预览',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:10000});
  const {previews,finish,send,calls}=fixture({}, {}, {typing:'off'});
  const message=trigger('-100','9');
  await previews.preview({sessionId:'s1',turn:2,trigger:message,change:'delta',canPublish:()=>true,
    activity:{startedAt:Date.now(),segments:[{kind:'text',text:'答案'}]}});
  t.mock.timers.tick(900);
  await send(message,await finish(message),'答案');
  t.mock.timers.tick(10000);
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(calls.map(([method])=>method),['send']);
  assert.equal(calls[0][1].text,'答案');
});
