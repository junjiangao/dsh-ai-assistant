import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { installGoalOrigin } from '../src/goal-origin.js';
import { OWNER } from '../src/routing.js';

function createFixture(t) {
  const dshHome = mkdtempSync(join(tmpdir(), 'dsh-goal-origin-'));
  t.after(() => rmSync(dshHome, { recursive: true, force: true }));
  const file = join(dshHome, 'run', 'native-im-goal-origins.json');
  const sessions = new Map();
  const history = new Map();
  const triggers = new Map();
  const goals = new Map();
  const listeners = new Map();
  const disposers = [];
  const ctx = {
    assistantStartup: { config: { dshHome } },
    im: {
      sessions: { get: id => sessions.get(id) },
      history: { get: key => history.get(key) }
    },
    get: name => name === 'goals' ? { get: agent => goals.get(agent.session.id) } : undefined,
    logger: { warn() {} },
    effect(factory) {
      const off = factory();
      if (off) disposers.push(off);
    },
    on(name, fn, opts) {
      listeners.set(name, { fn, opts });
      return () => { listeners.delete(name); };
    }
  };
  const find = installGoalOrigin(ctx, id => triggers.get(id), () => true);

  function addGoal(sessionId, goalId) {
    const key = 'msg-' + sessionId;
    const trigger = { key, via: 'platform', sender: { self: false, id: 'u1' }, command: { name: 'goal' } };
    const goal = { id: goalId, revision: 1, activation: 'armed', phase: 'active', roundsStarted: 0 };
    sessions.set(sessionId, { owner: OWNER, sessionId, meta: { scopeKey: 'scope-' + sessionId } });
    history.set(key, trigger);
    triggers.set(sessionId, trigger);
    goals.set(sessionId, goal);
    listeners.get('goal/changed').fn({
      agent: { session: { id: sessionId } },
      change: { operation: 'create', ref: { id: goalId, revision: 1 }, goal }
    });
    return {
      agent: { session: { id: sessionId } },
      source: { kind: 'goal', goalId, revision: 1, round: 1 }
    };
  }

  return { file, listeners, disposers, find, addGoal };
}

test('workspace/session-deleted 清理 goal-origin 持久化映射，支持单条/批量删除与幂等', t => {
  const f = createFixture(t);
  const deletedListener = f.listeners.get('workspace/session-deleted');
  assert.ok(deletedListener, '应注册 workspace/session-deleted');
  assert.equal(deletedListener.opts?.global, true);

  const g1 = f.addGoal('sess-1', 'goal-1');
  const g2 = f.addGoal('sess-2', 'goal-2');
  const g3 = f.addGoal('sess-3', 'goal-3');
  assert.ok(f.find(g1.agent, g1.source));
  assert.ok(f.find(g2.agent, g2.source));
  assert.ok(f.find(g3.agent, g3.source));

  // 单条删除
  deletedListener.fn({ sessionIds: ['sess-1'] });
  assert.equal(f.find(g1.agent, g1.source), undefined);
  assert.ok(f.find(g2.agent, g2.source));
  assert.deepEqual(JSON.parse(readFileSync(f.file, 'utf8')).map(([id]) => id), ['sess-2', 'sess-3']);

  // 批量删除
  deletedListener.fn({ sessionIds: ['sess-2', 'non-existent'] });
  assert.equal(f.find(g2.agent, g2.source), undefined);
  assert.ok(f.find(g3.agent, g3.source));
  assert.deepEqual(JSON.parse(readFileSync(f.file, 'utf8')).map(([id]) => id), ['sess-3']);

  // 幂等重放
  deletedListener.fn({ sessionIds: ['sess-1', 'sess-2'] });
  deletedListener.fn({ sessionIds: [] });
  assert.deepEqual(JSON.parse(readFileSync(f.file, 'utf8')).map(([id]) => id), ['sess-3']);

  // ctx.effect 注销监听
  f.disposers.forEach(off => off());
  assert.equal(f.listeners.has('workspace/session-deleted'), false);
});
