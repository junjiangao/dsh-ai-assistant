import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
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
    const web = process.env.DSH_WEB_APP_DIR;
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
    assert.match(checked,/dsh-web-app@0\.4\.0-alpha\.1.*核对均通过/u);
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
  writeFileSync(join(web,'presets','standard.patch.yml'),'[]');
  for (const [dir,name] of [[web,'dsh-web-app'],[base,'dsh-base']]) {
    for (const [path,pkg] of [[web,'dsh-web-app'],[base,'dsh-base']]) {
      writeFileSync(join(path,'package.json'),JSON.stringify({
        name:'@deepseek-ai/'+pkg,version:path===dir?'0.3.0-rc.1':'0.4.0-alpha.1'
      }));
    }
    for (const args of [['--check'],['--strict'],[]]) {
      const result=spawnSync(process.execPath,[
        join(REPO_ROOT,'deploy/gen-preset.mjs'),...args,'--web-app',web
      ],{encoding:'utf8'});
      assert.equal(result.status,1);
      assert.ok(result.stderr.includes('@deepseek-ai/'+name+' 版本是 0.3.0-rc.1，期望 0.4.0-alpha.1'),result.stderr);
    }
  }
});
