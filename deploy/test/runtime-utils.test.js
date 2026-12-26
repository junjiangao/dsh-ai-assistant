import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { versionReport } from '../doctor-version.mjs';
import {
  UpgradeError,
  bundleFreshness,
  compareTrees,
  heartbeatStatus,
  isInside,
  pnpmBinding,
  profileBundleProtocol,
  readBaseline,
  satisfiesRange,
  shimTarget,
  verifyInstallTree
} from '../runtime-utils.mjs';

/** @param {string} [prefix] */
function tempDir(prefix = 'runtime-utils-') {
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
    const other = tempDir('runtime-utils-other-');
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

describe('baseline / profile / 快照 / 心跳 / shim / 范围判定', () => {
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
      assert.match(versionReport(home, root), /维护记录：未知.*缺少安装包/u);
      mkdirSync(installed, { recursive: true });
      writeFileSync(join(installed, 'package.json'), '{"name":"@junjiangao/assistant-bundle"}\n');
      const stale = bundleFreshness({ home, repoRoot: root });
      assert.equal(stale.state, 'stale');
      mkdirSync(join(home, 'run'), { recursive: true });
      writeFileSync(join(home, 'run', 'upgrade-result.json'), JSON.stringify({ effectiveAppCommit: 'a'.repeat(40) }));
      assert.match(versionReport(home, root), /aaaaaaaaaaaa.*与当前源码不同/u);
      assert.deepEqual(stale.missing, ['@junjiangao/assistant-bundle/generated/preset.yml']);
      mkdirSync(join(installed, 'generated'), { recursive: true });
      writeFileSync(join(installed, 'generated', 'preset.yml'), 'x\n');
      assert.equal(bundleFreshness({ home, repoRoot: root }).state, 'fresh');
      mkdirSync(join(home, 'run', 'upgrade-transaction'));
      assert.match(versionReport(home, root), /事务未结束.*与当前源码一致/u);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('心跳必须来自本次启动的新 pid、时间戳不早于启动时刻且足够新', () => {
    const root = tempDir();
    try {
      const run = join(root, 'run');
      mkdirSync(run, { recursive: true });
      assert.equal(heartbeatStatus({ home: root, expectPid: 7, sinceMs: 0 }).state, 'missing');
      writeFileSync(join(run, 'heartbeat.json'), JSON.stringify({ ts: 1000, pid: 7 }));
      assert.equal(heartbeatStatus({ home: root, expectPid: 7, sinceMs: 1000 }).state, 'ok');
      assert.equal(heartbeatStatus({ home: root, expectPid: 7, sinceMs: 2000 }).state, 'stale-ts');
      assert.equal(heartbeatStatus({ home: root, expectPid: 8, sinceMs: 0 }).state, 'stale-pid');

      const now = Date.now();
      writeFileSync(join(run, 'heartbeat.json'), JSON.stringify({ ts: now - 300000, pid: 7 }));
      assert.equal(heartbeatStatus({ home: root, expectPid: 7, sinceMs: 0, maxAgeMs: 90000 }).state, 'stale-age');
      writeFileSync(join(run, 'heartbeat.json'), JSON.stringify({ ts: now, pid: 7 }));
      assert.equal(heartbeatStatus({ home: root, expectPid: 7, sinceMs: 0, maxAgeMs: 90000 }).state, 'ok');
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

  it('satisfiesRange 支持 ^ / ~ / >= 与 || 组合', () => {
    assert.equal(satisfiesRange('24.22.3', '^24.22.3 || >=26.13.1').ok, true);
    assert.equal(satisfiesRange('25.0.0', '^24.22.3 || >=26.13.1').ok, false);
    assert.equal(satisfiesRange('26.13.1', '^24.22.3 || >=26.13.1').ok, true);
    assert.equal(satisfiesRange('24.22.2', '^24.22.3').ok, false);
    assert.equal(satisfiesRange('24.23.0', '~24.22.3').ok, false);
    assert.deepEqual(satisfiesRange('26.0.0', 'lts/*'), { ok: true, recognized: false });
  });

  it('isInside 按路径段比较，不把 /a/bc 当成 /a/b 的子路径', () => {
    assert.equal(isInside('/a/b', '/a/b/c'), true);
    assert.equal(isInside('/a/b', '/a/b'), true);
    assert.equal(isInside('/a/b', '/a/bc'), false);
  });
});

describe('compareTrees / bundleFreshness：快照比对与作用域解析', () => {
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
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  /** @param {string} root @param {string} repoRoot */
  function seedBundle(root, repoRoot) {
    const source = join(repoRoot, 'packages', 'assistant-bundle');
    mkdirSync(join(source, 'generated'), { recursive: true });
    writeFileSync(join(source, 'package.json'), JSON.stringify({
      name: '@junjiangao/assistant-bundle',
      dependencies: { '@junjiangao/local-dep': 'file:../local-dep' }
    }));
    writeFileSync(join(source, 'generated', 'preset.yml'), 'x\n');
    mkdirSync(join(repoRoot, 'packages', 'local-dep'), { recursive: true });
    writeFileSync(join(repoRoot, 'packages', 'local-dep', 'package.json'), JSON.stringify({ name: '@junjiangao/local-dep' }));
    writeFileSync(join(repoRoot, 'packages', 'local-dep', 'index.js'), 'export {};\n');
    const home = join(root, 'home');
    const installed = join(home, 'profiles', 'assistant', 'node_modules', '@junjiangao', 'assistant-bundle');
    mkdirSync(join(installed, 'generated'), { recursive: true });
    writeFileSync(join(installed, 'package.json'), JSON.stringify({
      name: '@junjiangao/assistant-bundle',
      dependencies: { '@junjiangao/local-dep': 'file:../local-dep' }
    }));
    writeFileSync(join(installed, 'generated', 'preset.yml'), 'x\n');
    return { home, installed };
  }

  /** @param {string} scopeDir */
  function seedDep(scopeDir) {
    const dep = join(scopeDir, '@junjiangao', 'local-dep');
    mkdirSync(dep, { recursive: true });
    writeFileSync(join(dep, 'package.json'), JSON.stringify({ name: '@junjiangao/local-dep' }));
    writeFileSync(join(dep, 'index.js'), 'export {};\n');
    return dep;
  }

  it('依赖装在 bundle 自己的 node_modules（嵌套作用域）或 pnpm 虚拟包目录时都能找到', () => {
    const root = tempDir();
    try {
      const repoRoot = join(root, 'repo');
      const ctx = seedBundle(root, repoRoot);
      seedDep(join(ctx.installed, 'node_modules'));
      assert.equal(bundleFreshness({ home: ctx.home, repoRoot }).state, 'fresh');

      const root2 = tempDir();
      try {
        const repoRoot2 = join(root2, 'repo');
        const { home, installed } = seedBundle(root2, repoRoot2);
        const store = join(home, 'profiles', 'assistant', 'node_modules', '.pnpm');
        const bundleModules = join(store, 'assistant-bundle@file', 'node_modules');
        const realBundle = join(bundleModules, '@junjiangao', 'assistant-bundle');
        mkdirSync(join(bundleModules, '@junjiangao'), { recursive: true });
        renameSync(installed, realBundle);
        symlinkSync(realBundle, installed);
        const dep = seedDep(join(store, 'local-dep@file', 'node_modules'));
        symlinkSync(dep, join(bundleModules, '@junjiangao', 'local-dep'));
        assert.equal(bundleFreshness({ home, repoRoot: repoRoot2 }).state, 'fresh');
        writeFileSync(join(dep, 'index.js'), 'export const changed = true;\n');
        assert.deepEqual(bundleFreshness({ home, repoRoot: repoRoot2 }).changed, ['@junjiangao/local-dep/index.js']);
      } finally {
        rmSync(root2, { recursive: true, force: true });
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('声明的本地依赖缺失判成 missing，读取/清单错误直接报错', () => {
    const root = tempDir();
    const blockedRoot = tempDir();
    const blocked = join(blockedRoot, 'home', 'profiles', 'assistant', 'node_modules', '@junjiangao', 'assistant-bundle', 'generated');
    try {
      const repoRoot = join(root, 'repo');
      const ctx = seedBundle(root, repoRoot);
      const freshness = bundleFreshness({ home: ctx.home, repoRoot });
      assert.equal(freshness.state, 'missing');
      assert.deepEqual(freshness.absent, ['@junjiangao/local-dep']);

      // 仓库清单损坏直接报错
      writeFileSync(join(repoRoot, 'packages', 'assistant-bundle', 'package.json'), '{"name":');
      assert.throws(() => bundleFreshness({ home: ctx.home, repoRoot }), /不是合法 JSON/u);

      // compareTrees 源清单缺失直接报错
      const src = join(root, 'src-no-pkg');
      const dst = join(root, 'dst-no-pkg');
      mkdirSync(src, { recursive: true });
      mkdirSync(dst, { recursive: true });
      writeFileSync(join(src, 'index.js'), 'export {};\n');
      writeFileSync(join(dst, 'index.js'), 'export {};\n');
      assert.throws(() => compareTrees(src, dst), /没有可用的 package\.json/u);

      // 快照目录无权限直接报错
      const repo2 = join(blockedRoot, 'repo');
      const ctx2 = seedBundle(blockedRoot, repo2);
      chmodSync(blocked, 0o000);
      assert.throws(() => bundleFreshness({ home: ctx2.home, repoRoot: repo2 }), /无法列出|无法读取/u);
    } finally {
      if (existsSync(blocked)) chmodSync(blocked, 0o755);
      rmSync(root, { recursive: true, force: true });
      rmSync(blockedRoot, { recursive: true, force: true });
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

  /** @param {string} file @param {string} version @param {string} marker */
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
        assert.equal(bound.assistantversion, '12.25.1');
        assert.equal(bound.sourcebin, sourcePnpm);
        assert.equal(bound.sourceversion, '11.28.5');
        assert.equal(bound.sourcestate, 'ok');
        const calls = readFileSync(marker, 'utf8').trim().split('\n');
        assert.equal(calls.length, 2);
        assert.match(calls[0], /\|--version\|false$/u);
        assert.match(calls[1], /\|--version\|true$/u);
      } finally {
        process.env.PATH = originalPath;
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('助理侧 pnpm 主版本 < 12 直接失败；dry-run 不执行 pnpm', () => {
    const root = tempDir();
    const binDir = join(root, 'bin');
    const marker = join(root, 'calls');
    try {
      fakePnpm(join(binDir, 'pnpm'), '11.28.5', marker);
      const originalPath = process.env.PATH;
      process.env.PATH = binDir + ':' + (originalPath ?? '');
      try {
        assert.throws(() => pnpmBinding({}), /助理侧 pnpm 主版本不满足 >= 12/u);
        const bound = pnpmBinding({ dryRun: true });
        assert.equal(bound.assistantstate, 'dry-run');
      } finally {
        process.env.PATH = originalPath;
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
