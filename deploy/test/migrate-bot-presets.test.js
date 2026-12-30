import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { migrateBotPresets, openNativeConnector, parseMigrationArgs, previewBotPresetMigration } from '../migrate-bot-presets.mjs';

function standardBot(id, overrides = {}) {
  return {
    id, platform: 'telegram', label: id.toUpperCase(), appId: 'app-' + id, satoriId: 'telegram:' + id,
    options: {}, enabled: true, createdAt: 1, updatedAt: 10,
    access: {
      users: ['42'], chats: ['c1'], writable: true,
      dispatch: {
        agentPreset: 'standard', provider: 'p', model: 'm', cwd: '/work', output: 'assistant-final',
        restrict: { deny: ['shell'] }
      }
    },
    ...overrides
  };
}

/** 内存态的原生 ImConnector 替身：只有公开的 list/get/update，写操作不落存储文件。 */
function fakeConnector(seed) {
  const store = new Map(Object.entries(structuredClone(seed)));
  let clock = 1000;
  const updates = [];
  const hooks = {};
  const connector = {
    list: () => [...store.values()].map(bot => structuredClone(bot)),
    get: id => store.has(id) ? structuredClone(store.get(id)) : undefined,
    async update(id, patch) {
      updates.push({ id, patch: structuredClone(patch) });
      await hooks.beforeApply?.(id, patch, connector);
      const outcome = await hooks.decide?.(id, patch, connector);
      if (outcome === 'no-write' || outcome === 'no-write-error') throw Error('native update refused');
      const bot = store.get(id);
      if (!bot) throw Error('not-found');
      const next = {
        ...bot,
        ...patch.label === undefined ? {} : { label: patch.label },
        ...patch.options === undefined ? {} : { options: patch.options },
        ...patch.enabled === undefined ? {} : { enabled: patch.enabled },
        ...patch.access === undefined ? {} : { access: structuredClone(patch.access) },
        updatedAt: Math.max(++clock, bot.updatedAt + 1)
      };
      store.set(id, next);
      await hooks.afterApply?.(id, next, connector);
      if (outcome === 'write-and-throw') throw Error('native update reply lost');
      return structuredClone(next);
    },
    updates,
    store,
    hooks
  };
  return connector;
}

function fixture(t, seed = { 'bot-a': standardBot('bot-a'), 'bot-b': { ...standardBot('bot-b'), platform: 'wecom', satoriId: 'wecom:b', updatedAt: 20, access: { users: [], chats: [], writable: false, dispatch: { agentPreset: 'ptc', provider: 'p', model: 'm', cwd: '/work' } } } }) {
  const home = mkdtempSync(join(tmpdir(), 'bot-migrate-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return { home, connector: fakeConnector(seed) };
}

const recordFile = home => join(home, 'run', 'bot-preset-migration.json');
const readRecord = home => JSON.parse(readFileSync(recordFile(home), 'utf8'));

test('预览只通过原生 list() 识别 standard 候选，不读写存储文件', t => {
  const { home, connector } = fixture(t);
  const preview = previewBotPresetMigration(connector);
  assert.equal(preview.schema, 1);
  assert.equal(preview.source, 'imConnector');
  assert.deepEqual(preview.affected.map(row => [row.botId, row.satoriId, row.from, row.to, row.beforeUpdatedAt]),
    [['bot-a', 'telegram:bot-a', 'standard', 'ptc', 10]]);
  assert.deepEqual(preview.skipped.map(row => [row.botId, row.reason]), [['bot-b', 'other-mode']]);
  assert.equal(existsSync(join(home, 'storages')), false);
  assert.equal(connector.updates.length, 0);
  assert.throws(() => previewBotPresetMigration(undefined), /原生 ImConnector/u);
});

test('apply 与 revert 必须绑定授权预览，CLI 的 --expect 不可省略', async t => {
  const { home, connector } = fixture(t);
  await assert.rejects(migrateBotPresets({ connector, home, apply: true }), /授权预览/u);
  await assert.rejects(migrateBotPresets({ connector, home, revert: true }), /授权预览/u);
  assert.equal(connector.updates.length, 0);
  assert.equal(existsSync(recordFile(home)), false);
  assert.throws(() => parseMigrationArgs(['/inst', '--apply']), /--expect/u);
  assert.throws(() => parseMigrationArgs(['/inst', '--revert']), /--expect/u);
  assert.deepEqual(parseMigrationArgs(['/inst', '--apply', '--expect', 'preview.json']),
    { home: '/inst', apply: true, revert: false, expect: 'preview.json', only: undefined, backup: undefined, connector: undefined, runtimeRoot: undefined });
});

test('迁移只经原生 update 改 dispatch.agentPreset，写前记意图、写后回读确认并更新迁移记录', async t => {
  const { home, connector } = fixture(t);
  let intent;
  connector.hooks.beforeApply = async id => {
    intent = readRecord(home).entries.find(row => row.botId === id);
  };
  const preview = previewBotPresetMigration(connector);
  const result = await migrateBotPresets({ connector, home, apply: true, expected: preview });
  assert.equal(result.mode, 'apply');
  assert.equal(result.wrote, true);
  assert.equal(result.results[0].status, 'confirmed');
  assert.equal(intent.confirmed, false);
  assert.equal(intent.afterUpdatedAt, null);
  assert.equal(connector.updates.length, 1);
  assert.deepEqual(connector.updates[0].patch, {
    access: {
      users: ['42'], chats: ['c1'], writable: true,
      dispatch: {
        agentPreset: 'ptc', provider: 'p', model: 'm', cwd: '/work', output: 'assistant-final',
        restrict: { deny: ['shell'] }
      }
    }
  });
  const record = readRecord(home);
  assert.equal(record.schemaVersion, 1);
  assert.equal(record.entries[0].botId, 'bot-a');
  assert.equal(record.entries[0].satoriId, 'telegram:bot-a');
  assert.equal(record.entries[0].from, 'standard');
  assert.equal(record.entries[0].to, 'ptc');
  assert.equal(record.entries[0].confirmed, true);
  assert.equal(record.entries[0].afterUpdatedAt, result.results[0].updatedAt);
  assert.equal(existsSync(result.backup), true);
  assert.equal(statSync(result.backup).mode & 0o777, 0o600);
  assert.equal(JSON.parse(readFileSync(result.backup, 'utf8')).source, 'imConnector.list');
  assert.doesNotMatch(readFileSync(result.backup, 'utf8'), /secret/u);
  // 再次 apply 没有候选，不写也不覆盖已有备份。
  const again = await migrateBotPresets({ connector, home, apply: true, expected: preview });
  assert.equal(again.wrote, false);
  assert.equal(connector.updates.length, 1);
});

test('备份文件已存在时拒绝覆盖且不写入机器人', async t => {
  const { home, connector } = fixture(t);
  const backup = join(home, 'existing-backup.json');
  writeFileSync(backup, '{"keep":true}\n');
  const preview = previewBotPresetMigration(connector);
  await assert.rejects(migrateBotPresets({ connector, home, apply: true, expected: preview, backup }),
    error => error?.code === 'EEXIST');
  assert.equal(readFileSync(backup, 'utf8'), '{"keep":true}\n');
  assert.equal(connector.updates.length, 0);
});

test('授权预览后用户修改或新增的机器人跳过，不被覆盖；只处理 --only 指定项', async t => {
  const { home, connector } = fixture(t);
  const preview = previewBotPresetMigration(connector);
  connector.store.get('bot-a').updatedAt = 11;
  connector.store.set('bot-c', standardBot('bot-c', { platform: 'qq', satoriId: 'qq:bot-c', updatedAt: 1 }));
  const result = await migrateBotPresets({ connector, home, apply: true, expected: preview, only: ['bot-a', 'bot-c'] });
  assert.equal(result.wrote, false);
  assert.deepEqual(result.results.map(row => [row.botId, row.status, row.reason]),
    [['bot-a', 'skipped', 'modified-before-write']]);
  assert.equal(connector.updates.length, 0);
  assert.equal(connector.get('bot-a').access.dispatch.agentPreset, 'standard');
  assert.equal(connector.get('bot-c').access.dispatch.agentPreset, 'standard');
  assert.equal(existsSync(recordFile(home)), false);
  // 授权之后才新增的 standard 机器人不在授权预览内，跳过并报告。
  const second = fixture(t);
  const authorized = previewBotPresetMigration(second.connector);
  second.connector.store.set('bot-d', standardBot('bot-d', { platform: 'qq', satoriId: 'qq:bot-d', updatedAt: 2 }));
  const applied = await migrateBotPresets({ connector: second.connector, home: second.home, apply: true, expected: authorized });
  assert.deepEqual(applied.results.map(row => [row.botId, row.status]), [['bot-a', 'confirmed']]);
  assert.deepEqual(applied.skipped.filter(row => row.reason === 'not-in-authorized-preview').map(row => row.botId), ['bot-d']);
  assert.equal(second.connector.get('bot-d').access.dispatch.agentPreset, 'standard');
});

test('部分成功、失败与未知结果都保留核对状态，重试不覆盖已确认项', async t => {
  const { home, connector } = fixture(t, {
    'bot-a': standardBot('bot-a'),
    'bot-c': standardBot('bot-c', { platform: 'qq', satoriId: 'qq:bot-c' })
  });
  const preview = previewBotPresetMigration(connector);
  connector.hooks.decide = async id => id === 'bot-c' ? 'no-write' : undefined;
  const partial = await migrateBotPresets({ connector, home, apply: true, expected: preview });
  assert.deepEqual(partial.results.map(row => [row.botId, row.status, row.reason ?? null]), [
    ['bot-a', 'confirmed', null],
    ['bot-c', 'failed', 'update-failed']
  ]);
  let record = readRecord(home);
  assert.equal(record.entries.find(row => row.botId === 'bot-a').confirmed, true);
  const failed = record.entries.find(row => row.botId === 'bot-c');
  assert.equal(failed.confirmed, false);
  assert.equal(failed.afterUpdatedAt, null);
  // 重试只处理仍符合条件的 bot-c，不重复写已确认的 bot-a。
  connector.hooks.decide = undefined;
  const retried = await migrateBotPresets({ connector, home, apply: true, expected: preview });
  assert.deepEqual(retried.results.map(row => [row.botId, row.status]), [['bot-c', 'confirmed']]);
  assert.deepEqual(connector.updates.map(row => row.id), ['bot-a', 'bot-c', 'bot-c']);
  record = readRecord(home);
  assert.equal(record.entries.find(row => row.botId === 'bot-a').confirmed, true);
  assert.equal(record.entries.find(row => row.botId === 'bot-c').confirmed, true);
  // 写入回执丢失但实际已落盘：结果未知，不得标记 confirmed，也不重复覆盖。
  const unknownFixture = fixture(t, { 'bot-a': standardBot('bot-a') });
  const unknownPreview = previewBotPresetMigration(unknownFixture.connector);
  unknownFixture.connector.hooks.decide = async () => 'write-and-throw';
  const unknown = await migrateBotPresets({ connector: unknownFixture.connector, home: unknownFixture.home, apply: true, expected: unknownPreview });
  assert.deepEqual(unknown.results.map(row => [row.botId, row.status, row.reason]), [['bot-a', 'unknown', 'readback-mismatch']]);
  const unknownEntry = readRecord(unknownFixture.home).entries[0];
  assert.equal(unknownEntry.confirmed, false);
  assert.equal(typeof unknownEntry.afterUpdatedAt, 'number');
  assert.equal(unknownEntry.afterUpdatedAt, unknownFixture.connector.get('bot-a').updatedAt);
});

test('逆向恢复只处理可确认的本次写入，存在后续修改或未知结果时保留并报告', async t => {
  const { home, connector } = fixture(t, {
    'bot-a': standardBot('bot-a'),
    'bot-c': standardBot('bot-c', { platform: 'qq', satoriId: 'qq:bot-c' })
  });
  const preview = previewBotPresetMigration(connector);
  const applied = await migrateBotPresets({ connector, home, apply: true, expected: preview });
  assert.deepEqual(applied.results.map(row => row.status), ['confirmed', 'confirmed']);
  // 用户随后修改了 bot-c：恢复不得覆盖。
  const current = connector.store.get('bot-c');
  current.access.dispatch.agentPreset = 'custom';
  current.updatedAt = 5000;
  const reverted = await migrateBotPresets({ connector, home, revert: true, expected: preview });
  assert.deepEqual(reverted.results.map(row => [row.botId, row.status, row.reason ?? null]), [
    ['bot-a', 'reverted', null],
    ['bot-c', 'skipped', 'modified-after-migration']
  ]);
  assert.equal(connector.get('bot-a').access.dispatch.agentPreset, 'standard');
  assert.deepEqual(connector.get('bot-a').access.users, ['42']);
  assert.deepEqual(connector.get('bot-a').access.dispatch.restrict, { deny: ['shell'] });
  assert.equal(connector.get('bot-c').access.dispatch.agentPreset, 'custom');
  const record = readRecord(home);
  const revertedEntry = record.entries.find(row => row.botId === 'bot-a');
  assert.equal(revertedEntry.confirmed, false);
  assert.equal(typeof revertedEntry.revertedAt, 'string');
  assert.equal(record.entries.find(row => row.botId === 'bot-c').confirmed, true);
  // 再次恢复不重复写已恢复项。
  const again = await migrateBotPresets({ connector, home, revert: true, expected: preview });
  assert.deepEqual(again.results.map(row => [row.botId, row.status === 'skipped' ? row.reason : row.status]), [
    ['bot-a', 'already-reverted'],
    ['bot-c', 'modified-after-migration']
  ]);
  // 未确认（未知结果）的条目不能作为恢复依据。
  const unknownFixture = fixture(t, { 'bot-a': standardBot('bot-a') });
  const unknownPreview = previewBotPresetMigration(unknownFixture.connector);
  unknownFixture.connector.hooks.decide = async () => 'write-and-throw';
  await migrateBotPresets({ connector: unknownFixture.connector, home: unknownFixture.home, apply: true, expected: unknownPreview });
  unknownFixture.connector.hooks.decide = undefined;
  const skipped = await migrateBotPresets({ connector: unknownFixture.connector, home: unknownFixture.home, revert: true, expected: unknownPreview });
  assert.deepEqual(skipped.results.map(row => [row.botId, row.status, row.reason]), [['bot-a', 'unknown', 'interrupted-write-observed-target']]);
  assert.equal(unknownFixture.connector.get('bot-a').access.dispatch.agentPreset, 'ptc');
  // 恢复回读不一致：未知结果，不再计为已确认。
  const mismatch = fixture(t, { 'bot-a': standardBot('bot-a') });
  const mismatchPreview = previewBotPresetMigration(mismatch.connector);
  await migrateBotPresets({ connector: mismatch.connector, home: mismatch.home, apply: true, expected: mismatchPreview });
  mismatch.connector.hooks.afterApply = async (id, bot, native) => {
    native.store.set(id, { ...native.store.get(id), updatedAt: bot.updatedAt + 100 });
  };
  const unknownRevert = await migrateBotPresets({ connector: mismatch.connector, home: mismatch.home, revert: true, expected: mismatchPreview });
  assert.deepEqual(unknownRevert.results.map(row => [row.botId, row.status, row.reason]), [['bot-a', 'unknown', 'readback-mismatch']]);
  const unknownRevertEntry = readRecord(mismatch.home).entries[0];
  assert.equal(unknownRevertEntry.confirmed, false);
  assert.equal(typeof unknownRevertEntry.revertUpdatedAt, 'number');
});

test('中断留下的 writing/unknown/reverting 记录只经原生回读核对，不误认也不重放', async t => {
  const { home, connector } = fixture(t, {
    'bot-landed': standardBot('bot-landed', { updatedAt: 2001, access: { users: ['42'], chats: ['c1'], writable: true, dispatch: { agentPreset: 'ptc', provider: 'p', model: 'm', cwd: '/work' } } }),
    'bot-unchanged': standardBot('bot-unchanged', { updatedAt: 10 }),
    'bot-modified': standardBot('bot-modified', { updatedAt: 3001, access: { users: ['42'], chats: ['c1'], writable: true, dispatch: { agentPreset: 'custom', provider: 'p', model: 'm', cwd: '/work' } } }),
    'bot-reverting': standardBot('bot-reverting', { updatedAt: 4001, access: { users: ['42'], chats: ['c1'], writable: true, dispatch: { agentPreset: 'standard', provider: 'p', model: 'm', cwd: '/work' } } }),
    'bot-fresh': standardBot('bot-fresh', { updatedAt: 10 })
  });
  mkdirSync(join(home, 'run'), { recursive: true });
  writeFileSync(recordFile(home), JSON.stringify({
    schemaVersion: 1,
    entries: [
      { botId: 'bot-landed', satoriId: 'telegram:bot-landed', from: 'standard', to: 'ptc', beforeUpdatedAt: 10, afterUpdatedAt: null, confirmed: false, state: 'writing' },
      { botId: 'bot-unchanged', satoriId: 'telegram:bot-unchanged', from: 'standard', to: 'ptc', beforeUpdatedAt: 10, afterUpdatedAt: null, confirmed: false, state: 'writing' },
      { botId: 'bot-modified', satoriId: 'telegram:bot-modified', from: 'standard', to: 'ptc', beforeUpdatedAt: 10, afterUpdatedAt: null, confirmed: false, state: 'unknown' },
      { botId: 'bot-reverting', satoriId: 'telegram:bot-reverting', from: 'standard', to: 'ptc', beforeUpdatedAt: 10, afterUpdatedAt: 2000, confirmed: false, state: 'reverting' }
    ]
  }, null, 2));

  // preview 只读附加核对结果，不修改迁移记录文件。
  const beforeText = readFileSync(recordFile(home), 'utf8');
  const preview = previewBotPresetMigration(connector, home);
  assert.equal(readFileSync(recordFile(home), 'utf8'), beforeText);
  assert.deepEqual(
    preview.pendingReconciliation.map(row => [row.botId, row.reason]),
    [
      ['bot-landed', 'interrupted-write-observed-target'],
      ['bot-unchanged', 'interrupted-write-unchanged'],
      ['bot-modified', 'interrupted-write-modified'],
      ['bot-reverting', 'interrupted-revert-observed-source']
    ]
  );

  // apply 先核对中断记录且绝不重放；只迁移全新的 bot-fresh。
  const applied = await migrateBotPresets({ connector, home, apply: true, expected: preview });
  assert.deepEqual(connector.updates.map(row => row.id), ['bot-fresh']);
  assert.deepEqual(
    applied.results.map(row => [row.botId, row.status, row.reason ?? null]),
    [
      ['bot-landed', 'unknown', 'interrupted-write-observed-target'],
      ['bot-unchanged', 'unknown', 'interrupted-write-unchanged'],
      ['bot-modified', 'unknown', 'interrupted-write-modified'],
      ['bot-reverting', 'unknown', 'interrupted-revert-observed-source'],
      ['bot-fresh', 'confirmed', null]
    ]
  );
  const record = readRecord(home);
  assert.equal(record.entries.find(row => row.botId === 'bot-landed').confirmed, false);
  assert.equal(record.entries.find(row => row.botId === 'bot-landed').afterUpdatedAt, 2001);
  assert.equal(record.entries.find(row => row.botId === 'bot-unchanged').confirmed, false);
  assert.equal(record.entries.find(row => row.botId === 'bot-reverting').state, 'revert-unknown');
  assert.equal(record.entries.find(row => row.botId === 'bot-fresh').confirmed, true);

  // revert 遇到待核对记录同样不撤销、不重放，仅撤销已确认的 bot-fresh。
  const reverted = await migrateBotPresets({ connector, home, revert: true, expected: preview });
  assert.deepEqual(connector.updates.map(row => row.id), ['bot-fresh', 'bot-fresh']);
  assert.equal(reverted.results.find(row => row.botId === 'bot-fresh').status, 'reverted');
  for (const id of ['bot-landed', 'bot-unchanged', 'bot-modified', 'bot-reverting']) {
    assert.equal(reverted.results.find(row => row.botId === id).status, 'unknown');
  }
});

test('内置原生 ImConnector 入口无需 --connector 即可完成 preview/apply/revert 并阻止并发写入', { skip: !process.env.DSH_SOURCE_DIR }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'bot-migrate-native-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, 'storages'), { recursive: true });
  writeFileSync(join(home, 'storages', 'im_connector.json'), JSON.stringify({
    unit: { name: 'im_connector', version: 1 },
    global: null,
    tables: {
      bots: {
        'bot-a': standardBot('bot-a'),
        'bot-b': { ...standardBot('bot-b'), platform: 'wecom', satoriId: 'wecom:b', updatedAt: 20, access: { users: [], chats: [], writable: false, dispatch: { agentPreset: 'ptc', provider: 'p', model: 'm', cwd: '/work' } } }
      }
    }
  }, null, 2));

  // daemon 存活时拒绝 writeMode。
  mkdirSync(join(home, 'run'), { recursive: true });
  writeFileSync(join(home, 'run', 'host.pid'), String(process.pid) + '\n');
  await assert.rejects(openNativeConnector({ home, runtimeRoot: process.env.DSH_SOURCE_DIR, writeMode: true }), /daemon 正在运行/u);
  rmSync(join(home, 'run', 'host.pid'));

  const opened = await openNativeConnector({ home, runtimeRoot: process.env.DSH_SOURCE_DIR, writeMode: true });
  try {
    const preview = await migrateBotPresets({ connector: opened.connector, home });
    assert.equal(preview.mode, 'preview');
    assert.deepEqual(preview.affected.map(row => row.botId), ['bot-a']);
    assert.deepEqual(preview.skipped.map(row => row.botId), ['bot-b']);

    const applied = await migrateBotPresets({ connector: opened.connector, home, apply: true, expected: preview });
    assert.equal(applied.results[0].status, 'confirmed');
    assert.equal(opened.connector.get('bot-a').access.dispatch.agentPreset, 'ptc');

    const reverted = await migrateBotPresets({ connector: opened.connector, home, revert: true, expected: preview });
    assert.equal(reverted.results[0].status, 'reverted');
    assert.equal(opened.connector.get('bot-a').access.dispatch.agentPreset, 'standard');
  } finally {
    await opened.dispose();
  }
});
