import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { cpSync,existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,realpathSync,rmSync,symlinkSync,writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join,resolve } from 'node:path';
import { test } from 'node:test';
import { readBaseline } from '../../../deploy/upgrade-lib.mjs';

test('真实 Harness HMR 热启停 TG/企微并保持 Web 与 watchdog', {timeout:60000}, t=>{
 const install=process.env.DSH_INSTALL_ROOT;
 const repo=resolve(import.meta.dirname,'../../..');
 const baseline=readBaseline(join(repo,'deploy/gen-preset.mjs'));
 // DSH_HOST_HMR_REQUIRED=1：把"没装树就跳过"变成硬失败。CI/验收机上必须能真的跑这一项，
 // 否则"通过"只是因为跳过了它（静默 skip 会让 HMR 回归失去守护）。
 const required=process.env.DSH_HOST_HMR_REQUIRED==='1';
 const installed=install!==undefined && install!=='' && existsSync(join(install,'node_modules/@deepseek-ai/dsh/package.json'));
 if(!installed){
   if(required)assert.fail(`DSH_HOST_HMR_REQUIRED=1 但 DSH_INSTALL_ROOT 没有指向完整的 ${baseline} 安装树`);
   t.skip(`设置 DSH_INSTALL_ROOT 指向 ${baseline} 安装树以运行宿主 HMR 验收`);return;
 }
 const hostVersion=JSON.parse(readFileSync(join(install,'node_modules/@deepseek-ai/dsh/package.json'),'utf8')).version;
 assert.equal(hostVersion,baseline,required?'宿主版本必须匹配项目基线（DSH_HOST_HMR_REQUIRED=1）':'宿主版本必须匹配项目基线');
 // 结构不匹配同样不能静默通过。注意 @deepseek-ai/dsh/profile-boot 是 dsh 包的 **exports 子路径**，
 // 不是 node_modules 下的独立目录：真实分发树里按目录找会直接误判成结构不匹配。
 /** @param {string} name @param {string} subpath */
 function exportTarget(name, subpath) {
   const pkgPath=join(install,'node_modules',name,'package.json');
   if(!existsSync(pkgPath))return undefined;
   const entries=JSON.parse(readFileSync(pkgPath,'utf8')).exports ?? {};
   let entry=entries[subpath] ?? entries[subpath + '.js'];
   if(entry === undefined)return undefined;
   if(typeof entry === 'object')entry=entry.import ?? entry.default ?? entry.require;
   const relative=Array.isArray(entry) ? entry[0] : entry;
   if(typeof relative !== 'string')return undefined;
   return existsSync(join(install,'node_modules',name,relative)) ? relative : undefined;
 }
 // 解析基准必须是 **realpath**：全局安装树里 dsh 是链到 pnpm 虚拟 store 的软链，

 // 从链路径解析依赖会一路向上找错目录（虚拟 store 的 node_modules 才装着依赖）。
 const requireFromDsh=createRequire(realpathSync(join(install,'node_modules/@deepseek-ai/dsh/package.json')));
 /** @param {string} specifier @returns {boolean} */
 function resolvesFromDsh(specifier) {
   try { requireFromDsh.resolve(specifier); return true; } catch { return false; }
 }
 /** @param {string} label @param {boolean} ok */
 function requireStructure(label, ok) {
   if(ok)return true;
   if(process.env.DSH_HOST_HMR_REQUIRED==='1')assert.fail('DSH_INSTALL_ROOT 缺少 '+label+'：安装树结构不匹配，无法运行 HMR 验收');
   t.skip('DSH_INSTALL_ROOT 缺少 '+label+'（安装树不完整）');
   return false;
 }
 const structure=[
   ['@deepseek-ai/dsh exports ./profile-boot', exportTarget('@deepseek-ai/dsh','./profile-boot') !== undefined],
   // 全局安装树里依赖放在 pnpm 虚拟store、只经 dsh 自己的 node_modules 解析，
   // 因此按"从 dsh 包里能否解析到"判断，而不是找 install 根下的同名目录。
   ['@deepseek-ai/dsh-launch-environment', resolvesFromDsh('@deepseek-ai/dsh-launch-environment/package.json')],
   ['@deepseek-ai/dsh-plugin-manager', resolvesFromDsh('@deepseek-ai/dsh-plugin-manager/package.json')]
 ];
 for(const [label, ok] of structure) {
   if(!requireStructure(label, ok))return;
 }
 const root=mkdtempSync(join(tmpdir(),'dsh-host-hmr-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const profile=join(root,'home/profiles/assistant'),modules=join(profile,'node_modules');
 mkdirSync(join(modules,'@junjiangao'),{recursive:true});mkdirSync(join(root,'node_modules'),{recursive:true});
 // pnpm 全局安装树可能把宿主依赖放在虚拟 store 里（node_modules/@deepseek-ai 只有 dsh）：
 // 逐包软链出扁平的 @deepseek-ai 目录，两种布局（扁平 / pnpm store）都能跑。
 /** @param {string} target */
 function linkHostPackages(target) {
   mkdirSync(target,{recursive:true});
   const seen=new Set();
   for(const dir of [join(install,'node_modules/@deepseek-ai'),join(install,'node_modules/.pnpm/node_modules/@deepseek-ai')]) {
     if(!existsSync(dir))continue;
     for(const name of readdirSync(dir)) {
       if(seen.has(name))continue;
       seen.add(name);
       symlinkSync(join(dir,name),join(target,name),'dir');
     }
   }
 }
 linkHostPackages(join(root,'node_modules/@deepseek-ai'));
 linkHostPackages(join(modules,'@deepseek-ai'));
 const dependencies={};
 for(const folder of readdirSync(join(repo,'packages'))) {
   const path=join(repo,'packages',folder),file=join(path,'package.json');if(!existsSync(file))continue;
   const pkg=JSON.parse(readFileSync(file,'utf8'));dependencies[pkg.name]='file:'+path;
   const target=join(modules,pkg.name);mkdirSync(target,{recursive:true});cpSync(file,join(target,'package.json'));
   for(const item of pkg.files ?? [])if(existsSync(join(path,item)))cpSync(join(path,item),join(target,item),{recursive:true});
 }
 writeFileSync(join(profile,'package.json'),JSON.stringify({name:'dsh-profile-assistant',private:true,dependencies,dsh:{profile:{bundles:['@deepseek-ai/dsh-base','@deepseek-ai/dsh-web-app','@junjiangao/assistant-core-bundle','@junjiangao/assistant-bundle']}}}));
 cpSync(join(import.meta.dirname,'fixtures/host-hmr.mjs'),join(root,'host.mjs'));
 const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!key.startsWith('DSH_') && !key.startsWith('TELEGRAM_') && key!=='DEEPSEEK_API_KEY'));
 const run=spawnSync(process.execPath,[join(root,'host.mjs')],{cwd:root,env:{...env,DSH_HOME:join(root,'home'),DSH_ASSISTANT_WEB_PORT:'0',DSH_ASSISTANT_WATCHDOG:'1',DSH_TELEMETRY_DISABLED:'1'},encoding:'utf8',timeout:50000,maxBuffer:2*1024*1024});
 if(process.env.DSH_HOST_HMR_DEBUG==='1')console.error(run.stdout+'\n'+run.stderr);
 const output=(run.stdout+'\n'+run.stderr).split('\n').filter(line=>/M4B HOST|M4B STEP|AssertionError|Timeout:|Error:|    at /.test(line)).join('\n');
 assert.equal(run.status,0,output || String(run.error));assert.match(output,/M4B HOST HMR PASS/);
});
