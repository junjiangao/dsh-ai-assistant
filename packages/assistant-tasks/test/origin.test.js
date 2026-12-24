import assert from 'node:assert/strict';
import test from 'node:test';
import { allowed, captureHome, currentDestination, notify, sameEntrance } from '../src/origin.js';

test('only the exact native ImChatKey may carry delayed receipts after a reset', async () => {
  const trigger={key:'bot|msg',sender:{id:'owner'},chat:{key:'bot|chat|thread',source:'native-source',bot:'bot',
    ref:{id:'chat',type:'thread'},parent:'bot|chat',rootMessage:'bot|root'}};
  let live='old';
  const rows=new Map(),sent=[];
  function replace(id,key) {
    live=id;rows.clear();
    const row={sessionId:id,key,chat:trigger.chat.key};
    rows.set(id,row);rows.set(key,row);
  }
  const services={
    assistantNativeIm:{canNotify:(id,m)=>id===live && m.chat.source==='native-source' && m.sender.id==='owner'},
    im:{sessions:{get:id=>rows.get(id),forChat:()=>[rows.get(live)],trigger:()=>trigger},
      history:{get:()=>trigger},async send(chat,_text,opts){sent.push([chat,opts.session,opts.quote]);return {status:'confirmed'};}}
  };
  const ctx={get:key=>services[key]};
  replace('old','route-that-dsh-resets');
  const old=captureHome(ctx,live,trigger);
  assert.equal(allowed(ctx,old),true);
  replace('new','route-that-dsh-resets');
  assert.equal(allowed(ctx,old),false);
  assert.equal(currentDestination(ctx,old).sessionId,'new');
  assert.equal(await notify(ctx,old,'结果','id-1'),'confirmed');
  assert.deepEqual(sent,[['bot|chat|thread','new',trigger.key]]);
  replace('different','another-native-key');
  assert.equal(await notify(ctx,old,'不应误投','id-2'),'failed');
  assert.equal(sent.length,1);
});

test('同一精确聊天和发送者的新托管会话可承接回执；不同 ImChatKey 或多候选均拒绝', async () => {
  const trigger={key:'bot|msg',sender:{id:'owner'},chat:{key:'bot|chat|thread',source:'native',bot:'bot',
    ref:{id:'chat',type:'thread'},parent:'bot|chat',rootMessage:'bot|root'}};
  const rows=new Map(),sent=[];
  const old={sessionId:'old',key:'lane-old',owner:'assistant-native-im',chat:trigger.chat.key,
    meta:{source:'native',bot:'bot',chatId:'chat',chatType:'thread',senderId:'owner',scopeKey:'scope',focus:1}};
  const fresh={sessionId:'new',key:'lane-new',owner:'assistant-native-im',chat:trigger.chat.key,
    meta:{source:'native',bot:'bot',chatId:'chat',chatType:'thread',senderId:'owner',scopeKey:'scope',focus:2}};
  rows.set(old.sessionId,old);rows.set(old.key,old);rows.set(fresh.sessionId,fresh);rows.set(fresh.key,fresh);
  const services={
    assistantNativeIm:{canNotify:(id,m)=>(id==='new' || id==='third') && m.chat.key===trigger.chat.key},
    im:{sessions:{get:id=>rows.get(id),forChat:()=>[old,fresh]},history:{get:()=>undefined},
      async send(chat,_text,opts){sent.push([chat,opts.session]);return {status:'confirmed'};}}
  };
  const ctx={get:key=>services[key],logger:{warn(){}}};
  const home={sessionId:'old',lane:'lane-old',scope:'scope',trigger};
  assert.equal(currentDestination(ctx,home).sessionId,'new');
  assert.equal(await notify(ctx,home,'结果','id-3'),'confirmed');
  assert.deepEqual(sent,[['bot|chat|thread','new']]);
  const another={...fresh,key:'lane-other',sessionId:'other',chat:'bot|chat|other',meta:{...fresh.meta,chatId:'other'}};
  rows.set(another.sessionId,another);rows.set(another.key,another);
  services.im.sessions.forChat=()=>[old,another];
  assert.equal(currentDestination(ctx,home),undefined);
  services.im.sessions.forChat=()=>[old,fresh,{...fresh,sessionId:'third',key:'lane-third'}];
  rows.set('third',{...fresh,sessionId:'third',key:'lane-third'});
  assert.equal(currentDestination(ctx,home),undefined);
});

test('legacy trigger.thread route is never treated as its parent ImChatKey',async()=>{
  const trigger={key:'bot|msg',sender:{id:'owner'},chat:{key:'bot|chat',source:'native',bot:'bot',ref:{id:'chat'}},thread:{id:'topic'}};
  const row={sessionId:'old',key:'lane',owner:'assistant-native-im',chat:'bot|chat',meta:{scopeKey:'scope'}};
  const ctx={get:key=>key==='assistantNativeIm' ? {canNotify:()=>true} : {sessions:{get:()=>row,forChat:()=>[row]},history:{get:()=>trigger},send(){assert.fail('不可投递')}}};
  const home={sessionId:'old',lane:'lane',scope:'scope',trigger};
  assert.equal(allowed(ctx,home),false);
  assert.equal(currentDestination(ctx,home),undefined);
  assert.equal(await notify(ctx,home,'不应发送','legacy'),'failed');
});

test('terminal readback uses the stable entrance without borrowing send authority', () => {
  const trigger={sender:{id:'owner'},chat:{key:'bot|chat',source:'native',bot:'bot'}};
  const first={sessionId:'old',lane:'im-old',scope:'slot-a',trigger};
  const next={sessionId:'new',lane:'im-new',scope:'slot-a',trigger};
  assert.equal(sameEntrance(first,next),true);
  assert.equal(sameEntrance(first,{...next,scope:'another-role'}),false);
  assert.equal(sameEntrance(first,{...next,trigger:{...trigger,chat:{...trigger.chat,key:'bot|chat|thread'}}}),false);
});
