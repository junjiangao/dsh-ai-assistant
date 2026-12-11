import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTelegramAdapter } from '../src/adapter.js';
import { resolveTelegramConfig } from '../src/config.js';
import { createHttpTransport } from '../src/transport.js';

const command = name => ({name, description:'测试命令 '+name});
const menu = ['help','topic'].map(command);
const key = (scope, lang) => JSON.stringify([scope,lang ?? '']);
const globalScope = type => ({type});

// In-process fetch only: keep the actual adapter, config and Bot API serialization.
function menus(cleanup = [], failOnce) {
  const tables = new Map(), calls = [];
  const cfg = resolveTelegramConfig({}, {DSH_TELEGRAM_COMMAND_MENU_CLEANUP: JSON.stringify(cleanup)});
  const transport = createHttpTransport({token:'offline-fixture', apiBase:'https://fixture.invalid', fetchImpl:async (url, init) => {
    const method = url.split('/').at(-1);
    const {scope, language_code, commands} = JSON.parse(init.body);
    const id = key(scope, language_code);
    calls.push({method, id});
    if (id === failOnce) { failOnce = false; return Response.json({ok:false, description:'fixture unavailable'}, {status:503}); }
    if (method === 'setMyCommands') tables.set(id,commands.map(c=>c.command));
    else if (method === 'deleteMyCommands') tables.delete(id);
    else assert.fail('unexpected method '+method);
    return Response.json({ok:true, result:true});
  }});
  const adapter = createTelegramAdapter({transport, commandMenuCleanup: cfg.commandMenuCleanup});
  return {adapter,tables,calls};
}

test('reused bot: replace defaults, remove masking administrator and explicit locale/member overrides; keep unrelated menus',async () => {
  const member = {type:'chat_member',chat_id:-42,user_id:7};
  const group = globalScope('all_group_chats'), admin = globalScope('all_chat_administrators');
  const other = {type:'chat',chat_id:-200};
  const {adapter,tables,calls} = menus([{...member,language_code:'zh'},{...group,language_code:'zh'}]);
  const memberZh = key(member,'zh'), adminNeutral = key(admin), groupZh = key(group,'zh');
  for (const id of [key(globalScope('default')),key(globalScope('all_private_chats')),key(group),adminNeutral,groupZh,memberZh,key(other),key(member,'en')]) tables.set(id,['retired']);
  const visible = () => [memberZh,key(member),key(admin,'zh'),adminNeutral,groupZh,key(group),key(globalScope('default'))].map(id=>tables.get(id)).find(Boolean);
  assert.deepEqual(visible(), ['retired']);
  assert.equal(await adapter.setCommandMenu(menu),2);
  assert.deepEqual(visible(), ['help']);
  assert.deepEqual(tables.get(key(globalScope('all_private_chats'))),['help','topic']);
  assert.deepEqual(tables.get(key(globalScope('default'))),['help','topic']);
  assert.equal(tables.has(memberZh) || tables.has(adminNeutral) || tables.has(groupZh), false);
  assert.deepEqual(tables.get(key(other)),['retired']);
  assert.deepEqual(tables.get(key(member,'en')),['retired']);
  assert.equal(calls.length,6);
  await adapter.setCommandMenu(menu);
  assert.equal(calls.length,6);
  await adapter.setCommandMenu([command('help')]); // group menu was already just help
  assert.equal(calls.length,8);
  assert.deepEqual(tables.get(key(globalScope('all_private_chats'))), ['help']);
});

test('install fallback before cleaning and retry a failed precise clear without rewriting successful scopes',async () => {
  const chat = {type:'chat',chat_id:-42};
  const {adapter,tables,calls} = menus([chat,chat],key(chat));
  tables.set(key(chat),['retired']);
  await assert.rejects(adapter.setCommandMenu(menu),/清理失败/u);
  assert.deepEqual(tables.get(key(chat)),['retired']);
  await adapter.setCommandMenu(menu);
  assert.equal(tables.has(key(chat)),false);
  assert.deepEqual(calls.slice(0,3).map(x=>x.method), Array(3).fill('setMyCommands'));
  assert.equal(calls.filter(x=>x.id === key(chat)).length,2);
  assert.equal(calls.filter(x=>x.method === 'setMyCommands').length,3);
});

test('a failed fallback publication does not remove an existing, still-usable administrator menu',async () => {
  const admin = key(globalScope('all_chat_administrators'));
  const {adapter,tables,calls} = menus([],key(globalScope('all_group_chats')));
  tables.set(admin,['retired']);
  await assert.rejects(adapter.setCommandMenu(menu),/fixture unavailable/u);
  assert.deepEqual(tables.get(admin),['retired']);
  assert.equal(calls.some(c=>c.method === 'deleteMyCommands'),false);
  await adapter.setCommandMenu(menu);
  assert.equal(tables.has(admin),false);
  assert.deepEqual(tables.get(key(globalScope('all_group_chats'))),['help']);
});

test('unsafe or underspecified cleanup never broadens to the default language or a global scope', () => {
  for (const config of [[{type:'chat_member',chat_id:-42}], [{type:'all_group_chats', language:'zh'}], [{type:'default'}], [{type:'chat',chat_id:4,language_code:'zh-cn'}]]) {
    assert.throws(()=>resolveTelegramConfig({commandMenuCleanup:config},{}),/commandMenuCleanup/u);
  }
});
