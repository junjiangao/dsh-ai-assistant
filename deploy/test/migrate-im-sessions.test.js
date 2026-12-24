import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,writeFileSync,rmSync,statSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {migrateImSessions} from '../migrate-im-sessions.mjs';

test('离线转换只创建新文件，保留停机快照及非活动会话，拒绝无法确认的路由',t=>{
  const dir=mkdtempSync(join(tmpdir(),'assistant-v2-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const out=join(dir,'candidate.json'), input=join(dir,'im_sessions.json');
  const write=(name,tables,version=1)=>writeFileSync(join(dir,name+'.json'),JSON.stringify({unit:{name,version},tables}));
  write('workspace',{workspaces:{}},2);
  write('schedule',{tasks:{}},2);
  const chat={key:'bot|room',source:'src',bot:'bot',ref:{id:'room',type:'direct'}};
  write('im_messages',{chats:{[chat.key]:chat}});
  const row={owner:'assistant-native-im',generation:0,createdAt:1,lastActiveAt:1,
    meta:{bot:'bot',source:'src',chatId:'room',chatType:'direct',senderId:'me',scopeKey:'scope'},
    composition:{agentPreset:'standard',cwd:'/work',provider:'p',model:'m'}};
  const session=(key,home)=>({...row,key,sessionId:key,bindings:[{chat:chat.key,home,writable:true}]});
  const sessions={a:session('a',true),b:session('b',false)};
  write('im_sessions',{sessions});
  const before=readFileSync(input,'utf8');
  assert.deepEqual(migrateImSessions(dir),{workspace:2,schedule:2,im_sessions:1,active:1,detached:1,written:false});
  assert.equal(existsSync(out),false);
  migrateImSessions(dir,out);
  const data=JSON.parse(readFileSync(out,'utf8'));
  assert.equal(data.unit.version,2);
  assert.equal(data.tables.sessions.a.chat,chat.key);
  assert.equal(data.tables.sessions.b.chat,undefined);
  assert.equal(data.tables.sessions.b.bindings,undefined);
  assert.equal(statSync(out).mode&0o777,0o600);
  assert.throws(()=>migrateImSessions(dir,out),/EEXIST/);
  assert.equal(readFileSync(input,'utf8'),before);
  write('im_sessions',{sessions,deliveries:{one:{}}});
  assert.throws(()=>migrateImSessions(dir),/投递/);
  sessions.a.bindings[0].thread='topic';
  write('im_sessions',{sessions});
  assert.throws(()=>migrateImSessions(dir),/话题/);
  write('im_receipts',{receipts:{one:{status:'uncertain'}}});
  assert.throws(()=>migrateImSessions(dir),/回执/);
});
