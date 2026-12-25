import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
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
  // 集成验证可以传入本地已构建的 Rust CLI，默认仍在 deploy 测试中跑其真实脚本入口。
  const cli = process.env.DSH_DOCTOR_TEST_CLI;
  return execFileSync(cli || 'bash', [...(cli ? ['--repo', REPO_ROOT, 'doctor'] : [join(REPO_ROOT, 'deploy', 'bin', 'doctor.sh')]), ...args], {
    env: box.env(extra),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  });
}

describe('doctor.sh：显式参数锁定"检查哪个实例"', () => {
  it('模型凭据由 Profile 核对，未设置默认环境变量不重复判错，保留宿主失败状态', () => {
    const box=fixture();
    try {
      writeFileSync(join(box.config,'env'),'unset DEEPSEEK_API_KEY ASSISTANT_MODEL_KEY_ENV ASSISTANT_MODEL_BASE_URL\n');
      const args=['--home',box.home,'--dsh-bin',box.dsh];
      assert.doesNotMatch(runDoctor(box,args),/密钥 DEEPSEEK_API_KEY 未设置/u);
      writeFileSync(join(box.config,'env'),'unset TEST_MODEL_KEY ASSISTANT_MODEL_BASE_URL\nASSISTANT_MODEL_KEY_ENV=TEST_MODEL_KEY\n');
      assert.doesNotMatch(runDoctor(box,args),/TEST_MODEL_KEY|网关 200/u);
      writeFileSync(join(box.config,'env'),'unset DEEPSEEK_API_KEY ASSISTANT_MODEL_KEY_ENV ASSISTANT_MODEL_BASE_URL\n');
      writeFileSync(box.dsh,'#!/usr/bin/env bash\nexit 1\n');
      assert.throws(()=>runDoctor(box,args),{status:1});
    } finally { rmSync(box.root,{recursive:true,force:true}); }
  });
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

  it('原生通道和 Web 只应监听 loopback', () => {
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

      writeFileSync(
        ssOutFile,
        [
          `LISTEN 0 511 127.0.0.1:18080 0.0.0.0:* users:(("node",pid=${process.pid},fd=20))`,
          `LISTEN 0 511 127.0.0.1:28790 0.0.0.0:* users:(("node",pid=${process.pid},fd=21))`,
          ''
        ].join('\n')
      );
      const pathWithSs = `${fakeSysBin}:${process.env.PATH ?? ''}`;
      const okOut = runDoctor(box, ['--home', box.home, '--dsh-bin', box.dsh], {
        PATH: pathWithSs
      });
      assert.match(okOut, /✅ 监听：仅 loopback/u);

      // Web 控制台暴露到 0.0.0.0:18080 必须仍被拦截
      writeFileSync(
        ssOutFile,
        [
          `LISTEN 0 511 0.0.0.0:18080 0.0.0.0:* users:(("node",pid=${process.pid},fd=20))`,
          `LISTEN 0 511 127.0.0.1:28790 0.0.0.0:* users:(("node",pid=${process.pid},fd=21))`,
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

function serviceFixture() {
  const box = fixture();
  const client = join(box.root, 'client-bin');
  const launchers = join(box.root, 'fnm default % version', 'bin');
  const overrideTools = join(box.root, 'nvm new version', 'bin');
  const customCli = join(launchers, 'custom-rust-cli');
  const optionalEnv = join(box.root, 'optional file');
  const overrides = join(box.root, 'custom environment.conf');
  const systemd = join(box.root, 'systemd.json');

  function fakeProgram(path, body = 'exit 0;\n') {
    writeFileSync(path, '#!' + process.execPath + '\n' + body, { mode: 0o755 });
  }
  for (const directory of [client, launchers, overrideTools]) mkdirSync(directory, { recursive: true });
  // doctor 绝不执行从服务环境找到的工具：这些桩如果被执行将写入标记文件。
  const notInvoked = join(box.root, 'unexpected-tool-call');
  const recordInvocation = "require('fs').writeFileSync(" + JSON.stringify(notInvoked) + ", 'unexpected');\n";
  for (const name of ['node', 'pnpm']) fakeProgram(join(launchers, name), recordInvocation);
  for (const name of ['node', 'pnpm']) fakeProgram(join(overrideTools, name), recordInvocation);
  fakeProgram(customCli, recordInvocation);
  fakeProgram(join(client, 'pnpm'), recordInvocation); // 终端 pnpm 不能遮盖服务缺失。
  fakeProgram(join(client, 'systemctl'), [
    "const data = require('fs').readFileSync(process.env.FAKE_UNIT, 'utf8');",
    "const { state } = JSON.parse(data);",
    "if (!state) process.exit(1);",
    "const args = process.argv.slice(2);",
    "for (const key of args.filter((value, i) => args[i - 1] === '-p')) console.log(key + '=' + (state[key] ?? ''));"
  ].join('\n'));
  fakeProgram(join(client, 'busctl'), [
    "const { props, manager } = JSON.parse(require('fs').readFileSync(process.env.FAKE_UNIT, 'utf8'));",
    "const sources = process.argv.at(-2).endsWith('.Manager') ? manager : props;",
    "const name = process.argv.at(-1);",
    "if (!(name in sources)) process.exit(1);",
    "console.log(JSON.stringify({ data: sources[name] }));"
  ].join('\n'));
  const state = { LoadState: 'loaded', ActiveState: 'inactive', MainPID: 0, NeedDaemonReload: 'no' };
  const props = {
    Environment: ['DSH_HOME=' + box.home, 'PATH=' + launchers, 'DSH_ASSISTANT_BIN=' + customCli,
      'SECRET_FROM_UNIT=never-display-unit-secret'],
    EnvironmentFiles: [[optionalEnv, true], [overrides, false]],
    UnsetEnvironment: [],
    ExecStart: [[box.dsh, [box.dsh, '--profile', 'assistant'], false]]
  };
  const manager = { Environment: ['HOME=' + box.root] };
  writeFileSync(overrides, '# override file exists even when it does not set PATH\nDEEPSEEK_API_KEY=never-display-file-secret\n');
  function save() { writeFileSync(systemd, JSON.stringify({ state, props, manager })); }
  function run(extra = {}) {
    save();
    return runDoctor(box, ['--home', box.home, '--dsh-bin', box.dsh], {
      PATH: client + ':' + process.env.PATH,
      FAKE_UNIT: systemd,
      ...extra
    });
  }
  return { ...box, state, props, manager, launchers, overrideTools, overrides, customCli, notInvoked, run };
}

describe('doctor：服务工具链检查', () => {
  it('以加载的单元和 EnvironmentFile 为准；无需 ~/.local/bin，不运行工具或显示环境凭据', () => {
    const box = serviceFixture();
    try {
      const out = box.run();
      assert.match(out, /单元未运行，无可核对的 MainPID/u);
      assert.ok(out.includes('pnpm：' + JSON.stringify(join(box.launchers, 'pnpm'))));
      assert.ok(out.includes('dsh：' + JSON.stringify(box.dsh)));
      assert.ok(out.includes('dsh-assistant：' + JSON.stringify(box.customCli)));
      assert.ok(!out.includes('never-display'));
      assert.throws(() => readFileSync(box.notInvoked));
      // 单元进程启动时按最后一个生效文件的 PATH，不按登录 shell 或 Environment=。
      writeFileSync(box.overrides, 'OTHER_SECRET="begin\nPATH=/not-an-assignment\nend"\nPATH="' + box.overrideTools + '"\n');
      const changed = box.run();
      assert.ok(changed.includes('pnpm：' + JSON.stringify(join(box.overrideTools, 'pnpm'))));
      assert.ok(!changed.includes('/not-an-assignment'));
      rmSync(join(box.overrideTools, 'pnpm'));
      assert.throws(() => box.run(), error => {
        assert.equal(error.status, 1);
        assert.match(error.stderr, /下次启动单元工具链：缺少或不可执行 pnpm/u);
        return true;
      });
    } finally { rmSync(box.root, { recursive: true, force: true }); }
  });

  it('缺 pnpm 的 PATH 单独提示可用 PNPM_HOME fallback；无法读取必需文件或 manager 时不猜测', () => {
    const box = serviceFixture();
    try {
      const pnpmHome = join(box.root, 'configured pnpm');
      mkdirSync(join(pnpmHome, 'bin'), { recursive: true });
      writeFileSync(join(pnpmHome, 'bin', 'pnpm'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      rmSync(join(box.launchers, 'pnpm'));
      writeFileSync(box.overrides, "PNPM_HOME='" + pnpmHome + "'\n");
      assert.match(box.run(), /PATH 缺少 pnpm，当前升级器会使用 PNPM_HOME/u);
      rmSync(box.overrides);
      assert.match(box.run(), /无法可靠读取已加载环境或 EnvironmentFile/u);
      assert.match(box.run({ FAKE_UNIT: '/dev/null' }), /无法联系 systemd 用户管理器/u);
      box.state.MainPID = 2147483647;
      box.state.ActiveState = 'active';
      assert.match(box.run(), /无法读取 MainPID 启动环境/u);
    } finally { rmSync(box.root, { recursive: true, force: true }); }
  });

  it('仅在单元未设置 PATH 时继承用户 manager，最终应用 UnsetEnvironment', () => {
    const box = serviceFixture();
    try {
      box.props.Environment = box.props.Environment.filter(entry => !entry.startsWith('PATH='));
      box.manager.Environment.push('PATH=' + box.launchers);
      assert.ok(box.run().includes('pnpm：' + JSON.stringify(join(box.launchers, 'pnpm'))));
      box.props.UnsetEnvironment = ['PATH=/other/value', 'PATH=' + box.launchers];
      const out = box.run();
      assert.match(out, /PATH 缺失或为空，无法确认工具链/u);
      assert.doesNotMatch(out, /下次启动单元工具链 pnpm：/u);
    } finally { rmSync(box.root, { recursive: true, force: true }); }
  });

  it('从真实 Linux procfs 读取 MainPID 启动环境，独立报告下次启动的不同 PATH', { skip: process.platform !== 'linux' }, () => {
    const box = serviceFixture();
    const worker = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
      env: { DSH_HOME: box.home, DSH_BIN: box.dsh, DSH_ASSISTANT_BIN: box.customCli,
        PATH: box.launchers, PRIVATE_TOKEN: 'never-display-proc-secret' }
    });
    try {
      box.state.ActiveState = 'active';
      box.state.MainPID = worker.pid;
      box.state.NeedDaemonReload = 'yes';
      writeFileSync(box.overrides, 'PATH="' + box.overrideTools + '"\n');
      const out = box.run();
      assert.ok(out.includes('运行中单元工具链（进程启动环境） pnpm：' + JSON.stringify(join(box.launchers, 'pnpm'))));
      assert.ok(out.includes('下次启动单元工具链 pnpm：' + JSON.stringify(join(box.overrideTools, 'pnpm'))));
      assert.match(out, /PATH 不同于当前 MainPID/u);
      assert.match(out, /磁盘单元有未加载改动/u);
      assert.ok(!out.includes('never-display'));
    } finally {
      worker.kill();
      rmSync(box.root, { recursive: true, force: true });
    }
  });
});

it('受管制品没有 .git 时只对匹配的目录展示活动代提交',async t=>{
  const {versionReport}=await import('../doctor-version.mjs');
  const box=fixture();
  t.after(()=>rmSync(box.root,{recursive:true,force:true}));
  const repo=join(box.home,'releases','git-a');
  for (const dir of [repo,join(box.home,'run'),join(box.home,'deployments','gen-a')]) mkdirSync(dir,{recursive:true});
  writeFileSync(join(box.home,'run','active.json'),JSON.stringify({generationId:'gen-a'}));
  writeFileSync(join(box.home,'deployments','gen-a','manifest.json'),JSON.stringify({
    assistant:{kind:'git',artifactId:'git-a',commit:'a'.repeat(40)}
  }));
  assert.match(versionReport(box.home,repo),/受管制品 git a{12}/u);
  assert.doesNotMatch(versionReport(box.home,box.root),/受管制品 git/u);
});
