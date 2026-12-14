import assert from 'node:assert/strict';
import { versionReport } from '../doctor-version.mjs';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { execFileSync } from 'node:child_process';
import {
  UpgradeError,
  bundleFreshness,
  classifyDshBin,
  compareTrees,
  findOnPath,
  majorOf,
  maskNoProxy,
  maskSecretUrl,
  heartbeatStatus,
  isInside,
  normalizeRemote,
  parseProperties,
  pidState,
  presetCleanInGit,
  profileBundleProtocol,
  readBaseline,
  readUnitInfo,
  satisfiesRange,
  shimTarget,
  toolchainInfo,
  unitMatchesTarget,
  unitState,
  verifyEnvFileLayout,
  verifyEnvFileTargets,
  verifyInstallTree,
  verifySourceBuild,
  pnpmBinding
} from '../upgrade-lib.mjs';

/** @param {string} [prefix] */
function tempDir(prefix = 'upgrade-lib-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** @param {string} file @param {unknown} value */
function writeJson(file, value) {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, JSON.stringify(value) + '\n');
}

describe('verifyInstallTree：同树校验', () => {
  it('npm/安装布局：dsh-web-app 与 dsh-base 是同作用域兄弟目录', () => {
    const root = tempDir();
    try {
      const scope = join(root, 'node_modules', '@deepseek-ai');
      writeJson(join(scope, 'dsh-web-app', 'package.json'), { name: '@deepseek-ai/dsh-web-app', version: '1.0.0' });
      writeJson(join(scope, 'dsh-base', 'package.json'), { name: '@deepseek-ai/dsh-base', version: '1.0.0' });
      const result = verifyInstallTree({ webAppDir: join(scope, 'dsh-web-app'), expectedVersion: '1.0.0' });
      assert.equal(result.webAppVersion, '1.0.0');
      assert.equal(result.baseVersion, '1.0.0');
      assert.match(result.treeRoot, /node_modules\/@deepseek-ai$/u);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('源码布局：兄弟目录名是 base，包名仍是 @deepseek-ai/dsh-base', () => {
    const root = tempDir();
    try {
      const bundleDir = join(root, 'packages', 'bundle');
      writeJson(join(bundleDir, 'web-app', 'package.json'), { name: '@deepseek-ai/dsh-web-app', version: '2.0.0' });
      writeJson(join(bundleDir, 'base', 'package.json'), { name: '@deepseek-ai/dsh-base', version: '2.0.0' });
      const result = verifyInstallTree({ webAppDir: join(bundleDir, 'web-app'), expectedVersion: '2.0.0' });
      assert.equal(result.baseVersion, '2.0.0');
      assert.match(result.baseDir, /packages\/bundle\/base$/u);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('缺少 dsh-base / 版本不符 / 跨树链接都要失败', () => {
    const root = tempDir();
    const other = tempDir('upgrade-lib-other-');
    try {
      const scope = join(root, 'node_modules', '@deepseek-ai');
      writeJson(join(scope, 'dsh-web-app', 'package.json'), { name: '@deepseek-ai/dsh-web-app', version: '1.0.0' });
      assert.throws(
        () => verifyInstallTree({ webAppDir: join(scope, 'dsh-web-app'), expectedVersion: '1.0.0' }),
        (error) => error instanceof UpgradeError && /找不到 @deepseek-ai\/dsh-base/u.test(error.message)
      );

      writeJson(join(scope, 'dsh-base', 'package.json'), { name: '@deepseek-ai/dsh-base', version: '1.0.0' });
      assert.throws(
        () => verifyInstallTree({ webAppDir: join(scope, 'dsh-web-app'), expectedVersion: '9.9.9' }),
        (error) => error instanceof UpgradeError && /版本是 1\.0\.0，期望 9\.9\.9/u.test(error.message)
      );

      // 跨树：dsh-base 链到另一棵树里同名同版本的包。
      const foreign = join(other, 'node_modules', '@deepseek-ai', 'dsh-base');
      writeJson(join(foreign, 'package.json'), { name: '@deepseek-ai/dsh-base', version: '1.0.0' });
      rmSync(join(scope, 'dsh-base'), { recursive: true, force: true });
      symlinkSync(foreign, join(scope, 'dsh-base'));
      assert.throws(
        () => verifyInstallTree({ webAppDir: join(scope, 'dsh-web-app'), expectedVersion: '1.0.0' }),
        (error) => error instanceof UpgradeError && /不在同一棵树里/u.test(error.message)
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(other, { recursive: true, force: true });
    }
  });

  it('pnpm 虚拟存储布局：两个包各自 realpath 到 .pnpm/<hash>/node_modules 下，仍算同一棵树', () => {
    const root = tempDir();
    try {
      // 复刻真实 pnpm 全局安装：web-app 与 dsh-base 是不同 hash 目录下的真实包，
      // 通过 <root>/node_modules/@deepseek-ai 下的符号链接露出来。
      const makePackage = (hash, name, version) => {
        const dir = join(root, 'node_modules', '.pnpm', hash, 'node_modules', '@deepseek-ai', name);
        mkdirSync(dir, { recursive: true });
        writeJson(join(dir, 'package.json'), { name: '@deepseek-ai/' + name, version });
        return dir;
      };
      const webappReal = makePackage('webapp@0.2.3', 'dsh-web-app', '0.2.3');
      const baseReal = makePackage('base@0.2.3', 'dsh-base', '0.2.3');
      const scope = join(root, 'node_modules', '@deepseek-ai');
      mkdirSync(scope, { recursive: true });
      symlinkSync(webappReal, join(scope, 'dsh-web-app'));
      symlinkSync(baseReal, join(scope, 'dsh-base'));
      const tree = verifyInstallTree({ webAppDir: join(scope, 'dsh-web-app') });
      assert.equal(tree.webAppVersion, '0.2.3');
      assert.equal(tree.baseVersion, '0.2.3');
      assert.ok(tree.treeRoot.includes('.pnpm'));

      // 跨树：base 指向另一个安装（共同祖先不是 .pnpm 目录）时必须失败。
      const elsewhere = join(root, 'other', 'node_modules', '@deepseek-ai', 'dsh-base');
      mkdirSync(elsewhere, { recursive: true });
      writeJson(join(elsewhere, 'package.json'), { name: '@deepseek-ai/dsh-base', version: '0.2.3' });
      rmSync(join(scope, 'dsh-base'));
      symlinkSync(elsewhere, join(scope, 'dsh-base'));
      assert.throws(() => verifyInstallTree({ webAppDir: join(scope, 'dsh-web-app') }), /不在同一棵树/u);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('底层同树检查可独立于版本使用；生成器、安装与升级不放宽版本', () => {
    const root = tempDir();
    try {
      const scope = join(root, 'node_modules', '@deepseek-ai');
      writeJson(join(scope, 'dsh-web-app', 'package.json'), { name: '@deepseek-ai/dsh-web-app', version: '1.0.0' });
      writeJson(join(scope, 'dsh-base', 'package.json'), { name: '@deepseek-ai/dsh-base', version: '1.0.0' });
      const result = verifyInstallTree({
        webAppDir: join(scope, 'dsh-web-app')
      });
      assert.equal(result.webAppVersion, '1.0.0');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('pnpm 11 从 DSH 的作用域解析同一全局虚拟 store', () => {
    const root = tempDir();
    try {
      const links = join(root, 'store', 'v11', 'links');
      const scope = join(links, '@deepseek-ai', 'dsh', '1.0.0', 'hash', 'node_modules', '@deepseek-ai');
      mkdirSync(scope, { recursive: true });
      for (const name of ['dsh-web-app', 'dsh-base']) {
        const pkg = join(links, '@deepseek-ai', name, '1.0.0', 'hash', 'node_modules', '@deepseek-ai', name);
        writeJson(join(pkg, 'package.json'), { name: '@deepseek-ai/' + name, version: '1.0.0' });
        symlinkSync(pkg, join(scope, name));
      }
      const webAppDir = join(scope, 'dsh-web-app');
      assert.equal(verifyInstallTree({ webAppDir }).treeRoot, links);

      const outside = join(root, 'another-store', 'v11', 'links', 'dsh-base');
      writeJson(join(outside, 'package.json'), { name: '@deepseek-ai/dsh-base', version: '1.0.0' });
      rmSync(join(scope, 'dsh-base'));
      symlinkSync(outside, join(scope, 'dsh-base'));
      assert.throws(() => verifyInstallTree({ webAppDir }), /不在同一棵树/u);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('normalizeRemote：origin 标准化', () => {
  it('HTTPS / SCP / ssh / .git / 末尾斜杠都归一到官方地址', () => {
    const expected = 'https://github.com/deepseek-ai/deepseek-harness';
    for (const url of [
      expected,
      expected + '.git',
      expected + '/',
      'git@github.com:deepseek-ai/deepseek-harness.git',
      'ssh://git@github.com/deepseek-ai/deepseek-harness.git',
      'https://www.github.com/deepseek-ai/deepseek-harness'
    ]) {
      assert.equal(normalizeRemote(url), expected, url);
    }
    assert.notEqual(normalizeRemote('https://github.com/someone/deepseek-harness'), expected);
  });
});

describe('baseline / profile / 快照 / 心跳 / 单元 / shim', () => {
  it('baseline 只从 gen-preset.mjs 的 BASELINE_VERSION 读', () => {
    const root = tempDir();
    try {
      const file = join(root, 'gen-preset.mjs');
      writeFileSync(file, "const BASELINE_VERSION = '1.2.3';\n");
      assert.equal(readBaseline(file), '1.2.3');
      writeFileSync(file, 'export {};\n');
      assert.throws(() => readBaseline(file), /BASELINE_VERSION/u);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('profile 协议：link / file 通过，其它协议失败', () => {
    const root = tempDir();
    try {
      const manifest = join(root, 'profiles', 'assistant', 'package.json');
      for (const [spec, expected] of [
        ['link:/repo/packages/assistant-bundle', 'link'],
        ['file:/repo/packages/assistant-bundle', 'file']
      ]) {
        writeJson(manifest, { dependencies: { '@junjiangao/assistant-bundle': spec } });
        assert.equal(profileBundleProtocol({ home: root }).protocol, expected);
      }
      writeJson(manifest, { dependencies: { '@junjiangao/assistant-bundle': '^1.0.0' } });
      assert.throws(() => profileBundleProtocol({ home: root }), /协议不受支持/u);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('file: 快照新鲜度逐文件比对（条目带包名前缀，便于指出是哪个包的哪一处）', () => {
    const root = tempDir();
    try {
      const source = join(root, 'packages', 'assistant-bundle');
      mkdirSync(join(source, 'generated'), { recursive: true });
      writeFileSync(join(source, 'package.json'), '{"name":"@junjiangao/assistant-bundle"}\n');
      writeFileSync(join(source, 'generated', 'preset.yml'), 'x\n');
      const home = join(root, 'home');
      const installed = join(home, 'profiles', 'assistant', 'node_modules', '@junjiangao', 'assistant-bundle');
      assert.equal(bundleFreshness({ home, repoRoot: root }).state, 'missing');
      assert.match(versionReport(home,root),/维护记录：未知.*缺少安装包/u);
      mkdirSync(installed, { recursive: true });
      writeFileSync(join(installed, 'package.json'), '{"name":"@junjiangao/assistant-bundle"}\n');
      const stale = bundleFreshness({ home, repoRoot: root });
      assert.equal(stale.state, 'stale');
      mkdirSync(join(home,'run'),{recursive:true});
      writeFileSync(join(home,'run','upgrade-result.json'),JSON.stringify({effectiveAppCommit:'a'.repeat(40)}));
      assert.match(versionReport(home,root),/aaaaaaaaaaaa.*与当前源码不同/u);
      assert.deepEqual(stale.missing, ['@junjiangao/assistant-bundle/generated/preset.yml']);
      mkdirSync(join(installed, 'generated'), { recursive: true });
      writeFileSync(join(installed, 'generated', 'preset.yml'), 'x\n');
      assert.equal(bundleFreshness({ home, repoRoot: root }).state, 'fresh');
      mkdirSync(join(home,'run','upgrade-transaction'));
      assert.match(versionReport(home,root),/事务未结束.*与当前源码一致/u);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('心跳必须来自本次启动的新 pid 且时间戳不早于启动时刻', () => {
    const root = tempDir();
    try {
      const run = join(root, 'run');
      mkdirSync(run, { recursive: true });
      assert.equal(heartbeatStatus({ home: root, expectPid: 7, sinceMs: 0 }).state, 'missing');
      writeFileSync(join(run, 'heartbeat.json'), JSON.stringify({ ts: 1000, pid: 7 }));
      assert.equal(heartbeatStatus({ home: root, expectPid: 7, sinceMs: 1000 }).state, 'ok');
      assert.equal(heartbeatStatus({ home: root, expectPid: 7, sinceMs: 2000 }).state, 'stale-ts');
      assert.equal(heartbeatStatus({ home: root, expectPid: 8, sinceMs: 0 }).state, 'stale-pid');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('pid 锁：不存在、退出、存活与格式错误', () => {
    const root = tempDir();
    try {
      const pidFile = join(root, 'host.pid');
      assert.deepEqual(pidState({ pidFile }), { state: 'gone', pid: 0, code: 'ENOENT' });
      writeFileSync(pidFile, String(process.pid));
      assert.deepEqual(pidState({ pidFile }), { state: 'running', pid: process.pid, code: '' });
      writeFileSync(pidFile, '99999999');
      assert.deepEqual(pidState({ pidFile }), { state: 'gone', pid: 99999999, code: 'ESRCH' });
      writeFileSync(pidFile, 'pid 1234');
      assert.deepEqual(pidState({ pidFile }), { state: 'error', pid: 0, code: 'EINVAL' });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('单元解析：ExecStart 与两个数据根变量', () => {
    const root = tempDir();
    try {
      const file = join(root, 'unit.service');
      assert.equal(readUnitInfo({ unitFile: file }).exists, false);
      writeFileSync(file, '[Service]\nExecStart=/usr/local/bin/dsh --profile assistant\n'
        + 'Environment=DSH_HOME=/data/assistant\nEnvironment=ASSISTANT_HOME=/data/assistant\n');
      const info = readUnitInfo({ unitFile: file });
      assert.equal(info.dshBin, '/usr/local/bin/dsh');
      assert.equal(info.dshHome, '/data/assistant');
      assert.equal(info.assistantHome, '/data/assistant');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('shim 解析：cmd-shim-target 优先，其次文本里的 @deepseek-ai/dsh 路径，都没有则未知', () => {
    const root = tempDir();
    try {
      const withTarget = join(root, 'shim-target');
      writeFileSync(withTarget, '#!/bin/sh\n# cmd-shim-target=/x/node_modules/@deepseek-ai/dsh/lib/bin.js\n');
      assert.deepEqual(shimTarget(withTarget), {
        target: '/x/node_modules/@deepseek-ai/dsh/lib/bin.js',
        dir: '/x/node_modules/@deepseek-ai/dsh'
      });

      const markerOnly = join(root, 'shim-marker');
      writeFileSync(markerOnly, '#!/bin/sh\nexec node "/opt/global/node_modules/@deepseek-ai/dsh/lib/bin.js" "$@"\n');
      assert.match(String(shimTarget(markerOnly)?.dir), /@deepseek-ai\/dsh$/u);

      const unknown = join(root, 'shim-unknown');
      writeFileSync(unknown, '#!/bin/sh\nexec node /whatever.js\n');
      assert.equal(shimTarget(unknown), undefined);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('verifySourceBuild：构建产物与同树', () => {
  /**
   * @param {string} release
   * @param {string} version bin 打印的版本
   */
  function makeRelease(release, version) {
    writeJson(join(release, 'apps', 'cli', 'package.json'), { name: '@deepseek-ai/dsh', version: '1.0.0', bin: { dsh: 'lib/bin.js' } });
    mkdirSync(join(release, 'apps', 'cli', 'lib'), { recursive: true });
    writeFileSync(join(release, 'apps', 'cli', 'lib', 'bin.js'),
      '#!/usr/bin/env bash\nif [ "$1" = "--version" ]; then echo ' + version + '; fi\n');
    chmodSync(join(release, 'apps', 'cli', 'lib', 'bin.js'), 0o755);
    writeJson(join(release, 'packages', 'bundle', 'web-app', 'package.json'), { name: '@deepseek-ai/dsh-web-app', version: '1.0.0' });
    writeJson(join(release, 'packages', 'bundle', 'base', 'package.json'), { name: '@deepseek-ai/dsh-base', version: '1.0.0' });
  }

  it('bin.dsh 可执行、版本精确匹配、同树的 web-app/base 齐全', () => {
    const root = tempDir();
    try {
      const release = join(root, 'release');
      makeRelease(release, '1.0.0');
      const result = verifySourceBuild({ releaseDir: release, baseline: '1.0.0' });
      assert.match(result.bin, /apps\/cli\/lib\/bin\.js$/u);
      assert.match(result.webapp, /packages\/bundle\/web-app$/u);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('web-app/base 指向发布 worktree 之外（符号链接）时失败', () => {
    const root = tempDir();
    try {
      const release = join(root, 'release');
      makeRelease(release, '1.0.0');
      // 复刻"两包都链进某个 .pnpm store"：彼此算同一棵树，但都不在发布 worktree 里。
      const store = join(root, 'outside', '.pnpm');
      const webAppReal = join(store, 'webapp@1.0.0', 'node_modules', '@deepseek-ai', 'dsh-web-app');
      const baseReal = join(store, 'base@1.0.0', 'node_modules', '@deepseek-ai', 'dsh-base');
      writeJson(join(webAppReal, 'package.json'), { name: '@deepseek-ai/dsh-web-app', version: '1.0.0' });
      writeJson(join(baseReal, 'package.json'), { name: '@deepseek-ai/dsh-base', version: '1.0.0' });
      rmSync(join(release, 'packages', 'bundle', 'web-app'), { recursive: true, force: true });
      rmSync(join(release, 'packages', 'bundle', 'base'), { recursive: true, force: true });
      symlinkSync(webAppReal, join(release, 'packages', 'bundle', 'web-app'));
      symlinkSync(baseReal, join(release, 'packages', 'bundle', 'base'));
      assert.throws(() => verifySourceBuild({ releaseDir: release, baseline: '1.0.0' }), /不在本次发布 worktree 里/u);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('版本不符 / 缺可执行文件 / 缺兄弟包都失败', () => {
    const root = tempDir();
    try {
      const release = join(root, 'release');
      makeRelease(release, '2.0.0');
      assert.throws(() => verifySourceBuild({ releaseDir: release, baseline: '1.0.0' }), /与基线 1\.0\.0 不一致/u);

      rmSync(join(release, 'apps', 'cli', 'lib', 'bin.js'));
      assert.throws(() => verifySourceBuild({ releaseDir: release, baseline: '1.0.0' }), /缺少可执行文件/u);

      makeRelease(release, '1.0.0');
      rmSync(join(release, 'packages', 'bundle', 'base'), { recursive: true, force: true });
      assert.throws(() => verifySourceBuild({ releaseDir: release, baseline: '1.0.0' }), /找不到 @deepseek-ai\/dsh-base/u);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});


describe('compareTrees / bundleFreshness：三种"看起来装好了其实没刷新"', () => {
  it('忽略清单未打包的源文件，仍检查快照里的残留', () => {
    const root = tempDir();
    try {
      const source = join(root, 'source');
      const target = join(root, 'installed');
      for (const dir of [source, target]) {
        writeJson(join(dir, 'package.json'), { files: ['src/'] });
        mkdirSync(join(dir, 'src'), { recursive: true });
        writeFileSync(join(dir, 'src', 'index.js'), 'export {};\n');
      }
      writeFileSync(join(source, 'README.md'), '# runtime package\n');
      writeFileSync(join(source, 'test.js'), '// development only\n');
      writeFileSync(join(target, 'old.js'), '// stale snapshot\n');
      assert.deepEqual(compareTrees(source, target), {
        missing: ['README.md'],
        extra: ['old.js'],
        changed: []
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('缺文件 / 多余残留 / 同名文件内容变了都要检出', () => {
    const root = tempDir();
    try {
      const source = join(root, 'source');
      const target = join(root, 'target');
      mkdirSync(join(source, 'generated'), { recursive: true });
      mkdirSync(join(target, 'generated'), { recursive: true });
      writeFileSync(join(source, 'package.json'), '{"name":"@junjiangao/assistant-bundle"}\n');
      writeFileSync(join(source, 'generated', 'preset.yml'), 'new\n');
      writeFileSync(join(target, 'package.json'), '{"name":"@junjiangao/assistant-bundle"}\n');
      writeFileSync(join(target, 'generated', 'preset.yml'), 'old\n');
      writeFileSync(join(target, 'obsolete.js'), 'stale\n');
      writeFileSync(join(target, 'extra.js'), 'leftover\n');
      const diff = compareTrees(source, target);
      assert.deepEqual(diff.changed, ['generated/preset.yml']);
      assert.deepEqual(diff.extra.sort(), ['extra.js', 'obsolete.js']);
      assert.deepEqual(diff.missing, []);

      // 同级本地依赖（channel-core 之类）也是 file: 快照，内容陈旧同样算 stale。
      const home = join(root, 'home');
      const profileNode = join(home, 'profiles', 'assistant', 'node_modules', '@junjiangao');
      mkdirSync(join(root, 'packages', 'assistant-bundle', 'generated'), { recursive: true });
      writeFileSync(join(root, 'packages', 'assistant-bundle', 'package.json'),
        JSON.stringify({ name: '@junjiangao/assistant-bundle', dependencies: { '@junjiangao/channel-core': 'file:../channel-core' } }));
      writeFileSync(join(root, 'packages', 'assistant-bundle', 'generated', 'preset.yml'), 'new\n');
      mkdirSync(join(root, 'packages', 'channel-core'), { recursive: true });
      writeFileSync(join(root, 'packages', 'channel-core', 'package.json'), JSON.stringify({ name: '@junjiangao/channel-core' }));
      writeFileSync(join(root, 'packages', 'channel-core', 'index.js'), 'export const v = 2;\n');
      mkdirSync(join(profileNode, 'assistant-bundle', 'generated'), { recursive: true });
      writeFileSync(join(profileNode, 'assistant-bundle', 'package.json'),
        JSON.stringify({ name: '@junjiangao/assistant-bundle', dependencies: { '@junjiangao/channel-core': 'file:../channel-core' } }));
      writeFileSync(join(profileNode, 'assistant-bundle', 'generated', 'preset.yml'), 'new\n');
      mkdirSync(join(profileNode, 'channel-core'), { recursive: true });
      writeFileSync(join(profileNode, 'channel-core', 'package.json'), JSON.stringify({ name: '@junjiangao/channel-core' }));
      writeFileSync(join(profileNode, 'channel-core', 'index.js'), 'export const v = 1;\n');
      const freshness = bundleFreshness({ home, repoRoot: root });
      assert.equal(freshness.state, 'stale');
      assert.deepEqual(freshness.changed, ['@junjiangao/channel-core/index.js']);
      assert.ok(freshness.packages.includes('@junjiangao/channel-core'));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('来源识别与生效单元：拒绝含糊的输入', () => {
  it('parseProperties 只按第一个等号切分（值里允许等号）', () => {
    assert.deepEqual(parseProperties('A=1\nB=x=y\n没有等号\n\n'), { A: '1', B: 'x=y' });
  });

  it('pnpm shim 找不到全局记录时拒绝认领（不凭一个文件就认来源）', () => {
    const root = tempDir();
    try {
      // 把假的 pnpm/npm 放到 PATH 最前面：没有任何全局包记录。
      const binDir = join(root, 'bin');
      mkdirSync(binDir, { recursive: true });
      const pkg = join(root, 'pkg', 'node_modules', '@deepseek-ai', 'dsh');
      mkdirSync(join(pkg, 'lib'), { recursive: true });
      writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '1.0.0', bin: { dsh: 'lib/bin.js' } }));
      writeFileSync(join(pkg, 'lib', 'bin.js'), '#!/bin/sh\nexit 0\n');
      chmodSync(join(pkg, 'lib', 'bin.js'), 0o755);
      const shim = join(root, 'pnpmbin', 'dsh');
      mkdirSync(join(root, 'pnpmbin'), { recursive: true });
      writeFileSync(shim, '#! /bin/sh\n# cmd-shim-target=' + join(pkg, 'lib', 'bin.js') + '\n');
      chmodSync(shim, 0o755);
      writeFileSync(join(binDir, 'pnpm'), '#!/bin/sh\ncase "$1" in bin) echo "' + join(root, 'pnpmbin') + '" ;; root) echo "' + join(root, 'pnpmroot') + '" ;; list) echo "" ;; esac\n');
      chmodSync(join(binDir, 'pnpm'), 0o755);
      const savedPath = process.env.PATH;
      process.env.PATH = binDir + ':' + (savedPath ?? '');
      try {
        assert.throws(() => classifyDshBin(shim), /找不到 @deepseek-ai\/dsh 的记录|不能认领/u);
      } finally {
        process.env.PATH = savedPath;
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('unitState：只有 inactive/dead 且没有残留 pid 才算 safe，过渡态一律 unsafe', () => {
    const root = tempDir();
    try {
      const binDir = join(root, 'bin');
      mkdirSync(binDir, { recursive: true });
      const stateFile = join(root, 'state.txt');
      writeFileSync(join(binDir, 'systemctl'),
        '#!/bin/sh\n'
        + 'shift\n'
        + 'cmd="${1:-}"\n'
        + '[ "$cmd" = "show" ] || exit 0\n'
        + 'cat "' + stateFile + '"\n');
      chmodSync(join(binDir, 'systemctl'), 0o755);
      const savedPath = process.env.PATH;
      process.env.PATH = binDir + ':' + (savedPath ?? '');
      try {
        writeFileSync(stateFile, 'ActiveState=inactive\nSubState=dead\nMainPID=0\nControlPID=0\n');
        assert.equal(unitState({ unit: 'x.service' }).safe, 'yes');
        writeFileSync(stateFile, 'ActiveState=activating\nSubState=start-pre\nMainPID=0\nControlPID=0\n');
        assert.equal(unitState({ unit: 'x.service' }).safe, 'no');
        writeFileSync(stateFile, 'ActiveState=inactive\nSubState=dead\nMainPID=4242\nControlPID=0\n');
        assert.equal(unitState({ unit: 'x.service' }).safe, 'no', 'pid 还在就不算停稳');
        writeFileSync(stateFile, 'SubState=dead\n');
        assert.throws(() => unitState({ unit: 'x.service' }), /无法确认服务状态/u);
      } finally {
        process.env.PATH = savedPath;
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('presetCleanInGit：路径级 status 干净 + 被跟踪才算没改过', () => {
    const root = tempDir();
    try {
      const binDir = join(root, 'bin');
      mkdirSync(binDir, { recursive: true });
      writeFileSync(join(binDir, 'git'),
        '#!/bin/sh\ncase "$*" in\n  *" status "*) [ -f "' + root + '/dirty" ] && echo " M x" ;;\n'
        + '  *" ls-files "*) [ -f "' + root + '/untracked" ] || echo "packages/assistant-bundle/generated/preset-standard.patch.yml" ;;\n'
        + 'esac\nexit 0\n');
      chmodSync(join(binDir, 'git'), 0o755);
      const savedPath = process.env.PATH;
      process.env.PATH = binDir + ':' + (savedPath ?? '');
      try {
        const clean = presetCleanInGit({ repoRoot: root });
        assert.deepEqual([clean.clean, clean.tracked], ['yes', 'yes']);
        writeFileSync(join(root, 'dirty'), '');
        assert.equal(presetCleanInGit({ repoRoot: root }).clean, 'no');
        const dirty = presetCleanInGit({ repoRoot: root });
        assert.match(dirty.status, /M x/u);
      } finally {
        process.env.PATH = savedPath;
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});


describe('P1-6：本地依赖从已安装 bundle 的解析作用域定位', () => {
  /** @param {string} root @param {string} repoRoot */
  function seedBundle(root, repoRoot) {
    const source = join(repoRoot, 'packages', 'assistant-bundle');
    mkdirSync(join(source, 'generated'), { recursive: true });
    writeFileSync(join(source, 'package.json'), JSON.stringify({
      name: '@junjiangao/assistant-bundle',
      dependencies: { '@junjiangao/channel-core': 'file:../channel-core' }
    }));
    writeFileSync(join(source, 'generated', 'preset.yml'), 'x\n');
    mkdirSync(join(repoRoot, 'packages', 'channel-core'), { recursive: true });
    writeFileSync(join(repoRoot, 'packages', 'channel-core', 'package.json'), JSON.stringify({ name: '@junjiangao/channel-core' }));
    writeFileSync(join(repoRoot, 'packages', 'channel-core', 'index.js'), 'export {};\n');
    const home = join(root, 'home');
    const installed = join(home, 'profiles', 'assistant', 'node_modules', '@junjiangao', 'assistant-bundle');
    mkdirSync(join(installed, 'generated'), { recursive: true });
    writeFileSync(join(installed, 'package.json'), JSON.stringify({
      name: '@junjiangao/assistant-bundle',
      dependencies: { '@junjiangao/channel-core': 'file:../channel-core' }
    }));
    writeFileSync(join(installed, 'generated', 'preset.yml'), 'x\n');
    return { home, installed };
  }

  /** @param {string} scopeDir 依赖所在的 node_modules 目录 */
  function seedDep(scopeDir) {
    const dep = join(scopeDir, '@junjiangao', 'channel-core');
    mkdirSync(dep, { recursive: true });
    writeFileSync(join(dep, 'package.json'), JSON.stringify({ name: '@junjiangao/channel-core' }));
    writeFileSync(join(dep, 'index.js'), 'export {};\n');
    return dep;
  }

  it('依赖装在 bundle 自己的 node_modules（嵌套作用域）时也能找到', () => {
    const root = tempDir();
    try {
      const repoRoot = join(root, 'repo');
      const ctx = seedBundle(root, repoRoot);
      seedDep(join(ctx.installed, 'node_modules'));
      const freshness = bundleFreshness({ home: ctx.home, repoRoot });
      assert.equal(freshness.state, 'fresh');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('pnpm 顶层链接：从 bundle 的真实位置找到同一虚拟包目录里的依赖', () => {
    const root = tempDir();
    try {
      const repoRoot = join(root, 'repo');
      const { home, installed } = seedBundle(root, repoRoot);
      const store = join(home, 'profiles', 'assistant', 'node_modules', '.pnpm');
      const bundleModules = join(store, 'assistant-bundle@file', 'node_modules');
      const realBundle = join(bundleModules, '@junjiangao', 'assistant-bundle');
      mkdirSync(join(bundleModules, '@junjiangao'), { recursive: true });
      renameSync(installed, realBundle);
      symlinkSync(realBundle, installed);
      const dep = seedDep(join(store, 'channel-core@file', 'node_modules'));
      symlinkSync(dep, join(bundleModules, '@junjiangao', 'channel-core'));
      assert.equal(bundleFreshness({ home, repoRoot }).state, 'fresh');
      writeFileSync(join(dep, 'index.js'), 'export const changed = true;\n');
      assert.deepEqual(bundleFreshness({ home, repoRoot }).changed, ['@junjiangao/channel-core/index.js']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('声明的本地依赖根本没装上：判成 missing 并列出 absent（明确陈旧，绝不跳过）', () => {
    const root = tempDir();
    try {
      const repoRoot = join(root, 'repo');
      const ctx = seedBundle(root, repoRoot);
      const freshness = bundleFreshness({ home: ctx.home, repoRoot });
      assert.equal(freshness.state, 'missing');
      assert.deepEqual(freshness.absent, ['@junjiangao/channel-core']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('P1-5：EnvironmentFile 布局与内容', () => {
  it('只接受单份且文件名为 env', () => {
    assert.deepEqual(verifyEnvFileLayout({ envFiles: [] }), { envFile: '' });
    assert.deepEqual(verifyEnvFileLayout({ envFiles: ['/etc/dsh/env'] }), { envFile: '/etc/dsh/env' });
    assert.throws(() => verifyEnvFileLayout({ envFiles: ['/etc/a/env', '/etc/b/env'] }), /份 EnvironmentFile/u);
    assert.throws(() => verifyEnvFileLayout({ envFiles: ['/etc/dsh/assistant-prod.env'] }), /文件名不是 env/u);
  });

  it('env 里覆盖 DSH_HOME / ASSISTANT_HOME / DSH_BIN 且与目标不符即报冲突', () => {
    const root = tempDir();
    try {
      const file = join(root, 'env');
      writeFileSync(file, 'DSH_HOME=/other\nASSISTANT_HOME=/other\nDSH_BIN=/other/dsh\nDEEPSEEK_API_KEY=k\n');
      const result = verifyEnvFileTargets({ file, home: root, dshBin: '/usr/local/bin/dsh' });
      assert.equal(result.conflicts.length, 3);
      assert.match(result.conflicts.join('\n'), /DSH_HOME=\/other/u);
      writeFileSync(file, 'DSH_HOME=' + root + '\nDSH_BIN=/usr/local/bin/dsh\n');
      assert.deepEqual(verifyEnvFileTargets({ file, home: root, dshBin: '/usr/local/bin/dsh' }).conflicts, []);
      // 文件不存在不算冲突（可能还没创建），但要标出来
      assert.equal(verifyEnvFileTargets({ file: join(root, 'nope'), home: root }).missing, true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('P2：范围判定、单元与目标一致性、心跳年龄', () => {
  it('satisfiesRange 支持 ^ / ~ / >= 与 || 组合', () => {
    assert.equal(satisfiesRange('24.22.3', '^24.22.3 || >=26.13.1').ok, true);
    assert.equal(satisfiesRange('25.0.0', '^24.22.3 || >=26.13.1').ok, false);
    assert.equal(satisfiesRange('26.13.1', '^24.22.3 || >=26.13.1').ok, true);
    assert.equal(satisfiesRange('24.22.2', '^24.22.3').ok, false);
    assert.equal(satisfiesRange('24.23.0', '~24.22.3').ok, false);
    // 认不出的写法不作为拒绝理由
    assert.deepEqual(satisfiesRange('26.0.0', 'lts/*'), { ok: true, recognized: false });
  });

  it('findOnPath 只看真实存在的可执行文件', () => {
    const root = tempDir();
    try {
      const a = join(root, 'a');
      const b = join(root, 'b');
      mkdirSync(a, { recursive: true });
      mkdirSync(b, { recursive: true });
      writeFileSync(join(a, 'node'), '#!/bin/sh\n');
      writeFileSync(join(b, 'node'), '#!/bin/sh\n', { mode: 0o755 });
      assert.equal(findOnPath([a, b].join(':'), 'node'), join(b, 'node'));
      assert.equal(findOnPath(a, 'node'), undefined);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('isInside 按路径段比较，不把 /a/bc 当成 /a/b 的子路径', () => {
    assert.equal(isInside('/a/b', '/a/b/c'), true);
    assert.equal(isInside('/a/b', '/a/b'), true);
    assert.equal(isInside('/a/b', '/a/bc'), false);
  });

  it('心跳：只有"足够新"才算 ok', () => {
    const root = tempDir();
    try {
      mkdirSync(join(root, 'run'), { recursive: true });
      const now = Date.now();
      writeFileSync(join(root, 'run', 'heartbeat.json'), JSON.stringify({ ts: now - 300000, pid: 7 }));
      assert.equal(heartbeatStatus({ home: root, expectPid: 7, sinceMs: 0, maxAgeMs: 90000 }).state, 'stale-age');
      writeFileSync(join(root, 'run', 'heartbeat.json'), JSON.stringify({ ts: now, pid: 7 }));
      assert.equal(heartbeatStatus({ home: root, expectPid: 7, sinceMs: 0, maxAgeMs: 90000 }).state, 'ok');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});


describe('P2-1：pnpm 认领要证明"同一个安装"', () => {
  it('shim 指向的包既不在全局根下、也和全局记录不是同一个 realpath：拒绝', () => {
    const root = tempDir();
    try {
      const binDir = join(root, 'bin');
      mkdirSync(binDir, { recursive: true });
      const shimPkg = join(root, 'a', 'node_modules', '@deepseek-ai', 'dsh');
      const recordPkg = join(root, 'b', 'node_modules', '@deepseek-ai', 'dsh');
      for (const dir of [shimPkg, recordPkg]) {
        mkdirSync(join(dir, 'lib'), { recursive: true });
        writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '1.0.0', bin: { dsh: 'lib/bin.js' } }));
        writeFileSync(join(dir, 'lib', 'bin.js'), '#!/bin/sh\nexit 0\n');
        chmodSync(join(dir, 'lib', 'bin.js'), 0o755);
      }
      const shim = join(root, 'pnpmbin', 'dsh');
      mkdirSync(join(root, 'pnpmbin'), { recursive: true });
      writeFileSync(shim, '#! /bin/sh\n# cmd-shim-target=' + join(shimPkg, 'lib', 'bin.js') + '\n');
      chmodSync(shim, 0o755);
      const writePnpm = (recordPath) => {
        writeFileSync(join(binDir, 'pnpm'),
          '#!/bin/sh\ncase "${1:-}" in\n'
          + '  bin) echo "' + join(root, 'pnpmbin') + '" ;;\n'
          + '  root) echo "' + join(root, 'global', 'root') + '" ;;\n'
          + "  list) printf %s '" + JSON.stringify({ dependencies: { '@deepseek-ai/dsh': { version: '1.0.0', path: recordPath } } }) + "' ;;\n"
          + '  --version) echo 10.18.3 ;;\n'
          + 'esac\n');
        chmodSync(join(binDir, 'pnpm'), 0o755);
      };
      const savedPath = process.env.PATH;
      process.env.PATH = binDir + ':' + (savedPath ?? '');
      try {
        writePnpm(recordPkg);
        assert.throws(() => classifyDshBin(shim), /不在 pnpm 全局根之下/u);
        // 全局记录指向同一份安装后又能认领（证明判据不是"永远拒绝"）。
        writePnpm(shimPkg);
        assert.equal(classifyDshBin(shim).kind, 'pnpm');
      } finally {
        process.env.PATH = savedPath;
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('P1-5：unit-match 核对生效单元与本次目标', () => {
  function withFakeSystemctl(root, unit) {
    const binDir = join(root, 'bin');
    mkdirSync(binDir, { recursive: true });
    const dump = join(root, 'props.txt');
    writeFileSync(dump, [
      'FragmentPath=/etc/systemd/user/x.service',
      'ExecStart={ path=' + unit.exec + ' ; argv[]=' + unit.exec + ' --profile assistant ; }',
      'Environment=DSH_HOME=' + unit.home + ' ASSISTANT_HOME=' + unit.home + ' PATH=' + (unit.path ?? ''),
      'EnvironmentFiles='
    ].join('\n') + '\n');
    writeFileSync(join(binDir, 'systemctl'),
      '#!/bin/sh\n'
      + 'shift\n'
      + 'cmd="${1:-}"\n'
      + '[ "$cmd" = "show" ] || exit 0\n'
      + 'cat "' + dump + '"\n');
    chmodSync(join(binDir, 'systemctl'), 0o755);
    return binDir;
  }

  it('ExecStart / 数据根 / node 路径三者都对才通过', () => {
    const root = tempDir();
    try {
      const home = join(root, 'home');
      const nodeDir = join(root, 'nodebin');
      mkdirSync(home, { recursive: true });
      mkdirSync(nodeDir, { recursive: true });
      writeFileSync(join(nodeDir, 'node'), '#!/bin/sh\n', { mode: 0o755 });
      const binDir = withFakeSystemctl(root, { exec: join(root, 'dsh'), home, path: nodeDir });
      const savedPath = process.env.PATH;
      process.env.PATH = binDir + ':' + (savedPath ?? '');
      try {
        const matched = unitMatchesTarget({ unit: 'x.service', dshBin: join(root, 'dsh'), home, nodeBin: join(nodeDir, 'node') });
        assert.equal(matched.dshBin, join(root, 'dsh'));
        assert.throws(() => unitMatchesTarget({ unit: 'x.service', dshBin: join(root, 'other'), home }), /ExecStart 实际指向/u);
        assert.throws(() => unitMatchesTarget({ unit: 'x.service', dshBin: join(root, 'dsh'), home: join(root, 'other') }), /DSH_HOME 实际是/u);
        assert.throws(() => unitMatchesTarget({ unit: 'x.service', dshBin: join(root, 'dsh'), home, nodeBin: join(root, 'nope') }),
          /PATH 里找不到 node|不是同一份/u);
      } finally {
        process.env.PATH = savedPath;
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});


  it('pnpm 与 npm 都探测主版本：都按大版本 >= 12 判定，不锁补丁号', () => {
    const root = tempDir();
    const binDir = join(root, 'bin');
    try {
      mkdirSync(binDir, { recursive: true });
      writeFileSync(join(binDir, 'pnpm'), '#!/bin/sh\necho 10.18.3\n');
      writeFileSync(join(binDir, 'npm'), '#!/bin/sh\necho 12.2.3\n');
      chmodSync(join(binDir, 'pnpm'), 0o755);
      chmodSync(join(binDir, 'npm'), 0o755);
      const repoRoot = join(root, 'repo');
      mkdirSync(repoRoot, { recursive: true });
      writeFileSync(join(repoRoot, 'package.json'), JSON.stringify({ engines: { pnpm: '>=12', npm: '>=12' } }));
      const originalPath = process.env.PATH;
      process.env.PATH = binDir + ':' + (originalPath ?? '');
      try {
        const info = toolchainInfo({ home: join(root, 'home'), repoRoot });
        assert.equal(info.pnpmversion, '10.18.3');
        assert.equal(info.pnpmmajor, '10');
        assert.equal(info.npmversion, '12.2.3');
        assert.equal(info.npmmajor, '12');
        // dry-run 一律不执行：主版本留空，由调用方显示"未执行"。
        const dry = toolchainInfo({ home: join(root, 'home'), repoRoot, dryRun: true });
        assert.equal(dry.pnpmmajor, '');
        assert.equal(dry.npmmajor, '');
      } finally {
        process.env.PATH = originalPath;
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('代理与 registry 只展示 协议//主机端口：path/query/hash/凭据一律不出现', () => {
    const root = tempDir();
    const keys = ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'NO_PROXY', 'no_proxy', 'npm_config_registry'];
    const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    try {
      const repoRoot = join(root, 'repo');
      mkdirSync(repoRoot, { recursive: true });
      writeFileSync(join(repoRoot, 'package.json'), '{}\n');
      // 先清掉继承来的大小写变体，否则会误触「大小写同名不同值」提示。
      for (const key of ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'NO_PROXY', 'no_proxy', 'npm_config_registry']) delete process.env[key];
      process.env.HTTP_PROXY = 'http://user:secret@proxy.corp:8080/path?token=xyz#frag';
      process.env.http_proxy = 'http://other@proxy.corp:9090';
      process.env.HTTPS_PROXY = 'http://proxy2.corp:8443';
      process.env.NO_PROXY = 'localhost,127.0.0.1,.example.com';
      process.env.npm_config_registry = 'https://token:abc@registry.example.com/some/path?x=1';
      const info = toolchainInfo({ home: join(root, 'home'), repoRoot, dryRun: true });
      assert.equal(info.httpproxy, 'http://proxy.corp:8080（已脱敏）（存在大小写同名变量且值不同）');
      assert.equal(info.httpsproxy, 'http://proxy2.corp:8443');
      assert.equal(info.noproxy, 'localhost,127.0.0.1,.example.com');
      assert.equal(info.registry, 'https://registry.example.com（已脱敏）');
      const dump = JSON.stringify(info);
      for (const leak of ['user:secret', 'token:abc', 'token=xyz', 'frag', 'some/path', 'x=1', 'other@', '9090']) {
        assert.ok(!dump.includes(leak), '不能泄露 ' + leak + '：' + dump);
      }
    } finally {
      for (const key of keys) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('无法解析的 URL 与不像主机列表的 NO_PROXY 只给隐藏占位，绝不回退原文', () => {
    const root = tempDir();
    const keys = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'NO_PROXY', 'no_proxy', 'npm_config_registry'];
    const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    try {
      const repoRoot = join(root, 'repo');
      mkdirSync(repoRoot, { recursive: true });
      writeFileSync(join(repoRoot, 'package.json'), '{}\n');
      for (const key of keys) delete process.env[key];
      process.env.HTTPS_PROXY = 'proxy.corp:8443';
      process.env.NO_PROXY = 'localhost,user:pass@internal';
      process.env.npm_config_registry = '这不是一个 URL';
      const info = toolchainInfo({ home: join(root, 'home'), repoRoot, dryRun: true });
      assert.equal(info.httpsproxy, '已设置（已隐藏）');
      assert.equal(info.noproxy, '已设置（已隐藏）');
      assert.equal(info.registry, '已设置（已隐藏）');
      const dump = JSON.stringify(info);
      for (const leak of ['proxy.corp:8443', 'user:pass', 'internal']) {
        assert.ok(!dump.includes(leak), '不能泄露 ' + leak + '：' + dump);
      }
    } finally {
      for (const key of keys) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('maskSecretUrl / maskNoProxy：白名单输出与隐藏占位', () => {
    assert.equal(maskSecretUrl(''), '');
    assert.equal(maskSecretUrl('http://proxy:8080'), 'http://proxy:8080');
    assert.equal(maskSecretUrl('socks5://proxy:1080'), 'socks5://proxy:1080');
    assert.equal(maskSecretUrl('http://u:p@proxy:8080'), 'http://proxy:8080（已脱敏）');
    assert.equal(maskSecretUrl('http://proxy:8080/base?token=x'), 'http://proxy:8080（已脱敏）');
    assert.equal(maskSecretUrl('http://proxy:8080/#frag'), 'http://proxy:8080（已脱敏）');
    // 缺 scheme / 非法格式：不回退原文
    assert.equal(maskSecretUrl('proxy:8080'), '已设置（已隐藏）');
    assert.equal(maskSecretUrl('不是 URL'), '已设置（已隐藏）');
    assert.equal(maskNoProxy(''), '');
    assert.equal(maskNoProxy('localhost,10.0.0.0/8,::1,.corp.example'), 'localhost,10.0.0.0/8,::1,.corp.example');
    assert.equal(maskNoProxy('localhost,user:pass@internal'), '已设置（已隐藏）');
    assert.equal(maskNoProxy('http://proxy:8080'), '已设置（已隐藏）');
    assert.equal(majorOf('12.25.1'), '12');
    assert.equal(majorOf('v10.2.0'), '10');
    assert.equal(majorOf(''), '');
  });

describe('快照比对：明确陈旧 vs 读取错误', () => {
  /** @param {string} root */
  function seed(root) {
    const repoRoot = join(root, 'repo');
    const source = join(repoRoot, 'packages', 'assistant-bundle');
    mkdirSync(source, { recursive: true });
    writeFileSync(join(source, 'package.json'), JSON.stringify({
      name: '@junjiangao/assistant-bundle',
      dependencies: { '@junjiangao/channel-core': 'file:../channel-core' }
    }));
    writeFileSync(join(source, 'index.js'), 'export {};\n');
    mkdirSync(join(repoRoot, 'packages', 'channel-core'), { recursive: true });
    writeFileSync(join(repoRoot, 'packages', 'channel-core', 'package.json'), JSON.stringify({ name: '@junjiangao/channel-core' }));
    writeFileSync(join(repoRoot, 'packages', 'channel-core', 'index.js'), 'export {};\n');
    return { repoRoot, source };
  }

  it('profile 里没有 bundle 时给 missing（明确没装），不是读取错误', () => {
    const root = tempDir();
    try {
      const { repoRoot } = seed(root);
      const freshness = bundleFreshness({ home: join(root, 'home'), repoRoot });
      assert.equal(freshness.state, 'missing');
      assert.deepEqual(freshness.absent, []);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('声明了本地子包却没装出来：state=missing 且列在 absent 里', () => {
    const root = tempDir();
    try {
      const { repoRoot, source } = seed(root);
      const installed = join(root, 'home', 'profiles', 'assistant', 'node_modules', '@junjiangao', 'assistant-bundle');
      mkdirSync(installed, { recursive: true });
      writeFileSync(join(installed, 'package.json'), JSON.stringify({
        name: '@junjiangao/assistant-bundle',
        dependencies: { '@junjiangao/channel-core': 'file:../channel-core' }
      }));
      writeFileSync(join(installed, 'index.js'), readFileSync(join(source, 'index.js')));
      const freshness = bundleFreshness({ home: join(root, 'home'), repoRoot });
      assert.equal(freshness.state, 'missing');
      assert.deepEqual(freshness.absent, ['@junjiangao/channel-core']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('仓库里的清单是坏 JSON：直接报错，不判成陈旧', () => {
    const root = tempDir();
    try {
      const { repoRoot, source } = seed(root);
      writeFileSync(join(source, 'package.json'), '{"name":');
      assert.throws(
        () => bundleFreshness({ home: join(root, 'home'), repoRoot }),
        /不是合法 JSON/u
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('仓库里根本没有 assistant-bundle：报错而不是当成 fresh', () => {
    const root = tempDir();
    try {
      const repoRoot = join(root, 'repo');
      mkdirSync(repoRoot, { recursive: true });
      assert.throws(
        () => bundleFreshness({ home: join(root, 'home'), repoRoot }),
        /仓库里找不到/u
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('快照目录读不动（权限）：报错而不是判成缺文件', () => {
    const root = tempDir();
    const bundleDir = join(root, 'home', 'profiles', 'assistant', 'node_modules', '@junjiangao', 'assistant-bundle');
    const blocked = join(bundleDir, 'generated');
    try {
      const { repoRoot } = seed(root);
      mkdirSync(blocked, { recursive: true });
      writeFileSync(join(bundleDir, 'package.json'), JSON.stringify({ name: '@junjiangao/assistant-bundle', dependencies: {} }));
      writeFileSync(join(blocked, 'preset.yml'), 'x\n');
      chmodSync(blocked, 0o000);
      assert.throws(
        () => bundleFreshness({ home: join(root, 'home'), repoRoot }),
        /无法列出|无法读取/u
      );
    } finally {
      chmodSync(blocked, 0o755);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('安装端 bundle 整个缺失时也要先验仓库清单：子包目录没了就报错', () => {
    const root = tempDir();
    try {
      const { repoRoot } = seed(root);
      rmSync(join(repoRoot, 'packages', 'channel-core'), { recursive: true, force: true });
      assert.throws(
        () => bundleFreshness({ home: join(root, 'home'), repoRoot }),
        /源目录不存在：checkout 不完整/u,
        '半个 checkout 不能判成 missing 去触发冷重建'
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('安装端 bundle 缺失 + 仓库子包 package.json 损坏：报错而不是 missing', () => {
    const root = tempDir();
    try {
      const { repoRoot } = seed(root);
      writeFileSync(join(repoRoot, 'packages', 'channel-core', 'package.json'), '{"name":');
      assert.throws(
        () => bundleFreshness({ home: join(root, 'home'), repoRoot }),
        /不是合法 JSON/u
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('本地子包没装出来（absent）同样先验仓库清单：坏了就报错', () => {
    const root = tempDir();
    try {
      const { repoRoot } = seed(root);
      // 安装端 bundle 在、但 channel-core 没装出来：正常会记 absent -> missing。
      const installed = join(root, 'home', 'profiles', 'assistant', 'node_modules', '@junjiangao', 'assistant-bundle');
      mkdirSync(installed, { recursive: true });
      writeFileSync(join(installed, 'package.json'), JSON.stringify({
        name: '@junjiangao/assistant-bundle',
        dependencies: { '@junjiangao/channel-core': 'file:../channel-core' }
      }));
      writeFileSync(join(installed, 'index.js'), 'export {};\n');
      rmSync(join(repoRoot, 'packages', 'channel-core', 'package.json'));
      assert.throws(
        () => bundleFreshness({ home: join(root, 'home'), repoRoot }),
        /没有可用的 package\.json/u
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('compareTrees 的源清单缺失：报错，不退回"比全部文件"', () => {
    const root = tempDir();
    try {
      const source = join(root, 'source');
      const target = join(root, 'target');
      mkdirSync(source, { recursive: true });
      mkdirSync(target, { recursive: true });
      writeFileSync(join(source, 'index.js'), 'export {};\n');
      writeFileSync(join(target, 'index.js'), 'export {};\n');
      assert.throws(() => compareTrees(source, target), /没有可用的 package\.json/u);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('预检工具链信息：pnpm 路径与实跑版本', () => {
  it('dry-run 只报 package.json 声明，绝不执行 pnpm', () => {
    const root = tempDir();
    const binDir = join(root, 'bin');
    try {
      mkdirSync(binDir, { recursive: true });
      const marker = join(root, 'pnpm-called');
      writeFileSync(join(binDir, 'pnpm'), '#!/bin/sh\ntouch ' + marker + '\n');
      chmodSync(join(binDir, 'pnpm'), 0o755);
      const repoRoot = join(root, 'repo');
      mkdirSync(repoRoot, { recursive: true });
      writeFileSync(join(repoRoot, 'package.json'), JSON.stringify({ packageManager: 'pnpm@10.18.3' }));
      const originalPath = process.env.PATH;
      process.env.PATH = binDir + ':' + (originalPath ?? '');
      try {
        const info = toolchainInfo({ home: join(root, 'home'), repoRoot, dryRun: true });
        assert.equal(info.repopm, 'pnpm@10.18.3');
        assert.equal(info.pnpmversion, '');
        assert.equal(info.profilepnpm, '');
        assert.ok(!existsSync(marker), 'dry-run 不许执行 pnpm');
      } finally {
        process.env.PATH = originalPath;
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('真实执行时同时报 PATH 版本与 profile 目录里的版本（带禁止自动切换的开关）', () => {
    const root = tempDir();
    const binDir = join(root, 'bin');
    try {
      mkdirSync(binDir, { recursive: true });
      const marker = join(root, 'pnpm-args');
      // 假 pnpm 记下参数与开关，并按 cwd 给出不同版本，证明"profile 实跑"确实换了目录。
      writeFileSync(join(binDir, 'pnpm'),
        '#!/bin/sh\n'
        + 'printf "%s|%s\n" "$*" "${npm_config_manage_package_manager_versions:-}" >> ' + marker + '\n'
        + 'case "$PWD" in\n'
        + '  *profiles/assistant) echo 12.25.1 ;;\n'
        + '  *) echo 10.18.3 ;;\n'
        + 'esac\n');
      chmodSync(join(binDir, 'pnpm'), 0o755);
      const repoRoot = join(root, 'repo');
      mkdirSync(repoRoot, { recursive: true });
      writeFileSync(join(repoRoot, 'package.json'), JSON.stringify({ packageManager: 'pnpm@10.18.3' }));
      const home = join(root, 'home');
      mkdirSync(join(home, 'profiles', 'assistant'), { recursive: true });
      writeFileSync(join(home, 'profiles', 'assistant', 'package.json'), JSON.stringify({ packageManager: 'pnpm@12.25.1' }));
      const originalPath = process.env.PATH;
      process.env.PATH = binDir + ':' + (originalPath ?? '');
      try {
        const info = toolchainInfo({ home, repoRoot });
        assert.equal(info.pnpmversion, '10.18.3');
        assert.equal(info.profilepnpm, '12.25.1');
        assert.equal(info.profilepm, 'pnpm@12.25.1');
        const calls = readFileSync(marker, 'utf8').trim().split('\n');
        assert.equal(calls.length, 2, 'PATH 一次 + profile 目录一次');
        for (const call of calls) assert.match(call, /--version\|false$/u, '必须带 manage-package-manager-versions=false');
      } finally {
        process.env.PATH = originalPath;
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('pnpm 双角色绑定：源码构建与助理侧互不替代', () => {
  /** @param {string} dir @param {Record<string, unknown>} manifest @param {string} tag */
  function gitTag(dir, manifest, tag) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest));
    const git = /** @param {string[]} args */ (args) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
    git(['init', '-q', '--initial-branch=master']);
    git(['add', '.']);
    git(['-c', 'user.name=T', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'init']);
    git(['tag', tag]);
  }

  /**
   * 假 pnpm：把 argv[0]/参数/manage 记进 marker，再打自己的版本。
   * @param {string} file @param {string} version @param {string} marker
   */
  function fakePnpm(file, version, marker) {
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file,
      '#!/bin/sh\n'
      + 'printf "%s|%s|%s\\n" "$0" "$*" "${npm_config_manage_package_manager_versions:-}" >> ' + marker + '\n'
      + 'printf "%s\\n" "' + version + '"\n');
    chmodSync(file, 0o755);
  }

  it('PATH 上 12.25.1 + 显式源码 11.28.5：两个角色各自通过，manage 环境分开', () => {
    const root = tempDir();
    const binDir = join(root, 'bin');
    const marker = join(root, 'calls');
    try {
      fakePnpm(join(binDir, 'pnpm'), '12.25.1', marker);
      const sourcePnpm = join(root, 'pnpm-11');
      fakePnpm(sourcePnpm, '11.28.5', marker);
      const sourceDir = join(root, 'source');
      gitTag(sourceDir, { engines: { node: '>=22.18.0' }, packageManager: 'pnpm@11.28.5' }, 'dsh-v9.9.9');
      const originalPath = process.env.PATH;
      process.env.PATH = binDir + ':' + (originalPath ?? '');
      try {
        const bound = pnpmBinding({ sourceDir, tag: 'dsh-v9.9.9', sourceBin: sourcePnpm });
        assert.equal(bound.assistantbin, join(binDir, 'pnpm'));
        assert.equal(bound.assistantbindir, binDir);
        assert.equal(bound.assistantversion, '12.25.1');
        assert.equal(bound.assistantmajor, '12');
        assert.equal(bound.sourcebin, sourcePnpm);
        assert.equal(bound.sourceversion, '11.28.5');
        assert.equal(bound.sourceexpected, '11.28.5');
        assert.equal(bound.sourcestate, 'ok');
        const calls = readFileSync(marker, 'utf8').trim().split('\n');
        assert.equal(calls.length, 2, '助理侧一次 + 源码侧一次');
        assert.match(calls[0], /\|--version\|false$/u, '助理侧必须 manage=false');
        assert.match(calls[1], /\|--version\|true$/u, '源码侧必须 manage=true');
      } finally {
        process.env.PATH = originalPath;
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('源码角色与目标 tag 的 packageManager 不一致：直接失败并给出两边版本', () => {
    const root = tempDir();
    const binDir = join(root, 'bin');
    try {
      fakePnpm(join(binDir, 'pnpm'), '12.25.1', join(root, 'calls'));
      const sourceDir = join(root, 'source');
      gitTag(sourceDir, { packageManager: 'pnpm@11.28.5' }, 'dsh-v9.9.9');
      const originalPath = process.env.PATH;
      process.env.PATH = binDir + ':' + (originalPath ?? '');
      try {
        assert.throws(
          () => pnpmBinding({ sourceDir, tag: 'dsh-v9.9.9' }),
          (error) => {
            assert.ok(error instanceof UpgradeError);
            assert.match(error.message, /pnpm 版本与目标 tag 声明的不一致/u);
            assert.match(error.message, /12\.25\.1/u);
            assert.match(error.message, /11\.28\.5/u);
            assert.match(error.message, /DSH_SOURCE_PNPM_BIN/u);
            return true;
          }
        );
      } finally {
        process.env.PATH = originalPath;
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('助理侧 pnpm 主版本 < 12：直接失败（Profile 快照会刷不新）', () => {
    const root = tempDir();
    const binDir = join(root, 'bin');
    try {
      fakePnpm(join(binDir, 'pnpm'), '11.28.5', join(root, 'calls'));
      const originalPath = process.env.PATH;
      process.env.PATH = binDir + ':' + (originalPath ?? '');
      try {
        assert.throws(() => pnpmBinding({}), /助理侧 pnpm 主版本不满足 >= 12/u);
      } finally {
        process.env.PATH = originalPath;
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('dry-run 不执行 pnpm：两个角色都只回状态', () => {
    const root = tempDir();
    const binDir = join(root, 'bin');
    const marker = join(root, 'calls');
    try {
      fakePnpm(join(binDir, 'pnpm'), '12.25.1', marker);
      const sourceDir = join(root, 'source');
      gitTag(sourceDir, { packageManager: 'pnpm@11.28.5' }, 'dsh-v9.9.9');
      const originalPath = process.env.PATH;
      process.env.PATH = binDir + ':' + (originalPath ?? '');
      try {
        const bound = pnpmBinding({ sourceDir, tag: 'dsh-v9.9.9', dryRun: true });
        assert.equal(bound.assistantstate, 'dry-run');
        assert.equal(bound.assistantversion, '');
        assert.equal(bound.sourcestate, 'dry-run');
        assert.equal(bound.sourceexpected, '11.28.5');
        assert.ok(!existsSync(marker), 'dry-run 不许执行任何 pnpm');
      } finally {
        process.env.PATH = originalPath;
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
