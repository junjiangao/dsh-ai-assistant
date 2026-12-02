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

describe('doctor.sh：heartbeat.json 新鲜度与 systemd 单元 PATH 检查', () => {
  it('运行中实例心跳新鲜时通过，超过 90s 时报错', () => {
    const box = fixture();
    try {
      mkdirSync(join(box.home, 'run'), { recursive: true });
      writeFileSync(join(box.home, 'run', 'host.pid'), `${process.pid}\n`);
      writeFileSync(
        join(box.home, 'run', 'heartbeat.json'),
        JSON.stringify({ ts: Date.now() - 5000, pid: process.pid })
      );
      const okOut = runDoctor(box, ['--home', box.home, '--dsh-bin', box.dsh]);
      assert.match(okOut, /✅ 心跳：新鲜/u);

      writeFileSync(
        join(box.home, 'run', 'heartbeat.json'),
        JSON.stringify({ ts: Date.now() - 120000, pid: process.pid })
      );
      let failed = false;
      let stderr = '';
      try {
        runDoctor(box, ['--home', box.home, '--dsh-bin', box.dsh]);
      } catch (error) {
        failed = true;
        stderr = String(error.stderr ?? '');
      }
      assert.ok(failed, '运行中实例心跳超过 90s 必须失败');
      assert.match(stderr, /❌ 心跳：已过期/u);
    } finally {
      rmSync(box.root, { recursive: true, force: true });
    }
  });

  it('检测已加载单元的 PATH 是否包含 node、pnpm 与 ~/.local/bin', () => {
    const box = fixture();
    try {
      const fakeTools = join(box.root, 'tools');
      const fakeLocalBin = join(box.root, 'fake-home', '.local', 'bin');
      const fakeSysBin = join(box.root, 'sys-bin');
      mkdirSync(fakeTools, { recursive: true });
      mkdirSync(fakeLocalBin, { recursive: true });
      mkdirSync(fakeSysBin, { recursive: true });
      writeFileSync(join(fakeTools, 'node'), '#!/bin/sh\nexit 0\n');
      writeFileSync(join(fakeTools, 'pnpm'), '#!/bin/sh\nexit 0\n');
      chmodSync(join(fakeTools, 'node'), 0o755);
      chmodSync(join(fakeTools, 'pnpm'), 0o755);

      const unitEnvFile = join(box.root, 'unit-env.txt');
      const fakeSystemctl = join(fakeSysBin, 'systemctl');
      writeFileSync(
        fakeSystemctl,
        `#!/usr/bin/env bash
if [ "$3" = "dsh-assistant.service" ] && [ "$5" = "LoadState" ]; then
  echo "loaded"
  exit 0
fi
if [ "$3" = "dsh-assistant.service" ] && [ "$5" = "Environment" ]; then
  cat "${unitEnvFile}"
  exit 0
fi
exit 0
`
      );
      chmodSync(fakeSystemctl, 0o755);

      const pathWithFakeSystemctl = `${fakeSysBin}:${process.env.PATH ?? ''}`;
      writeFileSync(
        unitEnvFile,
        `DSH_HOME=${box.home} HOME=${join(box.root, 'fake-home')} PATH=${fakeTools}:${fakeLocalBin}\n`
      );
      const okOut = runDoctor(box, ['--home', box.home, '--dsh-bin', box.dsh], {
        PATH: pathWithFakeSystemctl
      });
      assert.match(okOut, /✅ 单元 PATH：包含 node、pnpm 与 ~\/\.local\/bin/u);

      // 去掉 pnpm 后应失败并报缺少 pnpm
      rmSync(join(fakeTools, 'pnpm'));
      let failed = false;
      let stderr = '';
      try {
        runDoctor(box, ['--home', box.home, '--dsh-bin', box.dsh], {
          PATH: pathWithFakeSystemctl
        });
      } catch (error) {
        failed = true;
        stderr = String(error.stderr ?? '');
      }
      assert.ok(failed, '单元 PATH 缺少 pnpm 时必须失败');
      assert.match(stderr, /❌ 单元 PATH：缺少 pnpm/u);
    } finally {
      rmSync(box.root, { recursive: true, force: true });
    }
  });

  it('允许按 DSH_WECOM_* 显式配置的非 loopback 企微回调端口，同时拦截未授权非 loopback 端口', () => {
    const box = fixture();
    try {
      const fakeSysBin = join(box.root, 'sys-bin');
      mkdirSync(fakeSysBin, { recursive: true });
      mkdirSync(join(box.home, 'run'), { recursive: true });
      writeFileSync(join(box.home, 'run', 'host.pid'), `${process.pid}\n`);
      writeFileSync(
        join(box.home, 'run', 'heartbeat.json'),
        JSON.stringify({ ts: Date.now(), pid: process.pid })
      );

      const ssOutFile = join(box.root, 'ss.out');
      writeFileSync(
        join(fakeSysBin, 'ss'),
        `#!/usr/bin/env bash\ncat "${ssOutFile}"\n`
      );
      chmodSync(join(fakeSysBin, 'ss'), 0o755);

      // 配置多实例企微应用回调监听 0.0.0.0:28790
      writeFileSync(
        join(box.config, 'env'),
        [
          'DEEPSEEK_API_KEY=test-key',
          'DSH_WECOM_INSTANCES=bot,app',
          'DSH_WECOM_BOT_MODE=bot',
          'DSH_WECOM_APP_MODE=wecom',
          'DSH_WECOM_APP_HOST=0.0.0.0',
          'DSH_WECOM_APP_PORT=28790',
          ''
        ].join('\n')
      );

      writeFileSync(
        ssOutFile,
        [
          `LISTEN 0 511 127.0.0.1:18080 0.0.0.0:* users:(("node",pid=${process.pid},fd=20))`,
          `LISTEN 0 511 0.0.0.0:28790 0.0.0.0:* users:(("node",pid=${process.pid},fd=21))`,
          ''
        ].join('\n')
      );
      const pathWithSs = `${fakeSysBin}:${process.env.PATH ?? ''}`;
      const okOut = runDoctor(box, ['--home', box.home, '--dsh-bin', box.dsh], {
        PATH: pathWithSs
      });
      assert.match(okOut, /✅ 监听：loopback \+ 已配置的企业微信回调/u);

      // Web 控制台暴露到 0.0.0.0:18080 必须仍被拦截
      writeFileSync(
        ssOutFile,
        [
          `LISTEN 0 511 0.0.0.0:18080 0.0.0.0:* users:(("node",pid=${process.pid},fd=20))`,
          `LISTEN 0 511 0.0.0.0:28790 0.0.0.0:* users:(("node",pid=${process.pid},fd=21))`,
          ''
        ].join('\n')
      );
      let failed = false;
      let stderr = '';
      try {
        runDoctor(box, ['--home', box.home, '--dsh-bin', box.dsh], {
          PATH: pathWithSs
        });
      } catch (error) {
        failed = true;
        stderr = String(error.stderr ?? '');
      }
      assert.ok(failed, 'Web 控制台暴露到非 loopback 时必须失败');
      assert.match(stderr, /❌ 监听：进程 .* 有未授权的非 loopback 监听端口/u);
      assert.match(stderr, /0\.0\.0\.0:18080/u);
    } finally {
      rmSync(box.root, { recursive: true, force: true });
    }
  });
});
