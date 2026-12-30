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
  await restored.record('session-legacy',{...role,preset:'standard'},dir,{linked:true});
  const after=open();
  assert.equal(after.get('session-existing').imRoot,true);
  assert.equal(after.get('session-other').imRoot,undefined);
  assert.equal(after.get('session-legacy').preset,undefined);
});

test('Web 新建角色、原生指令切换会话预设，不改目录或跨绑定切换',async t=>{
  const dshHome=mkdtempSync(join(tmpdir(),'dsh-role-'));
  t.after(()=>rmSync(dshHome,{recursive:true,force:true}));
  const cwd=join(dshHome,'workspace'),id='im-abc';
  mkdirSync(join(cwd,'review'),{recursive:true});
  const session={id,header:{cwd,agentPreset:'standard'}},agent={id,session};
  const record={owner:'dispatcher',sessionId:id,chat:'chat',composition:{cwd,agentPreset:'standard'}};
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
  // 角色切换不再调用宿主预设选择，保留会话实际模式。
  assert.deepEqual(selected,[]);
  assert.equal(services.assistantRoles.workspaces.get(id).preset,'standard');
  services.agentPresets.select=async()=>{throw Object.assign(new Error('locked'),{code:'agent-preset/locked'});};
  assert.equal((await run(' reset')).kind,'success');
  assert.deepEqual(selected,[]);
  record.chat=undefined;
  assert.equal((await run(' use review')).kind,'error');
  assert.deepEqual(selected,[]);
  assert.equal(creates.length,1);
});

test('旧角色 preset 字段兼容读取但已退役，不锁定也不覆盖请求中的模式',async()=>{
  const {configuredRoles,createRoleSession} = await import('../src/agent-routing.js');
  const role = configuredRoles({ops:{preset:'standard',presetLocked:true}}).get('ops');
  assert.deepEqual(role,{id:'ops'});
  const requests=[];
  const ctx={get:name=>name==='sessionController'?{create:request=>{requests.push(request);return {sessionId:'s'};}}:undefined};
  const created=await createRoleSession(ctx,{agentPreset:'other',cwd:'/work'},role);
  assert.equal(created.sessionId,'s');
  assert.equal(requests[0].agentPreset,'other');
});

test('workspace/session-deleted 通过 ctx.effect 全局监听清理角色会话索引，支持单条/批量删除且幂等',async t=>{
  const dshHome=mkdtempSync(join(tmpdir(),'dsh-role-del-'));
  t.after(()=>rmSync(dshHome,{recursive:true,force:true}));
  const cwd=join(dshHome,'workspace');
  mkdirSync(cwd,{recursive:true});
  const services={
    assistantRuntime:{dshHome,mode:'daemon'},
    sessionController:{create(){return {sessionId:'s'};}}
  };
  /** @type {Map<string,{fn:Function,opts:any}>} */
  const listeners=new Map();
  const disposers=[];
  const ctx={
    get:key=>services[key],provide(key,value){services[key]=value;},logger:{warn(){}},
    effect(factory){const off=factory();if(off)disposers.push(off);},
    inject(){},
    on(name,fn,opts){
      listeners.set(name,{fn,opts});
      return ()=>{listeners.delete(name);};
    }
  };
  apply(ctx,{agents:{ops:{persona:'运维'}}});
  const entry=listeners.get('workspace/session-deleted');
  assert.ok(entry,'应注册 workspace/session-deleted 监听');
  assert.equal(entry.opts?.global,true);
  const {workspaces}=services.assistantRoles;
  const role={id:'ops',persona:'运维'};
  await workspaces.record('sess-1',role,cwd,{linked:true});
  await workspaces.record('sess-2',role,cwd,{linked:true});
  await workspaces.record('sess-3',role,cwd,{linked:true});

  // 单条删除
  entry.fn({sessionIds:['sess-1']});
  assert.equal(workspaces.get('sess-1'),undefined);
  assert.ok(workspaces.get('sess-2'));
  assert.ok(workspaces.get('sess-3'));

  // 批量删除 + 重载核对持久化
  entry.fn({sessionIds:['sess-2','unknown-id']});
  assert.equal(workspaces.get('sess-2'),undefined);
  assert.ok(workspaces.get('sess-3'));
  const reloaded=createRoleWorkspaces({dshHome,dir:join(dshHome,'assistant'),registry:()=>undefined,roles:()=>new Map(),warn:assert.fail});
  assert.equal(reloaded.get('sess-1'),undefined);
  assert.equal(reloaded.get('sess-2'),undefined);
  assert.ok(reloaded.get('sess-3'));

  // 幂等重放
  entry.fn({sessionIds:['sess-1','sess-2']});
  entry.fn({sessionIds:[]});
  assert.ok(workspaces.get('sess-3'));

  // ctx.effect 清理注销监听
  disposers.forEach(off=>off());
  assert.equal(listeners.has('workspace/session-deleted'),false);
});
