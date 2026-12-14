import assert from 'node:assert/strict';
import { it } from 'node:test';
import { ensureWorkspace, workspaceIdFor } from '../src/workspace.js';

it('按宿主解析结果复用工作区，无需枚举条目或改写原有标题', async () => {
  const workspace = { id: 'native-id', title: '用户标题' };
  const workspaceDir = '/work/project';
  const registry = {
    async resolveByPath(path) { assert.equal(path, workspaceDir); return workspace; },
    list() { assert.fail('不应扫描工作区'); },
    create() { assert.fail('不应重复登记'); }
  };
  assert.deepEqual(await ensureWorkspace({ registry, workspaceDir }), { created: false, workspace });
  assert.equal(await workspaceIdFor({ registry: { resolveByPath: registry.resolveByPath }, workspaceDir }), workspace.id);
});

it('仅有 list/create 的旧注册表继续按目录复用', async () => {
  const workspace = { id: 'legacy-id', path: process.cwd() };
  const registry = { list: () => [workspace], create() { assert.fail('不应重复登记'); } };
  assert.equal(await workspaceIdFor({ registry, workspaceDir: '.' }), workspace.id);
});
