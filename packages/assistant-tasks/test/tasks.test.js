import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync,rmSync,writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setup,settled } from './support/dsh.js';
import { checkArtifact,validateArtifact,taskOutcome } from '../src/outcomes.js';
import { visibleText } from '@junjiangao/assistant-runtime/turn';

test('原生指令启动一次，失败只重发明确未达的消息，不重跑；不同用户和话题不互读',async t=>{
  const {run,statuses,starts,tasks,sent,trigger,commands,parent}=setup(t);
  statuses.push('failed','confirmed');
  const ack=await run(' start qa check');
  assert.equal(await run(' start qa check'),ack);
  await settled();
  const [task]=tasks.recent();
  assert.equal(starts.length,1);
  assert.equal(starts[0].parent,parent);
  assert.equal(starts[0].delivery,'caller');
  assert.equal(starts[0].provider,'spawn');
  assert.equal(starts[0].agentPreset,'standard');
  assert.equal(starts[0].maxDepth,3);
  assert.equal(task.state,'completed');
  assert.equal(task.delivery,'rejected');
  assert.equal(sent[0].chat,trigger.chat.key);
  assert.equal(sent[0].options.session,parent.id);
  assert.equal(sent[0].options.thread,'topic');
  assert.doesNotMatch(sent[0].content,/secret/);
  assert.match(await run(' status '+task.id),/done/);
  for(const other of [{sender:{id:'other'}},{thread:{id:'other'}}])
    assert.doesNotMatch(await run(' status '+task.id,{...trigger,...other}),/done/);
  const web=await commands.task.handler({agent:parent,rawInput:' status '+task.id});
  assert.doesNotMatch(web.text,/done/);
  assert.match(await run(' retry '+task.id),/已送达/);
  assert.notEqual(sent[0].options.operationId,sent[1].options.operationId);
  assert.equal(starts.length,1);
  assert.equal(tasks.get(task.id).delivery,'sent');
});

test('任务正文、产物、回执各自结算；部分或未知回执不自动重发',async t=>{
  const {tools,starts,sent,statuses,tasks,parent,native}=setup(t);
  for(const status of ['uncertain','partial']) {
    statuses.push(status);
    const {task:id}=tools.assistant_delegate.execute({role:'qa',prompt:'do',artifact:{kind:'file',path:'missing.md'}},
      {agent:parent,callId:'call-'+status});
    await settled();
    const task=tasks.get(id);
    assert.equal(task.evidence,'unavailable');
    assert.equal(task.state,'completed');
    assert.equal(task.delivery,status==='uncertain' ? 'unknown' : 'partial');
    assert.equal(await tasks.retryDelivery(task),false);
  }
  assert.equal(sent.length,2);
  assert.equal(starts.length,2);
  native.currentTrigger=()=>undefined;
  assert.throws(()=>tools.assistant_delegate.execute({role:'qa',prompt:'do'},{agent:parent,callId:'new'}),/已绑定/);
});

test('冷启父会话期间 DSH 撤回原生会话授权，任务不启动、也不另找聊天投递',async t=>{
  const {run,services,native,starts,sent,tasks,parent}=setup(t);
  services.im.sessions.agent=async()=>{native.canNotify=()=>false;return parent;};
  await run(' start qa check');
  await settled();
  assert.equal(starts.length,0);
  assert.equal(sent.length,0);
  assert.equal(tasks.recent()[0].state,'failed');
});

test('显式产物验证仅核对可读性，工具旁白、缺失文件不能冒充验收', t => {
  const cwd=mkdtempSync(join(tmpdir(),'assistant-task-artifact-'));
  t.after(()=>rmSync(cwd,{recursive:true,force:true}));
  const task={state:'completed',role:{id:'test',cwd},artifact:{kind:'text'}};
  const text=visibleText([{type:'text',text:'下一步生成文件'},{type:'tool-call'}]);
  assert.equal(checkArtifact(task,text),'review');
  assert.equal(taskOutcome(task).artifact,'待核对');
  assert.throws(()=>validateArtifact({kind:'file',path:'../external'}),/相对/u);
  task.artifact={kind:'file',path:'result.md'};
  assert.equal(checkArtifact(task,'已完成'),'unavailable');
  writeFileSync(join(cwd,'result.md'),'check');
  assert.equal(checkArtifact(task,''),'readable');
});

test('委派子会话已经调用原生 IM 发布工具时，台账不再自动转发或重试',async t=>{
  const {events,services,run,tasks,sent}=setup(t);
  const start=services.subagents.startActivation;
  services.subagents.startActivation=spec=>{
    const activation=start(spec);
    events['session/event']({id:spec.childId},{type:'tool/call',data:{name:'im_reply',turn:1,callId:'native-1'}});
    return activation;
  };
  await run(' start qa check');
  await settled();
  const [task]=tasks.recent();
  assert.equal(sent.length,0);
  assert.equal(task.state,'completed');
  assert.equal(task.delivery,'unknown');
  assert.equal(await tasks.retryDelivery(task),false);
  assert.match(await run(' status '+task.id),/done/);
});
