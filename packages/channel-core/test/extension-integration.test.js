import assert from 'node:assert/strict';
import { it } from 'node:test';
import { apply } from './support/apply-core.js';
import { createFakeAdapter,createFakeDsh } from './support/fake-dsh.js';
import { inboundEvent } from './support/core.js';
import { eventually,settle } from './support/wait.js';

async function harness(t,{owners={},declared=['7'],account='default',config={}}={}) {
  const fake=createFakeDsh();
  apply(fake.ctx,{home:fake.home,owners,typingIntervalMs:0,pushIdentityDiff:false,rate:{perMinute:6000,burst:100},...config});
  t.after(()=>fake.dispose());
  const core=fake.ctx.get('channelCore'),transport=createFakeAdapter();
  const menus=[];
  const adapter={...transport.adapter,account,owners:declared,setCommandMenu:async rows=>{menus.push(rows.map(row=>row.name));return rows.length;}};
  const host=core.registerAdapter(adapter);
  await adapter.start(host);
  return {fake,core,transport,host,menus,adapter};
}

it('动态命令同时进入 /help、解析和菜单，注销后恢复普通文本处理',async t=>{
  const {core,host,transport,menus,fake}=await harness(t);
  let called=0;
  const remove=core.registerCommand({name:'sample',description:'示例命令',input:'[内容]',handler:context=>{called++;return '扩展回答 '+context.command.args;}});
  await host.ingest(inboundEvent({text:'/sample 内容'}));
  assert.equal(called,1);assert.equal(fake.prompts.length,0);
  assert.match(transport.outbox.at(-1).text,/扩展回答 内容/u);
  await host.ingest(inboundEvent({text:'/help sample'}));
  assert.match(transport.outbox.at(-1).text,/sample \[内容\]/u);
  await eventually(()=>menus.at(-1)?.includes('sample'));
  remove();remove();
  await eventually(()=>menus.length>1&&!menus.at(-1).includes('sample'));
  await host.ingest(inboundEvent({text:'/sample 内容'}));
  assert.equal(called,1);assert.equal(fake.prompts.length,1);
});

it('any 命令仍受 owner 门禁，entry/notify/owner 保留管理权限要求',async t=>{
  const {core,host}=await harness(t,{declared:['7','8']});
  const calls=[];
  for(const permission of ['any','entry','notify','owner'])core.registerCommand({name:'sample_'+permission,description:'示例权限',permission,handler:()=>{calls.push(permission);}});
  assert.equal((await host.ingest(inboundEvent({text:'/sample_any',userId:'9'}))).status,'denied');
  await host.ingest(inboundEvent({text:'/sample_any',userId:'7'}));
  for(const permission of ['entry','notify','owner'])await host.ingest(inboundEvent({text:'/sample_'+permission,userId:'7',chatType:'supergroup'}));
  assert.deepEqual(calls,['any']);
});

it('核心 owners 显式空数组优先于适配器声明',async t=>{
  const {host,fake}=await harness(t,{owners:{telegram:[]},declared:['7']});
  assert.equal((await host.ingest(inboundEvent())).status,'denied');
  assert.equal(fake.prompts.length,0);
});

it('核心非空白名单覆盖适配器声明，并隔离注册账号',async t=>{
  const {host}=await harness(t,{owners:{telegram:['7']},declared:['8']});
  assert.equal((await host.ingest(inboundEvent({userId:'8'}))).status,'denied');
  assert.equal((await host.ingest(inboundEvent({account:'other'}))).status,'denied');
  assert.equal((await host.ingest(inboundEvent())).status,'accepted');
});

it('回调由核心认领、ack 和审计；重复点击不二次执行',async t=>{
  const {core,host,transport,fake}=await harness(t);
  let called=0;
  core.registerCallback('sample:',context=>{called++;assert.deepEqual(context.payload,{value:1});return '已完成';});
  core.registerCommand({name:'sample',description:'示例按钮',handler:async context=>{
    await context.reply('确认操作',[[{label:'确认',data:context.createCallback('sample:',{value:1})}]]);
  }});
  await host.ingest(inboundEvent({text:'/sample'}));
  const data=transport.outbox.at(-1).buttons[0][0].data;
  for(let index=0;index<2;index++)await host.ingest(inboundEvent({kind:'callback',text:'',callback:{id:'click-'+index,data}}));
  assert.equal(called,1);assert.equal(transport.acks.length,2);assert.equal(fake.prompts.length,0);
});

it('附件准备后执行转换，重复收据不再次调用，注销转换后恢复原文',async t=>{
  const {core,host,fake}=await harness(t);
  let prepared=false,calls=0;
  const remove=core.registerInboundTransform({id:'sample',transform:(input,context)=>{
    calls++;assert.equal(prepared,true);assert.ok(Object.isFrozen(context.event));
    return {text:input.text+' 已转换'};
  }});
  const event=inboundEvent({text:'原文'});
  await host.ingest(event,{prepareAttachments:async()=>{prepared=true;}});
  await host.ingest(event);
  assert.equal(calls,1);assert.equal(fake.prompts[0].content[0].text,'原文 已转换');
  remove();await host.ingest(inboundEvent({text:'原文'}));
  assert.equal(fake.prompts.at(-1).content[0].text,'原文');
});

it('白名单撤销立即停止原 owner 的后续投递，仍允许其他 owner 输入',async t=>{
  const {host,transport,fake}=await harness(t,{declared:['7','8']});
  const {sessionId}=await host.ingest(inboundEvent());
  fake.appendSessionEvent(sessionId,{type:'turn/start',data:{turn:0}});
  await settle();
  await host.updateOwners(['8']);
  const before=transport.outbox.length;
  fake.appendSessionEvent(sessionId,{type:'assistant/message',data:{turn:0,message:{content:[{type:'text',text:'原会话结果'}]}}});
  fake.appendSessionEvent(sessionId,{type:'turn/end',data:{turn:0,reason:{kind:'completed'}}});
  await settle();assert.equal(transport.outbox.length,before);
  assert.equal((await host.ingest(inboundEvent({userId:'7'}))).status,'denied');
  assert.equal((await host.ingest(inboundEvent({userId:'8'}))).status,'accepted');
});

it('适配器注销后允许同 ID 重新注册，旧 host 不推进游标、不删除新实例',async t=>{
  const {core,host,transport}=await harness(t);
  const first=host.unregister();assert.equal(host.unregister(),first);await first;
  const next=core.registerAdapter({...transport.adapter,owners:['7']});
  await host.unregister();
  assert.equal((await host.ingest(inboundEvent({nextCursor:999999}))).status,'failed');
  assert.notEqual(next.cursor.get(),999999);
  assert.equal((await next.ingest(inboundEvent())).status,'accepted');
  await next.unregister();
});

it('只读绑定查询与出站解析扩展支持注册、拒投和注销后的会话回退',async t=>{
  const {core,host,transport,fake}=await harness(t);
  const {sessionId}=await host.ingest(inboundEvent());
  const binding=core.resolveMessageBinding(sessionId);
  assert.ok(Object.isFrozen(binding.entry));assert.equal(binding.stores,undefined);
  let source;
  const remove=core.registerOutboundRouteResolver({id:'sample',resolve:context=>{source=context.source;return {status:'denied',reason:'当前暂停'};}});
  fake.appendSessionEvent(sessionId,{type:'turn/start',data:{turn:0}});
  fake.appendSessionEvent(sessionId,{type:'assistant/message',data:{turn:0,message:{content:[{type:'text',text:'第一轮'}]}}});
  fake.appendSessionEvent(sessionId,{type:'turn/end',data:{turn:0,reason:{kind:'completed'}}});
  await settle();assert.equal(source,'user');assert.equal(transport.outbox.length,0);
  remove();
  fake.appendSessionEvent(sessionId,{type:'turn/start',data:{turn:1}});
  fake.appendSessionEvent(sessionId,{type:'assistant/message',data:{turn:1,message:{content:[{type:'text',text:'恢复后输出'}]}}});
  fake.appendSessionEvent(sessionId,{type:'turn/end',data:{turn:1,reason:{kind:'completed'}}});
  await eventually(()=>transport.outbox.some(row=>row.text.includes('恢复后输出')));
});

it('调度解析器可选择独立入口，注销后不再改投默认通知，且始终保留 unattended 分类',async t=>{
  const {core,host,transport,fake}=await harness(t,{config:{notifyRoute:'telegram:42'}});
  await host.ingest(inboundEvent());
  assert.equal(core.inFlightCount(),1);
  fake.makeSession('scheduled');
  const remove=core.registerOutboundRouteResolver({id:'sample',resolve:context=>context.source==='schedule'
    ? {status:'resolved',route:{channel:'telegram',account:'default',chatId:'99',owner:'7'}} : {status:'not-applicable'}});
  async function scheduledTurn(turn,text) {
    fake.appendSessionEvent('scheduled',{type:'user/message',data:{source:{kind:'schedule'},content:[{type:'text',text:'[SCHEDULE REMINDER]\nThis is a scheduled message from the user\nschedule_id_json: "task"\noccurrence_at: 2026-01-01T00:00:00.000Z\nreminder_prompt_json: "提醒"'}]}});
    fake.appendSessionEvent('scheduled',{type:'turn/start',data:{turn}});
    fake.appendSessionEvent('scheduled',{type:'assistant/message',data:{turn,message:{content:[{type:'text',text}]}}});
    fake.appendSessionEvent('scheduled',{type:'turn/end',data:{turn,reason:{kind:'completed'}}});
    if(turn===0)await eventually(()=>transport.outbox.some(row=>row.text.includes(text)));
    else await settle(8);
  }
  await scheduledTurn(0,'扩展入口输出');
  assert.equal(transport.outbox.find(row=>row.text.includes('扩展入口输出')).chatId,'99');
  assert.equal(core.inFlightCount(),1);
  remove();await scheduledTurn(1,'默认通知输出');
  assert.equal(transport.outbox.some(row=>row.text.includes('默认通知输出')),false);
  assert.equal(core.inFlightCount(),1);
});

it('解析器拒投时不会降级至已设置的默认通知',async t=>{
  const {core,host,transport,fake}=await harness(t,{config:{notifyRoute:'telegram:42'}});
  await host.ingest(inboundEvent());fake.makeSession('scheduled');
  core.registerOutboundRouteResolver({id:'paused',resolve:()=>({status:'denied',reason:'任务已暂停'})});
  fake.appendSessionEvent('scheduled',{type:'user/message',data:{source:{kind:'schedule'},content:[{type:'text',text:'[SCHEDULE REMINDER]\nThis is a scheduled message from the user\nschedule_id_json: "task"\noccurrence_at: 2026-01-01T00:00:00.000Z\nreminder_prompt_json: "提醒"'}]}});
  fake.appendSessionEvent('scheduled',{type:'turn/start',data:{turn:0}});
  fake.appendSessionEvent('scheduled',{type:'assistant/message',data:{turn:0,message:{content:[{type:'text',text:'暂停输出'}]}}});
  fake.appendSessionEvent('scheduled',{type:'turn/end',data:{turn:0,reason:{kind:'completed'}}});
  await settle();assert.equal(transport.outbox.length,0);assert.equal(core.inFlightCount(),1);
});
