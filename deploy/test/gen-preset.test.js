import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

/**
 * gen-preset 的"同树"解析：源码树里兄弟目录叫 base（不是 dsh-base）。
 *
 * 这里用真实的 dsh-web-app 内容搭一个源码形状的假树（packages/bundle/web-app + packages/bundle/base），
 * 只有把 base 找对，生成的 preset 才能与仓库里的快照一致；硬拼 "dsh-base" 会让 --check 失败。
 */

const REPO_ROOT = join(import.meta.dirname, '..', '..');

/** @returns {string | undefined} */
function installedDsh() {
  try {
    return execFileSync('sh', ['-c', 'command -v dsh'], { encoding: 'utf8' }).trim() || undefined;
  } catch {
    return undefined;
  }
}

describe('gen-preset：按同树校验给出的真实路径找 dsh-base', () => {
  it('源码布局（兄弟目录叫 base）也能通过 --check', t => {
    const web = process.env.DSH_WEB_APP_DIR
      ?? (process.env.DSH_SOURCE_DIR ? join(process.env.DSH_SOURCE_DIR, 'packages', 'bundle', 'web-app') : undefined);
    const dsh = web ? undefined : installedDsh();
    if (!web && dsh === undefined) {
      t.skip('本机没有全局 dsh，跳过（该用例需要一份真实安装树）');
      return;
    }
    const probeWeb = web ? {status:0,stdout:web} : spawnSync(process.execPath, [join(REPO_ROOT, 'deploy', 'gen-preset.mjs'), '--print-web-app', '--dsh-bin', dsh], { encoding: 'utf8' });
    if (probeWeb.status !== 0) {
      t.skip('本机 dsh 安装树不含同树 dsh-web-app（如 AppImage 启动器），跳过');
      return;
    }
    const checked = execFileSync(process.execPath, [
      join(REPO_ROOT, 'deploy/gen-preset.mjs'), '--check', ...(web ? ['--web-app',web] : ['--dsh-bin',dsh])
    ], {encoding:'utf8',env:{...process.env,DSH_WEB_APP_DIR:join(REPO_ROOT,'not-the-selected-tree')}});
    assert.match(checked,/dsh-web-app@0\.4\.1-alpha\.1.*核对均通过/u);
    const webapp = probeWeb.stdout.trim().split('\n').at(-1) ?? '';
    if (!existsSync(join(webapp, 'cordis.patch.yml'))) {
      t.skip('本机安装树里没有 dsh-web-app 的 cordis.patch.yml，跳过');
      return;
    }
    const base = ['dsh-base', 'base']
      .map((name) => join(join(webapp, '..'), name))
      .find((dir) => existsSync(join(dir, 'cordis.patch.yml')));
    assert.ok(base !== undefined, '安装树里应该有 dsh-base 的 cordis.patch.yml');

    const root = mkdtempSync(join(tmpdir(), 'gen-preset-tree-'));
    try {
      const bundle = join(root, 'packages', 'bundle');
      mkdirSync(bundle, { recursive: true });
      // dereference：--print-web-app 给的是安装树里的嵌套路径，直接 cp 会复制成符号链接。
      mkdirSync(join(bundle,'web-app'),{recursive:true});
      for (const layer of ['package.json','cordis.patch.yml','cua.patch.yml','presets'])
        cpSync(join(webapp,layer),join(bundle,'web-app',layer),{recursive:true,dereference:true});
      mkdirSync(join(bundle, 'base'), { recursive: true });
      cpSync(join(base, 'cordis.patch.yml'), join(bundle, 'base', 'cordis.patch.yml'));
      // 同树校验要看包清单：目录名可以叫 base，包名必须是 @deepseek-ai/dsh-base。
      cpSync(join(base, 'package.json'), join(bundle, 'base', 'package.json'));
      const output = execFileSync(process.execPath, [
        join(REPO_ROOT, 'deploy', 'gen-preset.mjs'), '--check', '--web-app', join(bundle, 'web-app')
      ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      assert.match(output, /核对均通过/u);
      // Both files are in the Web manifest, not in the old fixed list.
      for (const layer of ['cua.patch.yml','presets/chat.patch.yml']) {
        const file=join(bundle,'web-app',layer);
        renameSync(file,file+'.saved');
        const incomplete=spawnSync(process.execPath,[
          join(REPO_ROOT,'deploy/gen-preset.mjs'),'--check','--web-app',join(bundle,'web-app')
        ],{encoding:'utf8'});
        assert.equal(incomplete.status,1);
        assert.match(incomplete.stderr,/缺少 DSH Bundle 声明的补丁/u);
        assert.ok(incomplete.stderr.includes(layer));
        renameSync(file+'.saved',file);
      }
      // 反面证据：删掉 base 的包清单必须失败 —— 说明同树校验真的读 packages/bundle/base，
      // 而不是硬拼 dsh-base（那个路径根本不存在，硬拼的话错误里只会出现 dsh-base 路径）。
      rmSync(join(bundle, 'base', 'package.json'));
      let message = '';
      try {
        execFileSync(process.execPath, [join(REPO_ROOT, 'deploy', 'gen-preset.mjs'), '--check', '--web-app', join(bundle, 'web-app')],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (error) {
        message = String(error.stderr ?? '');
      }
      assert.match(message, /找不到 @deepseek-ai\/dsh-base/u);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

it('安装与升级传入显式 Web 目录时，Web 和 Base 均须精确匹配 RC4', t=>{
  const root=mkdtempSync(join(tmpdir(),'gen-preset-rc-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const web=join(root,'dsh-web-app'), base=join(root,'dsh-base');
  mkdirSync(join(web,'presets'),{recursive:true});
  mkdirSync(base);
  writeFileSync(join(web,'presets','ptc.patch.yml'),'[]');
  for (const [dir,name] of [[web,'dsh-web-app'],[base,'dsh-base']]) {
    for (const [path,pkg] of [[web,'dsh-web-app'],[base,'dsh-base']]) {
      writeFileSync(join(path,'package.json'),JSON.stringify({
        name:'@deepseek-ai/'+pkg,version:path===dir?'0.3.0-rc.1':'0.4.1-alpha.1'
      }));
    }
    for (const args of [['--check'],['--strict'],[]]) {
      const result=spawnSync(process.execPath,[
        join(REPO_ROOT,'deploy/gen-preset.mjs'),...args,'--web-app',web
      ],{encoding:'utf8'});
      assert.equal(result.status,1);
      assert.ok(result.stderr.includes('@deepseek-ai/'+name+' 版本是 0.3.0-rc.1，期望 0.4.1-alpha.1'),result.stderr);
    }
  }
});

describe('gen-preset：多种 DSH 安装形态兼容（离线）', () => {
  const BASELINE = '0.4.1-alpha.1';

  /** @param {string} webAppDir @param {string} [version] */
  function seedWebApp(webAppDir, version = BASELINE) {
    mkdirSync(join(webAppDir, 'presets'), { recursive: true });
    writeFileSync(join(webAppDir, 'package.json'), JSON.stringify({
      name: '@deepseek-ai/dsh-web-app',
      version
    }));
    writeFileSync(join(webAppDir, 'presets', 'ptc.patch.yml'), '[]\n');
  }

  /** @param {string} baseDir @param {string} [version] */
  function seedBase(baseDir, version = BASELINE) {
    mkdirSync(baseDir, { recursive: true });
    writeFileSync(join(baseDir, 'package.json'), JSON.stringify({
      name: '@deepseek-ai/dsh-base',
      version
    }));
  }

  it('npm 全局符号链接布局：--print-web-app --dsh-bin 定位同树 dsh-web-app', (t) => {
    const root = mkdtempSync(join(tmpdir(), 'gen-preset-npm-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const scope = join(root, 'lib', 'node_modules', '@deepseek-ai');
    const cliEntry = join(scope, 'dsh', 'lib', 'bin.js');
    const webApp = join(scope, 'dsh-web-app');
    const binDir = join(root, 'bin');
    mkdirSync(join(scope, 'dsh', 'lib'), { recursive: true });
    mkdirSync(binDir, { recursive: true });
    writeFileSync(cliEntry, '#!/usr/bin/env node\n');
    chmodSync(cliEntry, 0o755);
    symlinkSync(cliEntry, join(binDir, 'dsh'));
    seedWebApp(webApp);

    const res = spawnSync(process.execPath, [
      join(REPO_ROOT, 'deploy/gen-preset.mjs'), '--print-web-app', '--dsh-bin', join(binDir, 'dsh')
    ], { encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.trim(), webApp);
  });

  it('pnpm 全局 shim 布局（NODE_PATH / cmd-shim-target）：--print-web-app --dsh-bin 定位同树 dsh-web-app', (t) => {
    const root = mkdtempSync(join(tmpdir(), 'gen-preset-pnpm-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const storeModules = join(root, 'global', '5', 'node_modules', '.pnpm', `@deepseek-ai+dsh@${BASELINE}`, 'node_modules');
    const webApp = join(storeModules, '@deepseek-ai', 'dsh-web-app');
    const dshBin = join(root, 'bin', 'dsh');
    mkdirSync(join(root, 'bin'), { recursive: true });
    seedWebApp(webApp);
    writeFileSync(dshBin, [
      '#!/bin/sh',
      `# cmd-shim-target=${join(storeModules, '@deepseek-ai', 'dsh', 'lib', 'bin.js')}`,
      `NODE_PATH='${storeModules}'`,
      'exec node "$0" "$@"',
      ''
    ].join('\n'));
    chmodSync(dshBin, 0o755);

    const res = spawnSync(process.execPath, [
      join(REPO_ROOT, 'deploy/gen-preset.mjs'), '--print-web-app', '--dsh-bin', dshBin
    ], { encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.trim(), webApp);
  });

  it('源码目录布局：--print-web-app --dsh-bin 与 DSH_SOURCE_DIR 自动发现均支持', (t) => {
    const root = mkdtempSync(join(tmpdir(), 'gen-preset-src-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const cliEntry = join(root, 'apps', 'cli', 'lib', 'bin.js');
    const webApp = join(root, 'packages', 'bundle', 'web-app');
    mkdirSync(join(root, 'apps', 'cli', 'lib'), { recursive: true });
    writeFileSync(cliEntry, '#!/usr/bin/env node\n');
    chmodSync(cliEntry, 0o755);
    seedWebApp(webApp);
    seedBase(join(root, 'packages', 'bundle', 'base'));

    const res = spawnSync(process.execPath, [
      join(REPO_ROOT, 'deploy/gen-preset.mjs'), '--print-web-app', '--dsh-bin', cliEntry
    ], { encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.trim(), webApp);

    // DSH_SOURCE_DIR 自动发现：能定位到 webApp 并进入 declaredLayers 校验，而非报"找不到 dsh-web-app"。
    const autoRes = spawnSync(process.execPath, [
      join(REPO_ROOT, 'deploy/gen-preset.mjs'), '--check'
    ], {
      encoding: 'utf8',
      env: {
        PATH: '/usr/bin:/bin',
        HOME: join(root, 'empty-home'),
        ASSISTANT_HOME: join(root, 'empty-assistant'),
        DSH_SOURCE_DIR: root
      }
    });
    assert.equal(autoRes.status, 1);
    assert.match(autoRes.stderr, /无有效 dsh\.bundle\.patch 声明/u);
    assert.ok(autoRes.stderr.includes(webApp), autoRes.stderr);
  });

  it('私有运行时布局：--print-web-app --runtime-root 仅接受同树包，且自动发现可命中 $ASSISTANT_HOME/runtimes/*', (t) => {
    const root = mkdtempSync(join(tmpdir(), 'gen-preset-rt-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const assistantHome = join(root, 'assistant-home');
    const runtimeRoot = join(assistantHome, 'runtimes', `dsh-${BASELINE}-linux-x86_64`);
    const webApp = join(runtimeRoot, 'node_modules', '@deepseek-ai', 'dsh-web-app');
    seedWebApp(webApp);
    seedBase(join(runtimeRoot, 'node_modules', '@deepseek-ai', 'dsh-base'));

    const res = spawnSync(process.execPath, [
      join(REPO_ROOT, 'deploy/gen-preset.mjs'), '--print-web-app', '--runtime-root', runtimeRoot
    ], { encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.trim(), webApp);

    // 树外软链应被 --runtime-root 拒绝。
    const badRuntime = join(root, 'bad-runtime');
    mkdirSync(join(badRuntime, 'node_modules', '@deepseek-ai'), { recursive: true });
    symlinkSync(webApp, join(badRuntime, 'node_modules', '@deepseek-ai', 'dsh-web-app'), 'dir');
    const badRes = spawnSync(process.execPath, [
      join(REPO_ROOT, 'deploy/gen-preset.mjs'), '--print-web-app', '--runtime-root', badRuntime
    ], { encoding: 'utf8' });
    assert.equal(badRes.status, 1);
    assert.match(badRes.stderr, /禁止跨树\/全局拼凑/u);

    // 自动发现：PATH 仅含 AppImage 包装脚本时，仍能命中 $ASSISTANT_HOME/runtimes/*。
    const binDir = join(root, 'bin');
    mkdirSync(binDir, { recursive: true });
    writeFileSync(join(binDir, 'dsh'), '#!/bin/bash\nexec "$image" --appimage-mount\n');
    chmodSync(join(binDir, 'dsh'), 0o755);
    const autoRes = spawnSync(process.execPath, [
      join(REPO_ROOT, 'deploy/gen-preset.mjs'), '--check'
    ], {
      encoding: 'utf8',
      env: {
        PATH: `${binDir}:/usr/bin:/bin`,
        HOME: join(root, 'empty-home'),
        ASSISTANT_HOME: assistantHome
      }
    });
    assert.equal(autoRes.status, 1);
    assert.match(autoRes.stderr, /无有效 dsh\.bundle\.patch 声明/u);
    assert.ok(autoRes.stderr.includes(webApp), autoRes.stderr);
  });

  it('桌面 AppImage 包装脚本：--dsh-bin 与无其他运行时自动发现均给出清晰可操作提示', (t) => {
    const root = mkdtempSync(join(tmpdir(), 'gen-preset-appimage-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const binDir = join(root, 'bin');
    mkdirSync(binDir, { recursive: true });
    const dshBin = join(binDir, 'dsh');
    writeFileSync(dshBin, [
      '#!/bin/bash',
      'image="/fake/deepseek-harness/launch"',
      'coproc { exec /usr/bin/env -u APPIMAGE_EXTRACT_AND_RUN -- "$image" --appimage-mount; }',
      'exec "$mount/resources/runtime/cli/bin/dsh" "$@"',
      ''
    ].join('\n'));
    chmodSync(dshBin, 0o755);

    const direct = spawnSync(process.execPath, [
      join(REPO_ROOT, 'deploy/gen-preset.mjs'), '--print-web-app', '--dsh-bin', dshBin
    ], { encoding: 'utf8' });
    assert.equal(direct.status, 1);
    assert.match(direct.stderr, /AppImage/u);
    assert.match(direct.stderr, /--web-app/u);
    assert.match(direct.stderr, /--runtime-root/u);

    const autoRes = spawnSync(process.execPath, [
      join(REPO_ROOT, 'deploy/gen-preset.mjs'), '--check'
    ], {
      encoding: 'utf8',
      env: {
        PATH: `${binDir}:/usr/bin:/bin`,
        HOME: join(root, 'empty-home'),
        ASSISTANT_HOME: join(root, 'empty-assistant')
      }
    });
    assert.equal(autoRes.status, 1);
    assert.match(autoRes.stderr, /AppImage/u);
    assert.match(autoRes.stderr, /--web-app/u);
    assert.match(autoRes.stderr, /--runtime-root/u);
  });
});
