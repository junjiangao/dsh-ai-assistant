import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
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
    assert.equal(events[0].chat.type,'direct');
    assert.equal(events[1].chat.id,'300');
    assert.equal(events[1].text,'/status');
    assert.equal(events[1].mentionsSelf,true);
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
  assert.deepEqual(await bot.send({chat:{id:'21'}},{text:'完成',file:{path,name:'note.txt'}}),[{id:'333'}]);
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
