import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { startGatewayUpgradeReporting } from '../im-gateway-upgrade-report.mjs';

for (const [status, summary, expected] of [
  ['failed', '候选未通过联验，未切换旧版', /候选未通过联验/u],
  ['skipped', '实例设置了版本锁，本次未升级', /已跳过升级，版本未变.*版本锁/su]
]) test(`共享入口在业务进程不在线时，仍按原账号和话题投递 ${status}`, async t => {
  const home = mkdtempSync(join(tmpdir(), 'im-upgrade-report-'));
  const run = join(home, 'run');
  mkdirSync(run);
  const file = join(run, 'upgrade-notice.json');
  const chat = { channel: 'wecom-prod', account: 'bot-two', chatId: 'team', threadId: 'thread-seven' };
  const logPath = join(home, 'logs', 'upgrade-local.log');
  writeFileSync(file, JSON.stringify({
    chat, startedAt: Date.now() - 10, requestedBy: 'owner', unitName: 'dsh-assistant-upgrade-fixture', logPath
  }), { mode: 0o600 });
  writeFileSync(join(run, 'upgrade-result.json'), JSON.stringify({
    logPath, status, finishedAt: Date.now(), summary
  }), { mode: 0o600 });
  /** @type {{ route:any,text:string }[]} */
  const replies = [];
  /** @type {string[]} */
  let ready = ['telegram', 'discord'];
  const close = startGatewayUpgradeReporting({
    home, readyChannels: () => ready,
    sendDirect: async (route, text) => { replies.push({ route, text }); return { messageId: 'local-fixture' }; },
    logger: { info() {}, warn() {}, error() {} }, intervalMs: 5
  });
  t.after(() => { close(); rmSync(home, { recursive: true, force: true }); });
  await delay(15);
  assert.equal(replies.length, 0);
  assert.equal(existsSync(file), true);
  ready = [...ready, 'wecom-prod'];
  for (let n = 0; n < 40 && existsSync(file); n++) await delay(5);
  assert.equal(replies.length, 1);
  assert.deepEqual(replies[0].route, chat);
  assert.match(replies[0].text, expected);
  assert.doesNotMatch(replies[0].text, /upgrade-local\.log/u);
  assert.equal(existsSync(file), false);
});
