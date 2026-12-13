import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync,readFileSync,writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { apply as runtime } from '../../assistant-runtime/src/index.js';
import { apply } from '../src/index.js';
import { createRoleSessionHandler } from '../src/agent-settings-web.js';
import { apply as memory } from '../../assistant-memory/src/index.js';
import { createFakeDsh } from '../../channel-core/test/support/fake-dsh.js';

test('纯 Web 角色人格、工作区和记忆独立于通道核心，并沿用会话快照',async t=>{
  const fake=createFakeDsh();t.after(()=>fake.dispose());
  const sections=new Map(),tools=new Map();
  fake.ctx.systemPrompt={section(spec){sections.set(spec.name,spec);return()=>sections.delete(spec.name);}};
  fake.ctx.tools={register(spec){tools.set(spec.name,spec);return()=>tools.delete(spec.name);}};
  fake.ctx.provide('systemPrompt',fake.ctx.systemPrompt);
  runtime(fake.ctx,{home:fake.home,watchdog:{enabled:false}});
  mkdirSync(join(fake.home,'workspace','review'),{recursive:true});
  apply(fake.ctx,{agents:{ops:{persona:'核对后再执行'},review:{cwd:'review'}}});
  const roles=fake.ctx.get('assistantRoles');
  assert.equal(fake.ctx.get('channelCore'),undefined);
  const ops=await roles.createSessionForRole('ops'),review=await roles.createSessionForRole('review');
  assert.equal(fake.creates[0].cwd,join(fake.home,'workspace'));
  assert.equal(fake.creates[1].cwd,join(fake.home,'workspace','review'));
  assert.equal(sections.get('assistant-role-persona').text({session:{id:ops.sessionId}}),'## 当前角色人格\n\n核对后再执行');
  const scope=roles.resolveSessionScope(ops.sessionId).memoryScope;
  assert.equal(scope,JSON.stringify(['role','ops']));
  memory(fake.ctx,{home:fake.home});
  const dir=join(fake.home,'memory','agents',createHash('sha256').update(scope).digest('hex'));
  mkdirSync(dir,{recursive:true});writeFileSync(join(dir,'MEMORY.md'),'角色记忆');
  assert.match(sections.get('assistant:memory').text({session:{id:ops.sessionId}}),/角色记忆/u);
  const records=JSON.parse(readFileSync(join(fake.home,'channels','role-sessions.json'),'utf8'));
  assert.equal(records[ops.sessionId].roleId,'ops');
  assert.equal(records[ops.sessionId].persona,'核对后再执行');
  fake.services.delete('assistantRoles');
  assert.throws(()=>sections.get('assistant:memory').text({session:{id:ops.sessionId}}),/作用域服务不可用/u);
  assert.doesNotThrow(()=>sections.get('assistant:memory').text({session:{id:'unbound-web'}}));
  apply(fake.ctx,{agents:{ops:{persona:'新定义'}}});
  assert.equal(fake.ctx.get('assistantRoles').resolveSessionScope(ops.sessionId).persona,'核对后再执行');
});

test('角色服务缺失时，持久 IM、任务和调度绑定均不降为全局记忆',async t=>{
  const fake=createFakeDsh();t.after(()=>fake.dispose());
  const sections=new Map();
  fake.ctx.systemPrompt={section(spec){sections.set(spec.name,spec);return()=>{};}};
  fake.ctx.tools={register(){return()=>{};}};
  mkdirSync(join(fake.home,'channels','telegram'),{recursive:true});
  writeFileSync(join(fake.home,'channels','telegram','routes.json'),JSON.stringify({version:1,routes:{'telegram:default:42::Nw:ops':{sessionId:'im',userId:'7'}}}));
  writeFileSync(join(fake.home,'channels','tasks.json'),JSON.stringify([{id:'task',childId:'child',role:{id:'ops'}}]));
  writeFileSync(join(fake.home,'channels','schedule-routes.json'),JSON.stringify({version:1,routes:{s:{targetSessionId:'schedule',roleId:'ops'}}}));
  memory(fake.ctx,{home:fake.home});
  for(const id of ['im','child','schedule'])assert.throws(()=>sections.get('assistant:memory').text({session:{id}}),/作用域服务不可用/u);
});

test('Web 可为已保存角色创建原生会话',async t=>{
  const created=[];
  const handler=createRoleSessionHandler({protocol:'http:'},async roleId=>{created.push(roleId);return {sessionId:'web-role-session'};});
  const server=createServer((req,res)=>void handler(req,res,{principal:{kind:'owner'}}));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const origin='http://127.0.0.1:'+server.address().port;
  const response=await fetch(origin,{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({roleId:'ops'})});
  assert.equal(response.status,201);assert.deepEqual(created,['ops']);assert.equal((await response.json()).sessionId,'web-role-session');
});

test('补录旧会话只读宿主工作区与预设投影，不重复挂接或套用当前角色人格', async t => {
  const fake = createFakeDsh();
  t.after(() => fake.dispose());
  runtime(fake.ctx, {home: fake.home, watchdog: {enabled: false}});
  const cwd = join(fake.home, 'workspace');
  const registry = fake.ctx.get('workspaceRegistry');
  await registry.create(cwd, '项目');
  await (await registry.resolveByPath(cwd)).attachSession('cold');
  fake.ctx.provide('sessionQuery', {
    async observeSession(id) {
      assert.equal(id, 'cold');
      return {
        header: {cwd, agentPreset: 'initial'},
        projections: {values: {agentPreset: 'selected'}},
        [Symbol.dispose]() { released++; }
      };
    }
  });
  let released = 0;
  fake.sessionController.list = () => assert.fail('不应扫描所有会话');
  fake.sessionController.resolveAgent = () => assert.fail('不应恢复 Agent');
  apply(fake.ctx, {agents: {ops: {persona: '新定义', preset: 'standard'}}});
  const roles = fake.ctx.get('assistantRoles');
  assert.equal(await roles.sessionMatches('cold', roles.routing.roles.get('ops')), true);
  const record = roles.workspaces.get('cold');
  assert.equal(record.preset, 'selected');
  assert.equal(record.persona, undefined);
  assert.equal(record.pending, false);
  assert.equal(fake.workspaceAttaches.length, 1);
  assert.equal(released, 1);
});
