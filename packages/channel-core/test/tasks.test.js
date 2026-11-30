import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createTasks } from '../src/tasks.js';

const input = {
  parentId: 'parent', owner: 'owner', route: { channel: 'wecom', account: 'default', chatId: 'owner' },
  role: { id: 'research' }, prompt: '核对资料', requestId: 'same-request'
};

test('任务按请求去重，重启后把在途执行和投递留给人工核对', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'assistant-tasks-'));
  const path = join(dir, 'tasks.json');
  const dependencies = {
    dir, workspaceDir: dir, ctx: {},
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
      { ...record, id: 'sent-before-crash', state: 'completed', delivery: 'sending' }
    ]));
    const restarted = createTasks(dependencies);
    try {
      assert.equal(restarted.get(id).state, 'unknown');
      assert.equal(restarted.get('sent-before-crash').delivery, 'unknown');
      assert.equal(restarted.runningChild(record.childId), undefined);
    } finally {
      await restarted.stop();
    }
  } finally {
    await current.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
