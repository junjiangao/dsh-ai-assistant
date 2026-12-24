import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createTyping } from '../src/typing.js';
import { buildDiscord } from '../src/platform.js';
import { createRest } from '../src/rest.js';

const config = {appId:'101',secret:'fixture',status(){},emit:async()=>{}};

test('Discord passes a thread and DM to the same native listener; output stays in the original thread', async () => {
  const events=[], sends=[];
  let dispatch;
  const bot = buildDiscord({...config,async emit(message){events.push(message);}},{
    async rest(method,path,body){
      if (method==='GET') return {id:'101'};
      sends.push({path,body});return {id:String(1000+sends.length)};
    },
    async gateway(signal,receive,report){
      dispatch=receive;
      report(true);
      await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
    }
  });
  await bot.start();
  try {
    await dispatch('MESSAGE_CREATE',{type:0,id:'61',channel_id:'200',content:'你好',author:{id:'42'}});
    await dispatch('MESSAGE_CREATE',{type:0,id:'62',channel_id:'300',guild_id:'400',content:'<@101> /status',
      mentions:[{id:'101'}],author:{id:'42'}});
    await dispatch('MESSAGE_CREATE',{type:0,id:'63',channel_id:'301',parent_id:'300',guild_id:'400',thread_id:'301',
      content:'<@101> 第一条',mentions:[{id:'101'}],author:{id:'42'}});
    await dispatch('MESSAGE_CREATE',{type:0,id:'64',channel_id:'301',parent_id:'300',guild_id:'400',thread_id:'301',
      content:'<@101> 第二条',mentions:[{id:'101'}],author:{id:'42'}});
    assert.equal(events[0].chat.type,'direct');
    assert.equal(events[1].chat.id,'300');
    assert.equal(events[1].text,'/status');
    assert.equal(events[1].mentionsSelf,true);
    assert.equal(events[2].chat.type,'thread');
    assert.equal(events[2].chat.rootMessageId,'301');
    assert.deepEqual(events[3].chat,events[2].chat);
    const text='进度🚀'.repeat(1500);
    const parts=await bot.send({chat:events[1].chat},{text,quote:'62'});
    assert.deepEqual(parts,[{id:'1001'},{id:'1002'},{id:'1003'}]);
    assert.ok(sends.every(item=>item.path==='/channels/300/messages' && item.body.content.isWellFormed()));
    assert.equal(sends.map(item=>item.body.content).join(''),text);
    assert.equal(sends[0].body.message_reference.message_id,'62');
    assert.equal(sends[1].body.message_reference,undefined);
    assert.deepEqual(sends[0].body.allowed_mentions,{parse:[],replied_user:false});
  } finally { await bot.stop(); }
});

test('Discord refreshes attachment links on read and uploads staged files as multipart', async t => {
  const dir=await mkdtemp(join(tmpdir(),'discord-native-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const path=join(dir,'staged-note');
  await writeFile(path,'result');
  const rest=createRest('fixture',async(url,init)=>{
    if(init.method==='GET') return Response.json({attachments:[{id:'5',url:'https://cdn.discordapp.com/attachments/21/5/note.txt'}]});
    assert.equal(init.body.get('files[0]').name,'note.txt');
    assert.equal(await init.body.get('files[0]').text(),'result');
    assert.equal(JSON.parse(init.body.get('payload_json')).content,'完成');
    assert.equal(init.headers['Content-Type'],undefined);
    return Response.json({id:'333'});
  });
  const bot=buildDiscord(config,{rest,fetch:async()=>new Response('content')});
  assert.equal(await (await bot.readResource('21.4.5')).text(),'content');
  assert.deepEqual(await bot.send({chat:{id:'21',ref:{id:'21',type:'direct'}}},{text:'完成',file:{path,name:'note.txt'}}),[{id:'333'}]);
});

test('Discord late failure retains prior platform ids for native PartialSendError',async()=>{
  let count=0;
  const bot=buildDiscord(config,{rest:async()=>{
    if (++count===1) return {id:'200'};
    throw Object.assign(Error('平台暂时限流'),{published:'no',retryAfterMs:1500});
  }});
  await assert.rejects(bot.send({chat:{id:'21'}},{text:'结果'.repeat(1300)}),
    error=>error.parts[0].id==='200' && error.retryAfterMs===1500 && error.published==='no');
  assert.equal(count,2);
});

test('Discord 群和线程沿用明确 @ 策略，仅回复前一条消息不触发助手', async t => {
  const events = [];
  let receive;
  const bot = buildDiscord({...config,async emit(event) { events.push(event); }},{
    async rest() { return {id:'101'}; },
    async gateway(_,dispatch) { receive = dispatch; }
  });
  t.after(() => bot.stop());
  await bot.start();
  const message = {type:19,id:'82',author:{id:'42'},guild_id:'200',channel_id:'201',
    referenced_message:{author:{id:'101'}},mentions:[{id:'101'}]};
  await receive('MESSAGE_CREATE',{...message,content:'讨论'});
  assert.equal(events.length,0);
  await receive('MESSAGE_CREATE',{...message,id:'83',content:'<@!101> 讨论'});
  assert.equal(events[0].text,'讨论');
  assert.equal(events[0].chat.id,'201');
});

test('Discord 按钮仅附在已确认的最后一段，组件点击送入原生 IM，交互凭据不出适配器', async t => {
  t.mock.timers.enable({apis:['Date'],now:10000});
  const events = [], sent = [];
  let receive;
  const bot = buildDiscord({...config,async emit(event) { events.push(event); }},{
    async rest(method,path,body,auth) {
      if (method === 'GET') return {id:'101'};
      sent.push({path,body,auth});
      return {id:String(500+sent.length)};
    },
    async gateway(_,dispatch) { receive = dispatch; }
  });
  t.after(() => bot.stop());
  await bot.start();
  const buttons = Array.from({length:6}, (_,i) => ({id:'choice:'+i,label:'选项 '+i}));
  await bot.send({chat:{id:'201'}},{text:'请选择'.repeat(700),buttons});
  assert.equal(sent[0].body.components,undefined);
  const rows = sent[1].body.components;
  assert.deepEqual(rows.map(r => r.components.length),[5,1]);
  const custom_id = rows[1].components[0].custom_id;
  assert.doesNotMatch(custom_id,/choice/u);
  const click = {type:3,id:'900',application_id:'101',channel_id:'201',guild_id:'200',
    message:{id:'502'},member:{user:{id:'42'}},token:'fixture',data:{component_type:2,custom_id}};
  await receive('INTERACTION_CREATE',click);
  assert.deepEqual(sent[2],{path:'/interactions/900/fixture/callback',body:{type:6},auth:false});
  assert.equal(events[0].eventId,'callback:900');
  assert.deepEqual(events[0].button.chat,{id:'201',type:'group'});
  assert.equal(events[0].button.user.id,'42');
  assert.equal(events[0].button.message.id,'502');
  assert.equal(events[0].button.id,'choice:5');
  assert.doesNotMatch(JSON.stringify(events[0]),/fixture/u);
  await receive('INTERACTION_CREATE',click);
  assert.equal(events.length,1);
  assert.equal(sent.length,3);
  // Another member's click has a separate identity; only DSH may admit it.
  await receive('INTERACTION_CREATE',{...click,id:'901',member:{user:{id:'43'}}});
  assert.equal(events[1].button.user.id,'43');
  t.mock.timers.tick(3600000);
  await receive('INTERACTION_CREATE',{...click,id:'902'});
  assert.equal(events.length,2);
  assert.equal(sent[4].path,'/interactions/902/fixture/callback');
  assert.equal(sent[4].body.type,4);
  assert.equal(sent[4].body.data.flags,64);
  assert.match(sent[4].body.data.content,/已失效/u);
  assert.equal(sent[4].auth,false);
});

test('Discord 仅在获准的当前频道显示输入状态，不发送模型过程', async t => {
  const sent = [];
  const typing = createTyping();
  const bot = buildDiscord({...config,typing},{
    async rest(method,path,body) {
      if (method === 'GET') return {id:'101'};
      sent.push({path,body});
    },
    async gateway(_,dispatch,report) { report(true); }
  });
  t.after(() => bot.stop());
  await bot.start();
  const trigger = {key:'discord:101|83',chat:{bot:'discord:101',ref:{id:'201'}}};
  const update = {turn:1,sessionId:'s',trigger,canPublish:()=>true};
  typing.preview(update);
  typing.preview(update);
  typing.finish(trigger,1,'s');
  typing.preview({...update,turn:2,canPublish:()=>false});
  assert.deepEqual(sent,[{path:'/channels/201/typing',body:undefined}]);
});
