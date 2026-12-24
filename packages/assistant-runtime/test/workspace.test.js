import assert from 'node:assert/strict';
import { it } from 'node:test';
import { attachSessionWorkspace, ensureWorkspace, workspaceIdFor } from '../src/workspace.js';

it('按新版宿主列出的唯一目录候选复用工作区，不改写原有标题', async () => {
  const workspace = { id: 'native-id', title: '用户标题' };
  const workspaceDir = '/work/project';
  const registry = {
    async findByMainDirectory(path) { assert.equal(path, workspaceDir); return [workspace]; },
    list() { assert.fail('不应扫描工作区'); },
    create() { assert.fail('不应重复登记'); }
  };
  assert.deepEqual(await ensureWorkspace({ registry, workspaceDir }), { created: false, workspace });
  assert.equal(await workspaceIdFor({ registry: { findByMainDirectory: registry.findByMainDirectory }, workspaceDir }), workspace.id);
});

it('多个工作区使用同一目录时拒绝选取，也不挂接会话', async () => {
  const attached=[];
  const registry={findByMainDirectory:async()=>[
    {id:'first',attachSession:id=>attached.push(['first',id])},
    {id:'second',attachSession:id=>attached.push(['second',id])}
  ],create(){assert.fail('目录已有多个候选，不应再创建') }};
  await assert.rejects(ensureWorkspace({registry,workspaceDir:'/work/project'}),/多个工作区/u);
  const warnings=[];
  assert.equal(await attachSessionWorkspace({registry,sessionId:'s',cwd:'/work/project',warn:message=>warnings.push(message)}),false);
  assert.deepEqual(attached,[]);
  assert.match(warnings[0],/多个/u);
});

it('仅有 list/create 的旧注册表继续按目录复用', async () => {
  const workspace = { id: 'legacy-id', path: process.cwd() };
  const registry = { list: () => [workspace], create() { assert.fail('不应重复登记'); } };
  assert.equal(await workspaceIdFor({ registry, workspaceDir: '.' }), workspace.id);
});
