import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { apply } from '../src/native.js';

// Use the same Satori instance the workspace connector adapter extends.
const {Context,Satori,h}=createRequire(import.meta.resolve('@junjiangao/assistant-native-im/package.json'))('@deepseek-ai/cordis-plugin-im-core');

test('real Satori + offline Bot API: native intake, menu, progress, final edit receipt and button interaction',async t=>{
  const calls=[],messages=[],services=new Map(),buttons=[];
  const incoming=Promise.withResolvers(), click=Promise.withResolvers(), acknowledged=Promise.withResolvers();
  const chat={id:-300,type:'supergroup',is_forum:true};
  const response=result=>Response.json({ok:true,result});
  t.mock.method(globalThis,'fetch',async(url,{body,signal})=>{
    const method=String(url).split('/').at(-1);
    const params=JSON.parse(body);
    calls.push({method,params});
    if (method==='getMe') return response({id:101,is_bot:true,username:'testbot'});
    if (method==='getUpdates') {
      if (!params.offset) return response([{update_id:31,message:{chat,from:{id:42},message_thread_id:8,message_id:7,text:'/task@testbot list'}}]);
      if (params.offset===32) {
        incoming.resolve();
        const data=await click.promise;
        return response([{update_id:32,callback_query:{id:'click42',from:{id:42},data,message:{chat,from:{id:101},message_thread_id:8,message_id:64}}}]);
      }
      acknowledged.resolve();
      return new Promise(resolve=>signal.addEventListener('abort',()=>resolve(response([])),{once:true}));
    }
    if (method==='sendMessage') return response({message_id:63});
    if (method==='editMessageText') return response({message_id:params.message_id});
    if (method==='sendRichMessage') return response({message_id:64});
    return response(true);
  });
  const ctx=new Context();
  await ctx.plugin(Satori);
  ctx.on('satori/receive',session=>{if (session.message) messages.push(session.message);});
  ctx.on('interaction/button',session=>{buttons.push(session.button);});
  let connector;
  const fake={effect:fn=>fn(),provide:(key,value)=>services.set(key,value),get:key=>services.get(key),
    inject(){},logger:{warn:assert.fail},imConnector:{list:()=>[{id:'one',satoriId:'telegram:101',enabled:true}],
      registerPlatform(value){connector=value;return ()=>{};}}};
  apply(fake,{passthrough:['task','topic']});
  const cfg=connector.adapterConfig({appId:'101'},connector.options({}),'101:fixture');
  const bot=new connector.adapter(ctx,cfg);
  await bot.start();
  try {
    await incoming.promise;
    assert.equal(messages.length,1);
    const [message]=messages;
    assert.equal(message.content.children[0].attrs.content,'/task list');
    assert.equal(message.chat.type,'thread');
    assert.equal(message.chat.rootMessageId,'8');
    assert.equal(message.mentions.self,true);
    const preview=services.get('assistantTelegram');
    const trigger={key:'telegram:101|'+message.id,chat:{bot:'telegram:101',key:'telegram:101|-300#8',ref:message.chat,parent:'telegram:101|-300'},
      referrer:message.referrer};
    await preview.preview({trigger,sessionId:'s1',turn:4,canPublish:()=>true,activity:{startedAt:Date.now()-2000,segments:[{kind:'text',text:'进度'}]}});
    const referrer=await preview.finish(trigger,4,'s1');
    const target={chat:message.chat};
    const result=await bot.send({...target,referrer},h('message',h('quote',{id:message.id}),h('p','**终稿**')));
    assert.deepEqual(result.handle.parts.map(p=>p.id),['-300:63']);
    const final=calls.find(call=>call.method==='editMessageText').params;
    assert.equal(final.rich_message.markdown,'**终稿**');
    assert.equal(final.message_id,63);
    assert.equal(calls.filter(call=>call.method==='sendMessage').length,1);
    assert.ok(calls.filter(call=>call.method==='setMyCommands').some(({params})=>
      params.scope.type==='all_private_chats' && params.commands.some(command=>command.command==='topic')));
    // This is the referrer that the pinned host's intake.ts keeps in IM
    // history for subsequent thread-only messages and quotes of the final.
    const saved=result.handle.parts[0].referrer;
    assert.deepEqual(saved,{chat:'-300',message:'-300:63',thread:'8'});
    const question=await bot.send({...target,referrer:saved},h('message',h('p','选一个'),h('button-group',
      h('button',{type:'action',id:'select',data:'choice-1'},'首项'))));
    assert.equal(question.handle.parts[0].id,'-300:64');
    const keyboard=calls.find(call=>call.method==='sendRichMessage').params.reply_markup;
    click.resolve(keyboard.inline_keyboard[0][0].callback_data);
    await acknowledged.promise;
    assert.equal(buttons[0].user.id,'42');
    assert.equal(buttons[0].data,'choice-1');
    assert.equal(buttons[0].message.id,'-300:64');
    assert.equal(calls.find(call=>call.method==='answerCallbackQuery').params.callback_query_id,'click42');
    assert.equal(messages.length,1);
  } finally {click.resolve('');await bot.dispose();}
});

test('Satori groups media, retains partial receipts and splits only a definitely rejected Telegram album',async t=>{
  const calls=[],singles=[];
  const response=result=>Response.json({ok:true,result});
  t.mock.method(globalThis,'fetch',async(url,{body,signal})=>{
    const method=String(url).split('/').at(-1);
    if (method==='getMe') return response({id:101,is_bot:true,username:'testbot'});
    if (method==='getUpdates') return new Promise(resolve=>signal.addEventListener('abort',()=>resolve(response([])),{once:true}));
    if (method==='sendMediaGroup') {
      calls.push(body);
      if (calls.length===3) return Response.json({ok:false,error_code:400},{status:400});
      return response(calls.length===1 ? [{message_id:61},{message_id:62}] : [{message_id:63}]);
    }
    if (body instanceof FormData) {
      singles.push({method,body});
      return response({message_id:63+singles.length});
    }
    return response(true);
  });
  const ctx=new Context();
  await ctx.plugin(Satori);
  let connector;
  const fake={effect:fn=>fn(),provide(){},get(){},inject(){},logger:{warn:assert.fail},
    imConnector:{list:()=>[],registerPlatform(value){connector=value;return ()=>{};}}};
  apply(fake);
  const cfg=connector.adapterConfig({appId:'101'},connector.options({}),'101:fixture');
  const bot=new connector.adapter(ctx,cfg);
  await bot.start();
  try {
    const target={chat:{id:'42#1',type:'thread',parent:{id:'42',type:'direct'},rootMessageId:'1'}};
    const content=h('message',h('quote',{id:'42:9'}),h('p','图一'),
      h('img',{src:'data:image/png;base64,YQ==',name:'same.png'}),
      h('p','图二'),h('img',{src:'data:image/png;base64,Yg==',name:'same.png'}));
    const result=await bot.send(target,content);
    assert.deepEqual(result.handle.parts.map(part=>part.id),['42:61','42:62']);
    assert.equal(calls.length,1);
    const form=calls[0];
    assert.equal(form.get('message_thread_id'),'1');
    assert.equal(JSON.parse(form.get('reply_parameters')).message_id,9);
    assert.deepEqual(JSON.parse(form.get('media')).map(row=>row.caption),['图一','图二']);
    assert.equal(form.get('photo0').name,'same.png');
    assert.equal(await form.get('photo0').text(),'a');
    assert.equal(await form.get('photo1').text(),'b');
    await assert.rejects(bot.send(target,content),error=>error.handle?.parts?.[0]?.id==='42:63');
    assert.equal(calls.length,2);
    assert.equal(singles.length,0);
    const fallback=await bot.send(target,content);
    assert.deepEqual(fallback.handle.parts.map(part=>part.id),['42:64','42:65']);
    assert.deepEqual(singles.map(({body})=>body.get('caption')),['图一','图二']);
    assert.equal(JSON.parse(singles[0].body.get('reply_parameters')).message_id,9);
    assert.equal(singles[1].body.get('reply_parameters'),null);
    // rc.1 im_send_file represents a picture name as alt, an audio name as name.
    await bot.send(target,h('message',h('img',{src:'data:image/gif;base64,YQ==',alt:'preview.GIF'})));
    await bot.send(target,h('message',h('audio',{src:'data:audio/ogg;base64,Yg==',name:'voice.opus'})));
    assert.deepEqual(singles.map(({method})=>method),['sendPhoto','sendPhoto','sendAnimation','sendVoice']);
    assert.equal(singles[2].body.get('animation').name,'preview.GIF');
    assert.ok(singles.every(({body})=>body.get('message_thread_id')==='1'));
  } finally {await bot.dispose();}
});
