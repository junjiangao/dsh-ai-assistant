import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync,rmSync,writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setup,settled } from './support/dsh.js';
import { checkArtifact,validateArtifact,taskOutcome } from '../src/outcomes.js';
import { visibleText } from '@junjiangao/assistant-runtime/turn';

test('接入门禁只查询父会话是否在忙，不向 Web 返回 IM 任务；无 IM 服务也不把已接入会话当作普通 Web 父会话',async t=>{
  const {tools,tasks,parent,services}=setup(t);
  tools.assistant_delegate.execute({role:'qa',prompt:'核对'},{agent:parent,callId:'live'});
  assert.deepEqual(tasks.list({sessionId:parent.id}),[]);
  assert.equal(tasks.hasUnsettledParent(parent.id),true);
  assert.equal(tasks.hasUnsettledParent('web-other'),false);
  await settled();
  assert.equal(tasks.hasUnsettledParent(parent.id),false);
  services.im=undefined;
  services.assistantRoles.workspaces.get=id=>({cwd:parent.session.header.cwd,imRoot:id==='web-adopted'});
  const delegate=id=>tools.assistant_delegate.execute({role:'qa',prompt:'核对'},{agent:{id},callId:'web-'+id});
  assert.throws(()=>delegate('web-adopted'),/已绑定/u);
  assert.ok(delegate('web-other').task);
  await settled();
});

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
  assert.equal('agentPreset' in starts[0],false);
  assert.equal(starts[0].maxDepth,3);
  assert.equal(task.state,'completed');
  assert.equal(task.delivery,'rejected');
  assert.equal(sent[0].chat,trigger.chat.key);
  assert.equal(sent[0].options.session,parent.id);
  assert.equal(sent[0].chat,trigger.chat.key);
  assert.equal(sent[0].options.thread,undefined);
  assert.doesNotMatch(sent[0].content,/secret/);
  assert.match(await run(' status '+task.id),/done/);
  for(const other of [{sender:{id:'other'}},{chat:{...trigger.chat,key:'bot|x|other'}}])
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

test('委派子会话通过原生 tools/result 或 PTC 派发调用 IM 发布工具时，台账保留未知且不自动转发',async t=>{
  for(const kind of ['tools-result','ptc-event']) {
    const {events,services,run,tasks,sent}=setup(t);
    const start=services.subagents.startActivation;
    services.subagents.startActivation=spec=>{
      const activation=start(spec);
      if(kind==='tools-result')
        events['tools/result']({agent:{session:{id:spec.childId}},name:'im_send',callId:'outer:ptc:1'},{isError:false,value:{status:'confirmed'}});
      else
        events['session/event']({id:spec.childId},{type:'tool/ptc-dispatch-start',data:{name:'im_reply',subCallId:'outer:ptc:2'}});
      return activation;
    };
    await run(' start qa check');
    await settled();
    const [task]=tasks.recent();
    assert.equal(sent.length,0,kind);
    assert.equal(task.state,'completed',kind);
    assert.equal(task.delivery,'unknown',kind);
    assert.equal(await tasks.retryDelivery(task),false,kind);
  }
});

test('native task receipt resumes an explicitly failed chunk without repeating accepted chunks or the task',async t=>{
  const {run,services,sent,statuses,starts,tasks}=setup(t);
  const start=services.subagents.startActivation;
  services.subagents.startActivation=spec=>{
    const activation=start(spec);
    return {...activation,result:Promise.resolve({stopReason:'completed',output:[{type:'text',text:'分段终稿。'.repeat(220)}]})};
  };
  statuses.push('confirmed','failed');
  await run(' start qa check');
  await settled();
  const [task]=tasks.recent();
  assert.equal(task.delivery,'partial');
  assert.equal(tasks.canRetryDelivery(task),true);
  assert.equal(sent.length,2);
  await tasks.retryDelivery(task);
  assert.equal(tasks.get(task.id).delivery,'sent');
  assert.equal(starts.length,1);
  assert.equal(sent.filter(row=>row.content===sent[0].content).length,1);
  assert.equal(sent[1].content,sent[2].content);
  assert.notEqual(sent[1].options.operationId,sent[2].options.operationId);
});

test('原入口 /task reply 通过 DSH sendMessage 补充运行中任务，不替代审批、不另开回合',async t=>{
  const {run,services,starts,tasks,trigger,parent}=setup(t);
  const activation=Promise.withResolvers();
  services.subagents.startActivation=spec=>{
    starts.push(spec);
    return {result:activation.promise,async dispose(){activation.resolve({stopReason:'aborted'});}};
  };
  const notes=[];
  services.subagents.sendMessage=async(...args)=>{notes.push(args);return 'message-id';};
  await run(' start qa check');
  await settled();
  const task=tasks.recent()[0];
  assert.match(await run(' reply '+task.id+' 0032',{...trigger,sender:{id:'another'}}),/未找到/);
  assert.equal(notes.length,0);
  assert.match(await run(' reply '+task.id+' 0032'),/已提交给任务/);
  assert.equal(notes.length,1);
  assert.equal(notes[0][0],parent);
  assert.equal(notes[0][1],task.childId);
  assert.deepEqual(notes[0][2],[{type:'text',text:'0032'}]);
  assert.equal(notes[0][3].signal.aborted,false);
  await run(' cancel '+task.id);
  await settled();
  assert.equal(notes[0][3].signal.aborted,true);
  assert.equal(starts.length,1);
});

test('同一入口切换会话可以回读工作区和状态，不能从新父会话触发补发',async t=>{
  const {run,services,native,trigger,parent,tasks,statuses,events,commands,sent}=setup(t);
  const before=services.im.sessions.get(parent.id);
  Object.assign(before,{key:'lane-old',meta:{scopeKey:'scope'}});
  statuses.push('failed');
  await run(' start qa check');
  await settled();
  const [task]=tasks.recent();
  const after={sessionId:'im-new',key:'lane-new',chat:trigger.chat.key,owner:'assistant-native-im',
    meta:{scopeKey:'scope',source:trigger.chat.source,bot:trigger.chat.bot,chatId:trigger.chat.ref.id,
      senderId:trigger.sender.id,chatType:trigger.chat.ref.type}};
  services.im.sessions.get=id=>[before,after].find(r=>r.sessionId===id);
  services.im.sessions.forChat=()=>[before,after];
  native.canNotify=()=>true;
  const command=rawInput=>events['im/message']({message:trigger},async()=>
    (await commands.task.handler({agent:{id:after.sessionId},rawInput})).text);
  const status=await command('status '+task.id);
  assert.match(status,/工作区/);
  assert.doesNotMatch(status,/\/task retry/);
  assert.match(await command('retry '+task.id),/只能从原会话/);
  assert.equal(sent.length,1);
});

test('Connector 重新可用时恢复未发分段；断开前已确认分段和委派不重跑',async t=>{
  let observe;
  const {run,services,native,starts,tasks,sent}=setup(t,{connector:{observe(fn){observe=fn;return ()=>{};}}});
  const start=services.subagents.startActivation;
  services.subagents.startActivation=spec=>({...start(spec),
    result:Promise.resolve({stopReason:'completed',output:[{type:'text',text:'分段。'.repeat(275)}]})});
  let online=true;
  native.connectorReady=()=>online;
  const send=services.im.send;
  services.im.send=async(...args)=>{online=false;return send(...args);};
  await run(' start qa check');
  await settled();
  const [task]=tasks.recent();
  assert.equal(task.delivery,'pending');
  assert.equal(task.parts[0].status,'sent');
  assert.equal(task.parts[1].status,'pending');
  assert.equal(sent.length,1);
  online=true;
  observe();
  await settled();
  assert.equal(tasks.get(task.id).delivery,'sent');
  assert.equal(sent.length,2);
  assert.equal(starts.length,1);
  assert.notEqual(sent[0].options.operationId,sent[1].options.operationId);
});

test('原生委派启动后登记同一子会话和配置的工作区，不因 Web 挂接失败而重跑',async t=>{
  const {run,services,starts,tasks}=setup(t);
  const snapshots=[];
  services.assistantRoles.workspaces.record=async(id,role,cwd)=>{
    snapshots.push([id,role.id,cwd]);
    throw new Error('mock: workspace registration unavailable');
  };
  await run(' start qa check');
  await settled();
  const task=tasks.recent()[0];
  assert.deepEqual(snapshots,[[task.childId,'qa',task.role.cwd]]);
  assert.equal(starts.length,1);
  assert.equal(task.state,'completed');
});
