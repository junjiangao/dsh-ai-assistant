import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { apply } from '../src/index.js';
import { ASSISTANT_WORKSPACE_TITLE, attachSessionWorkspace, canonicalWorkspacePath, ensureWorkspace } from '../src/workspace.js';
import { createFakeAdapter, createFakeDsh } from './support/fake-dsh.js';
import { inboundEvent, startCore } from './support/core.js';
import { eventually, settle } from './support/wait.js';

describe('默认工作区登记', () => {
  it('daemon 启动时把默认工作区登记为 Assistant', async () => {
    const { fake } = await startCore();
    try {
      const workspace = await eventually(() => fake.workspaces[0], { label: 'workspace registered' });
      assert.equal(workspace.title, ASSISTANT_WORKSPACE_TITLE);
      assert.equal(workspace.path, canonicalWorkspacePath(join(fake.home, 'workspace')));
      assert.equal(fake.workspaces.length, 1);
    } finally {
      await fake.dispose();
    }
  });

  it('已有同路径工作区时原样保留标题，不重复登记', async () => {
    const fake = createFakeDsh();
    const path = canonicalWorkspacePath(join(fake.home, 'workspace'));
    fake.seedWorkspace(path, '我的工作区');
    apply(fake.ctx, { home: fake.home, owners: { telegram: ['7'] } });
    try {
      // 登记是后台动作：让出几轮事件循环，再断言"没有新建"。
      await settle(5);
      assert.equal(fake.workspaceCreates.length, 0, '同路径已有条目时不应再 create');
      assert.equal(fake.workspaces.length, 1);
      assert.equal(fake.workspaces[0]?.title, '我的工作区');
    } finally {
      await fake.dispose();
    }
  });

  it('宿主没有 workspaceRegistry 时静默跳过', async () => {
    const fake = createFakeDsh();
    fake.services.delete('workspaceRegistry');
    assert.deepEqual(await ensureWorkspace({ registry: fake.ctx.get('workspaceRegistry'), workspaceDir: fake.home }), { created: false });
  });

  it('ensureWorkspace 只在缺条目时 create，并把标题传下去', async () => {
    const fake = createFakeDsh();
    const registry = fake.ctx.get('workspaceRegistry');
    const dir = join(fake.home, 'workspace');
    const first = await ensureWorkspace({ registry, workspaceDir: dir });
    assert.equal(first.created, true);
    assert.deepEqual(fake.workspaceCreates, [{ path: dir, title: ASSISTANT_WORKSPACE_TITLE }]);
    const second = await ensureWorkspace({ registry, workspaceDir: dir });
    assert.equal(second.created, false);
    assert.equal(fake.workspaceCreates.length, 1, '幂等：第二次不再 create');
  });

  it('attachSessionWorkspace 把新会话挂到 cwd 对应的工作区', async () => {
    const fake = createFakeDsh();
    const registry = fake.ctx.get('workspaceRegistry');
    const dir = join(fake.home, 'workspace');
    await ensureWorkspace({ registry, workspaceDir: dir });
    assert.equal(await attachSessionWorkspace({ registry, sessionId: 'session-1', cwd: dir }), true);
    assert.deepEqual(fake.workspaceAttaches, [{ path: dir, sessionId: 'session-1' }]);
    assert.deepEqual(fake.workspaces[0].sessionIds, ['session-1']);
  });

  it('attachSessionWorkspace 在没有条目或没有注册表时安静返回 false', async () => {
    const fake = createFakeDsh();
    const registry = fake.ctx.get('workspaceRegistry');
    // 目录还没登记：不建条目，只返回 false（登记是 ensureWorkspace 的职责）
    assert.equal(await attachSessionWorkspace({ registry, sessionId: 's', cwd: join(fake.home, 'nope') }), false);
    assert.equal(fake.workspaces.length, 0);
    assert.equal(await attachSessionWorkspace({ registry: undefined, sessionId: 's', cwd: fake.home }), false);
    // 挂接抛错不能把收消息带崩：只记一条 warn
    /** @type {string[]} */
    const warnings = [];
    const broken = { async resolveByPath() { return { async attachSession() { throw new Error('boom'); } }; } };
    assert.equal(await attachSessionWorkspace({ registry: broken, sessionId: 's', cwd: '/x', warn: (m) => warnings.push(m) }), false);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /boom/u);
  });
});

describe('新会话的默认 cwd', () => {
  it('入站消息建会话时落在默认工作区', async () => {
    const { fake, host } = await startCore();
    try {
      await host.ingest(inboundEvent({ rawId: '3001', text: '你好', nextCursor: 3002 }));
      const created = await eventually(() => fake.creates[0], { label: 'session created' });
      assert.equal(created.cwd, join(fake.home, 'workspace'));
      // 建完就把会话挂到工作区，否则 Web 侧归组里只剩 schedule 建的会话。
      // fake 的 create 返回 session-1（creates 只存请求，所以这里按同一台假的计数器对账）。
      const attach = await eventually(() => fake.workspaceAttaches[0], { label: 'workspace attach' });
      assert.equal(attach.sessionId, 'session-1');
      assert.equal(attach.sessionId, fake.sessions[0]?.id ?? 'session-1');
      assert.equal(attach.path, canonicalWorkspacePath(join(fake.home, 'workspace')));
    } finally {
      await fake.dispose();
    }
  });

  it('/new 建会话时落在默认工作区', async () => {
    const { fake, core, host } = await startCore();
    try {
      // /new 要求没有在途回合：先让第一条消息的回合正常结束（与 commands.test.js 同一套做法）。
      await host.ingest(inboundEvent({ rawId: '3101', text: '你好', nextCursor: 3102 }));
      const sessionId = await eventually(() => fake.prompts.at(-1)?.sessionId, { label: 'first session' });
      fake.appendSessionEvent(sessionId, { type: 'turn/end', data: { turn: 0, reason: { kind: 'completed' } } });
      await eventually(() => core.inFlightCount() === 0, { label: 'turn finished' });

      await host.ingest(inboundEvent({ rawId: '3103', text: '/new', nextCursor: 3104 }));
      const created = await eventually(
        () => (fake.creates.length > 1 ? fake.creates.at(-1) : undefined),
        { label: 'new session' }
      );
      assert.equal(created.cwd, join(fake.home, 'workspace'));
    } finally {
      await fake.dispose();
    }
  });

  it('话题显式 cwd 优先于默认工作区', async () => {
    const { fake, host } = await startCore();
    try {
      await host.ingest(inboundEvent({ rawId: '3201', text: '你好', nextCursor: 3202, topic: { cwd: '/tmp/ops' } }));
      const created = await eventually(() => fake.creates[0], { label: 'session created' });
      assert.equal(created.cwd, '/tmp/ops');
    } finally {
      await fake.dispose();
    }
  });
});
