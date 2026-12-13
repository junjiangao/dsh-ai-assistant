import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Context,Satori,PartialSendError,h} from '@deepseek-ai/cordis-plugin-im-core';
import {registerNativePlatform,z} from '../src/transport.js';

/** @param {any} [send] */
async function fixture(send = async () => ({id:'receipt-a'})) {
  const ctx=new Context();
  await ctx.plugin(Satori);
  let connector, transport;
  registerNativePlatform({effect:fn=>fn(),imConnector:{registerPlatform(value){connector=value;return ()=>{};}}},{
    platform:'sample',options:z.object({}),build(config){
      transport=config;
      return {async start(){},async stop(){},send,readResource:async id=>id==='voice/1' ? {body:new Uint8Array([3]),mime:'audio/wav'} : undefined};
    }
  });
  const bot=new connector.adapter(ctx,connector.adapterConfig({appId:'bot1'},{},'fixture-secret'));
  await bot.start();
  return {ctx,bot,transport,connector};
}

test('platform ingress waits for the native Satori acceptance and preserves topic, attachment and addressing', async () => {
  const {ctx,bot,transport,connector}=await fixture();
  try {
    let entered=false,done=false,release;
    const held=new Promise(resolve=>{release=resolve;});
    ctx.on('satori/receive',async session=>{
      entered=true;
      assert.equal(session.bot.id,'sample:bot1');
      assert.equal(session.message.id,'platform-message');
      assert.deepEqual(session.message.thread,{id:'thread1'});
      assert.equal(session.message.mentions.self,true);
      assert.match(JSON.stringify(session.message.content),/satori:sample\/bot1\/assistant-assets\/[a-f0-9-]{36}/u);
      assert.ok(!JSON.stringify(session.message.content).includes('voice/1'));
      await held;
    });
    assert.equal(connector.satoriId('bot1'),'sample:bot1');
    const p=transport.emit({id:'platform-message',chat:{id:'room',type:'group'},sender:{id:'somebody'},
      thread:{id:'thread1'},text:'Hello',mentionsSelf:true,attachments:[{id:'voice/1',kind:'audio'}]}).then(()=>{done=true;});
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
    assert.equal(target.thread,'thread1');
    assert.equal(payload.text,'hello');
    if(fail) throw Object.assign(Error('fixture failure'),{published:'unknown',parts:[{id:'confirmed-only'}]});
    return [{id:'first'},{id:'next'}];
  });
  try {
    const target={chat:{id:'a',type:'group'},thread:'thread1'};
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
