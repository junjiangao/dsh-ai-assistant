import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Context,Satori,PartialSendError,PlatformError,h} from '@deepseek-ai/cordis-plugin-im-core';
import {registerNativePlatform,z} from '../src/transport.js';

/** @param {any} [send] */
async function fixture(send = async () => ({id:'receipt-a'}), buttons = false, platform='sample') {
  const ctx=new Context();
  await ctx.plugin(Satori);
  let connector, transport;
  registerNativePlatform({effect:fn=>fn(),imConnector:{registerPlatform(value){connector=value;return ()=>{};}}},{
    platform,buttons,options:z.object({}),build(config){
      transport=config;
      return {async start(){},async stop(){},send,readResource:async id=>id==='voice/1' ? {body:new Uint8Array([3]),mime:'audio/wav'} : undefined};
    }
  });
  const bot=new connector.adapter(ctx,connector.adapterConfig({appId:'bot1'},{},'fixture-secret'));
  await bot.start();
  return {ctx,bot,transport,connector};
}

test('企微受理标记通过原生适配器，保留未知状态并过滤异常正文',async()=>{
  const {bot}=await fixture(async()=>{
    throw Object.assign(Error('private detail'),{published:'unknown',acceptedWithoutId:true});
  },false,'wecom');
  try {
    await assert.rejects(bot.send({chat:{id:'a',type:'direct'}},'hello'),
      {published:'unknown',message:'assistant:accepted-without-id'});
  } finally { await bot.dispose(); }
});

test('platform ingress waits for the native Satori acceptance and preserves topic, attachment and addressing', async () => {
  const {ctx,bot,transport,connector}=await fixture();
  try {
    let entered=false,done=false,release;
    const held=new Promise(resolve=>{release=resolve;});
    ctx.on('satori/receive',async session=>{
      entered=true;
      assert.equal(session.bot.id,'sample:bot1');
      assert.equal(session.message.id,'platform-message');
      assert.deepEqual(session.message.chat,{id:'room#thread1',type:'thread',parent:{id:'room',type:'group'},rootMessageId:'thread1'});
      assert.equal(session.message.mentions.self,true);
      assert.match(JSON.stringify(session.message.content),/satori:sample\/bot1\/assistant-assets\/[a-f0-9-]{36}/u);
      assert.ok(!JSON.stringify(session.message.content).includes('voice/1'));
      await held;
    });
    assert.equal(connector.satoriId('bot1'),'sample:bot1');
    const p=transport.emit({id:'platform-message',chat:{id:'room#thread1',type:'thread',parent:{id:'room',type:'group'},rootMessageId:'thread1'},sender:{id:'somebody'},
      text:'Hello',mentionsSelf:true,attachments:[{id:'voice/1',kind:'audio'}]}).then(()=>{done=true;});
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(entered,true);
    assert.equal(done,false);
    release(); await p;
    assert.equal(done,true);
  } finally {await bot.dispose();}
});

test('native publication keeps physical platform receipts and reports a partial publication without another call',async()=>{
  let fail=false,calls=0;
  const {bot}=await fixture(async (target,payload)=>{
    calls++;
    assert.equal(target.chat.rootMessageId,'thread1');
    assert.equal(payload.text,'hello');
    if(fail) throw Object.assign(Error('fixture failure'),{published:'unknown',parts:[{id:'confirmed-only'}]});
    return [{id:'first'},{id:'next'}];
  });
  try {
    const target={chat:{id:'a#thread1',type:'thread',parent:{id:'a',type:'group'},rootMessageId:'thread1'}};
    const content=h('message',h('p','hello'));
    const result=await bot.send(target,content);
    assert.deepEqual(result.handle.parts.map(x=>x.id),['first','next']);
    fail=true;
    await assert.rejects(bot.send(target,content), error=>error instanceof PartialSendError && error.handle.parts[0]?.id==='confirmed-only');
    assert.equal(calls,2);
  } finally {await bot.dispose();}
});

test('native IM command parser receives a leading text node, not a paragraph; quotes use the Satori content tree', async()=>{
  const {ctx,bot,transport}=await fixture();
  try {
    const seen=[];
    ctx.on('satori/receive',session=>{seen.push(session.message);});
    const event={id:'message',chat:{id:'room',type:'direct'},sender:{id:'user'}};
    await transport.emit({...event,text:'/task list',quote:{id:'previous',text:'旧消息'}});
    await transport.emit({...event,id:'voice',attachments:[{id:'voice/1',kind:'audio'}]});
    assert.equal(seen[0].content.children[0].type,'text');
    assert.equal(seen[0].content.children[0].attrs.content,'/task list');
    assert.equal(seen[0].quote.content.children[0].attrs.content,'旧消息');
    assert.equal(seen[1].content.children[0].type,'audio');
  } finally {await bot.dispose();}
});


test('opt-in Satori action round-trips as a native button, never as a text command',async()=>{
  const sent=[];
  const {ctx,bot,transport}=await fixture(async (_,payload)=>{sent.push(payload);return {id:'question-7'};},true);
  try {
    const chat={id:'chat1',type:'direct'};
    await bot.send({chat}, h('message',h('p','选择一项'),h('button-group',
      h('button',{type:'action',id:'opaque1',data:'option-2'},'选择二'),
      h('button',{type:'action',id:'opaque2'},'跳过'))));
    assert.equal(sent.length,1);
    assert.equal(sent[0].text,'选择一项');
    assert.deepEqual(sent[0].buttons,[{id:'opaque1',label:'选择二',data:'option-2'},{id:'opaque2',label:'跳过'}]);
    const seen=[];
    ctx.on('interaction/button',session=>{seen.push(session);});
    await transport.emit({eventId:'callback:7',button:{id:'opaque1',data:'option-2',chat,user:{id:'42'},
      message:{id:'question-7',chat},time:Date.now()}});
    assert.equal(seen.length,1);
    assert.equal(seen[0].message,undefined);
    assert.equal(seen[0].button.bot,bot);
    assert.equal(seen[0].button.id,'opaque1');
    assert.equal(seen[0].button.message.id,'question-7');
    assert.equal(seen[0].button.user.id,'42');
  } finally {await bot.dispose();}
});

test('stopping one custom Connector drains its accepted work and fences new transport calls', async () => {
  const started=Promise.withResolvers(), finish=Promise.withResolvers();
  const {bot,transport}=await fixture(async () => {
    started.resolve(); await finish.promise; return {id:'last-accepted'};
  });
  const target={chat:{id:'a',type:'direct'}};
  const running=bot.send(target,'wait for receipt');
  try {
    await started.promise;
    let stopped=false;
    const stop=bot.stop().then(()=>{stopped=true;});
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(stopped,false);
    await assert.rejects(transport.emit({id:'next',chat:target.chat,sender:{id:'owner'},text:'next'}),/stopping/u);
    await assert.rejects(bot.send(target,'another'),/stopping/u);
    finish.resolve();
    const result=await running;
    assert.equal(result.handle.parts[0].id,'last-accepted');
    await stop;
    assert.equal(stopped,true);
  } finally { finish.resolve();await bot.dispose(); }
});

test('NativeTransport maps pre-write retryable no-send to retryable published=no and preserves unknown/partial safety', async () => {
  let mode = 'retryable-no';
  const {bot} = await fixture(async () => {
    if (mode === 'retryable-no') {
      throw Object.assign(new Error('CONNECT reset'), { published: 'no', kind: 'retryable' });
    }
    if (mode === 'partial-retryable') {
      throw Object.assign(new Error('second chunk reset'), {
        published: 'no',
        kind: 'retryable',
        parts: [{ id: 'part-1' }]
      });
    }
    throw Object.assign(new Error('post-write timeout'), { published: 'unknown' });
  });
  const target = { chat: { id: 'a', type: 'direct' } };
  try {
    mode = 'retryable-no';
    await assert.rejects(
      bot.send(target, 'first'),
      error => PlatformError.is(error) && error.kind === 'retryable' && error.published === 'no'
    );

    mode = 'partial-retryable';
    await assert.rejects(
      bot.send(target, 'second'),
      error => error instanceof PartialSendError
        && error.handle.parts[0]?.id === 'part-1'
        && PlatformError.is(error.cause)
        && error.cause.published === 'unknown'
    );

    mode = 'unknown';
    await assert.rejects(
      bot.send(target, 'third'),
      error => PlatformError.is(error) && error.kind === 'fatal' && error.published === 'unknown'
    );
  } finally {
    await bot.dispose();
  }
});
