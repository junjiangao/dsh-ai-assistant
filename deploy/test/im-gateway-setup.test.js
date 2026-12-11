import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const setup = fileURLToPath(new URL('../im-gateway-setup.mjs', import.meta.url));

/** @param {import('node:test').TestContext} t */
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'shared-im-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'assistant home');
  const config = join(dir, 'gateway % config');
  const units = join(dir, 'units');
  const profile = join(home, 'profiles/assistant');
  mkdirSync(profile, { recursive: true });
  mkdirSync(config);
  writeFileSync(join(profile, 'package.json'), '{}');
  writeFileSync(join(config, 'im-env'), '# 单独环境由 systemd 读取\n', { mode: 0o600 });
  writeFileSync(join(config, 'im-gateway.json'), '{}', { mode: 0o600 });
  return { home, config, units, run: (/** @type {string[]} */ extra) =>
    spawnSync(process.execPath, [setup, '--home', home, '--config-dir', config, '--unit-dir', units, ...extra], { encoding: 'utf8' }) };
}

test('入口安装 dry-run 不增加单元、不导入环境或改动已有助手', t => {
  const box = fixture(t);
  const result = box.run(['--dry-run']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /绝不启动/u);
  assert.equal(existsSync(join(box.home, 'im-gateway')), false);
  assert.equal(existsSync(box.units), false);
});

test('独立入口代码落入固定护栏目录；不拷贝凭据、不绑定助手重启、不覆盖单元', t => {
  const box = fixture(t);
  const r = box.run([]);
  assert.equal(r.status, 0, r.stderr);
  const pinned = join(box.home, 'im-gateway');
  assert.equal(statSync(pinned).mode & 0o777, 0o700);
  assert.equal(readlinkSync(join(pinned, 'node_modules/@junjiangao/channel-discord')), '../../packages/channel-discord');
  assert.equal(existsSync(join(pinned, 'deploy/im-gateway.mjs')), true);
  assert.equal(existsSync(join(pinned, 'im-env')), false);
  const unitPath = join(box.units, 'dsh-assistant-im-gateway.service');
  const unit = readFileSync(unitPath, 'utf8');
  assert.doesNotMatch(unit, /^PartOf=/mu);
  assert.match(unit, /ExecStartPre=.* --check --config/u);
  assert.match(unit, /EnvironmentFile="[^"\n]+gateway %% config\/im-env"/u);
  assert.match(unit, /DSH_ASSISTANT_CHANNEL_GATEWAY_SOCKET=.*\/control.sock/u);
  assert.equal(existsSync(join(box.units, 'dsh-assistant.service.d')), false);
  // 从真正安装的副本运行离线 CLI。三种配置同时解析；占位标识不启动任何连接。
  const configPath = join(box.config, 'im-gateway.json');
  writeFileSync(configPath, JSON.stringify({
    channels: ['telegram', 'wecom', 'discord'],
    'channel-telegram': { transport: 'simulated' },
    'channel-wecom': { mode: 'simulated', allowedUsers: ['fixture-owner'] }
  }));
  const plan = spawnSync(process.execPath, [join(pinned, 'deploy/im-gateway.mjs'), '--check', '--config', configPath], {
    encoding: 'utf8',
    env: { HOME: box.home, PATH: process.env.PATH, DSH_HOME: box.home,
      DISCORD_BOT_TOKEN: 'fixture-not-a-credential', DSH_DISCORD_APPLICATION_ID: '123456789012345678' }
  });
  assert.equal(plan.status, 0, plan.stderr);
  assert.deepEqual(JSON.parse(plan.stdout).channels.map((/** @type {{id:string}} */ c) => c.id), ['telegram', 'wecom', 'discord']);
  assert.equal(existsSync(join(box.home, 'run/im-gateway/control.sock')), false);
  const again = box.run([]);
  assert.notEqual(again.status, 0);
  assert.match(again.stderr, /已安装独立入口/u);
  assert.equal(readFileSync(unitPath, 'utf8'), unit);
});

test('入口不复制权限过宽的独立环境文件，且不留下半安装', t => {
  const box = fixture(t);
  chmodSync(join(box.config, 'im-env'), 0o644);
  const r = box.run([]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /im-env.*0600/u);
  assert.equal(existsSync(join(box.home, 'im-gateway')), false);
  assert.equal(existsSync(box.units), false);
});
