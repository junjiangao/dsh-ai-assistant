import assert from 'node:assert/strict';
import { mkdirSync,mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { apply } from '../src/index.js';
import { createRoleWorkspaces } from '../src/workspace.js';

test('Web 接入的隐私标记保留默认人格，重启和更新角色快照后不自动解除',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'dsh-role-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const open=()=>createRoleWorkspaces({dshHome:dir,dir,registry:()=>undefined,roles:()=>new Map(),warn:assert.fail});
  const role={id:'default',persona:'先核对来源'};
  const initial=open();
  initial.markImRoot('session-existing',role,dir,'standard');
  const restored=open();
  assert.equal(restored.get('session-existing').persona,role.persona);
  assert.equal(restored.get('session-existing').imRoot,true);
  await restored.record('session-existing',role,dir,{linked:true,replace:true});
  await restored.record('session-other',role,dir,{linked:true});
  const after=open();
  assert.equal(after.get('session-existing').imRoot,true);
  assert.equal(after.get('session-other').imRoot,undefined);
});

test('Web 新建角色、原生指令切换会话预设，不改目录或跨绑定切换',async t=>{
  const dshHome=mkdtempSync(join(tmpdir(),'dsh-role-'));
  t.after(()=>rmSync(dshHome,{recursive:true,force:true}));
  const cwd=join(dshHome,'workspace'),id='im-abc';
  mkdirSync(join(cwd,'review'),{recursive:true});
  const session={id,header:{cwd,agentPreset:'standard'}},agent={id,session};
  const record={owner:'dispatcher',sessionId:id,bindings:[{chat:'chat',home:true}],composition:{cwd,agentPreset:'standard'}};
  const creates=[],selected=[],disposers=[];
  let command,section;
  const services={
    assistantRuntime:{dshHome,mode:'daemon'},
    commands:{register(spec){command=spec;}},llm:{resolveCallConfig(){}},
    systemPrompt:{section(spec){section=spec;}},
    sessionController:{create(request){creates.push(request);return {sessionId:'web'};}},
    sessions:{get:()=>session},
    agentPresets:{presetForSession:()=>selected.at(-1) ?? 'standard',select(target,preset){assert.equal(target,agent);selected.push(preset);}},
    im:{sessions:{get:key=>key===id ? record : undefined,of:key=>key===id ? record : undefined,forChat:()=>[record]}}
  };
  const ctx={
    get:key=>services[key],provide(key,value){services[key]=value;},logger:{warn(){}},
    effect(factory){const off=factory();if(off)disposers.push(off);},
    inject(names,fn){if(names.every(name=>services[name]))fn(ctx);}
  };
  t.after(()=>disposers.forEach(off=>off()));
  apply(ctx,{agents:{ops:{persona:'核对后再执行',preset:'ops'},review:{cwd:'review'}}});
  await services.assistantRoles.createSessionForRole('review');
  assert.equal(creates[0].cwd,join(cwd,'review'));
  assert.equal(services.assistantRoles.resolveSessionScope('web').memoryScope,JSON.stringify(['role','review']));
  assert.equal(command.name,'agent');
  const run=rawInput=>command.handler({agent,rawInput});
  assert.equal((await run(' use review')).kind,'error');
  assert.equal((await run(' use ops')).kind,'success');
  assert.match(section.text({session}),/核对后再执行/u);
  assert.deepEqual(selected,['ops']);
  services.agentPresets.select=async()=>{throw Object.assign(new Error('locked'),{code:'agent-preset/locked'});};
  assert.match((await run(' reset')).text,/锁定.*Web/u);
  assert.match(section.text({session}),/核对后再执行/u);
  record.bindings.push({chat:'other'});
  assert.equal((await run(' use review')).kind,'error');
  assert.deepEqual(selected,['ops']);
  assert.equal(creates.length,1);
});

test('角色固定预设必须存在，Web 创建会话不得指定其他预设',async()=>{
  const {configuredRoles,createRoleSession} = await import('../src/agent-routing.js');
  assert.throws(()=>configuredRoles({ops:{presetLocked:true}}),/预设/u);
  assert.throws(()=>configuredRoles({ops:{preset:'standard',presetLocked:'yes'}}),/预设/u);
  const role = configuredRoles({ops:{preset:'standard',presetLocked:true}}).get('ops');
  const ctx = {get:()=>({create:()=>assert.fail('不应创建不匹配的会话')})};
  await assert.rejects(createRoleSession(ctx,{agentPreset:'other'},role),{code:'role/preset'});
});
