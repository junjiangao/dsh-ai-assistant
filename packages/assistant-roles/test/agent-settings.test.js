import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { Readable } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createAgentSettings } from '../src/agent-settings.js';
import { createAgentSettingsHandler, registerAgentSettings } from '../src/agent-settings-web.js';

test('个人助手设置独立保存角色和任务期限，重启沿用 Profile 覆盖值', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'assistant-agent-settings-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'assistant-agent-settings.json');
  const options = { path, rawAgents: undefined, taskTimeoutMs: 1800000, workspaceDir: dir };
  const settings = createAgentSettings(options);
  const before = settings.read();
  assert.equal(settings.routing().enabled, false);
  let updates = 0;
  settings.onRolesChanged(() => updates++);

  const timeoutSaved = settings.save({ section: 'tasks', revision: before.taskRevision, taskTimeoutMs: 0 });
  assert.equal(timeoutSaved.roleRevision, before.roleRevision);
  assert.equal(settings.routing().enabled, false);
  assert.equal(updates, 0);

  const role = { id: 'researcher', name: '资料调研', description: '核验出处', cwd: 'research' };
  const rolesSaved = settings.save({ section: 'roles', revision: before.roleRevision, roles: [role] });
  assert.equal(updates, 1);
  assert.equal(rolesSaved.taskTimeoutMs, 0);
  assert.equal(settings.routing().enabled, true);
  assert.deepEqual(settings.routing().roles.get(role.id), { ...role, cwd: join(dir, 'research') });
  assert.equal(settings.save({ section: 'roles', revision: before.roleRevision, roles: [] }), undefined);
  assert.deepEqual(createAgentSettings({ ...options, rawAgents: { yaml: {} }, taskTimeoutMs: 60000 }).read(), rolesSaved);
  const stored = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(stored.agents.researcher.cwd, 'research');
  assert.equal(stored.taskTimeoutMs, 0);
});

test('设置 HTTP 保存核对模型和推理强度，旧预设字段兼容忽略，并拒绝过期草稿', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'assistant-agent-settings-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const existing = { id: 'old-role', preset: 'formerly-installed', model: { provider: 'old', model: 'model' } };
  const settings = createAgentSettings({
    path: join(dir, 'settings.json'), rawAgents: { 'old-role': { preset: existing.preset, model: existing.model } },
    taskTimeoutMs: 1800000, workspaceDir: dir
  });
  const handler = createAgentSettingsHandler({
    webServer: { protocol: 'http:' }, settings,
    agentPresets: () => ({ async list() { return [{ id: 'standard', name: '标准' }, { id: 'unloaded', broken: '未能装配' }]; } }),
    modelController: () => ({ async catalog() {
      return { groups: [{ id: 'provider', models: [{ id: 'model', reasoning: { efforts: [{ id: 'low' }] } }] }] };
    } }),
    logger: { warn() {} }
  });
  const first = (await request(handler)).body;
  assert.deepEqual(first.presets, [{ id: 'standard', name: '标准' }]);
  assert.deepEqual(first.roles, [{ id: 'default' }, { id: 'old-role', model: existing.model }]);
  const put=value=>request(handler,value);
  const putRoles = (roles) => put({ section: 'roles', revision: first.roleRevision, roles });
  const newRole = { id: 'ops', name: '运维', model: { provider: 'provider', model: 'model', reasoningEffort: 'low' } };
  assert.equal((await putRoles([newRole, newRole])).status, 400);
  assert.equal((await putRoles([{ ...newRole, model: { ...newRole.model, reasoningEffort: 'missing' } }])).status, 400);
  assert.equal((await put({ section: 'tasks', revision: first.taskRevision, taskTimeoutMs: 86400001 })).status, 400);

  const results = await Promise.all([
    putRoles([existing, newRole]),
    putRoles([existing, { ...newRole, name: '运维' }]),
    put({ section: 'tasks', revision: first.taskRevision, taskTimeoutMs: 90000 })
  ]);
  assert.deepEqual(results.slice(0, 2).map(({ status }) => status).sort(), [200, 409]);
  assert.equal(results[2].status, 200);
  assert.equal(settings.read().taskTimeoutMs, 90000);
  assert.deepEqual(settings.read().roles.find(({ id }) => id === existing.id), { id: 'old-role', model: existing.model });
  assert.deepEqual(settings.read().roles.find(({ id }) => id === newRole.id)?.model, newRole.model);
  assert.equal(settings.read().roles.find(({ id }) => id === newRole.id)?.preset, undefined);
  assert.equal(settings.read().roles.find(({ id }) => id === newRole.id)?.presetLocked, undefined);
});

test('旧 preset/presetLocked 字段可提交但不校验、不保存，Web 仍列出宿主可用预设', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'assistant-agent-settings-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const settings = createAgentSettings({ path: join(dir, 'settings.json'), rawAgents: undefined,
    taskTimeoutMs: 1800000, workspaceDir: dir });
  const handler = createAgentSettingsHandler({
    webServer: { protocol: 'http:' }, settings,
    agentPresets: () => ({ async list() { return [{ id: 'ptc', name: 'PTC' }, { id: 'unloaded', broken: '未能装配' }]; } }),
    modelController: () => ({ async catalog() { return { groups: [] }; } }), logger: { warn() {} }
  });
  const before = (await request(handler)).body;
  const legacy = { id: 'ops', persona: '核对', preset: 'unloaded', presetLocked: true };
  const saved = await request(handler, { section: 'roles', revision: before.roleRevision, roles: [{ id: 'default' }, legacy] });
  assert.equal(saved.status, 200);
  const stored = settings.read().roles.find(({ id }) => id === 'ops');
  assert.deepEqual(stored, { id: 'ops', persona: '核对' });
  assert.equal(stored.preset, undefined);
  assert.equal(stored.presetLocked, undefined);
});

/** 只实现 registerAgentSettings 用到的面的假 Cordis 上下文：服务属性取当前注册表，注入按当下可用性结算。 */
function createRegistrationCtx(services) {
  /** @type {Array<{ label: string, dispose: () => void }>} */
  const effects = [];
  const effect = (/** @type {() => any} */ factory, /** @type {string} */ label) => {
    const produced = factory();
    const dispose = typeof produced === 'function' ? produced : () => {};
    effects.push({ label, dispose });
    return dispose;
  };
  const child = {
    get: (/** @type {string} */ name) => services.get(name),
    effect,
    logger: { warn() {} },
    get webServer() { return services.get('webServer'); }
  };
  return {
    effects,
    ctx: {
      get: child.get,
      effect,
      logger: child.logger,
      inject: (/** @type {string[]} */ names, /** @type {(child: any) => void} */ callback) => {
        if (names.every((name) => services.has(name))) callback(child);
      }
    }
  };
}

async function request(handler,value) {
  const req=Readable.from(value ? [JSON.stringify(value)] : []);
  req.method=value ? 'PUT' : 'GET';
  req.headers={origin:'http://local',host:'local','content-type':'application/json'};
  const result={};
  await handler(req,{writeHead(status){result.status=status;},end(text){result.body=JSON.parse(text);}},
    {principal:{kind:'owner'}});
  return result;
}

test('角色设置接口惰性取模型目录：Web 先就绪、模型服务后挂载仍能返回目录', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'assistant-agent-settings-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const settings = createAgentSettings({ path: join(dir, 'settings.json'), rawAgents: undefined, taskTimeoutMs: 1800000, workspaceDir: dir });
  /** @type {any[]} */
  const routes = [];
  const services = new Map([['webServer', { protocol: 'http:', register(spec) { routes.push(spec); return () => {}; } }]]);
  const { ctx } = createRegistrationCtx(services);
  registerAgentSettings(ctx, settings);
  assert.equal(routes.length, 1, '模型服务尚未挂载时也要注册路由');
  services.set('modelController', { async catalog() {
    return { groups: [{ id: 'provider', name: 'Provider', models: [{ id: 'model', name: 'Model' }] }] };
  } });
  const { body }=await request(routes[0].handler);
  assert.deepEqual(body.groups, [{ id: 'provider', name: 'Provider', models: [{ id: 'model', name: 'Model', efforts: [] }] }]);
});

test('模型目录服务缺位时角色设置接口降级：GET 给 null，PUT 给 503', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'assistant-agent-settings-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const settings = createAgentSettings({ path: join(dir, 'settings.json'), rawAgents: undefined, taskTimeoutMs: 1800000, workspaceDir: dir });
  const handler = createAgentSettingsHandler({
    webServer: { protocol: 'http:' }, settings,
    agentPresets: () => ({ async list() { return []; } }),
    modelController: () => undefined,
    logger: { warn() {} }
  });
  const before=(await request(handler)).body;
  assert.equal(before.groups,null);
  const response=await request(handler,{section:'roles',revision:before.roleRevision,
    roles:[{id:'default',model:{provider:'provider',model:'model'}}]});
  assert.equal(response.status,503);
});

test('Web 入口绑定：按原生平台和 App ID 保存，拒绝过期、重复和无效角色，恢复 Profile',async t => {
  const dir = mkdtempSync(join(tmpdir(),'assistant-role-bindings-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const instance = {channel:'wecom',account:'corp:app',roleId:'ops',mode:'default'};
  const topic = {channel:'telegram',account:'a',chatId:'-1001',threadId:'1',roleId:'ops',mode:'fixed'};
  const options = {path:join(dir,'settings.json'),rawAgents:{ops:{}},rawBindings:[instance],
    taskTimeoutMs:1800000,workspaceDir:dir};
  const settings = createAgentSettings(options);
  const handler = createAgentSettingsHandler({webServer:{protocol:'http:'},settings,
    agentPresets:()=>({list:()=>[]}),modelController:()=>({catalog:()=>({groups:[]})}),logger:{warn(){}}});
  const initial = (await request(handler)).body;
  const save = (bindings,revision = initial.bindingRevision) => request(handler,{section:'bindings',revision,bindings});
  assert.deepEqual(initial.bindings,[instance]);
  assert.equal((await save([instance,instance])).status,400);
  assert.equal((await save([{...topic,chatId:undefined}])).status,400);
  assert.equal((await save([{...topic,roleId:'missing'}])).status,400);
  const saved = await save([instance,topic]);
  assert.equal(saved.status,200);
  assert.equal(saved.body.bindingOverrides,true);
  assert.deepEqual(createAgentSettings(options).routing().bindings,[instance,topic]);
  assert.equal((await save([])).status,409);
  assert.equal((await request(handler,{section:'roles',revision:initial.roleRevision,roles:[{id:'default'}]})).status,400);
  const restored = await save(null,saved.body.bindingRevision);
  assert.equal(restored.status,200);
  assert.equal(restored.body.bindingOverrides,false);
  assert.deepEqual(restored.body.bindings,[instance]);
});
