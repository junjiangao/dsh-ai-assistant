import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { bundleFreshness } from '../runtime-utils.mjs';

/**
 * 真实的 pnpm 12.25.1 快照刷新对比（同路径增 / 改 / 删）。
 *
 * 这不是"模拟 pnpm"，而是真的装一遍再改源码：只有这样才能证明
 *   - 冷重建（把 node_modules 整份移走后再装）确实会把 file: 快照刷新到最新；
 *   - bundleFreshness 的 missing / changed / extra 三类结论能真的抓到脏数据。
 *
 * 布局与线上一致：profile 里带 pnpm-workspace.yaml（DSH 的 profile 用 hoisted 链接器），
 * 这样依赖落点与生产相同，而不是 pnpm 默认的隔离 store。
 *
 * 环境没有 pnpm 12.25.1（离线、首次需要下载）时整体跳过：这条用例是现场实测的回归，
 * 不能因为拿不到包就让整仓测试变红。
 */

const PINNED = '12.25.1';

/** @param {string} cwd @param {string[]} args @param {number} [timeout] */
function run(cwd, args, timeout = 180000) {
  return execFileSync(args[0], args.slice(1), {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout,
    // 预检/安装都不许为了"报个版本"去下载另一个 pnpm。
    env: { ...process.env, npm_config_manage_package_manager_versions: 'false' }
  });
}

/** @param {string} root */
function seed(root) {
  const repo = join(root, 'repo');
  const bundle = join(repo, 'packages', 'assistant-bundle');
  const core = join(repo, 'packages', 'channel-core');
  mkdirSync(join(bundle, 'src'), { recursive: true });
  mkdirSync(join(core, 'src'), { recursive: true });
  writeFileSync(join(bundle, 'package.json'), JSON.stringify({
    name: '@junjiangao/assistant-bundle',
    version: '0.1.0',
    main: 'index.js',
    dependencies: { '@junjiangao/channel-core': 'file:../channel-core' }
  }, null, 2) + '\n');
  writeFileSync(join(bundle, 'index.js'), 'export const bundle = 1;\n');
  writeFileSync(join(bundle, 'src', 'old.js'), 'export const old = 1;\n');
  writeFileSync(join(core, 'package.json'), JSON.stringify({ name: '@junjiangao/channel-core', version: '0.1.0', main: 'index.js' }) + '\n');
  writeFileSync(join(core, 'index.js'), 'export const core = 1;\n');
  writeFileSync(join(core, 'src', 'obsolete.js'), 'export const obsolete = 1;\n');
  const profile = join(root, 'home', 'profiles', 'assistant');
  mkdirSync(profile, { recursive: true });
  writeFileSync(join(profile, 'package.json'), JSON.stringify({
    name: 'assistant',
    private: true,
    packageManager: 'pnpm@' + PINNED,
    dependencies: { '@junjiangao/assistant-bundle': 'file:' + bundle }
  }, null, 2) + '\n');
  // DSH 的 profile 用 hoisted 链接器：依赖平铺在 profile 的 node_modules 下。
  writeFileSync(join(profile, 'pnpm-workspace.yaml'), 'nodeLinker: hoisted\n');
  return { repo, profile, core, bundle };
}

/**
 * 同路径下的三类变更：新增文件、改内容、删文件（都用新 inode，和 git checkout 一致）。
 * @param {{ core: string, bundle: string }} fixture
 * @param {number} round
 * @param {string} removeFile 删掉的已有文件（相对 core/src）
 * @returns {string} 新增文件（相对 core）
 */
function mutate({ core, bundle }, round, removeFile = 'obsolete.js') {
  const added = 'src/schedule-routes-' + round + '.js';
  writeFileSync(join(core, added), 'export const scheduleRoutes = ' + round + ';\n');
  const tmpCore = join(core, 'index.js.tmp');
  writeFileSync(tmpCore, 'export const core = ' + round + ';\n');
  renameSync(tmpCore, join(core, 'index.js'));
  rmSync(join(core, 'src', removeFile), { force: true });
  const tmpBundle = join(bundle, 'index.js.tmp');
  writeFileSync(tmpBundle, 'export const bundle = ' + round + ';\n');
  renameSync(tmpBundle, join(bundle, 'index.js'));
  return added;
}

describe('真实 pnpm 12.25.1：file: 快照在同路径升级下的刷新行为', () => {
  it('普通 install 能刷新，冷重建一定刷新；两轮各自覆盖新增/修改/删除', (t) => {
    const root = mkdtempSync(join(tmpdir(), 'pnpm-refresh-'));
    try {
      let version = '';
      try {
        version = run(root, ['pnpm', '--version']).trim();
      } catch {
        version = '';
      }
      if (version !== PINNED) {
        t.skip('本机没有可用的 pnpm ' + PINNED + '（当前：' + (version === '' ? '无法执行' : version) + '）');
        return;
      }
      const home = join(root, 'home');
      const freshness = () => bundleFreshness({ home, repoRoot: fixture.repo });
      const fixture = seed(root);
      run(fixture.profile, ['pnpm', 'install', '--reporter=silent']);
      assert.equal(freshness().state, 'fresh', JSON.stringify(freshness()));

      // 第一轮：仓库里新增、修改、删除各一处。
      const added2 = mutate(fixture, 2);
      const dirty = freshness();
      assert.equal(dirty.state, 'stale');
      assert.ok(dirty.missing.includes('@junjiangao/channel-core/' + added2), JSON.stringify(dirty));
      assert.ok(dirty.changed.includes('@junjiangao/channel-core/index.js'), JSON.stringify(dirty));
      assert.ok(dirty.changed.includes('@junjiangao/assistant-bundle/index.js'), JSON.stringify(dirty));
      assert.ok(dirty.extra.includes('@junjiangao/channel-core/src/obsolete.js'), JSON.stringify(dirty));

      // 12.25.1 的普通 install 会重新链接 file: 依赖（实测），所以这一轮就该刷新。
      run(fixture.profile, ['pnpm', 'install', '--reporter=silent']);
      assert.equal(freshness().state, 'fresh', JSON.stringify(freshness()));

      // 第二轮：先让快照里多出一个文件，再对同一组三类差异各自重做一次，
      // 覆盖"冷重建前必须能完整认出脏数据"这条（不只第一次生效）。
      writeFileSync(join(fixture.core, 'src', 'obsolete-3.js'), 'export const obsolete = 3;\n');
      run(fixture.profile, ['pnpm', 'install', '--reporter=silent']);
      assert.equal(freshness().state, 'fresh', JSON.stringify(freshness()));
      const added3 = mutate(fixture, 3, 'obsolete-3.js');
      const dirty2 = freshness();
      assert.equal(dirty2.state, 'stale');
      assert.ok(dirty2.missing.includes('@junjiangao/channel-core/' + added3), JSON.stringify(dirty2));
      assert.ok(dirty2.changed.includes('@junjiangao/channel-core/index.js'), JSON.stringify(dirty2));
      assert.ok(dirty2.changed.includes('@junjiangao/assistant-bundle/index.js'), JSON.stringify(dirty2));
      assert.ok(dirty2.extra.includes('@junjiangao/channel-core/src/obsolete-3.js'), JSON.stringify(dirty2));

      // 老 pnpm（10.x）就地 install 可能只是 abort，冷重建才是保底手段。
      renameSync(join(fixture.profile, 'node_modules'), join(root, 'stale-node-modules'));
      run(fixture.profile, ['pnpm', 'install', '--reporter=silent']);
      assert.equal(freshness().state, 'fresh', JSON.stringify(freshness()));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
