import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { apply } from '../../channel-core/test/support/composed.js';
import { createTasks } from '../src/tasks.js';
import { inboundEvent } from '../../channel-core/test/support/core.js';
import { createFakeAdapter, createFakeDsh } from '../../channel-core/test/support/fake-dsh.js';
import { eventually } from '../../channel-core/test/support/wait.js';

const input = {
  parentId: 'parent', owner: 'owner', route: { channel: 'wecom', account: 'default', chatId: 'owner' },
  role: { id: 'research' }, prompt: '核对资料', requestId: 'same-request'
};

test('任务按请求去重，重启后把在途执行和投递留给人工核对', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'assistant-tasks-'));
  const path = join(dir, 'tasks.json');
  const dependencies = {
    dir, timeoutMs: 0, ctx: {},
    authorized: () => false,
    isReachable: async () => false,
    send: async () => { throw new Error('恢复时不应发出待核对的结果'); },
    logger: { warn() {} }
  };
  const current = createTasks(dependencies);
  try {
    const id = current.enqueue(input);
    assert.equal(current.enqueue(input), id);
    assert.equal(current.list(input.route, input.owner).length, 1);
    assert.equal(current.list(input.route, 'other-owner').length, 0);
    await current.stop();
    const record = JSON.parse(readFileSync(path, 'utf8'))[0];
    writeFileSync(path, JSON.stringify([
      { ...record, state: 'running' },
      { ...record, id: 'web-before-crash', owner: 'web-owner', route: { channel: 'web', account: 'default', chatId: 'parent' },
        state: 'completed', delivery: 'pending', result: '已保存' },
      { ...record, id: 'im-before-crash', state: 'completed', delivery: 'pending' },
      { ...record, id: 'sent-before-crash', state: 'completed', delivery: 'sending' },
      { ...record, id: 'queued-before-crash', childId: 'queued-child', state: 'queued' }
    ]));
    const restarted = createTasks(dependencies);
    try {
      assert.equal(restarted.get(id).state, 'unknown');
      assert.equal(restarted.get('web-before-crash').delivery, 'readback');
      assert.equal(restarted.get('web-before-crash').result, '已保存');
      assert.equal(restarted.get('im-before-crash').delivery, 'pending');
      assert.equal(restarted.get('sent-before-crash').delivery, 'unknown');
      assert.equal(restarted.get('queued-before-crash').state, 'queued');
      assert.equal(restarted.runningChild(record.childId), undefined);
    } finally {
      await restarted.stop();
    }
  } finally {
    await current.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('主会话按 ID 汇总完成和失败结果，其他会话及子任务无法读取', async () => {
  const fake = createFakeDsh();
  const definitions = new Map();
  const activations = [];
  const adapter = createFakeAdapter();
  fake.ctx.provide('tools', { register(tool) { definitions.set(tool.name, tool); return () => definitions.delete(tool.name); } });
  fake.ctx.provide('subagents', {
    async startActivation(spec) {
      const result = Promise.withResolvers();
      activations.push({ spec, result });
      return { result: result.promise, async dispose() { result.resolve({ stopReason: 'aborted' }); } };
    }
  });
  try {
    for (const role of ['research', 'ops']) mkdirSync(join(fake.home, 'workspace', role), { recursive: true });
    apply(fake.ctx, { home: fake.home, owners: { telegram: ['7', '8'] }, agents: {
      research: { name: '资料员', description: '核验资料来源', cwd: 'research' },
      ops: { cwd: 'ops' }
    } });
    const core = fake.ctx.get('channelCore');
    const host = core.registerAdapter(adapter.adapter);
    await adapter.adapter.start(host);
    await host.ingest(inboundEvent({ command: { name: 'agent', args: 'list' } }));
    assert.match(adapter.lastText(), /research（资料员） · 核验资料来源/u);
    await host.ingest(inboundEvent());
    const parent = fake.agents.get(fake.prompts.at(-1).sessionId);
    const exec = { agent: parent, callId: 'delegate-1' };
    const delegate = definitions.get('assistant_delegate');
    const read = definitions.get('assistant_task_results');
    assert.match(delegate.description, /research（资料员） · 核验资料来源/u);
    const args = { role: 'research', prompt: '对比文档' };
    const { task } = delegate.execute(args, exec);
    assert.deepEqual(delegate.execute(args, exec), { task });
    const { task: second } = delegate.execute({ role: 'ops', prompt: '核对运行状态' }, { ...exec, callId: 'delegate-2' });
    const request = { tasks: [task, second, task] };
    assert.deepEqual(read.execute(request, exec).results.map(({ state }) => state), ['queued', 'queued']);
    assert.throws(() => read.execute({ tasks: Array(6).fill(task) }, exec), /1 至 5/u);
    await eventually(() => activations.length === 2, { timeoutMs: 4000, label: '两个不同目录的任务并行运行' });
    const [firstRun, secondRun] = activations;
    assert.deepEqual(firstRun.spec.prompt, [{ type: 'text', text: '角色职责：核验资料来源\n\n任务：对比文档' }]);
    assert.match(firstRun.spec.label, /^资料员 /u);
    const child = { id: firstRun.spec.childId };
    fake.ctx.provide('jobs', {
      list(owner) {
        if (owner !== child.id) return [];
        return [{owner, status: 'running', label: '仅限子会话'}, {owner, status: 'stopping'},
          {owner, status: 'completed'}, {status: 'running'}];
      }
    });
    const running = read.execute(request, exec).results;
    assert.equal(running[0].activeJobs, 2);
    assert.equal(running[1].activeJobs, undefined);
    const row = fake.ctx.get('assistantTasks').recentRuns().find(item => item.id === task);
    await host.ingest(inboundEvent({ command: { name: 'task', args: 'status ' + task } }));
    assert.match(row.outcome.execution, /2 个后台作业未结束/u);
    assert.ok(adapter.lastText().includes(row.outcome.execution));
    assert.doesNotMatch(JSON.stringify([running, row, adapter.lastText()]), /仅限子会话/u);
    assert.throws(() => read.execute(request, { agent: child }), /原会话/u);
    assert.throws(() => delegate.execute(args, { agent: child, callId: 'child-delegate' }), /授权/u);
    firstRun.result.resolve({ stopReason: 'completed', output: [{ type: 'text', text: '已核验资料' }] });
    secondRun.result.resolve({ stopReason: 'error', diagnostic: '服务暂不可用' });
    const settled = await eventually(() => {
      const report = read.execute(request, exec).results;
      return report[1]?.state === 'failed' && report;
    });
    assert.deepEqual(settled.map(({ delivery, ...row }) => row), [
      { id: task, role: 'research', cwd: join(fake.home, 'workspace', 'research'), state: 'completed', result: '已核验资料' },
      { id: second, role: 'ops', cwd: join(fake.home, 'workspace', 'ops'), state: 'failed', stopReason: 'error', result: '服务暂不可用' }
    ]);
    assert.ok(settled.every(({ delivery }) => ['pending', 'sending', 'sent'].includes(delivery)));
    assert.equal(core.memoryScope(child.id), JSON.stringify(['task', task]));
    await eventually(() => adapter.outbox.filter(({ text }) => text.startsWith('任务 ')).length === 2, { timeoutMs: 4000 });
    await host.ingest(inboundEvent({ command: { name: 'task', args: `status ${task}` } }));
    assert.match(adapter.lastText(), /正常结束 · 产物未要求 · 已投递/u);
    await host.ingest(inboundEvent({ userId: '8' }));
    const other = fake.agents.get(fake.prompts.at(-1).sessionId);
    assert.notEqual(other.id, parent.id);
    assert.deepEqual(read.execute({ tasks: [task] }, { agent: other }), { results: [{ id: task, state: 'unavailable' }] });
    assert.equal(activations.length, 2);
  } finally {
    await fake.dispose();
    rmSync(fake.home, { recursive: true, force: true });
  }
});

test('补充消息携带任务信号，超时后等待 DSH 停止确认并保留不确定的投递状态', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'assistant-tasks-'));
  const outcome = Promise.withResolvers();
  const stopping = Promise.withResolvers();
  let start;
  let replies = 0;
  let disposals = 0;
  let sends = 0;
  const tasks = createTasks({
    dir, timeoutMs: 300,
    ctx: { get: (name) => name === 'sessionController' ? { async resolveAgent() { return { agent: { id: 'parent' } }; } } : {
      async startActivation(spec) {
        start = spec;
        return { result: outcome.promise, async dispose() { disposals += 1; await stopping.promise; } };
      },
      async sendMessage(parent, childId, blocks, { signal }) {
        assert.equal(signal, start.signal);
        assert.equal(signal.aborted, false);
        assert.equal(parent.id, 'parent');
        assert.equal(childId, start.childId);
        assert.deepEqual(blocks, [{ type: 'text', text: '请补上来源' }]);
        replies += 1;
      }
    } },
    authorized: () => true,
    isReachable: async () => true,
    send: async () => { sends += 1; throw new Error('发送结果未知'); },
    logger: { warn() {} }
  });
  try {
    const id = tasks.enqueue(input);
    await eventually(() => tasks.get(id)?.state === 'running', { timeoutMs: 4000 });
    const task = tasks.get(id);
    await tasks.reply(task, '请补上来源');
    assert.equal(replies, 1);
    await eventually(() => disposals === 1);
    assert.equal(tasks.get(id).state, 'cancelling');
    assert.equal(start.signal.aborted, true);
    assert.equal(await tasks.cancel(task), true);
    await assert.rejects(tasks.reply(task, '晚到的补充'), /不接收/u);
    outcome.resolve({ stopReason: 'aborted' });
    await new Promise(setImmediate);
    assert.equal(tasks.get(id).state, 'cancelling');
    stopping.resolve();
    await eventually(() => tasks.get(id)?.delivery === 'unknown', { timeoutMs: 4000 });
    assert.equal(tasks.get(id).state, 'timed-out');
    assert.equal(disposals, 1);
    await tasks.stop();
    const restarted = createTasks({
      dir, timeoutMs: 0, ctx: {}, authorized: () => true, isReachable: async () => true,
      send: async () => { sends += 1; return {}; }, logger: { warn() {} }
    });
    try {
      assert.equal(restarted.get(id).delivery, 'unknown');
      await new Promise((resolve) => setTimeout(resolve, 1100));
      assert.equal(sends, 1);
    } finally {
      await restarted.stop();
    }
  } finally {
    outcome.resolve({ stopReason: 'aborted' });
    stopping.resolve();
    await tasks.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('结构化委派等待前置任务、获取交付并隔离其他会话', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'assistant-task-deps-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const runs = [];
  const tasks = createTasks({
    dir, timeoutMs: 0, authorized: () => true, isReachable: async () => false,
    send: async () => ({}), logger: { warn: assert.fail },
    ctx: { get: (name) => name === 'sessionController' ? {
      async resolveAgent(id) { return { agent: { id } }; }
    } : {
      async startActivation(spec) {
        const outcome = Promise.withResolvers();
        runs.push({ spec, outcome });
        return { result: outcome.promise, async dispose() { outcome.resolve({ stopReason: 'aborted' }); } };
      }
    } }
  });
  try {
    const base = { ...input, role: { id: 'research', cwd: '/fixtures/research' } };
    const first = tasks.enqueue(base);
    const next = tasks.enqueue({ ...base, role: { id: 'review', cwd: '/fixtures/review' }, requestId: 'serial',
      constraints: ['只读'], acceptance: ['附核对结论'], dependsOn: [first] });
    const afterFailure = tasks.enqueue({ ...base, requestId: 'after-failure', dependsOn: [next] });
    assert.throws(() => tasks.enqueue({ ...base, parentId: 'other', requestId: 'invalid', dependsOn: [first] }), /同一发起会话/u);
    await eventually(() => runs.length === 1, { timeoutMs: 2500 });
    assert.equal(tasks.get(next).state, 'queued');
    runs[0].outcome.resolve({ stopReason: 'completed', output: [{ type: 'text', text: '证据清单' }] });
    await eventually(() => runs.length === 2, { timeoutMs: 2500 });
    assert.match(runs[1].spec.prompt[0].text, /约束\n- 只读\n\n验收项\n- 附核对结论\n\n前置任务交付\n[0-9a-f]+\n证据清单/u);
    runs[1].outcome.resolve({ stopReason: 'failed' });
    await eventually(() => tasks.get(afterFailure).state === 'failed', { timeoutMs: 2500 });
    assert.match(tasks.get(afterFailure).result, /未执行/u);
    assert.equal(runs.length, 2);
  } finally {
    await tasks.stop();
  }
});

test('独立 IM 任务按宿主目录与深度启动，同目录和跨目录均不传播 Full access', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'assistant-task-scope-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const other = join(dir, 'research');
  mkdirSync(other);
  const children = [];
  const spawned = [];
  const parent = {
    id: input.parentId, session: { header: { cwd: dir, delegationDepth: 0 } },
    options: { subagentDepth: 1, maxTokens: 1024 },
    model: { current: () => ({ provider: 'test', model: 'first', reasoningEffort: 'high' }) },
    ctx: { get: name => services[name] }
  };
  let override = 'danger-full-access';
  const services = {
    sessionController: { async resolveAgent() { return { agent: parent }; } },
    sandboxPolicy: {
      defaultMode: 'workspace-write',
      overrideOf: session => session === parent.session ? override : session.mode,
      resolve: ({ session }) => ({ mode: session === parent.session ? override : session.mode })
    },
    permissionPresets: { current: () => override },
    approval: {},
    llm: { resolveCallConfig: async selection => selection },
    agents: { async create(spec) {
      const events = [];
      const child = { session: {
        append(type, data) {
          if (type === 'sandbox/mode') this.mode = data.mode;
          events.push({ type, data });
        },
        snapshotEvents: () => [{ type: 'turn/end', data: { reason: { kind: 'completed' } } }]
      }, followup() { children.push({ spec, events }); }, whenIdle: async () => {} };
      await spec.setup(parent.ctx, child);
      return { agent: child, dispose() {} };
    } },
    subagents: {
      resolveMaxDepth: () => 2,
      async startActivation(spec) {
        spawned.push(spec);
        return { result: Promise.resolve({ stopReason: 'completed' }), dispose: async () => {} };
      }
    }
  };
  const tasks = createTasks({ dir, ctx: parent.ctx, timeoutMs: 0, authorized: () => true,
    isReachable: async () => false, send: async () => ({}), logger: { warn: assert.fail } });
  t.after(() => tasks.stop());
  const role = cwd => ({ id: 'ops', cwd, model: { provider: 'test', model: 'second' } });
  const submit = (cwd, requestId) => tasks.enqueue({ ...input, role: role(cwd), requestId });
  const ids = [submit(dir, 'same'), submit(other, 'cross')];
  await eventually(() => ids.every(id => tasks.get(id).state === 'completed'), { timeoutMs: 4000 });
  assert.deepEqual(children.map(({ spec }) => spec.meta.cwd), [dir, other]);
  for (const { spec, events } of children) {
    assert.deepEqual(spec.agentOptions, { provider: 'test', model: 'second', subagentDepth: 2, maxTokens: 1024 });
    assert.equal(spec.meta.delegationDepth, 2);
    assert.deepEqual(events, [
      { type: 'sandbox/mode', data: { mode: 'workspace-write', source: 'delegation' } },
      { type: 'approval/policy', data: { policy: 'never', source: 'delegation' } }
    ]);
  }
  assert.equal(spawned.length, 0);
  assert.equal(override, 'danger-full-access');
  override = 'read-only';
  const normal = submit(dir, 'normal');
  const cross = submit(other, 'restricted');
  await eventually(() => [normal, cross].every(id => tasks.get(id).state === 'completed'), { timeoutMs: 4000 });
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].maxDepth, 2);
  assert.equal(children[2].events[0].data.mode, 'read-only');
});

for (const published of ['no','unknown']) {
  test('任务分段投递第 2 段 '+published+'：仅明确未达支持原入口续发，不重跑任务', async t => {
    const fake=createFakeDsh();
    t.after(()=>fake.dispose());
    const adapter=createFakeAdapter();
    const definitions=new Map();
    let runs=0;
    fake.ctx.provide('tools',{register(tool){definitions.set(tool.name,tool);return ()=>definitions.delete(tool.name);}});
    fake.ctx.provide('subagents',{async startActivation(){
      runs++;
      return {result:Promise.resolve({stopReason:'completed',output:[{type:'text',text:'完成'.repeat(270)}]}),async dispose(){}};
    }});
    const send=adapter.adapter.send;
    const attempted=[];
    adapter.adapter.send=async(chat,text,options)=>{
      if (text.includes('完成')) {
        attempted.push(text);
        if(attempted.length===2)throw Object.assign(Error('仅本地模拟回执'),{published});
      }
      return send(chat,text,options);
    };
    mkdirSync(join(fake.home,'workspace','research'),{recursive:true});
    apply(fake.ctx,{home:fake.home,owners:{telegram:['7']},agents:{research:{cwd:'research'}},maxMessageChars:216,rate:{burst:50}});
    const core=fake.ctx.get('channelCore'), tasks=fake.ctx.get('assistantTasks');
    const host=core.registerAdapter(adapter.adapter);
    await adapter.adapter.start(host);
    await host.ingest(inboundEvent());
    const agent=fake.agents.get(fake.prompts.at(-1).sessionId);
    const {task}=definitions.get('assistant_delegate').execute({role:'research',prompt:'撰写总结',artifact:{kind:'text'}},{agent,callId:'report'});
    const expected=published==='no'?'partial':'unknown';
    await eventually(()=>tasks.get(task)?.delivery===expected,{timeoutMs:4500});
    const row=tasks.recentRuns().find(row=>row.id===task);
    assert.equal(row.state,'completed');
    assert.deepEqual(row.outcome,{execution:'正常结束',artifact:'可读',delivery:published==='no'?'部分送达':'回执未知，勿重发'});
    assert.equal(attempted.length,2);
    const readLedger=()=>fake.readJson(join(fake.home,'channels','telegram','ledger.json')).entries.find(e=>e.id===tasks.get(task).receiptId);
    assert.equal(readLedger().segments[0].status,'sent');
    assert.equal(readLedger().segments[1].status,published==='no'?'pending':'unknown');
    assert.equal(tasks.get(task).segments,undefined);
    await host.ingest(inboundEvent({text:'/task list'}));
    assert.ok(adapter.lastText().includes(row.outcome.delivery));
    await host.ingest(inboundEvent({text:'/task retry '+task}));
    assert.equal(attempted.length,published==='no'?4:2);
    if (published==='no') {
      assert.equal(attempted[2],attempted[1]);
      assert.equal(tasks.get(task).delivery,'sent');
      assert.equal(readLedger().state,'final');
    }
    assert.equal(runs,1);
  });
}

test('显式产物验证仅核对可读性，工具旁白、缺失文件不能冒充验收', async t => {
  const { checkArtifact,validateArtifact,taskOutcome }=await import('../src/outcomes.js');
  const { visibleText }=await import('@junjiangao/assistant-runtime/turn');
  const cwd=mkdtempSync(join(tmpdir(),'assistant-task-artifact-'));
  t.after(()=>rmSync(cwd,{recursive:true,force:true}));
  const task={...input,state:'completed',role:{id:'test',cwd},artifact:{kind:'text'}};
  const text=visibleText([{type:'text',text:'下一步生成文件'},{type:'tool-call'}]);
  assert.equal(checkArtifact(task,text),'review');
  assert.equal(taskOutcome(task).artifact,'待核对');
  assert.throws(()=>validateArtifact({kind:'file',path:'../external'}),/相对/u);
  task.artifact={kind:'file',path:'result.md'};
  assert.equal(checkArtifact(task,'已完成'),'unavailable');
  writeFileSync(join(cwd,'result.md'),'check');
  assert.equal(checkArtifact(task,''),'readable');
});

test('父会话恢复期间撤权：不再启动排队任务，也不发出结果', async t => {
  const dir=mkdtempSync(join(tmpdir(),'assistant-task-revoke-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  let allowed=true, starts=0, sent=0;
  const tasks=createTasks({dir,timeoutMs:0,authorized:()=>allowed,isReachable:async()=>true,
    send:async()=>{ sent++; return {}; },logger:{warn:assert.fail},ctx:{get:name=>name==='sessionController'?
      {async resolveAgent(id){allowed=false;return {agent:{id}};}}:
      {async startActivation(){starts++;throw Error('unexpected activation');}}
    }});
  try {
    const id=tasks.enqueue(input);
    await eventually(()=>tasks.get(id)?.state==='failed',{timeoutMs:3000});
    assert.equal(starts,0);
    assert.equal(sent,0);
    assert.match(tasks.get(id).result,/授权已撤销/u);
  } finally {await tasks.stop();}
});
