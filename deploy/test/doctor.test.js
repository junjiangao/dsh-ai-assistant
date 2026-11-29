import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

/**
 * doctor.sh 的"检查哪一个实例"：显式传入的数据根与 dsh 必须锁定，
 * 不能被 env 文件里的另一套值覆盖 —— 否则验收（upgrade.sh 的最后一步）会去检查另一个实例。
 */

const REPO_ROOT = join(import.meta.dirname, '..', '..');

/**
 * @returns {{ root: string, home: string, config: string, log: string, dsh: string, env: (extra?: Record<string, string>) => Record<string, string> }}
 */
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'doctor-'));
  const home = join(root, 'home');
  const config = join(root, 'config');
  const bin = join(root, 'bin');
  const log = join(root, 'calls.log');
  const dsh = join(bin, 'dsh');
  mkdirSync(join(home, 'profiles', 'assistant'), { recursive: true });
  mkdirSync(config, { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(home, 'profiles', 'assistant', 'package.json'), '{}\n');
  writeFileSync(dsh, '#!/usr/bin/env bash\nprintf "dsh DSH_HOME=%s DSH_BIN=%s\\n" "$DSH_HOME" "$0" >> "' + log + '"\nexit 0\n');
  chmodSync(dsh, 0o755);
  writeFileSync(join(config, 'env'),
    'DSH_HOME=/wrong/home\nDSH_BIN=/wrong/dsh\nDEEPSEEK_API_KEY=test-key\n');
  return {
    root,
    home,
    config,
    log,
    dsh,
    /** @param {Record<string, string>} [extra] */
    env(extra = {}) {
      /** @type {Record<string, string>} */
      const merged = { ...process.env, HOME: join(root, 'fake-home'), ASSISTANT_CONFIG_DIR: config, ...extra };
      for (const key of ['ASSISTANT_HOME', 'DSH_HOME', 'DSH_BIN']) {
        if (extra[key] === undefined) delete merged[key];
      }
      return merged;
    }
  };
}

/**
 * @param {ReturnType<typeof fixture>} box
 * @param {string[]} args
 * @param {Record<string, string>} [extra]
 */
function runDoctor(box, args, extra = {}) {
  return execFileSync('bash', [join(REPO_ROOT, 'deploy', 'bin', 'doctor.sh'), ...args], {
    env: box.env(extra),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  });
}

describe('doctor.sh：显式参数锁定"检查哪个实例"', () => {
  it('env 文件里的 DSH_HOME/DSH_BIN 不会盖掉显式传入的数据根与 dsh', () => {
    const box = fixture();
    try {
      runDoctor(box, ['--home', box.home, '--dsh-bin', box.dsh]);
      const line = readFileSync(box.log, 'utf8').trim();
      assert.match(line, new RegExp('DSH_HOME=' + box.home + ' ', 'u'));
      assert.match(line, new RegExp('DSH_BIN=' + box.dsh + '$', 'u'));
    } finally {
      rmSync(box.root, { recursive: true, force: true });
    }
  });

  it('不传 --home 时也不被 env 里的 DSH_HOME 带跑（用默认数据根）', () => {
    const box = fixture();
    try {
      const defaultHome = join(box.root, 'fake-home', '.dsh-assistant');
      mkdirSync(join(defaultHome, 'profiles', 'assistant'), { recursive: true });
      writeFileSync(join(defaultHome, 'profiles', 'assistant', 'package.json'), '{}\n');
      runDoctor(box, ['--dsh-bin', box.dsh]);
      assert.match(readFileSync(box.log, 'utf8'), new RegExp('DSH_HOME=' + defaultHome + ' ', 'u'));
    } finally {
      rmSync(box.root, { recursive: true, force: true });
    }
  });

  it('显式数据根下没有 profile：直接报错退出（不会去读 env 里的另一个根）', () => {
    const box = fixture();
    try {
      const empty = join(box.root, 'empty-home');
      mkdirSync(empty, { recursive: true });
      let failed = false;
      /** @type {string} */
      let stderr = '';
      try {
        runDoctor(box, ['--home', empty, '--dsh-bin', box.dsh]);
      } catch (error) {
        failed = true;
        stderr = String(error.stderr ?? '');
      }
      assert.ok(failed, '没有 profile 时必须失败');
      assert.match(stderr, new RegExp(empty.replaceAll('/', '\\/') + ' 下没有 profile', 'u'));
    } finally {
      rmSync(box.root, { recursive: true, force: true });
    }
  });
});
