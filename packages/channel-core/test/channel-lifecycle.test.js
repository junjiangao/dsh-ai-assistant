import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { apply } from './support/apply-core.js';
import { createFakeDsh,createFakeAdapter } from './support/fake-dsh.js';
import { inboundEvent } from './support/core.js';
import { eventually,settle } from './support/wait.js';
import { apply as applyWecom } from '../../channel-wecom/src/index.js';
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};};
function setup(t,config={}) {
 const fake=createFakeDsh();t.after(()=>fake.dispose());
 apply(fake.ctx,{home:fake.home,owners:{telegram:['7'],wecom:['7']},typingIntervalMs:0,pushIdentityDiff:false,rate:{perMinute:6000,burst:100},adapterDrainTimeoutMs:30,adapterStopTimeoutMs:30,...config});
 return {fake,core:fake.ctx.get('channelCore'),runtime:fake.ctx.get('assistantRuntime')};
}

test('终稿平台响应未知时落 tombstone，重装后晚事件不能创建 delivery 或改写新回合',async t=>{
 const {fake,core}=setup(t),response=deferred(),started=deferred();
 const first=createFakeAdapter();first.adapter.send=async()=>{started.resolve();return await response.promise;};
 const host=core.registerAdapter(first.adapter);await first.adapter.start(host);
 const input=await host.ingest(inboundEvent({text:'before reload'}));const id=input.sessionId;
 fake.appendSessionEvent(id,{type:'turn/start',data:{turn:0}});
 fake.appendSessionEvent(id,{type:'assistant/message',data:{turn:0,step:0,message:{content:[{type:'text',text:'old final'}]}}});
 fake.appendSessionEvent(id,{type:'turn/end',data:{turn:0,reason:{kind:'completed'}}});
 await started.promise;await host.unregister();
 const path=join(fake.home,'channels/telegram/ledger.json'),before=JSON.parse(readFileSync(path,'utf8'));
 const old=before.entries.find(row=>row.sessionId===id);assert.equal(old.state,'aborted');assert.ok(old.tombstone);assert.equal(old.segments[0].status,'unknown');
 const next=createFakeAdapter(),newHost=core.registerAdapter(next.adapter);await next.adapter.start(newHost);
 assert.equal(newHost.lifecycle().epoch,2);
 const nextInput=await newHost.ingest(inboundEvent({text:'after reload'}));assert.notEqual(nextInput.sessionId,id);
 response.resolve({messageId:'late-ack'});await settle(10);
 fake.appendSessionEvent(nextInput.sessionId,{type:'turn/start',data:{turn:0}});
 await eventually(()=>JSON.parse(readFileSync(path,'utf8')).entries.some(row=>row.sessionId===nextInput.sessionId));
 fake.appendSessionEvent(id,{type:'turn/start',data:{turn:9}});
 fake.appendSessionEvent(id,{type:'turn/end',data:{turn:9,reason:{kind:'completed'}}});await settle();
 assert.equal(next.outbox.length,0);
 const after=JSON.parse(readFileSync(path,'utf8'));assert.deepEqual(after.entries.find(row=>row.sessionId===id),old);assert.equal(after.entries.some(row=>row.sessionId===id && row.turn===9),false);
 assert.equal(core.inFlightCount(),1,'旧终稿 finally 不扣新会话在途标记');
 assert.equal((await host.advanceCursor(999999)).advanced,false);
 await newHost.unregister();
});

test('旧入站转换迟到时不推进收据/游标，不覆盖新 epoch 的路由',async t=>{
 const {fake,core}=setup(t),gate=deferred(),entered=deferred();
 const old=createFakeAdapter(),host=core.registerAdapter(old.adapter);await old.adapter.start(host);
 const remove=core.registerInboundTransform({id:'slow',transform:async()=>{entered.resolve();await gate.promise;return {text:'late'};}});
 const pending=host.ingest(inboundEvent({rawId:'old-event',nextCursor:400}));await entered.promise;
 await host.unregister();remove();
 const next=createFakeAdapter(),fresh=core.registerAdapter(next.adapter);await next.adapter.start(fresh);
 const accepted=await fresh.ingest(inboundEvent({rawId:'new-event',nextCursor:500}));
 gate.resolve();assert.equal((await pending).status,'failed');await settle();
 assert.equal(fresh.cursor.get(),500);
 const routes=JSON.parse(readFileSync(join(fake.home,'channels/telegram/routes.json'),'utf8'));
 assert.equal(Object.values(routes.routes)[0].sessionId,accepted.sessionId);
 const receipts=JSON.parse(readFileSync(join(fake.home,'channels/telegram/receipts.json'),'utf8'));
 assert.equal(JSON.stringify(receipts).includes('old-event'),false);
});

test('停止超时的通道被隔离，其他通道仍可接收命令',async t=>{
 const {core,runtime}=setup(t),blocked=deferred();
 const first=createFakeAdapter();first.adapter.stop=()=>blocked.promise;
 const host=core.registerAdapter(first.adapter);await first.adapter.start(host);await host.unregister();
 assert.equal(host.lifecycle().phase,'quarantined');assert.throws(()=>core.registerAdapter(createFakeAdapter().adapter),/隔离/u);
 const other=createFakeAdapter({id:'wecom'}),otherHost=core.registerAdapter(other.adapter);await other.adapter.start(otherHost);
 assert.equal((await otherHost.ingest(inboundEvent({channel:'wecom',text:'/help'}))).status,'command');
 assert.ok(other.outbox.length);assert.ok(runtime.daemon.lock);await otherHost.unregister();blocked.resolve();
});

test('正常排空允许已受理终稿完成，停收新输入且无需封口会话',async t=>{
 const {fake,core}=setup(t,{adapterDrainTimeoutMs:1000}),pause=deferred();
 const first=createFakeAdapter();first.adapter.pause=()=>pause.resolve();
 const host=core.registerAdapter(first.adapter);await first.adapter.start(host);
 const input=await host.ingest(inboundEvent({text:'accepted',nextCursor:10}));
 fake.appendSessionEvent(input.sessionId,{type:'turn/start',data:{turn:0}});await settle();
 const stopping=host.unregister();await pause.promise;
 assert.equal(host.lifecycle().phase,'draining');
 assert.equal((await host.ingest(inboundEvent({text:'new input',nextCursor:20}))).status,'failed');
 fake.appendSessionEvent(input.sessionId,{type:'assistant/message',data:{turn:0,message:{content:[{type:'text',text:'drained final'}]}}});
 fake.appendSessionEvent(input.sessionId,{type:'turn/end',data:{turn:0,reason:{kind:'completed'}}});
 await stopping;assert.equal(host.lifecycle().phase,'stopped');assert.equal(host.cursor.get(),10);
 assert.ok(first.outbox.some(row=>row.text==='drained final'));
 const ledger=JSON.parse(readFileSync(join(fake.home,'channels/telegram/ledger.json'),'utf8')).entries;
 assert.equal(ledger.at(-1).state,'final');assert.equal(ledger.at(-1).tombstone,undefined);
 const next=createFakeAdapter(),fresh=core.registerAdapter(next.adapter);await next.adapter.start(fresh);
 assert.equal((await fresh.ingest(inboundEvent({text:'same session'}))).sessionId,input.sessionId);
});

test('同 ID 重装撤销旧通道票据，其他通道票据和全局命令仍可使用',async t=>{
 const {core}=setup(t);let called=0;
 core.registerCallback('reload:',()=>{called++;return 'ok';});
 core.registerCommand({name:'reload_sample',description:'重载票据测试',handler:async ctx=>ctx.reply('confirm',[[{label:'ok',data:ctx.createCallback('reload:')}]] )});
 const first=createFakeAdapter(),host=core.registerAdapter(first.adapter);await first.adapter.start(host);
 const other=createFakeAdapter({id:'wecom'}),wx=core.registerAdapter(other.adapter);await other.adapter.start(wx);
 await host.ingest(inboundEvent({text:'/reload_sample'}));await wx.ingest(inboundEvent({channel:'wecom',text:'/reload_sample'}));
 const old=first.outbox.at(-1).buttons[0][0].data,kept=other.outbox.at(-1).buttons[0][0].data;
 await host.unregister();
 const next=createFakeAdapter(),fresh=core.registerAdapter(next.adapter);await next.adapter.start(fresh);
 await fresh.ingest(inboundEvent({kind:'callback',text:'',callback:{id:'old',data:old}}));assert.equal(called,0);
 await wx.ingest(inboundEvent({channel:'wecom',kind:'callback',text:'',callback:{id:'other',data:kept}}));assert.equal(called,1);
 await fresh.ingest(inboundEvent({text:'/reload_sample'}));
 await fresh.ingest(inboundEvent({kind:'callback',text:'',callback:{id:'fresh',data:next.outbox.at(-1).buttons[0][0].data}}));assert.equal(called,2);
});

test('企微回调初始化失败释放真实核心注册，可重新挂载同 ID',async t=>{
 const {fake,core}=setup(t),listener=createServer();
 await new Promise(resolve=>listener.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>listener.close(resolve)));
 applyWecom(fake.ctx,{home:fake.home,mode:'bridge',port:listener.address().port,bridgeSendUrl:'http://127.0.0.1:9/send',allowedUsers:['7']});
 await eventually(()=>fake.logs.some(row=>row.includes('EADDRINUSE')));
 await eventually(()=>!core.adapterLifecycles().some(row=>row.id==='wecom'));
 const next=createFakeAdapter({id:'wecom'}),host=core.registerAdapter(next.adapter);await next.adapter.start(host);
 assert.equal(host.lifecycle().epoch,2);assert.equal((await host.ingest(inboundEvent({channel:'wecom',text:'/help'}))).status,'command');
});
