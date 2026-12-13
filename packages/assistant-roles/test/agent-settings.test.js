import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createAgentRouting } from '../src/agent-routing.js';
import { createAgentSettings } from '../src/agent-settings.js';
import { createAgentSettingsHandler, registerAgentSettings } from '../src/agent-settings-web.js';

test('个人助手设置独立保存角色和任务期限，重启沿用 Profile 覆盖值', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'assistant-agent-settings-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'assistant-agent-settings.json');
  const options = { path, rawAgents: undefined, taskTimeoutMs: 1800000, workspaceDir: dir };
  const settings = createAgentSettings(options);
  const routing = createAgentRouting({ policy: settings.routing, dir, owners: { telegram: ['7'] }, logger: { warn() {} } });
  const event = { userId: '7', channel: 'telegram', account: 'default', chatId: '42' };
  const stores = { routes: { get: () => ({ userId: '7' }) } };
  const before = settings.read();
  assert.equal(routing.enabled, false);
  let updates = 0;
  settings.onRolesChanged(() => updates++);

  const timeoutSaved = settings.save({ section: 'tasks', revision: before.taskRevision, taskTimeoutMs: 0 });
  assert.equal(timeoutSaved.roleRevision, before.roleRevision);
  assert.equal(routing.enabled, false);
  assert.deepEqual(routing.current(event, stores), { key: 'telegram:default:42:', role: { id: 'default' } });
  assert.equal(updates, 0);

  const role = { id: 'researcher', name: '资料调研', description: '核验出处', cwd: 'research' };
  const rolesSaved = settings.save({ section: 'roles', revision: before.roleRevision, roles: [role] });
  assert.equal(updates, 1);
  assert.equal(rolesSaved.taskTimeoutMs, 0);
  assert.equal(routing.enabled, true);
  assert.equal(routing.current({ ...event, topic: { role: role.id } }, stores).role.id, role.id);
  assert.equal(await routing.select(event, 'default'), true);
  assert.equal(routing.current({ ...event, topic: { role: role.id } }, stores).role.id, 'default');
  assert.equal(await routing.select(event, role.id), true);
  assert.deepEqual(routing.current(event, stores).role, { ...role, cwd: join(dir, 'research') });
  assert.equal(settings.save({ section: 'roles', revision: before.roleRevision, roles: [] }), undefined);
  assert.deepEqual(createAgentSettings({ ...options, rawAgents: { yaml: {} }, taskTimeoutMs: 60000 }).read(), rolesSaved);
  const stored = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(stored.agents.researcher.cwd, 'research');
  assert.equal(stored.taskTimeoutMs, 0);
});

test('设置 HTTP 保存核对模型、推理强度及预设，并拒绝过期草稿', async (t) => {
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
  const server = createServer((request, response) => void handler(request, response, { principal: { kind: 'owner' } }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const endpoint = origin + '/assistant-settings/agent';
  const first = await (await fetch(endpoint)).json();
  assert.deepEqual(first.presets, [{ id: 'standard', name: '标准' }]);
  assert.deepEqual(first.roles, [{ id: 'default' }, existing]);
  const headers = { Origin: origin, 'Content-Type': 'application/json' };
  async function put(value) {
    const response = await fetch(endpoint, { method: 'PUT', headers, body: JSON.stringify(value) });
    return { status: response.status, body: await response.json() };
  }
  const putRoles = (roles) => put({ section: 'roles', revision: first.roleRevision, roles });
  const newRole = { id: 'ops', preset: 'standard', presetLocked: true, model: { provider: 'provider', model: 'model', reasoningEffort: 'low' } };
  assert.equal((await putRoles([newRole, newRole])).status, 400);
  assert.equal((await putRoles([{ id: 'ops', presetLocked: true }])).status, 400);
  assert.equal((await putRoles([{ ...newRole, preset: 'missing' }])).status, 400);
  assert.equal((await putRoles([{ ...newRole, preset: 'unloaded' }])).status, 400);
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
  assert.deepEqual(settings.read().roles.find(({ id }) => id === existing.id), existing);
  assert.deepEqual(settings.read().roles.find(({ id }) => id === newRole.id)?.model, newRole.model);
  assert.equal(settings.read().roles.find(({ id }) => id === newRole.id)?.presetLocked, true);
});

test('绑定按入口精确度匹配，覆盖与角色引用使用当前配置快照', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'assistant-role-bindings-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const instance = { channel: 'work-bot', account: 'a', roleId: 'ops', mode: 'fixed' };
  const group = { ...instance, chatId: 'room', roleId: 'review', mode: 'default' };
  const general = { channel: 'telegram', account: 'default', chatId: '-1001', threadId: '1', roleId: 'ops', mode: 'fixed' };
  const settings = createAgentSettings({
    path: join(dir, 'settings.json'), rawAgents: { ops: {}, review: {} }, rawBindings: [instance, group, general],
    taskTimeoutMs: 1800000, workspaceDir: join(dir, 'workspace')
  });
  const routing = createAgentRouting({ policy: settings.routing, dir, owners: {}, logger: { warn() {} } });
  const stores = { routes: { get: () => undefined } };
  const event = { userId: '7', channel: 'work-bot', account: 'a', chatId: 'room' };
  assert.equal(routing.current(event, stores).role.id, 'review');
  assert.equal(routing.current({ ...event, account: 'b' }, stores).role.id, 'default');
  assert.equal(routing.current({ ...event, chatId: 'other' }, stores).role.id, 'ops');
  assert.equal(routing.current({ ...event, channel: 'telegram', account: 'default', chatId: '-1001', isForum: true }, stores).role.id, 'ops');
  assert.equal(await routing.select(event, 'default'), true);
  assert.equal(routing.current(event, stores).role.id, 'default');
  assert.equal(await routing.reset(event), true);
  assert.equal(routing.current(event, stores).role.id, 'review');
  assert.equal(await routing.select({ ...event, chatId: 'other' }, 'default'), false);
  const before = settings.read();
  assert.throws(() => settings.save({ section: 'roles', revision: before.roleRevision, roles: [{ id: 'ops' }] }), /角色绑定引用不存在/u);
  const cleared = settings.save({ section: 'bindings', revision: before.bindingRevision, bindings: [] });
  assert.equal(cleared.bindingOverrides, true);
  assert.deepEqual(cleared.bindings, []);
  assert.equal(settings.save({ section: 'bindings', revision: before.bindingRevision, bindings: null }), undefined);
  const restored = settings.save({ section: 'bindings', revision: cleared.bindingRevision, bindings: null });
  assert.deepEqual(restored.bindings, [instance, group, general]);
  assert.equal(restored.bindingOverrides, false);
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

/** @param {(request: any, response: any) => void} handler */
async function serve(t, handler) {
  const server = createServer((request, response) => void handler(request, response));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return 'http://127.0.0.1:' + server.address().port + '/assistant-settings/agent';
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
  const endpoint = await serve(t, (request, response) => void routes[0].handler(request, response, { principal: { kind: 'owner' } }));
  const body = await (await fetch(endpoint)).json();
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
  const endpoint = await serve(t, (request, response) => void handler(request, response, { principal: { kind: 'owner' } }));
  const before = await (await fetch(endpoint)).json();
  assert.equal(before.groups, null);
  const response = await fetch(endpoint, {
    method: 'PUT', headers: { Origin: endpoint.slice(0, endpoint.length - '/assistant-settings/agent'.length), 'Content-Type': 'application/json' },
    body: JSON.stringify({ section: 'roles', revision: before.roleRevision, roles: [{ id: 'default', model: { provider: 'provider', model: 'model' } }] })
  });
  assert.equal(response.status, 503);
  await response.json();
});
