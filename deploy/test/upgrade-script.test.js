import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { makeSandbox } from './support/upgrade-sandbox.js';

/**
 * deploy/upgrade.sh 的行为测试：全部在沙盒里跑（临时目录 + 假 pnpm/npm/systemctl/git/dsh）。
 *
 * 关注点不是"命令能不能跑通"，而是升级的**顺序与失败保护**：
 * 预检失败不碰服务、源码在停服务前构建、失败一律不拉起、验收必须看到本次启动的新心跳。
 */

/** @type {ReturnType<typeof makeSandbox>[]} */
const sandboxes = [];
/** @param {Parameters<typeof makeSandbox>[0]} [options] */
function sandbox(options) {
  const created = makeSandbox(options);
  sandboxes.push(created);
  return created;
}

after(() => {
  for (const created of sandboxes) created.cleanup();
});

const FAST = { UPGRADE_WAIT_SECONDS: '2' };

describe('pnpm 全局：正常升级与顺序', () => {
  it('版本已匹配时跳过 DSH 安装，但重装 profile、拉起并验收', () => {
    const box = sandbox({ kind: 'pnpm', version: '9.9.9', running: true, protocol: 'file' });
    const stdout = box.run(['--home', box.home, '--maintenance'], FAST);
    assert.match(stdout, /已匹配，跳过 DSH 包安装/u);
    assert.match(stdout, /upgrade: 完成/u);
    assert.equal(box.logIndex('pnpm add -g'), -1, '同版本不得再装一遍全局包');
    const installLine = box.logLines().find((line) => line.startsWith('install.sh')) ?? '';
    assert.match(installLine, /--home/u);
    assert.doesNotMatch(installLine, /--start/u, 'install.sh 绝不带 --start（拉起由 upgrade.sh 负责）');
    const stop = box.logIndex('systemctl --user stop');
    const repoInstall = box.logIndex('pnpm install --frozen-lockfile');
    const start = box.logIndex('systemctl --user start');
    const doctor = box.logIndex('doctor.sh');
    assert.ok(stop >= 0 && repoInstall > stop, '仓库依赖必须在停服务之后');
    assert.ok(box.logIndex('install.sh') > repoInstall, 'profile 重装必须在依赖安装之后');
    assert.ok(start > box.logIndex('install.sh'), '拉起必须在重装之后');
    assert.ok(doctor > start, 'doctor 必须在拉起之后');
    const doctorLine = box.logLines().find((line) => line.startsWith('doctor.sh')) ?? '';
    assert.match(doctorLine, new RegExp('ASSISTANT_HOME=' + box.home.replaceAll('/', '\\/'), 'u'));
    assert.match(doctorLine, new RegExp('DSH_HOME=' + box.home.replaceAll('/', '\\/'), 'u'));
  });

  it('版本不匹配时 pnpm add -g 在停服务之后、install.sh 之前', () => {
    const box = sandbox({ kind: 'pnpm', version: '0.0.1', running: true });
    box.run(['--home', box.home, '--maintenance'], FAST);
    const add = box.logIndex('pnpm add -g @deepseek-ai/dsh@9.9.9');
    assert.ok(add > box.logIndex('systemctl --user stop'), '全局升级必须在维护窗口内');
    assert.ok(add < box.logIndex('install.sh'), '先把 DSH 换掉，再重装 profile');
    assert.match(readFileSync(join(box.state, 'dsh-version'), 'utf8'), /^9\.9\.9/u);
  });
});

describe('npm 全局', () => {
  it('用 npm install -g --prefix 升级，并把同一个 bin 传给 install.sh', () => {
    const box = sandbox({ kind: 'npm', version: '0.0.1', running: true });
    box.run(['--home', box.home, '--maintenance'], FAST);
    assert.ok(box.logIndex('npm install -g --prefix') > 0);
    assert.match(box.logLines().find((line) => line.startsWith('npm install')) ?? '', /@deepseek-ai\/dsh@9\.9\.9/u);
    const installLine = box.logLines().find((line) => line.startsWith('install.sh')) ?? '';
    assert.match(installLine, /--home/u);
  });
});

describe('失败保护：预检失败不碰服务', () => {
  it('--dry-run 只读预检：打印计划、不写文件、不停服务、不跑 doctor', () => {
    const box = sandbox({ kind: 'pnpm', version: '0.0.1', running: true });
    const stdout = box.run(['--home', box.home, '--dry-run'], FAST);
    assert.match(stdout, /\[dry-run\] 计划如上/u);
    assert.equal(box.logIndex('systemctl --user stop'), -1);
    assert.equal(box.logIndex('install.sh'), -1);
    assert.equal(box.logIndex('pnpm add -g'), -1);
    assert.equal(box.logIndex('doctor.sh'), -1);
  });

  it('服务运行中缺 --maintenance：任何写入之前就失败', () => {
    const box = sandbox({ kind: 'pnpm', version: '0.0.1', running: true });
    const result = box.runExpectFailure(['--home', box.home], FAST);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /--maintenance/u);
    assert.equal(box.logIndex('systemctl --user stop'), -1);
    assert.equal(box.logIndex('install.sh'), -1);
    // 只允许只读探测（systemctl show-environment / is-active），任何写操作都不行。
    assert.deepEqual(
      box.logLines().filter((line) => !line.startsWith('systemctl --user show-environment')
        && !line.startsWith('systemctl --user is-active')),
      []
    );
  });

  it('preset 快照被本地手改（--check 失败）时不进入维护窗口', () => {
    const box = sandbox({ kind: 'pnpm', version: '9.9.9', running: true, flags: { FAKE_PRESET_FAIL: '1' } });
    const result = box.runExpectFailure(['--home', box.home, '--maintenance'], FAST);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /preset 快照与仓库不一致/u);
    assert.equal(box.logIndex('systemctl --user stop'), -1);
  });

  it('单元里的数据根与 --home 不一致时直接失败', () => {
    const box = sandbox({ kind: 'pnpm', version: '9.9.9', running: false, unit: 'otherhome' });
    const result = box.runExpectFailure(['--home', box.home], FAST);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /DSH_HOME=/u);
    assert.equal(box.logIndex('install.sh'), -1);
  });

  it('单元里的 dsh 与本次选定的一致才行（参数矛盾要报错）', () => {
    const box = sandbox({ kind: 'pnpm', version: '9.9.9', running: false, unit: 'otherdsh' });
    const result = box.runExpectFailure(['--home', box.home, '--dsh-bin', join(box.paths.pnpmBinDir, 'dsh')], FAST);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /不是同一份|无法识别 DSH_BIN 的安装来源/u);
  });

  it('无法识别来源的 DSH_BIN：报错并给出三选一的手动指引', () => {
    const box = sandbox({ kind: 'pnpm', version: '9.9.9', running: false, unit: 'none' });
    const stray = join(box.root, 'stray', 'dsh');
    mkdirSync(join(box.root, 'stray'), { recursive: true });
    writeFileSync(stray, '#!/usr/bin/env bash\necho 9.9.9\n');
    const result = box.runExpectFailure(['--home', box.home, '--dsh-bin', stray], FAST);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /无法识别 DSH_BIN 的安装来源/u);
    assert.match(result.stderr, /pnpm add -g/u);
    assert.equal(box.logIndex('install.sh'), -1);
  });

  it('pnpm 与 npm 各装一份且没有显式指定时判定为双安装冲突', () => {
    const box = sandbox({ kind: 'pnpm', version: '9.9.9', running: false, unit: 'none' });
    const result = box.runExpectFailure(['--home', box.home], FAST);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /双安装冲突/u);
    assert.equal(box.logIndex('install.sh'), -1);
  });
});

describe('失败保护：执行期失败保持停机', () => {
  it('install.sh 失败：不拉起服务', () => {
    const box = sandbox({ kind: 'pnpm', version: '9.9.9', running: true, flags: { FAKE_INSTALL_FAIL: '1' } });
    const result = box.runExpectFailure(['--home', box.home, '--maintenance'], FAST);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /install\.sh 失败/u);
    assert.equal(box.logIndex('systemctl --user start'), -1);
  });

  it('file: 快照不一致但入口不是受管事务：拒绝自动移走 node_modules，只报差异', () => {
    const box = sandbox({ kind: 'pnpm', version: '9.9.9', running: true, protocol: 'file', freshness: 'stale' });
    const result = box.runExpectFailure(['--home', box.home, '--maintenance'], FAST);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /不是受管升级入口/u);
    assert.match(result.stderr, /dsh-assistant upgrade/u, '要给出可执行的替代路径');
    assert.equal(
      box.logLines().filter((line) => line.includes('plugin')).length,
      0,
      '没有事务回滚点就不许动 node_modules'
    );
    assert.ok(
      existsSync(join(box.home, 'profiles', 'assistant', 'node_modules', '@junjiangao', 'assistant-bundle')),
      '旧快照必须原地保留'
    );
    assert.equal(box.logIndex('systemctl --user start'), -1);
  });

  it('--link 模式保持：install.sh 收到 --link；link 目标不是本仓库时预检失败', () => {
    const ok = sandbox({ kind: 'pnpm', version: '9.9.9', running: true, protocol: 'link' });
    ok.run(['--home', ok.home, '--maintenance'], FAST);
    assert.match(ok.logLines().find((line) => line.startsWith('install.sh')) ?? '', /--link/u);

    const bad = sandbox({ kind: 'pnpm', version: '9.9.9', running: false, protocol: 'link' });
    bad.writeJson(join(bad.paths.profileDir, 'package.json'), {
      dependencies: { '@junjiangao/assistant-bundle': 'link:' + join(bad.root, 'other-checkout') }
    });
    const result = bad.runExpectFailure(['--home', bad.home], FAST);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /不是当前仓库的 packages\/assistant-bundle/u);
  });

  it('doctor 验收失败：返回非零且不重启循环', () => {
    const box = sandbox({ kind: 'pnpm', version: '9.9.9', running: true, flags: { FAKE_DOCTOR_FAIL: '1' } });
    const result = box.runExpectFailure(['--home', box.home, '--maintenance'], FAST);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /doctor\.sh 返回非零/u);
    assert.equal(box.logLines().filter((line) => line.includes('systemctl --user start')).length, 1, '只拉起一次，不做重启循环');
  });

  for (const [label, heartbeat] of [['旧心跳', 'old'], ['PID 不一致', 'wrongpid']]) {
    it('验收：' + label + '时判定失败且只拉起一次', () => {
      const box = sandbox({ kind: 'pnpm', version: '9.9.9', running: true, heartbeat });
      const result = box.runExpectFailure(['--home', box.home, '--maintenance'], FAST);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /验收失败：心跳/u);
      assert.equal(box.logLines().filter((line) => line.includes('systemctl --user start')).length, 1);
    });
  }
});

describe('停机与 systemd 开关', () => {
  it('--no-restart：升级后保持停机（服务本来就没运行）', () => {
    const box = sandbox({ kind: 'pnpm', version: '9.9.9', running: false });
    const stdout = box.run(['--home', box.home, '--no-restart'], FAST);
    assert.match(stdout, /服务保持停机/u);
    assert.equal(box.logIndex('systemctl --user start'), -1);
  });

  it('--no-restart 与运行中的服务不能同时出现', () => {
    const box = sandbox({ kind: 'pnpm', version: '9.9.9', running: true });
    const result = box.runExpectFailure(['--home', box.home, '--maintenance', '--no-restart'], FAST);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /只能在服务已停止时使用/u);
  });

  it('--no-systemd 与运行中的服务冲突：不去停 systemd 管着的进程', () => {
    const box = sandbox({ kind: 'pnpm', version: '9.9.9', running: true });
    const result = box.runExpectFailure(['--home', box.home, '--maintenance', '--no-systemd'], FAST);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /传了 --no-systemd/u);
    assert.equal(box.logIndex('systemctl --user stop'), -1);
    assert.equal(box.logIndex('install.sh'), -1);
  });

  it('没有 systemd --user 时必须显式 --no-systemd；给了就不停也不起', () => {
    const missing = sandbox({ kind: 'pnpm', version: '9.9.9', running: false, flags: { FAKE_NO_SYSTEMD: '1' } });
    const failed = missing.runExpectFailure(['--home', missing.home], FAST);
    assert.notEqual(failed.status, 0);
    assert.match(failed.stderr, /--no-systemd/u);

    const box = sandbox({ kind: 'pnpm', version: '9.9.9', running: false, flags: { FAKE_NO_SYSTEMD: '1' } });
    box.run(['--home', box.home, '--no-systemd'], FAST);
    assert.equal(box.logIndex('systemctl --user stop'), -1);
    assert.equal(box.logIndex('systemctl --user start'), -1);
    assert.match(box.logLines().find((line) => line.startsWith('install.sh')) ?? '', /--no-systemd/u);
  });
});

describe('官方源码模式', () => {
  /** @param {ReturnType<typeof makeSandbox>} box @param {Record<string, string>} [extra] */
  const runSource = (box, extra = {}) => box.run(
    ['--home', box.home, '--maintenance', '--dsh-source', box.paths.sourceDir],
    { ...FAST, DSH_BIN: join(box.paths.sourcePkg, 'lib', 'bin.js'), ...extra }
  );

  it('干净 master：构建在停服务之前完成，install.sh 收到构建出的 bin', () => {
    const box = sandbox({ kind: 'source', version: '0.0.1', running: true, unit: 'none' });
    const stdout = runSource(box);
    assert.match(stdout, /构建产物/u);
    const build = box.logIndex('pnpm run build');
    const stop = box.logIndex('systemctl --user stop');
    assert.ok(build >= 0, '必须真的构建');
    assert.ok(stop > build, '源码构建必须在停服务之前完成');
    // 发布目录按 <baseline>-<commit> 固定：同版本不同 commit 不会互相踩。
    const releaseBin = join(box.home, 'dsh-releases', '9.9.9-c0ffee1', 'apps', 'cli', 'lib', 'bin.js');
    assert.ok(existsSync(releaseBin), '构建产物应落在数据根下的持久 worktree 里');
    assert.match(stdout, new RegExp('构建产物 ' + releaseBin.replaceAll('/', '\\/'), 'u'));
    assert.ok(box.logIndex('systemctl --user start') > box.logIndex('install.sh'));
    // 本地 tag 已经与远端一致时不 fetch（只 ls-remote 比对），也不做 --tags --force 的整体覆盖。
    assert.equal(box.logLines().filter((line) => line.includes('git ') && line.includes(' fetch')).length, 0, 'tag 已一致就不 fetch');
    assert.ok(box.logLines().some((line) => line.includes('ls-remote')), '用 ls-remote 比对目标 ref');
  });

  it('构建失败：服务未被触碰', () => {
    const box = sandbox({ kind: 'source', version: '0.0.1', running: true, unit: 'none', flags: { FAKE_FAIL_BUILD: '1' } });
    const result = box.runExpectFailure(
      ['--home', box.home, '--maintenance', '--dsh-source', box.paths.sourceDir],
      { ...FAST, DSH_BIN: join(box.paths.sourcePkg, 'lib', 'bin.js') }
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /源码构建失败/u);
    assert.equal(box.logIndex('systemctl --user stop'), -1);
  });

  const negatives = [
    ['脏工作区', { source: { status: ' M apps/cli/x.js' } }, /工作区不干净/u],
    ['自定义分支', { source: { branch: 'feature/x' } }, /自定义分支/u],
    ['已分叉的 master', { source: { ahead: '3' } }, /未推送提交/u],
    ['错误 origin', { source: { remote: 'git@github.com:someone/deepseek-harness.git' } }, /origin 不是官方仓库/u],
    ['远端缺 tag', { flags: { FAKE_REMOTE_TAG_MISSING: '1' } }, /远端没有 tag/u],
    ['tag 里清单版本不符', { source: { manifestVersion: '0.0.1' } }, /与项目基线 9\.9\.9 不一致/u]
  ];
  for (const [label, variant, pattern] of negatives) {
    it('源码预检失败（' + label + '）：不进入维护窗口', () => {
      const box = sandbox({ kind: 'source', version: '0.0.1', running: true, unit: 'none', source: variant.source ?? {}, flags: variant.flags });
      const result = box.runExpectFailure(
        ['--home', box.home, '--maintenance', '--dsh-source', box.paths.sourceDir],
        { ...FAST, DSH_BIN: join(box.paths.sourcePkg, 'lib', 'bin.js') }
      );
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, pattern);
      assert.equal(box.logIndex('systemctl --user stop'), -1);
      assert.equal(box.logIndex('pnpm run build'), -1);
    });
  }

  it('--dsh-source 与 DSH_BIN 的仓库根不一致时失败', () => {
    const box = sandbox({ kind: 'source', version: '0.0.1', running: false, unit: 'none' });
    const other = join(box.root, 'other-source');
    mkdirSync(join(other, 'apps', 'cli'), { recursive: true });
    writeFileSync(join(other, 'apps', 'cli', 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '9.9.9', bin: { dsh: 'lib/bin.js' } }));
    const result = box.runExpectFailure(
      ['--home', box.home, '--dry-run', '--dsh-source', other],
      { ...FAST, DSH_BIN: join(box.paths.sourcePkg, 'lib', 'bin.js') }
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /互相矛盾的官方源码树|参数矛盾/u);
  });

  it('源码 dry-run 不联网、不写 Git index、不建 worktree', () => {
    const box = sandbox({ kind: 'source', version: '0.0.1', running: true, unit: 'none' });
    const dry = box.run(['--home', box.home, '--dry-run', '--dsh-source', box.paths.sourceDir],
      { ...FAST, DSH_BIN: join(box.paths.sourcePkg, 'lib', 'bin.js') });
    assert.match(dry, /\[dry-run\] 源码树只读校验通过/u);
    assert.equal(box.logIndex('ls-remote'), -1);
    assert.equal(box.logIndex('fetch'), -1);
    const statusCalls = box.logLines().filter((line) => /git .*status /u.test(line));
    assert.ok(statusCalls.length > 0);
    assert.ok(statusCalls.every((line) => line.startsWith('git --no-optional-locks ')));
    assert.equal(box.logIndex('worktree add'), -1);
    assert.equal(box.logIndex('pnpm run build'), -1);
    assert.equal(box.logIndex('systemctl --user stop'), -1);
  });
});


describe('发布目录：按 commit 固定、运行中的目录绝不动', () => {
  it('同版本同 commit 复用已有 worktree，不重复 add/remove', () => {
    const box = sandbox({ kind: 'source', version: '0.0.1', running: false, unit: 'none' });
    const args = ['--home', box.home, '--dsh-source', box.paths.sourceDir];
    box.run(args, { ...FAST, DSH_BIN: join(box.paths.sourcePkg, 'lib', 'bin.js') });
    const adds = box.logLines().filter((line) => line.includes('worktree add')).length;
    assert.equal(adds, 1);
    // 第二次：单元已指向发布目录、目录里是同一个 commit，只校验不重建（不再需要 DSH_BIN）。
    const again = box.run(args, FAST);
    assert.match(again, /构建产物/u);
    assert.equal(box.logLines().filter((line) => line.includes('worktree add')).length, 1, '复用同 commit 的 worktree');
    assert.equal(box.logLines().filter((line) => line.includes('worktree remove')).length, 0);
  });

  it('运行中的发布目录 commit 不匹配时失败，且不删除目录', () => {
    const box = sandbox({ kind: 'source', version: '0.0.1', running: true, unit: 'none' });
    const releaseDir = join(box.home, 'dsh-releases', '9.9.9-c0ffee1');
    mkdirSync(join(releaseDir, 'apps', 'cli', 'lib'), { recursive: true });
    mkdirSync(join(releaseDir, '.git'), { recursive: true });
    writeFileSync(join(releaseDir, 'apps', 'cli', 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '9.9.9', bin: { dsh: 'lib/bin.js' } }));
    writeFileSync(join(releaseDir, 'apps', 'cli', 'lib', 'bin.js'), '#!/usr/bin/env bash\necho 9.9.9\n');
    chmodSync(join(releaseDir, 'apps', 'cli', 'lib', 'bin.js'), 0o755);
    writeFileSync(join(releaseDir, '.fake-head'), '0ldc0mm1t\n');
    // 运行中的实例就指向这个目录（旧 commit）。
    writeFileSync(box.unitFile,
      '[Service]\nExecStart=' + join(releaseDir, 'apps', 'cli', 'lib', 'bin.js') + ' --profile assistant\n'
      + 'Environment=DSH_HOME=' + box.home + '\nEnvironment=ASSISTANT_HOME=' + box.home + '\n');
    const result = box.runExpectFailure(['--home', box.home, '--maintenance'], FAST);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /正被运行中的实例使用|commit 与目标不一致/u);
    assert.equal(box.logLines().filter((line) => line.includes('worktree remove')).length, 0, '绝不移除运行中的目录');
    assert.equal(box.logIndex('install.sh'), -1);
    assert.ok(existsSync(join(releaseDir, '.fake-head')), '目录内容必须原样保留');
  });

  it('--home 传符号链接别名时，仍按 realpath 认出"正在使用"的目录', () => {
    const box = sandbox({ kind: 'source', version: '0.0.1', running: true, unit: 'none' });
    const releaseDir = join(box.home, 'dsh-releases', '9.9.9-c0ffee1');
    mkdirSync(join(releaseDir, 'apps', 'cli', 'lib'), { recursive: true });
    mkdirSync(join(releaseDir, '.git'), { recursive: true });
    writeFileSync(join(releaseDir, 'apps', 'cli', 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '9.9.9', bin: { dsh: 'lib/bin.js' } }));
    writeFileSync(join(releaseDir, 'apps', 'cli', 'lib', 'bin.js'), '#!/usr/bin/env bash\necho 9.9.9\n');
    chmodSync(join(releaseDir, 'apps', 'cli', 'lib', 'bin.js'), 0o755);
    writeFileSync(join(releaseDir, '.fake-head'), '0ldc0mm1t\n');
    writeFileSync(box.unitFile,
      '[Service]\nExecStart=' + join(releaseDir, 'apps', 'cli', 'lib', 'bin.js') + ' --profile assistant\n'
      + 'Environment=DSH_HOME=' + box.home + '\nEnvironment=ASSISTANT_HOME=' + box.home + '\n');
    const alias = join(box.root, 'home-alias');
    symlinkSync(box.home, alias);
    const result = box.runExpectFailure(['--home', alias, '--maintenance'], FAST);
    assert.notEqual(result.status, 0);
    // 关键：不能因为字面路径不同就把正在跑的目录当成空闲目录重建。
    assert.match(result.stderr, /正被运行中的实例使用|commit 与目标不一致/u);
    assert.equal(box.logLines().filter((line) => line.includes('worktree remove')).length, 0);
    assert.equal(box.logIndex('install.sh'), -1);
  });

  it('未被使用的旧 worktree commit 不符：报错保留现场，绝不 worktree remove', () => {
    const box = sandbox({ kind: 'source', version: '0.0.1', running: false, unit: 'none' });
    const releaseDir = join(box.home, 'dsh-releases', '9.9.9-c0ffee1');
    mkdirSync(join(releaseDir, 'apps', 'cli', 'lib'), { recursive: true });
    mkdirSync(join(releaseDir, '.git'), { recursive: true });
    writeFileSync(join(releaseDir, 'apps', 'cli', 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '9.9.9', bin: { dsh: 'lib/bin.js' } }));
    writeFileSync(join(releaseDir, 'apps', 'cli', 'lib', 'bin.js'), '#!/usr/bin/env bash\necho 9.9.9\n');
    chmodSync(join(releaseDir, 'apps', 'cli', 'lib', 'bin.js'), 0o755);
    writeFileSync(join(releaseDir, '.fake-head'), '0ldc0mm1t\n');
    const result = box.runExpectFailure(['--home', box.home, '--maintenance', '--dsh-source', box.paths.sourceDir],
      { ...FAST, DSH_BIN: join(box.paths.sourcePkg, 'lib', 'bin.js') });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /commit 与目标不一致，拒绝重建或删除/u);
    assert.match(result.stderr, /worktree remove/u, '给出人工处理指引');
    assert.equal(box.logLines().filter((line) => line.includes('worktree remove')).length, 0, '绝不替用户删目录');
    assert.ok(existsSync(join(releaseDir, '.fake-head')));
    assert.equal(box.logIndex('pnpm run build'), -1);
  });

  it('源码版升级到下一基线：当前 worktree 与目标 tag 分开校验，目标取主 checkout', () => {
    const box = sandbox({ kind: 'source', version: '0.0.1', running: true, unit: 'none' });
    const releaseDir = join(box.home, 'dsh-releases', '9.9.8-0ldc0mm1t');
    mkdirSync(join(releaseDir, 'apps', 'cli', 'lib'), { recursive: true });
    mkdirSync(join(releaseDir, '.git'), { recursive: true });
    writeFileSync(join(releaseDir, 'apps', 'cli', 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '9.9.8', bin: { dsh: 'lib/bin.js' } }));
    writeFileSync(join(releaseDir, 'apps', 'cli', 'lib', 'bin.js'), '#!/usr/bin/env bash\necho 9.9.8\n');
    chmodSync(join(releaseDir, 'apps', 'cli', 'lib', 'bin.js'), 0o755);
    writeFileSync(join(releaseDir, '.fake-head'), '0ldc0mm1t\n');
    writeFileSync(box.unitFile,
      '[Service]\nExecStart=' + join(releaseDir, 'apps', 'cli', 'lib', 'bin.js') + ' --profile assistant\n'
      + 'Environment=DSH_HOME=' + box.home + '\nEnvironment=ASSISTANT_HOME=' + box.home + '\n');
    // 不传 --dsh-source：目标源码树应从运行中 worktree 的共同 git 目录推出主 checkout。
    const stdout = box.run(['--home', box.home, '--maintenance'], FAST);
    assert.match(stdout, /同仓库主 checkout/u);
    assert.match(stdout, /构建产物/u);
    assert.ok(box.logLines().some((line) => line.includes('worktree add')), '要为新 tag 建自己的 worktree');
    assert.ok(box.logIndex('install.sh') >= 0);
  });
});

describe('维护窗口：过渡态与查询异常都拒绝写入', () => {
  it('停服务后停在 deactivating：不写入、不拉起', () => {
    const box = sandbox({ kind: 'pnpm', version: '9.9.9', running: true, flags: { FAKE_STOP_TRANSITION: '1' } });
    const result = box.runExpectFailure(['--home', box.home, '--maintenance'], FAST);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /服务未停稳/u);
    assert.equal(box.logIndex('install.sh'), -1);
    assert.equal(box.logIndex('systemctl --user start'), -1);
  });

  it('systemctl show 查询失败：拒绝在状态未知时写入', () => {
    const box = sandbox({ kind: 'pnpm', version: '9.9.9', running: false, flags: { FAKE_SHOW_FAIL: '1' } });
    const result = box.runExpectFailure(['--home', box.home], FAST);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /无法读取|状态未知|拒绝/u);
    assert.equal(box.logIndex('install.sh'), -1);
  });

  it('进入维护窗口前服务被重新拉起（源码构建期间）：写入前重新核对会拦住', () => {
    const box = sandbox({ kind: 'source', version: '0.0.1', running: false, unit: 'none', flags: { FAKE_FAIL_BUILD: '0' } });
    // 构建期间有人手工起了实例：让 build 顺带把状态改成 active。
    const pnpmFake = readFileSync(join(box.bin, 'pnpm'), 'utf8');
    writeFileSync(join(box.bin, 'pnpm'),
      pnpmFake.replace("if [ \"\${2:-}\" = \"build\" ]; then",
        "if [ \"\${2:-}\" = \"build\" ]; then\n      printf 'active\\n' > \"$FAKE_STATE/active\"; printf 'running\\n' > \"$FAKE_STATE/substate\"; printf '777\\n' > \"$FAKE_STATE/mainpid\""));
    const result = box.runExpectFailure(['--home', box.home, '--dsh-source', box.paths.sourceDir],
      { ...FAST, DSH_BIN: join(box.paths.sourcePkg, 'lib', 'bin.js') });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /服务未停稳|无法停止/u);
    assert.equal(box.logIndex('install.sh'), -1);
  });
});

describe('预检：env 路径保留、可写性、工具链、只读模式', () => {
  it('生效单元的 EnvironmentFile 路径被沿用（不写回默认 ~/.config）', () => {
    const box = sandbox({ kind: 'pnpm', version: '9.9.9', running: true, unitEnvFile: '/custom/conf/env' });
    box.run(['--home', box.home, '--maintenance'], FAST);
    const line = box.logLines().find((entry) => entry.startsWith('install.sh-config'));
    assert.match(line ?? '', /ASSISTANT_CONFIG_DIR=\/custom\/conf/u);
    assert.match(readFileSync(box.unitFile, 'utf8'), /EnvironmentFile=\/custom\/conf\/env/u);
  });

  it('全局安装目录不可写：预检就失败，不进入维护窗口', t => {
    if (typeof process.getuid === 'function' && process.getuid() === 0) {
      t.skip('root 下没有"不可写"这回事');
      return;
    }
    const box = sandbox({ kind: 'pnpm', version: '0.0.1', running: true });
    chmodSync(box.paths.pnpmRoot, 0o500);
    try {
      const result = box.runExpectFailure(['--home', box.home, '--maintenance'], FAST);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /不可写/u);
      assert.equal(box.logIndex('systemctl --user stop'), -1);
    } finally {
      chmodSync(box.paths.pnpmRoot, 0o755);
    }
  });

  it('目标 tag 声明的 pnpm 版本与本机不一致：预检失败，服务未被触碰', () => {
    const box = sandbox({ kind: 'source', version: '0.0.1', running: true, unit: 'none', pnpmVersion: '9.0.0' });
    const result = box.runExpectFailure(['--home', box.home, '--maintenance', '--dsh-source', box.paths.sourceDir],
      { ...FAST, DSH_BIN: join(box.paths.sourcePkg, 'lib', 'bin.js') });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /pnpm 版本与目标 tag 声明的不一致/u);
    assert.equal(box.logIndex('systemctl --user stop'), -1);
  });

  it('本地 tag 与远端不一致：失败且不做强制覆盖（不 fetch --force）', () => {
    const box = sandbox({ kind: 'source', version: '0.0.1', running: true, unit: 'none', source: { tag: 'deadbee', remotePeeled: 'c0ffee1' } });
    const result = box.runExpectFailure(['--home', box.home, '--maintenance', '--dsh-source', box.paths.sourceDir],
      { ...FAST, DSH_BIN: join(box.paths.sourcePkg, 'lib', 'bin.js') });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /与远端指向不一致/u);
    assert.equal(box.logLines().filter((line) => line.includes('fetch')).length, 0, '冲突时不 fetch，避免掩盖问题');
  });
});

describe('验收：doctor 之后复查同一实例', () => {
  it('doctor 跑完后实例退出：验收失败', () => {
    const box = sandbox({ kind: 'pnpm', version: '9.9.9', running: true, flags: { FAKE_DOCTOR_KILL: '1' } });
    const result = box.runExpectFailure(['--home', box.home, '--maintenance'], FAST);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /不再是 active|MainPID 从/u);
  });

  it('doctor 跑完后 MainPID 变了：验收失败', () => {
    const box = sandbox({ kind: 'pnpm', version: '9.9.9', running: true, flags: { FAKE_DOCTOR_SWAP: '1' } });
    const result = box.runExpectFailure(['--home', box.home, '--maintenance'], FAST);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /MainPID 从 4242 变成了 5555/u);
  });
});

describe('file: 快照的新鲜度覆盖三种脏法', () => {
  for (const [label, freshness, pattern] of [
    ['缺文件', 'stale', /缺失/u],
    ['残留文件', 'extra', /残留/u],
    ['同级依赖内容陈旧', 'changed', /内容陈旧/u]
  ]) {
    it(label + '：判定为不新鲜并按提示失败', () => {
      const box = sandbox({ kind: 'pnpm', version: '9.9.9', running: true, protocol: 'file', freshness });
      const result = box.runExpectFailure(['--home', box.home, '--maintenance'], FAST);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, pattern);
      assert.equal(box.logIndex('systemctl --user start'), -1);
    });
  }
});


describe('file: 快照冷重建（受管事务）', () => {
  it('移走 node_modules 后重装一次，成功则继续升级并提交', () => {
    const box = sandbox({ kind: 'pnpm', version: '9.9.9', running: false, protocol: 'file', freshness: 'stale', native: true });
    const stdout = box.run(['--home', box.home], FAST);
    assert.match(stdout, /冷重建 Profile 依赖/u);
    const prepare = box.logIndex('probe __upgrade-cold-rebuild-prepare');
    const reinstall = box.logIndex('dsh plugin --profile assistant install');
    const done = box.logIndex('probe __upgrade-cold-rebuild-done');
    assert.ok(prepare >= 0, '要先通过事务把旧 node_modules 移走');
    assert.ok(reinstall > prepare, '移走之后再重装 profile');
    assert.ok(done > reinstall, '装完才落盘 rebuilt');
    assert.match(stdout, /冷重建完成/u);
    assert.equal(
      box.logLines().filter((line) => line.includes('__upgrade-cold-rebuild-prepare')).length,
      1,
      '冷重建最多一次'
    );
    assert.ok(existsSync(join(box.state, 'committed')), '成功路径要提交事务');
    // 旧快照被移进了事务目录（由 Rust 侧在提交/回滚时清掉）。
    assert.ok(
      existsSync(join(box.home, 'run', 'upgrade-transaction', 'stale-node-modules')),
      '旧 node_modules 应先整份移进事务目录，而不是就地删除'
    );
  });

  it('冷重建后仍不一致：不再重试，直接失败并保持停机', () => {
    const box = sandbox({ kind: 'pnpm', version: '9.9.9', running: false, protocol: 'file', freshness: 'stale', native: true });
    // 让假 dsh 的 "plugin install" 不刷新快照，模拟"装了但没生效"。
    writeFileSync(join(box.state, 'cold-no-refresh'), '');
    const result = box.runExpectFailure(['--home', box.home], FAST);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /冷重建后 file: 快照仍与仓库不一致/u);
    assert.match(result.stderr, /不再重试/u);
    assert.equal(
      box.logLines().filter((line) => line.includes('__upgrade-cold-rebuild-prepare')).length,
      1,
      '严禁循环重试冷重建'
    );
    assert.ok(!existsSync(join(box.state, 'committed')), '失败不得提交事务');
    assert.equal(box.logIndex('systemctl --user start'), -1);
  });

  it('事务拒绝移走旧 node_modules（跨文件系统/权限）：停在安装前，不重装', () => {
    const box = sandbox({ kind: 'pnpm', version: '9.9.9', running: false, protocol: 'file', freshness: 'stale', native: true });
    writeFileSync(join(box.state, 'cold-prepare-fail'), '');
    const result = box.runExpectFailure(['--home', box.home], FAST);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /无法把旧的 node_modules 移进事务目录/u);
    assert.equal(box.logLines().filter((line) => line.includes('plugin')).length, 0, '没移走就不能重装');
    assert.ok(!existsSync(join(box.state, 'committed')));
  });


  it('仓库 checkout 不完整（子包目录没了）：直接失败，绝不冷重建', () => {
    const box = sandbox({ kind: 'pnpm', version: '9.9.9', running: false, protocol: 'file', freshness: 'missing', native: true });
    rmSync(join(box.repo, 'packages', 'channel-core'), { recursive: true, force: true });
    const result = box.runExpectFailure(['--home', box.home], FAST);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /无法比对 file: 快照与仓库/u);
    assert.match(result.stderr, /源目录不存在：checkout 不完整/u);
    assert.equal(
      box.logLines().filter((line) => line.includes('__upgrade-cold-rebuild-prepare')).length,
      0,
      '半个 checkout 不是"快照陈旧"，不能移走 Profile 的 node_modules'
    );
  });

  it('本地子包没装出来 + 仓库该子包清单损坏：同样不冷重建', () => {
    const box = sandbox({ kind: 'pnpm', version: '9.9.9', running: false, protocol: 'file', freshness: 'absent', native: true });
    writeFileSync(join(box.repo, 'packages', 'channel-core', 'package.json'), '{"name":');
    const result = box.runExpectFailure(['--home', box.home], FAST);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /无法比对 file: 快照与仓库/u);
    assert.match(result.stderr, /不是合法 JSON/u);
    assert.equal(
      box.logLines().filter((line) => line.includes('__upgrade-cold-rebuild-prepare')).length,
      0
    );
  });

  it('快照清单损坏：直接失败，绝不当成陈旧去冷重建', () => {
    const box = sandbox({ kind: 'pnpm', version: '9.9.9', running: false, protocol: 'file', freshness: 'fresh', native: true });
    // 仓库里的 bundle 清单坏掉（半截 JSON / 权限问题同样处理）：这不是"快照陈旧"，不许动 node_modules。
    writeFileSync(join(box.repo, 'packages', 'assistant-bundle', 'package.json'), '{"name":');
    const result = box.runExpectFailure(['--home', box.home], FAST);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /无法比对 file: 快照与仓库/u);
    assert.match(result.stderr, /不是合法 JSON/u);
    assert.match(result.stderr, /本次没有动 node_modules/u);
    assert.equal(
      box.logLines().filter((line) => line.includes('__upgrade-cold-rebuild-prepare')).length,
      0,
      '读不出来 != 陈旧'
    );
  });
});

describe('写入门禁：没有 systemd 时也必须确认手工实例已停', () => {
  it('--no-systemd + 存活的 pid 锁：任何写入之前就失败', () => {
    const box = sandbox({ kind: 'pnpm', version: '9.9.9', running: false, pidLock: process.pid, flags: { FAKE_NO_SYSTEMD: '1' } });
    const result = box.runExpectFailure(['--home', box.home, '--no-systemd'], FAST);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /pid 锁|仍在运行/u);
    assert.equal(box.logIndex('install.sh'), -1);
  });

  it('--no-systemd + 陈旧 pid 锁（进程已退出）：允许继续', () => {
    const box = sandbox({ kind: 'pnpm', version: '9.9.9', running: false, pidLock: 999999, flags: { FAKE_NO_SYSTEMD: '1' } });
    const stdout = box.run(['--home', box.home, '--no-systemd'], FAST);
    assert.match(stdout, /升级完成/u);
    assert.ok(box.logIndex('install.sh') >= 0);
  });

  for (const [label, flags] of [
    ['MainPID 缺失', { FAKE_PID_STATE: 'missing' }],
    ['MainPID 非纯数字', { FAKE_PID_STATE: 'garbage' }],
    ['ControlPID 缺失', { FAKE_CONTROL_PID_STATE: 'missing' }],
    ['ControlPID 非纯数字', { FAKE_CONTROL_PID_STATE: 'garbage' }]
  ]) {
    it(label + '：判定为状态异常并拒绝写入', () => {
      const box = sandbox({ kind: 'pnpm', version: '9.9.9', running: false, flags });
      const result = box.runExpectFailure(['--home', box.home], FAST);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /MainPID|ControlPID|状态未知/u);
      assert.equal(box.logIndex('install.sh'), -1);
    });
  }

  it('冷重建之前重新核对：期间服务被拉起就不写入', () => {
    const box = sandbox({
      kind: 'pnpm', version: '9.9.9', running: false, protocol: 'file', freshness: 'stale', native: true,
      flags: { FAKE_ACTIVATE_ON_PRESET: '1' }
    });
    const result = box.runExpectFailure(['--home', box.home], FAST);
    assert.notEqual(result.status, 0);
    // 沙盒在预检的 preset 校验里就把服务拉起来，所以在事务回滚点那一步就被拦下；
    // 关键是不进入重装、不写入。
    assert.match(result.stderr, /服务未停稳/u);
    assert.equal(
      box.logLines().filter((line) => line.includes('plugin')).length,
      0,
      '不得在服务运行时重装 profile'
    );
  });
});

describe('生效单元：EnvironmentFile 布局与数据根/ExecStart 核对', () => {
  it('多份 EnvironmentFile：停服前直接拒绝', () => {
    const box = sandbox({
      kind: 'pnpm', version: '9.9.9', running: true,
      unitEnvFiles: ['/etc/a/env', '/etc/b/env']
    });
    const result = box.runExpectFailure(['--home', box.home, '--maintenance'], FAST);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /份 EnvironmentFile/u);
    assert.equal(box.logIndex('systemctl --user stop'), -1);
    assert.equal(box.logIndex('install.sh'), -1);
  });

  it('自定义 EnvironmentFile 文件名（assistant-prod.env）：停服前直接拒绝', () => {
    const box = sandbox({ kind: 'pnpm', version: '9.9.9', running: true, unitEnvFile: '/etc/dsh/assistant-prod.env' });
    const result = box.runExpectFailure(['--home', box.home, '--maintenance'], FAST);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /文件名不是 env/u);
    assert.equal(box.logIndex('systemctl --user stop'), -1);
  });

  it('env 文件里把 DSH_HOME 指到别处：停服前直接拒绝', () => {
    const box = sandbox({ kind: 'pnpm', version: '9.9.9', running: true });
    const envFile = join(box.config, 'env');
    box.writeEnvFile(envFile, 'DSH_HOME=/somewhere/else\n');
    box.setUnitEnvFile(envFile);
    const result = box.runExpectFailure(['--home', box.home, '--maintenance'], FAST);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /DSH_HOME=\/somewhere\/else/u);
    assert.equal(box.logIndex('systemctl --user stop'), -1);
  });

  it('env 里的 DSH_BIN 指向另一份 dsh：停服前直接拒绝', () => {
    const box = sandbox({ kind: 'pnpm', version: '9.9.9', running: true });
    const envFile = join(box.config, 'env');
    box.writeEnvFile(envFile, 'DSH_BIN=/somewhere/else/dsh\n');
    box.setUnitEnvFile(envFile);
    const result = box.runExpectFailure(['--home', box.home, '--maintenance'], FAST);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /DSH_BIN=\/somewhere\/else\/dsh/u);
  });

  it('安装后生效单元的 ExecStart 不是本次目标：失败且不拉起', () => {
    const box = sandbox({
      kind: 'pnpm', version: '9.9.9', running: true,
      flags: { FAKE_STUB_UNIT_EXEC: '/opt/other/dsh' }
    });
    const result = box.runExpectFailure(['--home', box.home, '--maintenance'], FAST);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /ExecStart 实际指向 \/opt\/other\/dsh/u);
    assert.equal(box.logIndex('systemctl --user start'), -1);
  });

  it('安装后单元的数据根与 --home 不一致：失败且不拉起', () => {
    const box = sandbox({
      kind: 'pnpm', version: '9.9.9', running: true,
      flags: { FAKE_STUB_UNIT_HOME: '/opt/other-home' }
    });
    const result = box.runExpectFailure(['--home', box.home, '--maintenance'], FAST);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /DSH_HOME 实际是 \/opt\/other-home/u);
    assert.equal(box.logIndex('systemctl --user start'), -1);
  });
});

describe('P2：只读探测与工具链/Node 一致性', () => {

  it('pnpm 主版本 < 12 明确告警（无 TTY 会 abort 刷新），12+ 放行', () => {
    const old = sandbox({ kind: 'pnpm', version: '9.9.9', running: false, protocol: 'file', pnpmVersion: '10.18.3' });
    const oldRun = old.runExpectFailure(['--home', old.home, '--maintenance'], FAST);
    assert.equal(oldRun.status, 0, oldRun.stderr);
    assert.match(oldRun.stderr, /可用 pnpm 主版本是 10（< 12）/u);
    assert.match(oldRun.stderr, /abort/u);
    assert.match(oldRun.stderr, /engines\.pnpm/u);

    const current = sandbox({ kind: 'pnpm', version: '9.9.9', running: false, protocol: 'file', pnpmVersion: '12.25.1' });
    const okRun = current.runExpectFailure(['--home', current.home, '--maintenance'], FAST);
    assert.equal(okRun.status, 0, okRun.stderr);
    assert.match(okRun.stdout, /禁止自动切换时可用版本 12\.25\.1/u);
    assert.doesNotMatch(okRun.stderr, /可用 pnpm 主版本/u);
  });

  it('npm 主版本 < 12 同样告警：两条安装来源同一大版本基线', () => {
    const box = sandbox({ kind: 'npm', version: '9.9.9', running: false, npmVersion: '11.6.0' });
    const result = box.runExpectFailure(['--home', box.home, '--maintenance'], FAST);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /检测到可用 npm 主版本是 11（< 12）/u);
    assert.match(result.stderr, /本次从 npm 全局安装升级/u);
    assert.match(result.stderr, /engines\.npm/u);

    const ok = sandbox({ kind: 'npm', version: '9.9.9', running: false, npmVersion: '12.2.3' });
    const okRun = ok.runExpectFailure(['--home', ok.home, '--maintenance'], FAST);
    assert.equal(okRun.status, 0, okRun.stderr);
    assert.doesNotMatch(okRun.stderr, /可用 npm 主版本/u);
  });

  it('代理 / registry 预检脱敏：只留协议//主机端口，解析失败只给隐藏占位', () => {
    const box = sandbox({ kind: 'pnpm', version: '9.9.9', running: false, protocol: 'file' });
    const result = box.runExpectFailure(['--home', box.home, '--dry-run'], {
      ...FAST,
      // 小写变体置空：否则会叠加「大小写同名不同值」提示，让断言依赖调用方 shell。
      http_proxy: '',
      https_proxy: '',
      no_proxy: '',
      HTTP_PROXY: 'http://user:secret@proxy.corp:8080/base?token=xyz',
      // 缺 scheme：必须只给占位，绝不回显原值。
      HTTPS_PROXY: 'proxy2.corp:8443',
      npm_config_registry: 'https://token:abc123@registry.example.com/some/path?x=1'
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /HTTP_PROXY=http:\/\/proxy\.corp:8080（已脱敏）/u);
    assert.match(result.stdout, /HTTPS_PROXY=已设置（已隐藏）/u);
    assert.match(result.stdout, /registry\s+https:\/\/registry\.example\.com（已脱敏）/u);
    for (const leak of ['user:secret', 'secret', 'abc123', 'token=', 'proxy2.corp', 'base', 'some/path']) {
      assert.ok(!result.stdout.includes(leak) && !result.stderr.includes(leak), '不能泄露 ' + leak);
    }
  });

  it('--dry-run 真的零写入：不调用 npm、也不创建 HOME/XDG/cache 里的任何东西', () => {
    const box = sandbox({ kind: 'npm', version: '0.0.1', running: false });
    const fresh = join(box.root, 'fresh');
    const freshHome = join(fresh, 'home');
    const freshXdg = join(fresh, 'xdg');
    const freshCache = join(fresh, 'cache');
    for (const dir of [freshHome, freshXdg, freshCache]) mkdirSync(dir, { recursive: true });
    box.run(['--home', box.home, '--dry-run'], {
      ...FAST,
      HOME: freshHome,
      XDG_CACHE_HOME: freshXdg,
      npm_config_cache: freshCache
    });
    // 现在预检完全靠读盘识别 npm 全局安装：不应出现任何 npm 子命令（否则会初始化缓存目录）。
    assert.equal(box.logLines().filter((line) => line.startsWith('npm ')).length, 0, 'dry-run 不调用 npm');
    // 全新的 HOME / XDG_CACHE_HOME / npm_config_cache 下必须零文件零目录新增。
    const created = readdirSync(fresh, { recursive: true }).filter((entry) => !['home', 'xdg', 'cache'].includes(String(entry)));
    assert.deepEqual(created, [], 'dry-run 不得在 HOME/XDG/cache 下写入任何东西');
  });

  it('复合 engines 范围（^x || >=y）按范围判定', () => {
    const ok = sandbox({ kind: 'source', version: '0.0.1', running: false, unit: 'none', enginesNode: '^22.18.0 || >=24.0.0' });
    ok.run(['--home', ok.home, '--dsh-source', ok.paths.sourceDir], { ...FAST, DSH_BIN: join(ok.paths.sourcePkg, 'lib', 'bin.js') });

    const bad = sandbox({ kind: 'source', version: '0.0.1', running: false, unit: 'none', enginesNode: '>=99.0.0 || ^99.0.0' });
    const result = bad.runExpectFailure(['--home', bad.home, '--dsh-source', bad.paths.sourceDir],
      { ...FAST, DSH_BIN: join(bad.paths.sourcePkg, 'lib', 'bin.js') });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /engines 要求/u);
    assert.equal(bad.logIndex('systemctl --user stop'), -1);
  });

  it('源码模式：单元 PATH 里的 node 与构建用的不是同一份就失败', () => {
    const box = sandbox({ kind: 'source', version: '0.0.1', running: true, unit: 'none' });
    const result = box.runExpectFailure(['--home', box.home, '--maintenance', '--dsh-source', box.paths.sourceDir],
      { ...FAST, DSH_BIN: join(box.paths.sourcePkg, 'lib', 'bin.js'), FAKE_UNIT_PATH: '/nonexistent/bin' });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /生效 PATH 里找不到 node|不是同一份/u);
    assert.equal(box.logIndex('systemctl --user start'), -1);
  });
});

describe('心跳：医生检查之后仍然足够新', () => {
  it('doctor 跑完后心跳变得过旧（进程卡住）：复查判定失败', () => {
    const box = sandbox({ kind: 'pnpm', version: '9.9.9', running: true, flags: { FAKE_DOCTOR_AGE_HEARTBEAT: '1' } });
    const result = box.runExpectFailure(['--home', box.home, '--maintenance'], FAST);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /stale-age|不再新鲜/u);
  });
});


describe('停机后复查 PID 锁', () => {
  it('systemd 说 inactive，但仍有存活的 pid 锁：拒绝写入', () => {
    const box = sandbox({ kind: 'pnpm', version: '9.9.9', running: true, pidLock: process.pid });
    const result = box.runExpectFailure(['--home', box.home, '--maintenance'], FAST);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /pid 锁/u);
    assert.equal(box.logIndex('install.sh'), -1);
  });

  it('pid 锁内容不是纯数字：判为无法判定并拒写（不从中猜 pid）', () => {
    const box = sandbox({ kind: 'pnpm', version: '9.9.9', running: false });
    mkdirSync(join(box.home, 'run'), { recursive: true });
    writeFileSync(join(box.home, 'run', 'host.pid'), 'pid 1234 (stale)\n');
    const result = box.runExpectFailure(['--home', box.home, '--no-systemd'], FAST);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /pid 锁 .*无法判定（error\/EINVAL，预检）/u);
    assert.equal(box.logIndex('install.sh'), -1);
  });
});

describe('校验 systemd 启动参数和环境文件 PATH', () => {
  it('单元被改成 --profile other：安装后核对失败', () => {
    const box = sandbox({ kind: 'pnpm', version: '9.9.9', running: true, flags: { FAKE_STUB_UNIT_PROFILE: 'other' } });
    const result = box.runExpectFailure(['--home', box.home, '--maintenance'], FAST);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /argv 不是 --profile assistant/u);
    assert.equal(box.logIndex('systemctl --user start'), -1);
  });

  it('env 文件显式清空 PATH：按空值核对源码模式的 node', () => {
    const box = sandbox({ kind: 'source', version: '0.0.1', running: true, unit: 'none' });
    // install.sh stub 用 ASSISTANT_CONFIG_DIR（缺省 $FAKE_CONFIG）写 EnvironmentFile，
    // 而 upgrade.sh 默认的 CONFIG_DIR 是 $HOME/.config/dsh-assistant（沙盒 HOME=fake-home）。
    const envFile = join(box.root, 'fake-home', '.config', 'dsh-assistant', 'env');
    box.writeEnvFile(envFile, 'PATH=\n');
    const result = box.runExpectFailure(['--home', box.home, '--maintenance', '--dsh-source', box.paths.sourceDir],
      { ...FAST, DSH_BIN: join(box.paths.sourcePkg, 'lib', 'bin.js') });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /生效 PATH 里找不到 node/u);
    assert.match(result.stderr, /来源：.*env/u);
    assert.equal(box.logIndex('systemctl --user start'), -1);
  });
});
