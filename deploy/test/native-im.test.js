import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import yaml from 'js-yaml';
import { prepareNativeProfile } from '../native-im.mjs';
import { readBaseline } from '../upgrade-lib.mjs';
import { EXPRESSION_SCHEMA, generatePluginBundles } from '../plugin-bundles.mjs';
import { assertIndependent, routeFor } from '../../packages/assistant-native-im/src/config.js';
import { apply } from '../../packages/assistant-native-im/src/index.js';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'native-im-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const home = join(root, 'home'), cwd = join(root, 'work');
  mkdirSync(cwd);
  const config = {platform:'feishu', appId:'app', user:'owner', chat:'private', provider:'provider', model:'model', cwd};
  prepareNativeProfile(home, config);
  return {home, config, route:routeFor(config, home)};
}

test('独立 Profile 复用 core/Web，锁定原生 bundle，官方 IM 只挂一个 dispatcher 和只读工具', t => {
  const {home, config, route} = fixture(t);
  const manifest = JSON.parse(readFileSync(join(home, 'profiles/assistant-native/package.json'), 'utf8'));
  assert.deepEqual(manifest.dsh.profile.bundles, [
    '@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@junjiangao/assistant-core-bundle',
    '@deepseek-ai/dsh-im-bundle', '@junjiangao/assistant-native-im'
  ]);
  assert.equal(manifest.dependencies['@deepseek-ai/dsh-im-bundle'],
    readBaseline(resolve(import.meta.dirname, '../gen-preset.mjs')));
  assert.equal(route.platform, 'lark');
  assert.equal(route.options.platform, 'feishu');
  assert.equal(routeFor({...config, platform:'qq'}, home).platform, 'qq');
  assert.deepEqual(route.access.users, ['owner']);
  assert.deepEqual(route.access.chats, ['private']);
  assert.equal(route.access.dispatch.output, 'assistant-final');
  assert.equal(route.access.dispatch.delivery, 'followup');
  assert.throws(() => prepareNativeProfile(home, config), /空的新数据目录/u);
  assert.throws(() => routeFor({...config, user:''}, home), /非空/u);
  assert.throws(() => routeFor({...config, chat:''}, home), /非空/u);
  assert.throws(() => assertIndependent(home, {DSH_IM_DEVICE_MODE:'strict'}), /配对设备/u);
  mkdirSync(join(home, 'channels'));
  writeFileSync(join(home, 'channels/device-required.json'), '{}');
  assert.throws(() => assertIndependent(home, {}), /配对设备/u);
  generatePluginBundles({check:true});
  const patch = yaml.load(readFileSync(resolve(import.meta.dirname, '../../packages/assistant-native-im/cordis.patch.yml'), 'utf8'),
    {schema:EXPRESSION_SCHEMA});
  const rows = Object.fromEntries(patch.map(row => [row.id, row]));
  assert.equal(rows.im.config.tools.readOnly, true);
  assert.deepEqual(rows.im.inject, ['assistantNativeAccess']);
  assert.equal(rows['im-connector-ui'].disabled, true);
  assert.deepEqual(rows['im-connector-qq'].inject, ['assistantNativeIm']);
  assert.deepEqual(rows['im-connector-lark'].inject, ['assistantNativeIm']);
  assert.equal(rows.permission.config.presets['danger-full-access'], undefined);
});

test('同一托管会话挂到 Web，原生 IM 提交一次；同会话 Web 续聊不会转发，未知送达不重跑', async t => {
  const {home, route} = fixture(t);
  const hooks = {}, sent = [], attached = [];
  const bot = {...route, satoriId:'lark:app'};
  const record = {sessionId:'session', output:route.access.dispatch.output, owner:'dispatcher'};
  const trigger = {key:'request', sender:{id:'owner'}, chat:{key:'target', bot:bot.satoriId, ref:{type:'direct', id:'private'}}};
  const events = [], session = {id:record.sessionId, readEvents:async (from, to) => events.slice(from, to)};
  const workspace = {path:route.access.dispatch.cwd, attachSession:async id => attached.push(id)};
  let renderer;
  const ctx = {
    assistantNativeAccess:{home, route}, logger:{warn() {}},
    imConnector:{list:() => [bot]},
    workspaceRegistry:{list:() => [workspace], create:assert.fail, resolveByPath:async () => workspace},
    im:{
      history:{get:key => key === trigger.key ? trigger : undefined},
      sessions:{get:id => id === record.sessionId ? record : undefined},
      outputs:{register(value) { renderer = value; }},
      send:async (...args) => { sent.push(args); return {status:'uncertain'}; }
    },
    on(name, listener) { hooks[name] = listener; },
    effect:setup => setup(), provide() {}
  };
  apply(ctx);
  let submissions = 0;
  await hooks['im/message']({message:trigger}, () => ++submissions);
  assert.equal(submissions, 1);
  await hooks['agent/created']({agent:{session}});
  assert.deepEqual(attached, [session.id]);
  assert.equal(renderer.id, record.output);

  const append = (type, data) => {
    const event = {seq:events.length, type, data};
    events.push(event);
    hooks['session/event'](session, event);
  };
  for (const [turn, kind] of [[1, 'im'], [2, 'user']]) {
    append('turn/start', {turn});
    const output = renderer.begin({session:record, turn, trigger}, {chat:trigger.chat.key});
    hooks['agent/inbox/claimed']({agent:{session}, message:{source:{kind}}, turn});
    append('assistant/message', {turn, step:1, message:{content:[{type:'text',text:'planning'}, {type:'tool-call'}]}});
    append('assistant/message', {turn, step:2, message:{content:[{type:'reasoning'}, {type:'text',text:'result'}]}});
    append('turn/end', {turn, reason:{kind:'completed'}});
    await output.end();
  }
  assert.deepEqual(sent, [['target', 'result', {session:session.id, quote:'request', operationId:'assistant-final:session:1'}]]);
});

test('首次注册等待官方平台，只创建一次，存量准入不一致不启动适配器', t => {
  const {home, route} = fixture(t);
  const created = [], platforms = [], listeners = new Set();
  const connector = {
    list:() => [], platforms:() => platforms,
    observe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    create:async ({secret, ...bot}) => { created.push(bot); }
  };
  const ctx = {
    assistantNativeAccess:{home, route}, imConnector:connector,
    im:{outputs:{register() {}}}, effect:setup => setup(), on() {}, provide() {}
  };
  const previous = process.env.DSH_NATIVE_IM_SECRET;
  t.after(() => { if (previous === undefined) delete process.env.DSH_NATIVE_IM_SECRET; else process.env.DSH_NATIVE_IM_SECRET = previous; });
  process.env.DSH_NATIVE_IM_SECRET = randomUUID();
  apply(ctx);
  assert.equal(process.env.DSH_NATIVE_IM_SECRET, undefined);
  for (const platform of ['qq', 'lark']) {
    platforms.push(platform);
    for (const changed of listeners) changed();
  }
  assert.deepEqual(created, [route]);
  assert.equal(listeners.size, 0);
  connector.list = () => [{...route, satoriId:'lark:app', access:{...route.access, users:[]}}];
  assert.throws(() => apply(ctx), /已有不同/u);
});
