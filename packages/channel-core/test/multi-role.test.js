import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { apply } from './support/composed.js';
import { configuredGroupRouting, createGroupClaims } from '../src/group-routing.js';
import { canonicalWorkspacePath, createRoleWorkspaces } from '../../assistant-roles/src/workspace.js';
import { inboundEvent } from './support/core.js';
import { createFakeAdapter, createFakeDsh } from './support/fake-dsh.js';
import { eventually } from './support/wait.js';

const chatId = '-1001234';
const topic = { chatId, threadId: '42', chatType: 'supergroup', isForum: true };

async function attach(fake, id) {
  const adapter = createFakeAdapter({ id });
  const host = fake.ctx.get('channelCore').registerAdapter(adapter.adapter);
  await adapter.adapter.start(host);
  return { adapter, host };
}

test('Telegram Topic 和企微实例分别建会话，具名角色默认共享默认工作区并保留人格', async (t) => {
  const fake = createFakeDsh();
  t.after(() => fake.dispose());
  /** @type {Map<string, any>} */
  const sections = new Map();
  fake.ctx.provide('systemPrompt', { section(spec) { sections.set(spec.name, spec); return () => {}; } });
  apply(fake.ctx, { home: fake.home, owners: { telegram: ['7'], 'wecom-ops': ['7'] },
    agents: { ops: { name: '运维', persona: '先核对症状。\n再给结论，保留 {{literal}}。' } },
    roleBindings: [
      { channel: 'telegram', account: 'default', chatId, threadId: '42', roleId: 'ops', mode: 'fixed' },
      { channel: 'wecom-ops', account: 'default', roleId: 'ops', mode: 'fixed' }
    ]
  });
  const section = /** @type {any} */ (sections.get('assistant-role-persona'));
  const tg = await attach(fake, 'telegram');
  const wecom = await attach(fake, 'wecom-ops');
  const first = await tg.host.ingest(inboundEvent({ ...topic, topic: { cwd: '/ignored-legacy-topic' } }));
  const second = await wecom.host.ingest(inboundEvent({ channel: 'wecom-ops', chatId: '7' }));
  assert.notEqual(first.sessionId, second.sessionId);
  assert.ok(first.sessionId && second.sessionId);
  // 策略 A：具名角色没配 cwd 时与 default 共享默认工作区（不再自动分配 role-workspaces/<id>）。
  const cwd = join(fake.home, 'workspace');
  assert.deepEqual(fake.creates.map((row) => row.cwd), [cwd, cwd]);
  const workspace = fake.workspaces.find((row) => row.path === cwd);
  assert.deepEqual(workspace.sessionIds, [first.sessionId, second.sessionId]);
  assert.equal(workspace.title, 'Assistant');
  assert.equal(fake.workspaceCreates.length, 1, '共享默认工作区：不会为角色另建工作区条目');
  assert.equal(section.interpolate, false);
  assert.equal(section.text({ session: { id: second.sessionId } }), '## 当前角色人格\n\n先核对症状。\n再给结论，保留 {{literal}}。');
  assert.equal(section.text({ session: { id: 'web-session' } }), '');
  await tg.host.ingest(inboundEvent({ ...topic, text: '/agent use default' }));
  assert.match(tg.adapter.lastText(), /固定/u);
  const continued = await tg.host.ingest(inboundEvent(topic));
  assert.equal(continued.sessionId, first.sessionId);
  const general = await tg.host.ingest(inboundEvent({ chatId, isForum: true }));
  assert.notEqual(general.sessionId, first.sessionId);
  assert.equal(fake.creates.at(-1).cwd, join(fake.home, 'workspace'));
});

test('同入口跨角色切换后，审批按原始 owner 处理，复制按钮不能取消原审批', async (t) => {
  const fake = createFakeDsh();
  t.after(() => fake.dispose());
  apply(fake.ctx, { home: fake.home, owners: { telegram: ['7', '8'] }, agents: { ops: {}, review: {} },
    roleBindings: [{ channel: 'telegram', account: 'default', chatId, threadId: '42', roleId: 'ops', mode: 'default' }]
  });
  const { adapter, host } = await attach(fake, 'telegram');
  const first = await host.ingest(inboundEvent(topic));
  const waiting = fake.dispatchWaterfall('approval/request', { agent: { id: first.sessionId }, toolName: 'test' });
  const outbound = await eventually(() => adapter.outbox.find((row) => row.buttons?.[0]?.[0]?.data?.startsWith('ap:')));
  await host.ingest(inboundEvent({ ...topic, text: '/agent use review' }));
  const review = await host.ingest(inboundEvent(topic));
  assert.notEqual(review.sessionId, first.sessionId);
  const reply = { ...topic, text: '', kind: 'callback', callback: { id: 'approval', data: outbound.buttons[0][0].data } };
  assert.equal((await host.ingest(inboundEvent({ ...reply, userId: '8' }))).status, 'denied');
  assert.equal((await host.ingest(inboundEvent(reply))).detail, 'approval-decided');
  assert.equal(await waiting, 'allowed-once');
  await host.ingest(inboundEvent({ ...topic, text: '/agent reset' }));
  assert.equal((await host.ingest(inboundEvent(topic))).sessionId, first.sessionId);
});

test('注册表恢复后补挂旧记录，多角色共享同一目录不再被拒', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'assistant-role-workspace-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'workspace'));
  const role = { id: 'ops', cwd: join(dir, 'role-workspaces', 'ops'), persona: '旧人格' };
  const roles = new Map([[role.id, role]]);
  let registry;
  const options = { dshHome: dir, dir, roles: () => roles, registry: () => registry, warn() {} };
  const first = createRoleWorkspaces(options);
  const cwd = first.prepare(role, dir);
  await first.record('session-1', role, cwd);
  assert.equal(first.get('session-1').pending, true);
  const created = [];
  const attached = [];
  registry = {
    list: () => created,
    create(path, title) { const item = { id: 'w', path, title }; created.push(item); return item; },
    resolveByPath: () => ({ attachSession: (id) => attached.push(id) })
  };
  const recovered = createRoleWorkspaces(options);
  await recovered.retry();
  await recovered.record('session-1', { ...role, persona: '新人格' }, cwd);
  assert.deepEqual(attached, ['session-1']);
  assert.equal(recovered.get('session-1').persona, '旧人格');
  assert.equal(recovered.get('session-1').pending, false);
  assert.equal(JSON.parse(readFileSync(join(dir, 'role-sessions.json'), 'utf8'))['session-1'].cwd, cwd);
  symlinkSync(cwd, join(dir, 'alias'));
  roles.set('review', { id: 'review', cwd: join(dir, 'alias') });
  // 多角色共享同一目录是受支持的配置（策略 A）：prepare 只校验路径，不做唯一性拒绝。
  assert.equal(recovered.prepare(role, dir), cwd);
  assert.equal(recovered.prepare(roles.get('review'), dir), cwd);
});

test('角色显式配置 cwd 时用独立目录，并按角色名建工作区', async (t) => {
  const fake = createFakeDsh();
  t.after(() => fake.dispose());
  const opsDir = join(fake.home, 'workspace', 'ops');
  mkdirSync(opsDir, { recursive: true });
  apply(fake.ctx, { home: fake.home, owners: { telegram: ['7'] },
    agents: { ops: { name: '运维', cwd: 'ops' } },
    roleBindings: [{ channel: 'telegram', account: 'default', chatId, threadId: '42', roleId: 'ops', mode: 'fixed' }]
  });
  const { host } = await attach(fake, 'telegram');
  const created = await host.ingest(inboundEvent({ ...topic }));
  const cwd = canonicalWorkspacePath(opsDir);
  assert.equal(fake.creates.at(-1).cwd, cwd);
  assert.equal(fake.workspaceCreates.at(-1).title, '运维', '显式 cwd 的非默认目录按角色名建工作区');
  const workspace = fake.workspaces.find((row) => row.path === cwd);
  assert.deepEqual(workspace.sessionIds, [created.sessionId]);
});

test('清空角色的显式 cwd 后回到默认工作区，不再沿用旧项目目录的会话', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'assistant-cwd-reset-'));
  const opsDir = join(home, 'workspace', 'ops');
  mkdirSync(opsDir, { recursive: true });
  const bindings = [{ channel: 'telegram', account: 'default', chatId, threadId: '42', roleId: 'ops', mode: 'fixed' }];

  // 阶段一：角色显式 cwd，会话落在 ops 目录。
  const before = createFakeDsh({ dshHome: home });
  apply(before.ctx, { home, owners: { telegram: ['7'] }, agents: { ops: { name: '运维', cwd: 'ops' } }, roleBindings: bindings });
  const first = await attach(before, 'telegram');
  await first.host.ingest(inboundEvent({ ...topic, rawId: 'cwd-1', nextCursor: 2 }));
  assert.equal(before.creates.at(-1).cwd, canonicalWorkspacePath(opsDir));
  await before.dispose();

  // 阶段二：清空显式 cwd（策略 A 下即回到默认工作区）。旧会话在 ops 目录，
  // 必须新建到默认工作区，而不是继续发往旧项目目录。
  const fake = createFakeDsh({ dshHome: home });
  t.after(() => fake.dispose());
  apply(fake.ctx, { home, owners: { telegram: ['7'] }, agents: { ops: { name: '运维' } }, roleBindings: bindings });
  const { host } = await attach(fake, 'telegram');
  await host.ingest(inboundEvent({ ...topic, rawId: 'cwd-2', nextCursor: 3 }));
  assert.equal(fake.creates.length, 1, '旧项目目录的会话不能复用，必须新建');
  assert.equal(canonicalWorkspacePath(String(fake.creates[0]?.cwd)), canonicalWorkspacePath(join(home, 'workspace')));
});

test('/new 对具名角色使用有效工作目录，不被旧 binding.cwd 拉回旧项目目录', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'assistant-new-cwd-'));
  const opsDir = join(home, 'workspace', 'ops');
  mkdirSync(opsDir, { recursive: true });
  const bindings = [{ channel: 'telegram', account: 'default', chatId, threadId: '42', roleId: 'ops', mode: 'fixed' }];

  // 阶段一：显式 cwd，先建一个落在 ops 目录的会话（binding 里因此记着 ops 的 cwd）。
  const before = createFakeDsh({ dshHome: home });
  apply(before.ctx, { home, owners: { telegram: ['7'] }, agents: { ops: { name: '运维', cwd: 'ops' } }, roleBindings: bindings });
  const first = await attach(before, 'telegram');
  const created = await first.host.ingest(inboundEvent({ ...topic, rawId: 'new-1', nextCursor: 2 }));
  assert.equal(before.creates.at(-1).cwd, canonicalWorkspacePath(opsDir));
  before.appendSessionEvent?.(created.sessionId, { type: 'turn/end', data: { turn: 0, reason: { kind: 'completed' } } });
  await before.dispose();

  // 阶段二：清空显式 cwd。旧 binding.cwd 还指着 ops 目录，但 /new 必须落在默认工作区。
  const fake = createFakeDsh({ dshHome: home });
  t.after(() => fake.dispose());
  apply(fake.ctx, { home, owners: { telegram: ['7'] }, agents: { ops: { name: '运维' } }, roleBindings: bindings });
  const { host } = await attach(fake, 'telegram');
  await host.ingest(inboundEvent({ ...topic, rawId: 'new-2', text: '/new', nextCursor: 3 }));
  assert.equal(fake.creates.length, 1, '/new 应新建会话');
  assert.equal(canonicalWorkspacePath(String(fake.creates[0]?.cwd)), canonicalWorkspacePath(join(home, 'workspace')),
    '/new 落在角色的有效工作目录（默认工作区），而不是旧 binding.cwd');
});

test('群首响、点名额度和持久化轮询对多个机器人得出一致认领', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'assistant-group-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const names = ['总台', '运维', '审查'];
  const channels = ['wecom-main', 'wecom-ops', 'wecom-review'];
  const policy = { chatId: 'group-id', primary: names[0], maxResponders: 2, botUsers: ['bot-user'],
    members: channels.map((channel, index) => ({ channel, account: 'default', alias: names[index] })) };
  const options = (mode) => ({ dir, warn: assert.fail, policies: configuredGroupRouting([{ ...policy, mode }]) });
  const list = (claim, messageId, fields) => channels.map((channel) => claim(inboundEvent({
    channel, chatId: 'group-id', chatType: 'group', groupMessageId: messageId, ...fields
  })).accepted);
  const primary = createGroupClaims(options('primary'));
  assert.deepEqual(list(primary, 'a'), [true, false, false]);
  assert.deepEqual(list(primary, 'b', { groupMentions: ['审查', '运维', '总台'] }), [false, true, true]);
  assert.deepEqual(list(primary, 'c', { userId: 'bot-user' }), [false, false, false]);
  let rotate = createGroupClaims(options('round-robin'));
  assert.deepEqual(list(rotate, 'a'), [true, false, false]);
  assert.deepEqual(list(rotate, 'b'), [false, true, false]);
  rotate = createGroupClaims(options('round-robin'));
  assert.deepEqual(list(rotate, 'b'), [false, true, false]);
  assert.deepEqual(list(rotate, 'c'), [false, false, true]);
  assert.deepEqual(list(rotate, undefined), [true, false, false]);
});

test('首条文本、/task start 和 /model 按同一话题建父会话；后续委派复用它', async (t) => {
  const fake = createFakeDsh();
  t.after(() => fake.dispose());
  const cwd = join(fake.home, 'workspace', 'docs');
  mkdirSync(cwd, { recursive: true });
  apply(fake.ctx, { home: fake.home, owners: { telegram: ['7'] }, agents: { reviewer: {} } });
  const { adapter, host } = await attach(fake, 'telegram');
  const core = fake.ctx.get('channelCore');
  const rule = { name: '文档', preset: 'writer', cwd };
  const task = '/task start reviewer 校对标题';
  for (const [threadId, text] of [['41', '你好'], ['42', task], ['43', '/model provider-a/model-b']]) {
    const event = { ...topic, threadId, topic: rule };
    await host.ingest(inboundEvent({ ...event, text }));
    if (text === task) assert.match(adapter.lastText(), /已接受任务/u);
    if (threadId === '43') assert.match(adapter.lastText(), /已切换当前会话模型/u);
    const binding = () => core.listMessageBindings().find((item) => item.route.threadId === threadId)?.entry;
    const { sessionId, topic: name, agentPreset, cwd: actual } = binding();
    assert.deepEqual({ name, agentPreset, cwd: actual }, { name: rule.name, agentPreset: rule.preset, cwd });
    const header = fake.sessions.get(sessionId).header;
    assert.deepEqual([header.cwd, header.agentPreset], [cwd, rule.preset]);
    if (text === task) {
      await host.ingest(inboundEvent({ ...event, text: task }));
      assert.match(adapter.lastText(), /已接受任务/u);
      assert.equal(binding().sessionId, sessionId, '默认角色的话题目录不是工作区冲突');
    }
  }
});

test('角色清除显式 cwd 后，/model 不修改旧目录的会话，也不自动换绑', async (t) => {
  const fake = createFakeDsh();
  t.after(() => fake.dispose());
  mkdirSync(join(fake.home, 'workspace', 'ops'), { recursive: true });
  apply(fake.ctx, { home: fake.home, owners: { telegram: ['7'] }, agents: { ops: { cwd: 'ops' } } });
  const { adapter, host } = await attach(fake, 'telegram');
  const event = { chatType: 'private', chatId: '7', topic: { role: 'ops' }, text: '/model provider-a/model-b' };
  await host.ingest(inboundEvent(event));
  const previous = [...fake.modelSelections];
  assert.equal(previous.length, 1);
  const { settings } = fake.ctx.get('assistantRoles');
  settings.save({ section: 'roles', revision: settings.read().roleRevision, roles: [{ id: 'ops' }] });
  await host.ingest(inboundEvent(event));
  assert.match(adapter.lastText(), /会话工作区与当前角色不符/u);
  assert.deepEqual(fake.modelSelections, previous);
  assert.equal(fake.creates.length, 1);
});

test('角色和 IM 的模型选择只落目标会话，持久化失败不宣称成功', async (t) => {
  const fake = createFakeDsh();
  t.after(() => fake.dispose());
  const flushed = [];
  fake.ctx.get('sessions').flush = async session => { flushed.push(session.id); return true; };
  fake.ctx.get('sessionController').selectModel = () => assert.fail('不应修改全局默认模型');
  const model = { provider: 'provider-a', model: 'model-b' };
  apply(fake.ctx, { home: fake.home, owners: { telegram: ['7'] }, agents: { ops: { model } } });
  const { host, adapter } = await attach(fake, 'telegram');
  const event = { chatType: 'private', chatId: '7', topic: { role: 'ops' } };
  await host.ingest(inboundEvent({ ...event, text: '/new' }));
  assert.deepEqual(fake.modelSelections, [{ sessionId: 'session-1', ...model }]);
  await host.ingest(inboundEvent({ ...event, text: '/think high' }));
  assert.deepEqual(fake.modelSelections.at(-1), { sessionId: 'session-1', ...model, reasoningEffort: 'high' });
  assert.deepEqual(flushed, ['session-1', 'session-1']);
  fake.ctx.get('sessions').flush = async () => false;
  await host.ingest(inboundEvent({ ...event, text: '/new' }));
  assert.match(adapter.lastText(), /持久化未获确认/u);
  await host.ingest(inboundEvent({ ...event, text: '/whoami' }));
  assert.match(adapter.lastText(), /session-1/u);
});

test('默认角色预设可显式覆盖，固定角色与固定预设是两件事', async t => {
  const fake = createFakeDsh();
  t.after(() => fake.dispose());
  apply(fake.ctx, { home: fake.home, owners: { telegram: ['7'] },
    agents: { writer: { preset: 'standard' }, ops: { preset: 'standard', presetLocked: true } },
    roleBindings: [{ channel: 'telegram', account: 'default', chatId, threadId: '42', roleId: 'writer', mode: 'fixed' }]
  });
  const { host, adapter } = await attach(fake, 'telegram');
  await host.ingest(inboundEvent({ ...topic, text: '/new minimal' }));
  assert.equal(fake.creates.at(-1).agentPreset, 'minimal');
  await host.ingest(inboundEvent({ ...topic, text: '/preset chat' }));
  assert.equal(fake.ctx.get('assistantRoles').workspaces.get('session-1').preset, 'chat');
  await host.ingest(inboundEvent({ ...topic, text: '/whoami' }));
  assert.match(adapter.lastText(), /预设 chat.*\n.*自动记忆/u);
  const ops = { chatId: '7', chatType: 'private', topic: { role: 'ops' } };
  await host.ingest(inboundEvent({ ...ops, text: '/new' }));
  assert.equal(fake.creates.at(-1).agentPreset, 'standard');
  for (const text of ['/new minimal', '/preset minimal']) {
    await host.ingest(inboundEvent({ ...ops, text }));
    assert.match(adapter.lastText(), /已固定预设 standard/u);
  }
  assert.equal(fake.creates.length, 2);
  assert.equal(fake.presetSelections.length, 1);
});
