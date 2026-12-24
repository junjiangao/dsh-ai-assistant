import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Readable } from 'node:stream';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { entryCommand, effectiveDisplay, inputMode } from '../src/commands-settings.js';
import { registerEntrySettings } from '../src/settings-web.js';

function host(t) {
  const dshHome=mkdtempSync(join(tmpdir(),'native-settings-'));
  t.after(()=>rmSync(dshHome,{recursive:true,force:true}));
  const bots=[],sources=new Map(),records=[],chats=new Map();
  let route;
  const webServer={protocol:'http:',register(entry){route=entry;return ()=>{route=undefined;};}};
  const connector={list:()=>bots};
  const ctx={
    imConnector:connector,im:{sources,chat:key=>chats.get(key),sessions:{list:({owner})=>records.filter(row=>row.owner===owner)}},
    get:key=>({imConnector:connector,assistantRuntime:{dshHome}})[key],
    inject(keys,apply){
      assert.deepEqual(keys,['webServer']);
      apply({webServer,effect:fn=>t.after(fn())});
    }
  };
  registerEntrySettings(ctx);
  assert.equal(route.kind,'exact');
  assert.equal(route.path,'/assistant-settings/entries');
  assert.equal(route.auth,'required');

  function add(platform='telegram',account='1',thread='topic1',sender='private-sender') {
    const id=platform+'-'+account,bot=platform+':'+account,source='im-connector:'+id;
    const chat={key:bot+'|room#'+thread,source,bot,parent:bot+'|room',ref:{id:'room#'+thread,type:'thread',parent:{id:'room',type:'group'},rootMessageId:thread}};
    if (!sources.has(source)) {
      bots.push({id,platform,enabled:true,satoriId:bot,options:{mode:'bot',proxy:'private-address'}});
      sources.set(source,{bot,users:['private-sender'],chats:[],writable:true,
        dispatch:{output:'assistant-final',delivery:'followup',prompt:'private-instructions'}});
    }
    chats.set(chat.key,chat);
    records.push({owner:'assistant-native-im',sessionId:'private-session',chat:chat.key,
      meta:{bot,source,senderId:sender,chatId:chat.ref.id,chatType:'thread',parentChatId:'room',rootMessageId:thread,persona:'private-persona'}});
    return {chat,sender:{id:sender}};
  }

  async function request(update,options={}) {
    const request=Readable.from(update ? [JSON.stringify(update)] : []);
    request.method=update ? 'PUT' : 'GET';
    request.headers={host:'localhost:3080',origin:options.origin ?? 'http://localhost:3080','content-type':'application/json'};
    const response={
      writeHead(status,headers){this.status=status;this.headers=headers;},
      end(text){this.body=JSON.parse(text);}
    };
    await route.handler(request,response,{principal:{kind:options.principal ?? 'owner'}});
    assert.equal(response.headers['Cache-Control'],'no-store');
    return {status:response.status,body:response.body};
  }
  return {ctx,add,request,bots,sources,records};
}

const update=({id,revision},changes)=>({id,revision,changes});

test('external transports expose final-only display without erasing direct preferences',async t=>{
  for (const platform of ['telegram','wecom','discord']) {
    const {ctx,add,bots,request}=host(t), message=add(platform);
    const direct=(await request()).body.entries[0];
    if (direct.preview) assert.equal((await request(update(direct,{reply:'stream'}))).status,200);
    bots[0].externalTransport=true;
    const external=(await request()).body.entries[0];
    assert.equal(external.preview,false);
    assert.deepEqual(external.controls.find(c=>c.field==='reply').values,['final']);
    assert.equal(external.controls.some(c=>['typing','progress'].includes(c.field)),false);
    assert.match(entryCommand(ctx,message,'display','reply stream'),/此入口支持：final/u);
    assert.match(entryCommand(ctx,message,'display','status'),/reply · final（当前连接）/u);
    assert.equal(effectiveDisplay(ctx,message).reply,'final');
    bots[0].externalTransport=false;
    if (direct.preview) assert.equal(effectiveDisplay(ctx,message).reply,'stream');
  }
});

test('DSH owner sees only current admitted physical entries, not duplicate sessions or private configuration',async t=>{
  const {add,request,bots,records}=host(t);
  add();
  add();
  add('telegram','1','topic2');
  add('telegram','1','retired','former-sender');
  add('telegram','1','unbound');
  delete records.at(-1).chat;
  add('telegram','2');
  bots.at(-1).enabled=false;
  const {status,body}=await request();
  assert.equal(status,200);
  assert.equal(body.entries[0].chatId,'room');
  assert.deepEqual(body.entries.map(row=>row.threadId),['topic1','topic2']);
  assert.doesNotMatch(JSON.stringify(body),/private-|persona|trigger|notify/);
  assert.equal((await request(undefined,{principal:'guest'})).status,403);
  assert.equal((await request(update(body.entries[0],{input:'steer'}),{origin:'http://localhost:3081'})).status,403);
});

test('Web and IM share exact bot/chat/topic overrides and Web reset leaves the trigger policy untouched',async t=>{
  const {ctx,add,request}=host(t);
  const current=add(),otherTopic=add('telegram','1','topic2'),otherBot=add('telegram','2');
  entryCommand(ctx,current,'display','trigger mention');
  const entry=(await request()).body.entries[0];
  assert.equal(entry.controls.find(item=>item.field==='input').fallback,'queue');
  assert.equal(entry.controls.find(item=>item.field==='reply').fallback,'stream');
  const saved=await request(update(entry,{input:'steer',usage:'compact',steps:'detailed'}));
  assert.equal(saved.status,200);
  assert.equal(inputMode(ctx,current),'steer');
  assert.equal(effectiveDisplay(ctx,current).usage,'compact');
  assert.match(entryCommand(ctx,current,'display','status'),/steps · detailed（入口覆盖）/);
  for (const other of [otherTopic,otherBot]) {
    assert.equal(inputMode(ctx,other),undefined);
    assert.equal(effectiveDisplay(ctx,other).usage,'off');
  }
  const partial=await request(update(saved.body.entries[0],{steps:null}));
  assert.equal(partial.status,200);
  assert.equal(effectiveDisplay(ctx,current).steps,'standard');
  assert.equal(inputMode(ctx,current),'steer');
  assert.equal((await request(update(partial.body.entries[0],null))).status,200);
  assert.equal(effectiveDisplay(ctx,current).trigger,'mention');
  assert.equal(inputMode(ctx,current),undefined);
});

test('rechecks native source, connector options and revision after IM changes; cannot create an unbound route',async t=>{
  const {ctx,add,request,bots,sources}=host(t);
  const current=add();
  const row=(await request()).body.entries[0];
  entryCommand(ctx,current,'input','steer');
  assert.equal((await request(update(row,{input:'queue'}))).status,409);
  const newer=(await request()).body.entries[0];
  bots[0].options.streaming='off';
  assert.equal((await request(update(newer,{reply:'stream'}))).status,409);
  const latest=(await request()).body.entries[0];
  assert.equal((await request(update(latest,{trigger:'mention'}))).status,400);
  assert.equal(latest.controls.find(item=>item.field==='reply').fallback,'final');
  assert.equal((await request(update(latest,{reply:'stream'}))).status,200);
  assert.equal(effectiveDisplay(ctx,current).reply,'stream');
  assert.equal(inputMode(ctx,current),'steer');
  sources.get(current.chat.source).chats=['different'];
  assert.equal((await request(update(latest,{input:'queue'}))).status,404);
  assert.equal((await request()).body.entries.length,0);
});

test('controls reflect WeCom bot vs callback and non-assistant output without exposing account options',async t=>{
  const {add,request,bots,sources}=host(t);
  const message=add('wecom');
  bots[0].options.streaming='status';
  const [bot]=(await request()).body.entries;
  assert.equal(bot.controls.find(item=>item.field==='reply').fallback,'status');
  assert.equal(bot.preview,true);
  assert.equal((await request(update(bot,{reply:'stream'}))).status,200);
  bots[0].options.mode='wecom';
  const [callback]=(await request()).body.entries;
  assert.deepEqual(callback.controls.find(item=>item.field==='reply').values,['final']);
  assert.equal(callback.preview,false);
  sources.get(message.chat.source).dispatch.output='none';
  const [tools]=(await request()).body.entries;
  assert.deepEqual(tools.controls.map(item=>item.field),['input']);
});
