import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync,mkdirSync,mkdtempSync,rmSync,writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { apply } from '../src/index.js';
import { createAssistantRuntime } from '@junjiangao/assistant-runtime';
import { startCore,inboundEvent } from '../../channel-core/test/support/core.js';

it('独立插件接入语音转换与状态，卸载后恢复普通附件输入',async t=>{
  const {fake,core,host}=await startCore();t.after(()=>fake.dispose());
  fake.ctx.provide('assistantRuntime',createAssistantRuntime({home:fake.home,env:{}}));
  const disposers=[];
  const child={...fake.ctx,effect:factory=>{const dispose=factory();disposers.push(dispose);return dispose;},inject:(_names,fn)=>fn(child)};
  apply(child,{command:`"${process.execPath}" -e "console.log('STT-PLUGIN')"`});
  const path=join(fake.home,'voice.ogg');writeFileSync(path,'OggS-fixture');
  await host.ingest(inboundEvent({text:'',attachments:[{kind:'voice',path}]}));
  assert.match(fake.prompts.at(-1).content[0].text,/STT-PLUGIN/u);
  assert.equal((await core.status()).语音转写,'cmd');
  for(const dispose of disposers.reverse())dispose();
  await host.ingest(inboundEvent({text:'',attachments:[{kind:'voice',path}]}));
  assert.doesNotMatch(fake.prompts.at(-1).content[0].text,/STT-PLUGIN/u);
  assert.equal((await core.status()).语音转写,undefined);
});

it('doctor 在核心禁用时仍能读取旧 row 配置且不触发音频请求',async ()=>{
  const runtime=createAssistantRuntime({args:['--doctor'],env:{}}),disposers=[];
  const services=new Map([['assistantRuntime',runtime],['loader',{entries:()=>[{options:{id:'channel-core',config:{stt:{command:process.execPath}}}}]}]]);
  const ctx={get:name=>services.get(name),provide:(name,value)=>services.set(name,value),effect:factory=>{const dispose=factory();disposers.push(dispose);},logger:{info(){},warn(){}}};
  apply(ctx);
  const result=(await runtime.runDoctorChecks())[0];
  assert.equal(result.ok,true);assert.match(result.detail,/本地转写命令可执行/u);
  disposers.forEach(dispose=>dispose());
  assert.deepEqual(await runtime.runDoctorChecks(),[]);
});

it('仅安装 runtime 和 STT 包时可独立加载诊断插件',()=>{
  const root=mkdtempSync(join(tmpdir(),'stt-isolated-'));
  try {
    const scope=join(root,'node_modules','@junjiangao');mkdirSync(scope,{recursive:true});
    for(const name of ['assistant-runtime','assistant-stt']) {
      const target=join(scope,name);mkdirSync(target);
      cpSync(new URL(`../../${name}/package.json`,import.meta.url),join(target,'package.json'));
      cpSync(new URL(`../../${name}/src`,import.meta.url),join(target,'src'),{recursive:true});
    }
    const script=`
      import assert from 'node:assert/strict';
      import {createAssistantRuntime} from '@junjiangao/assistant-runtime';
      import {apply,inject} from '@junjiangao/assistant-stt';
      assert.deepEqual(inject,['assistantRuntime']);
      const runtime=createAssistantRuntime({args:['--doctor'],env:{}});
      const ctx={get:name=>name==='assistantRuntime'?runtime:undefined,effect:factory=>factory(),provide(){},logger:{info(){},warn(){}}};
      apply(ctx,{url:'http://127.0.0.1:1/transcriptions'});
      const result=await runtime.runDoctorChecks();
      assert.equal(result[0].ok,true);assert.match(result[0].detail,/不发送音频请求/u);
    `;
    const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!key.startsWith('DSH_')&&key!=='NODE_PATH'));
    execFileSync(process.execPath,['--input-type=module','-e',script],{cwd:root,env,timeout:10000,stdio:'pipe'});
  } finally {rmSync(root,{recursive:true,force:true});}
});
