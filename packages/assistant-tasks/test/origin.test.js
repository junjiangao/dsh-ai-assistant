import assert from 'node:assert/strict';
import test from 'node:test';
import { allowed, captureHome, currentDestination, notify, sameEntrance } from '../src/origin.js';

test('only the exact native hosted key may carry delayed receipts after a reset', async () => {
  const trigger={key:'bot|msg',sender:{id:'owner'},chat:{key:'bot|chat',source:'native-source',bot:'bot',ref:{id:'chat'}},thread:{id:'16'}};
  let live='old';
  const rows=new Map(),sent=[];
  function replace(id,key) {
    live=id;rows.clear();
    const row={sessionId:id,key};
    rows.set(id,row);rows.set(key,row);
  }
  const services={
    assistantNativeIm:{canNotify:(id,m)=>id===live && m.chat.source==='native-source' && m.sender.id==='owner' && m.thread?.id==='16'},
    im:{sessions:{get:id=>rows.get(id),forChat:()=>[rows.get(live)],trigger:()=>trigger},
      history:{get:()=>trigger},async send(chat,_text,opts){sent.push([chat,opts.session,opts.thread,opts.quote]);return {status:'confirmed'};}}
  };
  const ctx={get:key=>services[key]};
  replace('old','route-that-dsh-resets');
  const old=captureHome(ctx,live,trigger);
  assert.equal(allowed(ctx,old),true);
  replace('new','route-that-dsh-resets');
  assert.equal(allowed(ctx,old),false);
  assert.equal(currentDestination(ctx,old).sessionId,'new');
  assert.equal(await notify(ctx,old,'结果','id-1'),'confirmed');
  assert.deepEqual(sent,[['bot|chat','new','16',trigger.key]]);
  replace('different','another-native-key');
  assert.equal(await notify(ctx,old,'不应误投','id-2'),'failed');
  assert.equal(sent.length,1);
});


test('同入口新建的托管会话（开放绑定或换代 key）沿用记录的话题锚点', async () => {
  const trigger={key:'bot|msg',sender:{id:'owner'},chat:{key:'bot|chat',source:'native',bot:'bot',ref:{id:'chat'}},thread:{id:'16'}};
  const rows=new Map(),sent=[];
  const old={sessionId:'old',key:'lane-old',owner:'assistant-native-im',bindings:[{chat:'bot|chat',home:true,writable:true,thread:'16'}],
    meta:{source:'native',bot:'bot',chatId:'chat',senderId:'owner',scopeKey:'scope',focus:1}};
  const fresh={sessionId:'new',key:'lane-new',owner:'assistant-native-im',bindings:[{chat:'bot|chat',home:true,writable:true}],
    meta:{source:'native',bot:'bot',chatId:'chat',senderId:'owner',scopeKey:'scope',focus:2}};
  rows.set(old.sessionId,old);rows.set(old.key,old);rows.set(fresh.sessionId,fresh);rows.set(fresh.key,fresh);
  const services={
    assistantNativeIm:{canNotify:(id,m)=>id==='new' && m.chat.key==='bot|chat' && m.thread?.id==='16'},
    im:{sessions:{get:id=>rows.get(id),forChat:()=>[old,fresh],trigger:()=>trigger},
      history:{get:()=>undefined},async send(chat,_text,opts){sent.push([chat,opts.session,opts.thread]);return {status:'confirmed'};}}
  };
  const ctx={get:key=>services[key],logger:{warn(){}}};
  const home={sessionId:'old',lane:'lane-old',scope:'scope',trigger};
  assert.equal(currentDestination(ctx,home).sessionId,'new');
  assert.equal(await notify(ctx,home,'结果','id-3'),'confirmed');
  assert.deepEqual(sent,[['bot|chat','new','16']]);
  // 另一个话题的新会话不能接收本话题的延迟结果。
  const another={...fresh,key:'lane-other',sessionId:'other',bindings:[{chat:'bot|chat',home:true,writable:true,thread:'17'}]};
  rows.set(another.sessionId,another);rows.set(another.key,another);
  services.im.sessions.forChat=()=>[old,another];
  assert.equal(currentDestination(ctx,home),undefined);
});

test('terminal readback uses the stable real lane without borrowing authority to run or send', () => {
  const trigger={sender:{id:'owner'},chat:{key:'bot|chat',source:'native',bot:'bot'},thread:{id:'1'}};
  const first={sessionId:'old',lane:'im-old',scope:'slot-a',trigger};
  const next={sessionId:'new',lane:'im-new',scope:'slot-a',trigger};
  assert.equal(sameEntrance(first,next),true);
  assert.equal(sameEntrance(first,{...next,scope:'another-role'}),false);
  assert.equal(sameEntrance(first,{...next,trigger:{...trigger,thread:{id:'2'}}}),false);
});
