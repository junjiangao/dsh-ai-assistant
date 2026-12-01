import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { createEntrySettings } from '../src/entry-settings.js';
import { registerEntrySettings } from '../src/entry-settings-web.js';

const route = { channel: 'telegram', account: 'default', chatId: '-10042', threadId: '9' };
const defaults = { streaming: true, selected: { reply: 'stream', progress: 'on' }, source: { progress: 'Web' } };

test('入口配置分机器人和话题，按字段继承，重启后保留 revision', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'entry-settings-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'settings.json');
  const store = createEntrySettings(path, () => {});
  assert.equal(store.read(route, defaults).source.progress, 'Web');
  assert.equal(store.save(route, 0, { replies: 'final', progress: 'off' }), true);
  assert.equal(store.save(route, 0, { progress: 'on' }), false);
  const loaded = createEntrySettings(path, () => {});
  assert.equal(loaded.read(route, defaults).effectiveReply, 'final');
  assert.equal(loaded.read(route, defaults).source.progress, '入口覆盖');
  assert.equal(loaded.read({ ...route, threadId: '10' }, defaults).effectiveReply, 'stream');
  assert.equal(loaded.read({ ...route, account: 'other' }, defaults).policy.progress, 'on');
  assert.equal(loaded.save(route, 1, { progress: null }), true);
  assert.equal(loaded.read(route, defaults).policy.progress, 'on');
  assert.equal(loaded.read(route, defaults).policy.replies, 'final');
  assert.equal(loaded.save(route, 2, null), true);
  assert.deepEqual(loaded.keys(), []);
});

test('Web 保存检查 owner、来源、取值、传输能力和 revision，损坏状态保留', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'entry-web-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'settings.json');
  const store = createEntrySettings(path, () => {});
  let handler;
  registerEntrySettings({ inject(_keys, fn) { fn({ effect(install) { install(); },
    webServer: { protocol: 'http:', register(route) { handler = route.handler; } } }); } },
  { routes: () => [route], store, read: (target) => store.read(target, defaults) });
  async function save(changes, revision = 0, principal = 'owner', origin = 'http://localhost') {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ route, revision, changes }))]), {
      method: 'PUT', headers: { host: 'localhost', origin, 'content-type': 'application/json' }
    });
    const res = { code: 0, writeHead(code) { this.code = code; return this; }, end() {} };
    await handler(req, res, { principal: { kind: principal } });
    return res.code;
  }
  assert.equal(await save({ steps: 'detailed' }, 0, 'guest'), 403);
  assert.equal(await save({ steps: 'detailed' }, 0, 'owner', 'http://elsewhere'), 403);
  assert.equal(await save({ reply: 'status' }), 400);
  assert.equal(await save({ steps: 'detailed' }), 200);
  assert.equal(await save({ steps: 'compact' }), 409);
  writeFileSync(path, '{invalid json');
  const unreadable = createEntrySettings(path, () => {});
  assert.equal(unreadable.writable(), false);
  assert.equal(unreadable.read(route, defaults).policy.reply, 'stream');
  assert.throws(() => unreadable.save(route, 0, { progress: 'off' }), /无法写入/u);
});
