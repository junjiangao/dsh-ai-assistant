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

test('通道注销时在 stopping 之前就把 👀 收干净',async t=>{
 const {core}=setup(t);
 const first=createFakeAdapter(),host=core.registerAdapter(first.adapter);await first.adapter.start(host);
 /** 记下每一次表情动作发生时的生命周期阶段。 @type {Array<{emoji:string|null,phase:string}>} */
 const seen=[];
 first.adapter.react=async(chat,messageId,emoji)=>{seen.push({emoji,phase:host.lifecycle().phase});first.reactions.push({chatId:chat.chatId,messageId,emoji});};
 // 这条消息已经贴了 👀、还排在队列里没被认领：只有通道注销这条路能替它清。
 await host.ingest(inboundEvent({text:'在途',telegram:{messageId:'m-99'}}));
 await eventually(()=>seen.length===1);
 assert.deepEqual(seen.map(row=>row.emoji),['👀']);
 await host.unregister();
 assert.deepEqual(seen.map(row=>row.emoji),['👀',null],'注销时撤掉，不被 stopping 拦下');
 assert.equal(seen[1].phase,'active','撤销必须发生在 lifecycle.stop() 之前');
});

test('多 owner 群里发起人被撤权时，已认领的回执也要撤掉',async t=>{
 // 不写核心配置的 owners：多 owner 来自适配器声明，后续由 updateOwners 改写（与真实"群里多人"一致）。
 const {fake,core}=setup(t,{owners:{}});
 const first=createFakeAdapter();first.adapter.owners=['7','8'];
 const host=core.registerAdapter(first.adapter);await first.adapter.start(host);
 const byOwner=await host.ingest(inboundEvent({text:'建会话',rawId:'200',nextCursor:200,telegram:{messageId:'m-7'}}));
 const sessionId=byOwner.sessionId;
 const byOther=await host.ingest(inboundEvent({text:'插一句',userId:'8',rawId:'201',nextCursor:201,telegram:{messageId:'m-8'}}));
 assert.equal(byOther.sessionId,sessionId,'同一个群共用一条路由');
 // 两人的输入都被认领进同一个回合：回执挂在同一条投递上。
 for(const rpcId of ['telegram:200','telegram:201'])fake.dispatchAgentEvent('agent/inbox/claimed',{agent:{id:sessionId},message:{source:{rpcId,kind:'user'}},turn:0});
 await eventually(()=>first.reactions.length===2);
 await host.updateOwners(['7']);
 await eventually(()=>first.reactions.length===3);
 assert.deepEqual(first.reactions.map(row=>[row.messageId,row.emoji]),[['m-7','👀'],['m-8','👀'],['m-8',null]],'只撤被撤权那个人发起的那条');
 await host.unregister();
});

test('注销清理期间到达的新输入不再贴新的 👀',async t=>{
 const {core}=setup(t);
 const first=createFakeAdapter(),host=core.registerAdapter(first.adapter);await first.adapter.start(host);
 /** @type {Array<{messageId:string,emoji:string|null}>} */
 const seen=[];
 first.adapter.react=async(chat,messageId,emoji)=>{seen.push({messageId,emoji});await new Promise(resolve=>setTimeout(resolve,5));};
 await host.ingest(inboundEvent({rawId:'400',nextCursor:400,telegram:{messageId:'m-400'}}));
 const stopping=host.unregister();
 const late=await host.ingest(inboundEvent({rawId:'401',nextCursor:401,telegram:{messageId:'m-401'}}));
 assert.equal(late.status,'failed');
 await stopping;
 assert.deepEqual(seen.filter(row=>row.messageId==='m-401'),[],'在途新输入既不贴也不撤');
 assert.deepEqual(seen.map(row=>row.emoji),['👀',null]);
});

test('注销等到正在飞的 👀 落地后再撤，且仍在活跃代次内',async t=>{
 const {fake,core}=setup(t);
 const first=createFakeAdapter(),host=core.registerAdapter(first.adapter);await first.adapter.start(host);
 /** @type {Array<{emoji:string|null,phase:string}>} */
 const seen=[];
 // 添加比撤销慢：clear() 必须等它落地，再在同一活跃代次里补撤 null。
 first.adapter.react=async(chat,messageId,emoji)=>{
   if(emoji!==null)await new Promise(resolve=>setTimeout(resolve,5));
   seen.push({emoji,phase:host.lifecycle().phase});
 };
 const input=await host.ingest(inboundEvent({rawId:'300',nextCursor:300,telegram:{messageId:'m-300'}}));
 fake.dispatchAgentEvent('agent/inbox/claimed',{agent:{id:input.sessionId},message:{source:{rpcId:'telegram:300',kind:'user'}},turn:0});
 await host.unregister();
 assert.deepEqual(seen.map(row=>row.emoji),['👀',null],'添加完成后补撤');
 assert.equal(seen[1].phase,'active','撤销必须仍在活跃代次内完成');
});

test('核心整体 teardown 同样撤掉已贴出的 👀',async t=>{
 const {fake,core}=setup(t);
 const first=createFakeAdapter(),host=core.registerAdapter(first.adapter);await first.adapter.start(host);
 await host.ingest(inboundEvent({rawId:'500',nextCursor:500,telegram:{messageId:'m-500'}}));
 await eventually(()=>first.reactions.length===1);
 await fake.dispose();
 await eventually(()=>first.reactions.length===2,'teardown 后撤 👀');
 assert.deepEqual(first.reactions.map(row=>row.emoji),['👀',null]);
});

test('同进程注销后重新注册同名通道，回执表情恢复正常',async t=>{
 const {core}=setup(t);
 const first=createFakeAdapter(),host=core.registerAdapter(first.adapter);await first.adapter.start(host);
 await host.ingest(inboundEvent({rawId:'600',nextCursor:600,telegram:{messageId:'m-600'}}));
 await eventually(()=>first.reactions.length===1);
 await host.unregister();
 const next=createFakeAdapter(),fresh=core.registerAdapter(next.adapter);await next.adapter.start(fresh);
 // 上一代停服留下的关闭标记必须被清掉，否则这里永远贴不出 👀。
 await fresh.ingest(inboundEvent({rawId:'601',nextCursor:601,telegram:{messageId:'m-601'}}));
 await eventually(()=>next.reactions.length===1,'重注册后贴 👀');
 await fresh.unregister();
 assert.deepEqual(next.reactions.map(row=>[row.messageId,row.emoji]),[['m-601','👀'],['m-601',null]]);
});

test('adapter.pause 卡住也不拖住注销，且同一代次只调一次',async t=>{
 const {core}=setup(t);
 const first=createFakeAdapter(),host=core.registerAdapter(first.adapter);await first.adapter.start(host);
 let paused=0;
 /** @type {Promise<void>} */
 let release;
 first.adapter.pause=()=>{paused+=1;return new Promise(resolve=>{release=resolve;});};
 await host.ingest(inboundEvent({rawId:'900',nextCursor:900}));
 const stopping=host.unregister();
 await eventually(()=>host.lifecycle().phase==='draining','注销不能被 pause 卡在 active');
 await stopping;
 assert.equal(host.lifecycle().phase,'stopped');
 assert.equal(paused,1,'同一代次的 pause 只调一次');
 release?.();
});

test('注销发起瞬间已在排队等准入的入站，事后不会再贴出新的 👀',async t=>{
 const {core}=setup(t);
 const first=createFakeAdapter(),host=core.registerAdapter(first.adapter);await first.adapter.start(host);
 /** @type {Array<{messageId:string,emoji:string|null}>} */
 const seen=[];
 first.adapter.react=async(chat,messageId,emoji)=>{seen.push({messageId,emoji});};
 let enter,gate;
 const entered=new Promise(resolve=>{enter=resolve;});
 const blocker=new Promise(resolve=>{gate=resolve;});
 const remove=core.registerInboundTransform({id:'slow',transform:async(input)=>{
   if(input.text==='慢'){enter();await blocker;}
   return input;
 }});
 // 第一条占住入口队列，第二条已经排在它后面等准入。
 const slow=host.ingest(inboundEvent({text:'慢',rawId:'910',nextCursor:910,telegram:{messageId:'m-910'}}));
 await entered;
 const queued=host.ingest(inboundEvent({text:'排队',rawId:'911',nextCursor:911,telegram:{messageId:'m-911'}}));
 const stopping=host.unregister();
 gate?.();
 await slow.catch(()=>undefined);
 const late=await queued;
 assert.equal(late.status,'failed');
 await stopping;
 assert.deepEqual(seen.filter(row=>row.messageId==='m-911'),[],'排队的那条既不贴也不撤');
 remove();
});

test('旧代次迟到的撤表情不会误撤刚重注册的新代次',async t=>{
 const {fake,core}=setup(t);
 const first=createFakeAdapter(),host=core.registerAdapter(first.adapter);await first.adapter.start(host);
 /** 旧代次的添加一直卡着：清理只能等到超时封口。 */
 let release,blocked;
 const gate=new Promise(resolve=>{blocked=resolve;});
 /** @type {Array<{messageId:string,emoji:string|null}>} */
 const oldCalls=[];
 first.adapter.react=async(chat,messageId,emoji)=>{oldCalls.push({messageId,emoji});if(emoji!==null)await gate;};
 const input=await host.ingest(inboundEvent({rawId:'920',nextCursor:920,telegram:{messageId:'m-old'}}));
 fake.dispatchAgentEvent('agent/inbox/claimed',{agent:{id:input.sessionId},message:{source:{rpcId:'telegram:920',kind:'user'}},turn:0});
 await settle(20);
 release=blocked;
 await host.unregister();
 assert.deepEqual(oldCalls.map(row=>row.emoji),['👀'],'旧句柄还卡在添加里');
 // 同进程立刻重注册同名通道：新代次贴出新的 👀。
 const next=createFakeAdapter(),fresh=core.registerAdapter(next.adapter);await next.adapter.start(fresh);
 await fresh.ingest(inboundEvent({rawId:'921',nextCursor:921,telegram:{messageId:'m-new'}}));
 await eventually(()=>next.reactions.length===1,'新代次贴 👀');
 release();
 await settle(50);
 assert.deepEqual(next.reactions.map(row=>[row.messageId,row.emoji]),[['m-new','👀']],'新代次绝不收到新的 null');
 assert.equal(oldCalls.some(row=>row.messageId==='m-new'),false);
 await fresh.unregister();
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
 // 停服入口先停收新入站并清回执（此时仍是 active），随后才进入 draining。
 await eventually(()=>host.lifecycle().phase==='draining');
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
