import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,statSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {migrateRc4Snapshot} from '../migrate-rc4-snapshot.mjs';
import {matches} from '../../packages/assistant-native-im/src/routing.js';
import {installImDeliveryStatus} from '../../packages/assistant-native-im/src/delivery-status.js';
import {imChatOrigin,imChatScope,imDeliveryScope} from '../../packages/assistant-runtime/src/im-origin.js';

const hash=value=>createHash('sha256').update(value).digest('hex');
const read=(dir,file)=>JSON.parse(readFileSync(join(dir,file+'.json')));
function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'assistant-rc4-')),root=join(dir,'old'),out=join(dir,'changes');
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  for (const path of ['storages','run','assistant']) mkdirSync(join(root,path),{recursive:true});
  const save=(file,value)=>writeFileSync(join(root,file+'.json'),JSON.stringify(value));
  const domain=(name,tables,version=1)=>save('storages/'+name,{unit:{name,version},tables});
  const source='im-connector:tg',bot='telegram:bot',sender={id:'alice'},cwd=dir,roleId='work';
  const chat={source,bot,key:bot+'|room',ref:{type:'group',id:'room'}};
  const thread={id:'1'},key=bot+'|room:7';
  const scopeKey=hash(JSON.stringify([source,bot,sender.id,chat.key,thread.id,roleId,cwd]));
  const message={chat,thread,key,sender:{...sender,self:false},via:'platform',seq:1};
  const session=(lane,focus)=>({key:lane,owner:'assistant-native-im',sessionId:'im-'+hash(lane+'#0').slice(0,32),
    generation:0,createdAt:1,lastActiveAt:2,bindings:[{chat:chat.key,thread:thread.id,home:true,writable:true}],
    composition:{cwd,agentPreset:'standard',provider:'p',model:'m'},
    meta:{source,bot,senderId:sender.id,roleId,chatId:chat.ref.id,chatType:chat.ref.type,scopeKey,focus}});
  const a=session('a',1),b=session('b',2),id=a.sessionId;
  const finalId=hash(JSON.stringify([id,1,key])),op='assistant-final:'+finalId+':0';
  const delivery={session:id,admitted:true,createdAt:3,delivery:{id:key,mode:'turn',content:[message]}};
  domain('im_messages',{chats:{[chat.key]:{...chat,seq:1,updatedAt:2}},
    messages:{[key]:{message,storedAt:2,dispatch:'done'}},events:{e:{message:key,digest:'input',receivedAt:2}}});
  domain('im_sessions',{sessions:{a,b},deliveries:{[id+'|'+key]:delivery},resets:{}});
  domain('im_receipts',{receipts:{[op]:{chat:chat.key,digest:'original',session:id,status:'uncertain',createdAt:3}}});
  domain('im_session_commands',{commands:{}});
  domain('session_auto_resume',{running:{},runs:{}});
  domain('workspace',{workspaces:{}},2);
  domain('schedule',{tasks:{job:{target:{kind:'session',sessionId:'target'},involvedSessionIds:[id,'target']}}},2);
  const trigger={key,sender,chat,thread};
  save('assistant/role-sessions',{[id]:{roleId,cwd},[b.sessionId]:{roleId,cwd}});
  save('assistant/schedule-origins',[['job',{home:{sessionId:id,lane:'a',scope:scopeKey,trigger},targetId:'target'}]]);
  save('assistant/schedule-results',[]);
  save('assistant/im-command-settings',{version:1,entries:{[JSON.stringify([source,bot,chat.key,thread.id])]:{progress:'off'}}});
  save('run/native-im-final-receipts',[{id:finalId,sessionId:id,lane:'a',scopeKey,origin:trigger,quote:key,
    parts:[{attempt:0,status:'uncertain',body:'原终稿'}]}]);
  const memory=hash(JSON.stringify(['im',source,bot,chat.key,thread.id,sender.id,roleId,cwd,'group']));
  const folder=join(root,'memory/agents',memory);
  mkdirSync(folder,{recursive:true});
  writeFileSync(join(folder,'MEMORY.md'),'notes');
  return {root,out,key,id,sender,roleId,cwd,save};
}

test('RC4 副本保留同入口的多份会话、话题历史、受理标记、未决回执及记忆范围',async t=>{
  const {root,out,key,id,sender,roleId,cwd}=fixture(t);
  const before=readFileSync(join(root,'storages/im_sessions.json'));
  const plan=migrateRc4Snapshot(root);
  assert.deepEqual(plan,{sessions:2,topics:1,messages:1,admitted:1,receipts:1,uncertain:1,finals:1,
    schedules:1,memoryFiles:1,written:false});
  assert.ok(!existsSync(out));
  assert.throws(()=>migrateRc4Snapshot(root,join(root,'candidate')),/快照之外/);
  assert.equal(migrateRc4Snapshot(root,out).written,true);
  assert.deepEqual(readFileSync(join(root,'storages/im_sessions.json')),before);
  assert.equal(statSync(out).mode&0o777,0o700);
  assert.equal(statSync(join(out,'storages/im_sessions.json')).mode&0o777,0o600);
  assert.throws(()=>migrateRc4Snapshot(root,out),/EEXIST/);
  assert.ok(!existsSync(join(out,'storages/im_receipts.json')));
  const {unit,tables}=read(out,'storages/im_sessions'),{a,b}=tables.sessions;
  const {messages,chats}=read(out,'storages/im_messages').tables;
  const {message}=messages[key],{chat}=message;
  assert.equal(unit.version,2);
  assert.deepEqual([a.chat,b.chat],['telegram:bot|room#1','telegram:bot|room#1']);
  assert.deepEqual([a.meta.focus,b.meta.focus],[1,2]);
  assert.equal(a.sessionId,id);
  assert.equal(a.bindings,undefined);
  assert.equal(chat.parent,'telegram:bot|room');
  assert.equal(chat.rootMessage,'telegram:bot|1');
  assert.equal(chats[chat.key].seq,1);
  assert.ok(matches(a,message) && matches(b,message));
  assert.ok(!matches(a,{...message,chat:chats[chat.parent]}));
  const delivery=tables.deliveries[id+'|'+key];
  assert.ok(delivery.admitted);
  assert.equal(delivery.delivery.content[0].thread,undefined);
  assert.deepEqual(delivery.delivery.content[0].chat,chat);
  const [final]=read(out,'run/native-im-final-receipts');
  const [[,{home,originVersion}]]=read(out,'assistant/schedule-origins');
  assert.equal(originVersion,2);
  assert.ok(matches(a,home.trigger) && matches(a,final.origin));
  assert.equal(home.scope,imDeliveryScope(message,roleId,cwd));
  assert.equal(final.scopeKey,home.scope);
  assert.equal(final.parts[0].status,'uncertain');
  let sends=0;
  const publish=installImDeliveryStatus({
    assistantStartup:{config:{dshHome:out}},on(){},im:{async send(){sends++;}}
  },(session,trigger)=>session===id && matches(a,trigger));
  assert.equal(publish.pendingCount(id),1);
  assert.equal(await publish({sessionId:id,turn:1,trigger:message,text:'原终稿'}),'uncertain');
  assert.equal(sends,0);
  assert.equal(read(out,'assistant/role-sessions')[id].imRoot,true);
  const scope=imChatScope(imChatOrigin({chat,senderId:sender.id,roleId,cwd}));
  assert.equal(readFileSync(join(out,'memory/agents',hash(scope),'MEMORY.md'),'utf8'),'notes');
  assert.deepEqual(read(out,'assistant/im-command-settings').entries,
    {[JSON.stringify([chat.source,chat.bot,chat.key])]:{progress:'off'}});
});

test('RC4 旧绑定、历史消息与投递凭证必须相互印证，未受理、作用域冲突或待发记录不生成输出',t=>{
  const {root,out,save}=fixture(t);
  for(const [file,change,reason] of [
    ['storages/im_sessions',x=>x.tables.sessions.b.meta.focus=1,/选择顺序/],
    ['storages/im_sessions',x=>x.tables.sessions.a.meta.scopeKey='stale',/作用域/],
    ['storages/im_sessions',x=>Object.values(x.tables.deliveries)[0].admitted=false,/未受理/],
    ['storages/im_messages',x=>delete Object.values(x.tables.messages)[0].message.thread,/明确话题/],
    ['storages/im_messages',x=>Object.values(x.tables.messages)[0].dispatch='pending',/未决/],
    ['storages/im_receipts',x=>Object.values(x.tables.receipts)[0].status='pending',/原生回执/],
    ['run/native-im-final-receipts',x=>x[0].origin.sender.id='bob',/历史入口/],
    ['run/native-im-final-receipts',x=>delete x[0].parts[0].body,/终稿回执/],
    ['assistant/schedule-origins',x=>x[0][1].targetId='other',/定时任务/]
  ]) {
    const old=read(root,file),row=structuredClone(old);
    change(row);save(file,row);
    assert.throws(()=>migrateRc4Snapshot(root,out),reason);
    assert.ok(!existsSync(out));
    save(file,old);
  }
});

test('workspace 与 schedule 已升级到 v3 时仍可迁移 v1 im_sessions',t=>{
  const {root,out,save}=fixture(t);
  for (const name of ['workspace','schedule']) {
    const data=read(root,'storages/'+name);
    data.unit.version=3;
    save('storages/'+name,data);
  }
  const result=migrateRc4Snapshot(root,out);
  assert.equal(result.written,true);
  assert.equal(read(out,'storages/im_sessions').unit.version,2);
});
