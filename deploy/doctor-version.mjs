import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { bundleFreshness } from './runtime-utils.mjs';

/** 分开记录源码、维护事务和安装快照，避免把任一项当作运行进程的提交。
 * @param {string} home @param {string} [repoRoot] */
export function versionReport(home,repoRoot=resolve(import.meta.dirname,'..')) {
  /** @param {string[]} args */
  function git(args) {
    const result=spawnSync('git',['-C',repoRoot,...args],{encoding:'utf8',timeout:3000,stdio:['ignore','pipe','ignore']});
    return result.status===0 ? result.stdout.trim() : undefined;
  }
  const head=existsSync(join(repoRoot,'.git')) ? git(['rev-parse','HEAD']) : undefined;
  const dirty=head ? git(['status','--porcelain','--','packages','deploy']) : undefined;
  let source=head ? head.slice(0,12)+(dirty===undefined ? '（改动未知）' : dirty ? '（含本地改动）' : '') : '无 Git 信息';
  const run=join(home,'run');
  let recorded='未知';
  if (existsSync(join(run,'upgrade-transaction'))) recorded='维护事务未结束';
  else {
    try {
      const result=JSON.parse(readFileSync(join(run,'upgrade-result.json'),'utf8'));
      const commit=result.effectiveAppCommit;
      if (typeof commit==='string' && /^[a-f0-9]{40}$/u.test(commit)) {
        recorded=commit.slice(0,12)+(head && head!==commit ? '（与 HEAD 不同）' : '');
      }
    } catch { /* 首次安装或记录不可读。 */ }
  }
  let profile='无法核对';
  try {
    const diff=bundleFreshness({home,repoRoot});
    profile=diff.state==='fresh' ? '与当前源码一致' : diff.state==='missing' ? '缺少安装包' : '与当前源码不同';
  } catch { /* 源码或安装目录不可读取，不推断版本。 */ }
  let activeInfo='';
  try {
    const active=JSON.parse(readFileSync(join(run,'active.json'),'utf8'));
    if (typeof active?.generationId==='string' && active.generationId) {
      let rtLabel='';
      try {
        const dep=JSON.parse(readFileSync(join(home,'deployments',active.generationId,'manifest.json'),'utf8'));
        const app=dep?.assistant;
        if (!head && app?.artifactId && realpathSync(repoRoot)===realpathSync(join(home,'releases',app.artifactId))) {
          const commit=/^[a-f0-9]{40,64}$/u.test(app.commit) ? ' '+app.commit.slice(0,12) : '';
          source='受管制品 '+(app.tag || app.kind || app.artifactId)+commit+(app.dirty ? '（含本地改动）' : '');
        }
        if (typeof dep?.runtime?.version==='string') rtLabel='（DSH '+dep.runtime.version+'）';
      } catch { /* 清单缺失时只显示代 ID */ }
      activeInfo='；活动代：'+active.generationId+rtLabel;
    }
  } catch { /* 非受管实例无 active.json */ }
  return '  源码：'+source+'；上次维护记录：'+recorded+activeInfo+'；Profile 本地包：'+profile+'（不推断运行进程版本）';
}
