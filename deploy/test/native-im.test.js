import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import yaml from 'js-yaml';
import { readBaseline } from '../runtime-utils.mjs';
import { EXPRESSION_SCHEMA } from '../plugin-bundles.mjs';
import { normalizeProfileBundles } from '../profile-bundles.mjs';
import { checkNativeBundle } from '../profile-preflight.mjs';
import { apply } from '../../packages/assistant-native-im/src/provision.js';
import { commandMenu, menuCommands } from '../../packages/channel-telegram/src/command-menus.js';

const repo = resolve(import.meta.dirname, '../..');
const catalog = JSON.parse(readFileSync(join(repo, 'deploy/plugin-catalog.json'), 'utf8'));
const official = '@deepseek-ai/dsh-im-bundle';
const baseline = readBaseline(join(repo, 'deploy/gen-preset.mjs'));
const patch = dir => yaml.load(readFileSync(join(repo, 'packages', dir, 'cordis.patch.yml'), 'utf8'), {schema:EXPRESSION_SCHEMA});

test('迁移前 25 个内置命令在原生 IM 和 Telegram 公开菜单中均有入口', () => {
  // 73c334b 的 channel-core/src/commands.js，独立于生成器，避免两边同步漏项。
  const original = 'help status whoami new sessions resume model delivery topic think team_mode display input queue steer plan permission preset compact goal stop skip usage retry notify'.split(' ');
  const core = patch('assistant-core-bundle');
  const host = core.find(row => row.id === 'im-session-commands').config.passthrough;
  const telegram = core.flatMap(row => row.insert ?? []).find(row => row.id === 'channel-telegram');
  const menu = commandMenu(menuCommands(telegram.config.passthrough)).map(row => row.command);
  assert.ok(host.includes('assistant-model') && !host.includes('model'));
  const available = new Set(['help','status','new','stop','clear',...host.map(name=>name==='assistant-model'?'model':name)]);
  assert.deepEqual(original.filter(name => !available.has(name)), []);
  assert.deepEqual(original.filter(name => !menu.includes(name)), []);
  assert.deepEqual(menu.filter(name => name.startsWith('assistant-')), []);
});

test('core/full 只挂一个固定版本的原生 IM 层；全功能通道共用 Connector 与 HTTP 隔离域', () => {
  for (const flavor of ['core', 'full']) {
    const manifest = normalizeProfileBundles({}, {flavor, repo, protocol:'file'});
    assert.equal(manifest.dependencies[official], baseline);
    assert.equal(manifest.dsh.profile.bundles[2], official);
    assert.equal(manifest.dsh.profile.bundles.filter(name => name === official).length, 1);
  }
  const core = patch('assistant-core-bundle');
  const full = patch('assistant-bundle');
  const slots = core.flatMap(row => row.insert ?? []);
  for (const {id} of catalog.nativeIm) {
    const rows = core.filter(row => row.id === id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].disabled.__jsExpr, catalog.daemonDisabled);
    assert.equal(slots.some(row => row.id === id), false);
  }
  assert.equal(core.find(row => row.id === 'im').config, undefined);
  const passthrough = core.find(row => row.id === 'im-session-commands').config.passthrough;
  for (const name of ['compact','agent','task','upgrade','sessions','resume','think','notify','topic','answer','skip','delivery']) {
    assert.ok(passthrough.includes(name), name + ' not wired through native IM commands');
  }
  assert.deepEqual(slots.find(row => row.id === 'channel-telegram').config.passthrough,
    passthrough.map(name=>name==='assistant-model'?'model':name).filter(command => !command.startsWith('assistant-')));
  assert.equal(slots.some(row => ['channel-core','assistant-ops-bridge'].includes(row.id)), false);
  for (const platform of ['telegram', 'discord', 'wecom']) {
    const id = 'channel-' + platform;
    const row = slots.find(slot => slot.id === id);
    assert.equal(row.name, '@junjiangao/' + id + '/native');
    assert.equal(row.disabled, true);
    assert.deepEqual(row.isolate, {http:'im'});
    assert.deepEqual(row.inject, ['assistantNativeIm','imConnector']);
    assert.equal(full.find(override => override.id === id).disabled.__jsExpr, catalog.daemonDisabled);
  }
});

test('安装后按真实 bundle 校验插件，而不是假设全局 CLI 已包含原生 IM', t => {
  const dir = mkdtempSync(join(tmpdir(),'im-bundle-'));
  t.after(() => rmSync(dir, {recursive:true,force:true}));
  writeFileSync(join(dir,'package.json'), JSON.stringify({name:official,version:baseline,dsh:{bundle:{patch:'./cordis.patch.yml'}}}));
  const save = rows => writeFileSync(join(dir,'cordis.patch.yml'), yaml.dump([{insert:rows}]));
  save(catalog.nativeIm);
  checkNativeBundle(dir, baseline);
  save(catalog.nativeIm.filter(row => row.id !== 'im-connector'));
  assert.throws(() => checkNativeBundle(dir, baseline), /im-connector/u);
});

test('本机可选初始化原样交给原生准入，等待原生平台，既有机器人不改写', async t => {
  const home = mkdtempSync(join(tmpdir(),'im-local-'));
  const secretEnv = 'DSH_IM_SECRET_TEST_' + process.pid;
  process.env[secretEnv] = 'local-placeholder';
  t.after(() => {delete process.env[secretEnv]; rmSync(home, {recursive:true,force:true});});
  const created = [], warnings = [], platforms = [];
  let changed;
  const connector = {
    list:() => [{platform:'telegram', appId:'existing', enabled:false}],
    platforms:() => platforms,
    observe(listener) { changed = listener; return () => {changed = undefined;}; },
    async create(input) { created.push(input); changed?.(); }
  };
  const ctx = {assistantStartup:{config:{dshHome:home}},imConnector:connector,
    logger:{info() {},warn(...args) {warnings.push(args);}},effect:fn => fn()};
  apply(ctx);
  assert.equal(changed, undefined);
  const access = {users:['42'],chats:[],writable:true,dispatch:{
    cwd:home, provider:'local', model:'test', agentPreset:'standard', output:'assistant-final'
  }};
  const entry = {platform:'wecom', appId:'corp:agent', options:{port:8789}, secretEnv, access};
  writeFileSync(join(home,'im-provision.json'), JSON.stringify([
    entry, {...entry,platform:'telegram',appId:'existing'},
    {...entry,appId:'public',access:{...access,users:[]}},
    {...entry,appId:'invalid',access:{...access,users:[42]}}
  ]));
  apply(ctx);
  assert.equal(created.length, 0);
  platforms.push('telegram','wecom');
  changed();
  await Promise.resolve();
  assert.equal(created.length, 2);
  assert.equal(created[0].secret, 'local-placeholder');
  assert.equal(created[1].secret, 'local-placeholder');
  assert.equal(process.env[secretEnv], undefined);
  assert.deepEqual(created[0].access, access);
  assert.deepEqual(created[0].options, entry.options);
  assert.deepEqual(created[1].access, {...access, users:[]});
  assert.equal(changed, undefined);
  assert.equal(warnings.length, 1);
  assert.doesNotMatch(JSON.stringify(warnings), /local-placeholder/u);
});
