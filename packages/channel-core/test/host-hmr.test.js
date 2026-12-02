import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync,mkdirSync,mkdtempSync,readFileSync,writeFileSync,cpSync,symlinkSync,rmSync,readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join,resolve } from 'node:path';
import { test } from 'node:test';

test('真实 Harness HMR 热启停 TG/企微并保持 Web 与 watchdog', {timeout:60000}, t=>{
 const install=process.env.DSH_INSTALL_ROOT;
 if(!install || !existsSync(join(install,'node_modules/@deepseek-ai/dsh/package.json'))){t.skip('设置 DSH_INSTALL_ROOT 指向 0.2.3-alpha.3 安装树以运行宿主 HMR 验收');return;}
 assert.equal(JSON.parse(readFileSync(join(install,'node_modules/@deepseek-ai/dsh/package.json'),'utf8')).version,'0.2.3-alpha.3','宿主版本必须匹配项目基线');
 const root=mkdtempSync(join(tmpdir(),'dsh-host-hmr-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const repo=resolve(import.meta.dirname,'../../..'),profile=join(root,'home/profiles/assistant'),modules=join(profile,'node_modules');
 mkdirSync(join(modules,'@junjiangao'),{recursive:true});mkdirSync(join(root,'node_modules'),{recursive:true});
 symlinkSync(join(install,'node_modules/@deepseek-ai'),join(root,'node_modules/@deepseek-ai'),'dir');
 symlinkSync(join(install,'node_modules/@deepseek-ai'),join(modules,'@deepseek-ai'),'dir');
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
 const output=(run.stdout+'\n'+run.stderr).split('\n').filter(line=>/M4B HOST|M4B STEP|AssertionError|Timeout:|Error:|    at /.test(line)).join('\n');
 assert.equal(run.status,0,output || String(run.error));assert.match(output,/M4B HOST HMR PASS/);
});
