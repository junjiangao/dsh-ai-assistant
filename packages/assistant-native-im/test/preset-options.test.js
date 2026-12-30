import assert from 'node:assert/strict';
import { test } from 'node:test';
import { presetAvailableForNew, presetOptions } from '../src/preset-options.js';

const host = roster => ({ get: name => name === 'agentPresets' ? { remoteExportList: async () => roster } : undefined });

test('Q2.4 候选只包含 ptc 与 legacyIds 标记的真实预设，排除损坏、别名和自定义模式', async () => {
  const roster = { legacyEnabled: true, legacyIds: ['standard', 'alias-only'],
    presets: [{ id: 'ptc', name: 'PTC', isDefault: true }, { id: 'standard', name: '标准' },
      { id: 'chat', name: '聊天' }, { id: 'custom', name: '自定义' }, { id: 'broken', broken: '装配失败' },
      { id: 'alias-only', broken: '别名不可用' }] };
  const ctx = host(roster);
  const info = await presetOptions(ctx);
  assert.equal(info.available, true);
  assert.deepEqual(info.options.map(row => row.id), ['ptc', 'standard']);
  assert.equal(await presetAvailableForNew(ctx, 'ptc'), true);
  assert.equal(await presetAvailableForNew(ctx, 'standard'), true);
  assert.equal(await presetAvailableForNew(ctx, 'chat'), false);
  assert.equal(await presetAvailableForNew(ctx, 'custom'), false);
  assert.equal(await presetAvailableForNew(ctx, 'broken'), false);
  assert.equal(await presetAvailableForNew(ctx, 'alias-only'), false);
});

test('传统模式关闭或只有一个选项时不可切换，但显式 ptc 仍可用于新会话', async () => {
  const off = host({ legacyEnabled: false, legacyIds: ['standard'],
    presets: [{ id: 'ptc' }, { id: 'standard' }] });
  assert.equal((await presetOptions(off)).available, false);
  assert.equal((await presetOptions(off)).reason, 'legacy-off');
  assert.equal(await presetAvailableForNew(off, 'standard'), false);
  assert.equal(await presetAvailableForNew(off, 'ptc'), true);
  const single = host({ legacyEnabled: true, legacyIds: ['standard'], presets: [{ id: 'ptc' }] });
  assert.equal((await presetOptions(single)).reason, 'single');
  assert.equal(await presetAvailableForNew(single, 'ptc'), true);
  assert.equal(await presetAvailableForNew(single, 'standard'), false);
  assert.equal((await presetOptions({ get: () => undefined })).reason, 'no-service');
  const unexported = { get: () => ({ list: async () => [] }) };
  assert.equal((await presetOptions(unexported)).reason, 'unexported');
  assert.equal(await presetAvailableForNew(unexported, 'ptc'), false);
});
