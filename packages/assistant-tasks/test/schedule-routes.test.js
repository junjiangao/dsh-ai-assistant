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
  return {...host,create,message,record,finish,target};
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
  assert.equal(sent[0].options.thread,trigger.thread.id);
  assert.match(sent[0].options.operationId,/receipt-1/);
  assert.equal(sent[0].content,'time');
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
