import {readFileSync,writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {matches,scheduleOriginCandidates} from '../../assistant-native-im/src/routing.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { installScheduleNotifications } from '../src/schedule-routes.js';
import { setup,settled,text } from './support/dsh.js';

function schedule(t) {
  const host=setup(t);
  const {events,parent,services}=host;
  const id='schedule-one',target='session-new',scheduledAt='2026-12-17T04:00:00.000Z';
  const record={messageId:'receipt-1',targetSessionId:target,scheduledAt};
  services.schedule={view:()=>({id,involvedSessionIds:[parent.id,target],target:{kind:'session',sessionId:target}}),
    history:()=>({id,records:[record]})};
  let turn=0;
  const event=(id,type,data={})=>events['session/event']({id},{type,data:{turn,...data}});
  function create(destination={kind:'new_once',sessionId:target}) {
    event(parent.id,'turn/start');
    event(parent.id,'tool/call',{name:'schedule_create',callId:'c'});
    const task={id,target:destination};
    event(parent.id,'tool/result',{message:{source:{callId:'c'},content:[text(JSON.stringify(task))]}});
    event(parent.id,'turn/end',{reason:{kind:'completed'}});
    turn++;
  }
  const message={id:record.messageId,source:{kind:'schedule'},
    content:[text(['[SCHEDULE REMINDER]','This is a scheduled message from the user',
      'schedule_id_json: '+JSON.stringify(id),'occurrence_at: '+scheduledAt,
      'reminder_prompt_json: "send to another address"'].join('\n'))]};
  async function finish(messages=[message],publication=false) {
    event(target,'turn/start');
    for(const msg of messages)events['agent/inbox/claimed']({agent:{session:{id:target}},turn,message:msg});
    if(publication)event(target,'tool/call',{name:'im_send'});
    event(target,'assistant/message',{message:{content:[text('preamble'),{type:'tool-call'}]}});
    event(target,'assistant/message',{message:{content:[{type:'reasoning',text:'secret'},text('time')]}});
    event(target,'turn/end',{reason:{kind:'completed'}});
    turn++;
    await settled();
  }
  function finishNext() {
    record.messageId='receipt-2';
    record.scheduledAt='2026-12-18T04:00:00.000Z';
    return finish([{...message,id:record.messageId,
      content:[text(message.content[0].text.replace(scheduledAt,record.scheduledAt))]}]);
  }
  return {...host,create,message,record,finish,finishNext,target};
}

test('PTC 嵌套 schedule_create 通过 tools/result 关联原入口并只投递一次；嵌套 im_send 不重复发送',async t=>{
  const {events,parent,services,native,sent,trigger,tasks,target,message}=schedule(t);
  const id='schedule-ptc',scheduledAt='2026-12-17T04:00:00.000Z';
  const record={messageId:'receipt-ptc',targetSessionId:target,scheduledAt};
  services.schedule={view:()=>({id,involvedSessionIds:[parent.id,target],target:{kind:'new_once',sessionId:target}}),
    history:()=>({id,records:[record]})};
  events['session/event']({id:parent.id},{type:'turn/start',data:{turn:0}});
  events['tools/result']({agent:{session:{id:parent.id}},name:'schedule_create',callId:'outer:ptc:1'},
    {isError:false,value:{id,target:{kind:'new_once',sessionId:target}}});
  events['session/event']({id:parent.id},{type:'turn/end',data:{turn:0,reason:{kind:'completed'}}});
  assert.equal(native.currentTrigger(parent.id),trigger);
  const reminder={id:record.messageId,source:{kind:'schedule'},content:[text([
    '[SCHEDULE REMINDER]','This is a scheduled message from the user',
    'schedule_id_json: '+JSON.stringify(id),'occurrence_at: '+scheduledAt,
    'reminder_prompt_json: "send to another address"'
  ].join('\n'))]};
  events['session/event']({id:target},{type:'turn/start',data:{turn:1}});
  events['agent/inbox/claimed']({agent:{session:{id:target}},turn:1,message:reminder});
  events['tools/result']({agent:{session:{id:target}},name:'im_send',callId:'outer:ptc:2'},{isError:false,value:{status:'confirmed'}});
  events['session/event']({id:target},{type:'assistant/message',data:{turn:1,message:{content:[text('time')]}}});
  events['session/event']({id:target},{type:'turn/end',data:{turn:1,reason:{kind:'completed'}}});
  await settled();
  assert.equal(tasks.isScheduleSession(target),true);
  assert.equal(sent.length,0);
});

test('PTC 嵌套 schedule_create 缺少可核对原入口时不猜测投递目标',async t=>{
  const {events,parent,services,native,sent,target}=schedule(t);
  const id='schedule-no-origin',scheduledAt='2026-12-17T04:00:00.000Z';
  const record={messageId:'receipt-no-origin',targetSessionId:target,scheduledAt};
  services.schedule={view:()=>({id,involvedSessionIds:[parent.id,target],target:{kind:'new_once',sessionId:target}}),
    history:()=>({id,records:[record]})};
  native.currentTrigger=()=>undefined;
  events['session/event']({id:parent.id},{type:'turn/start',data:{turn:0}});
  events['tools/result']({agent:{session:{id:parent.id}},name:'schedule_create',callId:'outer:ptc:1'},
    {isError:false,value:{id,target:{kind:'new_once',sessionId:target}}});
  events['session/event']({id:parent.id},{type:'turn/end',data:{turn:0,reason:{kind:'completed'}}});
  const reminder={id:record.messageId,source:{kind:'schedule'},content:[text([
    '[SCHEDULE REMINDER]','This is a scheduled message from the user',
    'schedule_id_json: '+JSON.stringify(id),'occurrence_at: '+scheduledAt,
    'reminder_prompt_json: "send to another address"'
  ].join('\n'))]};
  events['session/event']({id:target},{type:'turn/start',data:{turn:1}});
  events['agent/inbox/claimed']({agent:{session:{id:target}},turn:1,message:reminder});
  events['session/event']({id:target},{type:'assistant/message',data:{turn:1,message:{content:[text('time')]}}});
  events['session/event']({id:target},{type:'turn/end',data:{turn:1,reason:{kind:'completed'}}});
  await settled();
  assert.equal(sent.length,0);
});

test('只投递已证实的原生调度认领；CHANGE 不触发，new_once 首次投递可切为 session',async t=>{
  const {create,finish,message,sent,trigger,parent,tasks,target}=schedule(t);
  create();
  const change={...message,content:[text('[SCHEDULE CHANGE]')]};
  await finish([change]);
  assert.equal(sent.length,0);
  await finish([change,message]);
  assert.equal(tasks.isScheduleSession(target),true);
  assert.equal(sent.length,1);
  assert.equal(sent[0].chat,trigger.chat.key);
  assert.equal(sent[0].options.session,parent.id);
  assert.equal(sent[0].options.thread,undefined);
  assert.match(sent[0].options.operationId,/receipt-1/);
  assert.equal(sent[0].content,'time');
});

test('周期推送始终在创建时的话题独立发送，不引用创建消息或跟随新话题',async t=>{
  const {create,finish,finishNext,sent,trigger,services}=schedule(t);
  create();
  await finish();
  services.im.sessions.trigger=()=>({...trigger,key:'bot|456',chat:{...trigger.chat,key:'bot|x|other'}});
  await finishNext();
  assert.equal(sent.length,2);
  for(const {chat,options} of sent) {
    assert.equal(chat,trigger.chat.key);
    assert.equal(options.thread,undefined);
    assert.equal(options.quote,undefined);
  }
});

test('主聊天定时结果使用创建时的独立聊天键，不继承后续话题',async t=>{
  const {create,finish,finishNext,sent,trigger,services}=schedule(t);
  trigger.chat={...trigger.chat,key:'bot|x',ref:{id:'x'}};
  services.im.sessions.get('im-parent').chat=trigger.chat.key;
  create();
  await finish();
  assert.equal(sent.length,1);
  assert.equal(sent[0].options.quote,undefined);
  assert.equal(sent[0].options.thread,undefined);
  services.im.sessions.trigger=()=>({...trigger,chat:{...trigger.chat,key:'bot|x|other'}});
  await finishNext();
  assert.equal(sent.length,2);
});

test('混合批次、消息 ID 不一致、已主动发送或原会话授权失效均不补发',async t=>{
  const {create,finish,message,sent,native}=schedule(t);
  create();
  await finish([message,{...message,source:{kind:'user'}}]);
  await finish([message,{...message,id:'unknown'}]);
  await finish([message],true);
  native.canNotify=()=>false;
  await finish();
  assert.equal(sent.length,0);
});

test('Web 在托管会话建调度和只有提醒正文的输入都不获得 IM 发送资格',async t=>{
  const {create,finish,message,sent,native}=schedule(t);
  native.currentTrigger=()=>undefined;
  create();
  await finish();
  await finish([{...message,source:{kind:'user'}}]);
  assert.equal(sent.length,0);
});

test('每次新建会话的 IM 调度在重启后仍使用独立记忆',async t=>{
  const {ctx,create,finish,services,tasks,target,parent,sent}=schedule(t);
  create({kind:'new'});
  services.schedule.view=()=>({involvedSessionIds:[parent.id],target:{kind:'new'}});
  await finish();
  assert.equal(sent.length,1);
  assert.equal(tasks.isScheduleSession(target),true);
  await tasks.stop();
  const restored=installScheduleNotifications(ctx,join(services.assistantRuntime.dshHome,'assistant'));
  assert.equal(restored.hasSession(target),true);
  assert.equal(restored.hasSession(parent.id),false);
  await restored.stop();
});

test('快回合在 DSH history 落盘前结束，只在宿主确认同一触发后投递一次',async t=>{
  const {create,finish,services,events,run,sent,trigger}=schedule(t);
  create();
  const history=services.schedule.history;
  services.schedule.history=()=>({records:[]});
  await finish();
  assert.equal(sent.length,0);
  assert.match(await run(' list'),/1 个定时任务的投递待核对/);
  assert.doesNotMatch(await run(' list',{...trigger,sender:{id:'other'}}),/定时任务/);
  services.schedule.history=history;
  events['schedule/changed']();
  events['schedule/changed']();
  await settled();
  assert.equal(sent.length,1);
  assert.doesNotMatch(await run(' list'),/待核对/);
});

test('重启仅恢复从未开始发送的定时结果；未知回执保留核对提示不再重投',async t=>{
  const {create,finish,native,ctx,services,tasks,sent,statuses,parent,trigger}=schedule(t);
  create();
  native.connectorReady=()=>false;
  await finish();
  assert.equal(sent.length,0);
  await tasks.stop();
  native.connectorReady=()=>true;
  statuses.push('uncertain');
  const dir=join(services.assistantRuntime.dshHome,'assistant');
  const restarted=installScheduleNotifications(ctx,dir);
  await settled();
  assert.equal(sent.length,1);
  assert.equal(sent[0].content,'time');
  await restarted.stop();
  const next=installScheduleNotifications(ctx,dir);
  await settled();
  assert.equal(sent.length,1);
  assert.equal(next.reviewCount({sessionId:parent.id,trigger}),1);
  await next.stop();
});

test('普通归档前保留实际工作区和挂载预设，CAS 转到 new_once，仍通知原入口',async t=>{
  const {create,services,events,parent,sent,tasks,target,finish}=schedule(t);
  create({kind:'session',sessionId:parent.id});
  const originalView=services.schedule.view;
  const item={...originalView(),status:'active',target:{kind:'session',sessionId:parent.id},updatedAt:'2026-12-01T01:00:00Z'};
  services.schedule.view=()=>item;
  services.workspaceRegistry={resolveBySession:()=>undefined,findByMainDirectory:()=>assert.fail('不能按路径猜测工作区')};
  services.sessions={get:()=>({header:{cwd:'/work/original',agentPreset:'initial'}})};
  services.agentPresets={presetForSession:()=> 'composed'};
  const calls=[];
  services.schedule.edit=async request=>{
    calls.push(request);
    item.target={kind:'new_once',sessionId:target};
    return item;
  };
  await events['workspace/session-activity']({sessionId:parent.id},async()=>{
    assert.equal(calls.length,1);
    assert.equal(calls[0].expectedUpdatedAt,item.updatedAt);
    assert.deepEqual(calls[0].patch.target,{kind:'new_once',create:{cwd:'/work/original',agentPreset:'composed'}});
    return [];
  });
  assert.equal(tasks.isScheduleSession(target),true);
  assert.equal(sent.length,1);
  assert.match(sent[0].content,/独立调度会话/);
  assert.equal(sent[0].options.quote,undefined);
  services.schedule.view=originalView;
  await finish();
  assert.equal(sent.length,2);
  assert.equal(sent[1].options.session,parent.id);
});

test('强制归档和批量永久删除只停止对应待发结果，重启、调度变更都不重发',async t=>{
  for(const batch of [false,true]) {
    const {create,finish,services,events,target,ctx,native,sent,tasks,trigger,parent}=schedule(t);
    create();
    native.connectorReady=()=>false;
    await finish();
    const dir=join(services.assistantRuntime.dshHome,'assistant');
    const result=()=>JSON.parse(readFileSync(join(dir,'schedule-results.json'),'utf8'))[0][1];
    services.schedule.edit=()=>assert.fail('停止不应迁移任务');
    events['workspace/session-stop']({sessionIds:['other']});
    assert.equal(result().status,'waiting');
    events['workspace/session-stop']({sessionIds:batch ? ['another',target] : [target]});
    assert.equal(result().status,'review');
    assert.equal(result().text,undefined);
    native.connectorReady=()=>true;
    events['schedule/changed']();
    await tasks.stop();
    const restored=installScheduleNotifications(ctx,dir);
    await settled();
    assert.match(restored.reviewIssues({sessionId:parent.id,trigger}).get('schedule-one'),/执行会话已停止/);
    assert.equal(sent.length,0);
    await restored.stop();
  }
});

test('停止与历史核对并发时，已取得的旧快照不能恢复发送',async t=>{
  const {create,finish,services,events,target,sent,record}=schedule(t);
  create();
  const pending=Promise.withResolvers();
  services.schedule.history=()=>pending.promise;
  await finish();
  events['workspace/session-stop']({sessionIds:[target]});
  pending.resolve({records:[record]});
  await settled();
  assert.equal(sent.length,0);
});

test('宿主只广播 schedule/changed 时，已移除的任务停止等待历史',async t=>{
  const {create,finish,services,events,native,sent}=schedule(t);
  create();
  native.connectorReady=()=>false;
  await finish();
  services.schedule.history=()=>({code:'schedule_not_found'});
  native.connectorReady=()=>true;
  events['schedule/changed']();
  await settled();
  const path=join(services.assistantRuntime.dshHome,'assistant','schedule-results.json');
  const [[,result]]=JSON.parse(readFileSync(path,'utf8'));
  assert.equal(result.status,'review');
  assert.match(result.reason,/调度已移除/);
  assert.equal(sent.length,0);
});

test('归档遇到用户已修改的任务，不覆盖其目标、不宣称已迁移',async t=>{
  const {create,services,events,parent,sent,tasks,target}=schedule(t);
  create({kind:'session',sessionId:parent.id});
  services.sessions={get:()=>({header:{cwd:'/work/original',agentPreset:'initial'}})};
  services.schedule.view=()=>({involvedSessionIds:[parent.id],status:'active',target:{kind:'session',sessionId:parent.id}});
  let calls=0;
  services.schedule.edit=async()=>{calls++;return {code:'schedule_conflict'};};
  await events['workspace/session-activity']({sessionId:parent.id},async()=>[]);
  assert.equal(calls,1);
  assert.equal(tasks.isScheduleSession(target),false);
  assert.equal(sent.length,0);
});

test('宿主重置会话前把活动 session 目标转到独立调度会话，保留原聊天锚点',async t=>{
  const {create,services,events,parent,sent,tasks,target}=schedule(t);
  create({kind:'session',sessionId:parent.id});
  const originalView=services.schedule.view;
  const item={...originalView(),status:'active',target:{kind:'session',sessionId:parent.id},updatedAt:'2026-12-01T01:00:00Z'};
  services.schedule.view=()=>item;
  services.sessions={get:()=>({header:{cwd:'/work/original',agentPreset:'initial'}})};
  services.agentPresets={presetForSession:()=> 'composed'};
  const calls=[];
  services.schedule.edit=async request=>{
    calls.push(request);
    item.target={kind:'new_once',sessionId:target};
    return item;
  };
  services.assistantNativeIm.canNotify=()=>false;
  events['im/session/reset']({sessionId:parent.id},'原生重置');
  await settled();
  assert.equal(calls.length,1);
  assert.equal(calls[0].expectedUpdatedAt,item.updatedAt);
  assert.deepEqual(calls[0].patch.target,{kind:'new_once',create:{cwd:'/work/original',agentPreset:'composed'}});
  assert.equal(tasks.isScheduleSession(target),true);
  assert.equal(sent.length,0);
  services.schedule.view=originalView;
});

test('迁移定时任务时存在工作区则优先传 workspaceId，不退回未分组 cwd',async t=>{
  const {create,services,events,parent,target}=schedule(t);
  create({kind:'session',sessionId:parent.id});
  const originalView=services.schedule.view;
  const item={...originalView(),status:'active',target:{kind:'session',sessionId:parent.id},updatedAt:'2026-12-01T01:00:00Z'};
  services.schedule.view=()=>item;
  services.sessions={get:()=>({header:{cwd:'/work/original',agentPreset:'initial'}})};
  services.agentPresets={presetForSession:()=> 'composed'};
  services.workspaceRegistry={
    resolveBySession:id=>id===parent.id ? {id:'ws-alpha'} : undefined,
    findByMainDirectory:async()=>[{id:'ws-other'}]
  };
  const calls=[];
  services.schedule.edit=async request=>{
    calls.push(request);
    item.target={kind:'new_once',sessionId:target};
    return item;
  };
  await events['workspace/session-activity']({sessionId:parent.id},async()=>[]);
  assert.equal(calls.length,1);
  assert.deepEqual(calls[0].patch.target,{kind:'new_once',create:{workspaceId:'ws-alpha',agentPreset:'composed'}});
  services.schedule.view=originalView;
});

test('独立调度保留原角色人格和实际目录，但登记角色不能让它成为 Web 委派入口',async t=>{
  const {create,services,events,parent,target,message,tools,tasks}=schedule(t);
  const snapshots=new Map([[parent.id,{roleId:'qa',cwd:'/project',persona:'复核交付'}]]);
  services.assistantRoles.workspaces.get=id=>snapshots.get(id);
  services.assistantRoles.workspaces.record=async(id,role,cwd)=>snapshots.set(id,{roleId:role.id,persona:role.persona,cwd});
  create();
  const session={id:target,header:{cwd:'/project',agentPreset:'standard'}};
  events['session/event'](session,{type:'turn/start',data:{turn:1}});
  events['agent/inbox/claimed']({agent:{session},turn:1,message});
  assert.deepEqual(snapshots.get(target),snapshots.get(parent.id));
  assert.equal(tasks.isScheduleSession(target),true);
  assert.throws(()=>tools.assistant_delegate.execute({role:'qa',prompt:'inspect'},
    {agent:{id:target},callId:'not-web'}),/已绑定/);
});

test('准备中的会话不能接收结果，正式绑定后只补投一次',async t=>{
  const {create,finish,services,events,native,sent,parent,run}=schedule(t);
  create();
  const row=services.im.sessions.get(parent.id);
  const chat=row.chat;
  row.chat=undefined;
  await finish();
  events['im/session/created'](row);
  await settled();
  assert.equal(sent.length,0);
  row.chat=chat;
  assert.match(await run(' list'),/等待原聊天绑定/);
  const canNotify=native.canNotify;
  native.canNotify=()=>false;
  events['assistant-native-im/bound'](parent.id);
  await settled();
  assert.equal(sent.length,0);
  native.canNotify=canNotify;
  events['assistant-native-im/bound'](parent.id);
  events['assistant-native-im/bound'](parent.id);
  await settled();
  assert.equal(sent.length,1);
  assert.equal(sent[0].options.session,parent.id);
});

test('启动检查区分已归档、已删除和未加载的执行会话，不改动原任务',async t=>{
  const {create,services,target,ctx,tasks,trigger,parent}=schedule(t);
  create();
  await tasks.stop();
  const view=services.schedule.view;
  services.schedule.view=()=>({...view(),status:'active'});
  services.schedule.edit=()=>assert.fail('不能重建已删除或归档的上下文');
  const home={sessionId:parent.id,trigger};
  for(const [archived,stored,reason] of [[true,true,'执行会话已归档'],[false,false,'执行会话不存在'],[false,true,undefined]]) {
    services.workspaceRegistry={archivedSessionIds:archived ? [target] : []};
    services.sessionPersistence={stat:async id=>stored && id===target ? {header:{}} : undefined};
    const restarted=installScheduleNotifications(ctx,join(services.assistantRuntime.dshHome,'assistant'));
    await settled();
    assert.equal(restarted.reviewIssues(home).get('schedule-one'),reason);
    await restarted.stop();
  }
});

test('升级后无需新的用户输入，历史仍核对原创建者，旧话题结果只送到唯一新绑定一次',async t=>{
  const {create,finish,services,ctx,tasks,native,sent,parent}=schedule(t);
  native.connectorReady=()=>false;
  create();
  await finish();
  await tasks.stop();
  const dir=join(services.assistantRuntime.dshHome,'assistant');
  const file=join(dir,'schedule-origins.json');
  const entries=JSON.parse(readFileSync(file,'utf8'));
  const hash=parts=>createHash('sha256').update(JSON.stringify(parts)).digest('hex');
  const source='src',bot='bot',senderId='owner',roleId='default',cwd='/work';
  entries[0][1].home={sessionId:parent.id,lane:'old',scope:hash([source,bot,senderId,'bot|x','17',roleId,cwd]),
    trigger:{key:'old-msg',sender:{id:senderId},chat:{source,bot,key:'bot|x',ref:{id:'x'}},thread:{id:'17'}}};
  writeFileSync(file,JSON.stringify(entries));
  const chat={source,bot,key:'bot|x#17',parent:'bot|x',ref:{id:'x#17',type:'thread',parent:{id:'x',type:'direct'},rootMessageId:'17'}};
  const row={key:'new',sessionId:'replacement',owner:'assistant-native-im',chat:chat.key,composition:{cwd},
    meta:{source,bot,senderId,roleId,chatId:chat.ref.id,chatType:'thread',parentChatId:'x',rootMessageId:'17',
      scopeKey:hash([source,bot,senderId,chat.key,'x','17',roleId,cwd])}};
  services.im.sessions={list:()=>[row],forChat:key=>key===chat.key ? [row] : [],
    get:id=>id===row.key || id===row.sessionId ? row : undefined};
  services.im.chat=key=>key===chat.key ? chat : undefined;
  native.canNotify=(id,msg)=>id===row.sessionId && matches(row,msg);
  native.scheduleOriginCandidates=home=>scheduleOriginCandidates({im:services.im},home);
  native.connectorReady=()=>true;
  for(let i=0;i<2;i++){
    const restored=installScheduleNotifications(ctx,dir);
    await settled();
    await restored.stop();
    const saved=JSON.parse(readFileSync(file,'utf8'))[0][1];
    assert.equal(saved.home.sessionId,parent.id);
    assert.equal(saved.home.scope,row.meta.scopeKey);
    assert.equal(saved.originVersion,2);
    assert.equal(saved.home.trigger.thread,undefined);
    assert.equal(saved.home.trigger.chat.ref.rootMessageId,'17');
    assert.equal(sent.length,1);
    assert.equal(sent[0].chat,chat.key);
    assert.equal(sent[0].options.session,row.sessionId);
  }
});

test('重启补偿错过的同一路由原生重置，普通换新不迁移执行目标',async t=>{
  const {create,services,parent,ctx,tasks,target}=schedule(t);
  const old=services.im.sessions.get(parent.id);
  old.key='lane';
  create({kind:'session',sessionId:parent.id});
  await tasks.stop();
  const replacement={...old,sessionId:'replacement',generation:0};
  services.im.sessions.get=id=>[replacement.key,replacement.sessionId].includes(id) ? replacement : undefined;
  services.im.sessions.forChat=()=>[replacement];
  services.assistantNativeIm.canNotify=id=>id===replacement.sessionId;
  services.sessions={get:()=>({header:{cwd:'/work',agentPreset:'standard'}})};
  services.sessionPersistence={stat:async()=>({header:{}})};
  services.schedule.view=()=>({status:'active',target:{kind:'session',sessionId:parent.id},
    involvedSessionIds:[parent.id],updatedAt:'revision'});
  const calls=[];
  services.schedule.edit=async request=>{
    calls.push(request);
    return {target:{kind:'new_once',sessionId:target}};
  };
  for(const generation of [0,1]){
    replacement.generation=generation;
    const restored=installScheduleNotifications(ctx,join(services.assistantRuntime.dshHome,'assistant'));
    await settled();
    await restored.stop();
    assert.equal(calls.length,generation);
  }
  assert.equal(calls[0].expectedUpdatedAt,'revision');
  assert.equal(calls[0].patch.target.kind,'new_once');
});

test('执行目标迁移不丢失旧目标上已完成的待发结果，回执仍按旧会话核对',async t=>{
  const {create,finish,services,target,parent,events,native,sent}=schedule(t);
  create();
  native.connectorReady=()=>false;
  await finish();
  assert.equal(sent.length,0);
  const item={status:'active',target:{kind:'session',sessionId:target},involvedSessionIds:[parent.id,target]};
  services.sessions={get:()=>({header:{cwd:'/work',agentPreset:'standard'}})};
  services.schedule.view=()=>item;
  services.schedule.edit=async()=>{
    item.target={kind:'new_once',sessionId:'replacement'};
    return item;
  };
  events['im/session/reset']({sessionId:target});
  await settled();
  assert.equal(item.target.sessionId,'replacement');
  native.connectorReady=()=>true;
  events['assistant-native-im/bound'](parent.id);
  await settled();
  assert.equal(sent.length,1);
  assert.equal(sent[0].content,'time');
  assert.equal(sent[0].options.session,parent.id);
});

test('workspace/session-deleted 清理调度孤儿索引与结果，支持单条/批量删除且幂等',async t=>{
  const {create,finish,services,target,parent,events,native,tasks}=schedule(t);
  const assistantDir=join(services.assistantRuntime.dshHome,'assistant');
  const originsPath=join(assistantDir,'schedule-origins.json');
  const resultsPath=join(assistantDir,'schedule-results.json');
  // 创建两个调度：一个绑定 target，一个为 kind:'new' 并带 detachedIds，再留一个未删除的对照项
  create({kind:'new_once',sessionId:target});
  native.connectorReady=()=>false;
  await finish();
  assert.equal(tasks.isScheduleSession(target),true);
  assert.equal(JSON.parse(readFileSync(originsPath,'utf8')).length,1);
  assert.equal(JSON.parse(readFileSync(resultsPath,'utf8')).length,1);

  // 单条删除 target：清理 creator、isolated 与关联结果
  events['workspace/session-deleted']({sessionIds:[target]});
  assert.equal(tasks.isScheduleSession(target),false);
  assert.deepEqual(JSON.parse(readFileSync(originsPath,'utf8')),[]);
  assert.deepEqual(JSON.parse(readFileSync(resultsPath,'utf8')),[]);
  // 幂等重放
  events['workspace/session-deleted']({sessionIds:[target,'never-existed']});
  assert.deepEqual(JSON.parse(readFileSync(originsPath,'utf8')),[]);

  // 批量删除：同时清理 detachedIds 与另一个 target，保留无关调度
  const origins=[
    ['sched-keep',{home:{sessionId:'keep-home',trigger:{}},targetId:'keep-target',detachedIds:['keep-det','drop-det'],previousTargets:['drop-prev','keep-prev']}],
    ['sched-drop-target',{home:{sessionId:'keep-home',trigger:{}},targetId:'drop-target'}],
    ['sched-drop-new',{home:{sessionId:'drop-home',trigger:{}}}]
  ];
  writeFileSync(originsPath,JSON.stringify(origins));
  writeFileSync(resultsPath,JSON.stringify([
    ['res-keep',{id:'keep-target',claims:[],status:'waiting',text:'keep'}],
    ['res-drop-1',{id:'drop-target',claims:[],status:'review'}],
    ['res-drop-2',{id:'drop-det',claims:[],status:'confirmed'}]
  ]));
  const registered=[];
  const mockCtx={
    ...services,
    get:key=>services[key],
    logger:{warn(){}},
    inject(){},
    effect(factory){const off=factory();if(off)registered.push(off);},
    on(name,fn,opts){
      if(name==='workspace/session-deleted'){
        assert.equal(opts?.global,true);
        events['workspace/session-deleted:fresh']=fn;
        return ()=>{events['workspace/session-deleted:fresh']=undefined;};
      }
      return ()=>{};
    }
  };
  const fresh=installScheduleNotifications(mockCtx,assistantDir);
  t.after(async()=>{registered.forEach(off=>off());await fresh.stop();});
  assert.equal(fresh.hasSession('drop-det'),true);
  assert.equal(fresh.hasSession('drop-target'),true);
  events['workspace/session-deleted:fresh']({sessionIds:['drop-target','drop-det','drop-prev','drop-home']});
  assert.equal(fresh.hasSession('drop-det'),false);
  assert.equal(fresh.hasSession('drop-target'),false);
  assert.equal(fresh.hasSession('keep-target'),true);
  assert.equal(fresh.hasSession('keep-det'),true);
  const remainingOrigins=JSON.parse(readFileSync(originsPath,'utf8'));
  assert.deepEqual(remainingOrigins.map(([k])=>k),['sched-keep']);
  assert.deepEqual(remainingOrigins[0][1].detachedIds,['keep-det']);
  assert.deepEqual(remainingOrigins[0][1].previousTargets,['keep-prev']);
  const remainingResults=JSON.parse(readFileSync(resultsPath,'utf8'));
  assert.deepEqual(remainingResults.map(([k])=>k),['res-keep']);
  // 再次批量重放幂等
  events['workspace/session-deleted:fresh']({sessionIds:['drop-target','drop-det','drop-prev','drop-home']});
  assert.deepEqual(JSON.parse(readFileSync(originsPath,'utf8')).map(([k])=>k),['sched-keep']);
  assert.deepEqual(JSON.parse(readFileSync(resultsPath,'utf8')).map(([k])=>k),['res-keep']);
});
