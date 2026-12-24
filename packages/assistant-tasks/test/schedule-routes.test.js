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
  events['im/session/reset']({sessionId:parent.id},'session-commands:/new');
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
    list:()=>[{id:'ws-alpha',sessionIds:[parent.id]}],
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
