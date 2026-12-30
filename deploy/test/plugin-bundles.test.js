import assert from 'node:assert/strict';
import { cpSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join,resolve } from 'node:path';
import { test } from 'node:test';
import yaml from 'js-yaml';
import { localPackageClosure } from '../local-packages.mjs';
import { normalizeProfileBundles } from '../profile-bundles.mjs';
import { EXPRESSION_SCHEMA,generatePluginBundles } from '../plugin-bundles.mjs';
import {checkProfileRows,previewBotPresetMigration} from '../profile-preflight.mjs';
import { bundleFreshness,profileBundleProtocol } from '../runtime-utils.mjs';
const repo=resolve(import.meta.dirname,'../..');
const read=path=>JSON.parse(readFileSync(path,'utf8'));
const manifest=(dir,name,dependencies={})=>{mkdirSync(dir,{recursive:true});writeFileSync(join(dir,'package.json'),JSON.stringify({name,dependencies}));};

test('递归本地依赖按拓扑排序、去重，并在坏源或循环时拒绝继续',t=>{
 const root=mkdtempSync(join(tmpdir(),'dsh-closure-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 manifest(join(root,'a'),'a',{b:'file:../b',c:'link:../c'});manifest(join(root,'b'),'b',{c:'file:../c'});manifest(join(root,'c'),'c');
 assert.deepEqual(localPackageClosure(join(root,'a')).packages.map(row=>row.name),['c','b','a']);
 manifest(join(root,'c'),'c',{a:'file:../a'});assert.throws(()=>localPackageClosure(join(root,'a')),/循环/u);
 manifest(join(root,'c'),'wrong');assert.throws(()=>localPackageClosure(join(root,'a')),/包名不匹配/u);
 writeFileSync(join(root,'c/package.json'),'{');assert.throws(()=>localPackageClosure(join(root,'a')),/不存在|package\.json|合法 JSON/u);
 rmSync(join(root,'c'),{recursive:true});assert.throws(()=>localPackageClosure(join(root,'a')),/不存在|package\.json|合法 JSON/u);
});

test('多层安装解析从每个父包所在作用域查找，离线恢复副本同样完整',t=>{
 const root=mkdtempSync(join(tmpdir(),'dsh-nested-snapshot-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const source=join(root,'repo/packages'),bundle=join(source,'assistant-bundle');
 manifest(bundle,'@junjiangao/assistant-bundle',{'@junjiangao/assistant-core-bundle':'file:../assistant-core-bundle'});
 manifest(join(source,'assistant-core-bundle'),'@junjiangao/assistant-core-bundle',{'@junjiangao/assistant-runtime':'file:../assistant-runtime'});
 manifest(join(source,'assistant-runtime'),'@junjiangao/assistant-runtime');writeFileSync(join(source,'assistant-runtime/index.js'),'export const version=1;');
 const home=join(root,'home'),installed=join(home,'profiles/assistant/node_modules/@junjiangao/assistant-bundle');
 cpSync(bundle,installed,{recursive:true});
 const core=join(installed,'node_modules/@junjiangao/assistant-core-bundle');cpSync(join(source,'assistant-core-bundle'),core,{recursive:true});
 const runtime=join(core,'node_modules/@junjiangao/assistant-runtime');cpSync(join(source,'assistant-runtime'),runtime,{recursive:true});
 assert.equal(bundleFreshness({home,repoRoot:join(root,'repo')}).state,'fresh');
 const backup=join(root,'offline-backup');cpSync(join(home,'profiles'),backup,{recursive:true});
 writeFileSync(join(runtime,'index.js'),'export const version=0;');
 assert.ok(bundleFreshness({home,repoRoot:join(root,'repo')}).changed.includes('@junjiangao/assistant-runtime/index.js'));
 rmSync(join(home,'profiles'),{recursive:true});cpSync(backup,join(home,'profiles'),{recursive:true});
 assert.equal(bundleFreshness({home,repoRoot:join(root,'repo')}).state,'fresh');
 const profile=join(home,'profiles/assistant');
 writeFileSync(join(profile,'package.json'),JSON.stringify({dependencies:{'@junjiangao/assistant-core-bundle':'file:'+join(source,'assistant-core-bundle')}}));
 cpSync(core,join(profile,'node_modules/@junjiangao/assistant-core-bundle'),{recursive:true});
 assert.equal(profileBundleProtocol({home}).bundle,'assistant-core-bundle');
 assert.equal(bundleFreshness({home,repoRoot:join(root,'repo')}).state,'fresh');
});

test('基础组合只有中性依赖，所有可选槽位唯一插入，单包和全功能组合不会重复行',()=>{
 generatePluginBundles({check:true});
 const core=localPackageClosure(join(repo,'packages/assistant-core-bundle'));
 assert.equal(core.packages.some(row=>row.name.includes('/channel-') || row.name.endsWith('/assistant-tasks')),false);
 const full=localPackageClosure(join(repo,'packages/assistant-bundle'));
 const inserts=new Map(),ids=new Set();
 for(const row of full.packages) {
   const declared=row.manifest.dsh?.bundle?.patch;if(!declared)continue;
   for(const file of Array.isArray(declared)?declared:[declared]) {
     const patches=yaml.load(readFileSync(join(row.source,file),'utf8'),{schema:EXPRESSION_SCHEMA});
     for(const patch of patches ?? [])for(const insert of patch.insert ?? []) {
       assert.equal(inserts.has(insert.id),false,insert.id);inserts.set(insert.id,row.name);ids.add(insert.id);
     }
   }
 }
 for(const row of full.packages) {
   const declared=row.manifest.dsh?.bundle?.patch;if(!declared)continue;
   for(const file of Array.isArray(declared)?declared:[declared])for(const patch of yaml.load(readFileSync(join(row.source,file),'utf8'),{schema:EXPRESSION_SCHEMA}) ?? []) {
     if(patch.id && patch.id.startsWith('channel-'))assert.ok(ids.has(patch.id));
   }
 }
 assert.equal(inserts.has('channel-core'),false);
 assert.equal(inserts.get('assistant-native-im'),'@junjiangao/assistant-core-bundle');
 const legacy={dependencies:{'@junjiangao/assistant-bundle':'file:old'},dsh:{profile:{bundles:['@junjiangao/channel-telegram','@junjiangao/assistant-bundle','custom','custom']}}};
 const normalized=normalizeProfileBundles(legacy,{flavor:'full',protocol:'file',repo});
 assert.deepEqual(normalized.dsh.profile.bundles,['@deepseek-ai/dsh-base','@deepseek-ai/dsh-web-app','@deepseek-ai/dsh-im-bundle','@junjiangao/assistant-core-bundle','@junjiangao/assistant-bundle','custom']);
 assert.deepEqual(normalizeProfileBundles(normalized,{flavor:'full',protocol:'file',repo}),normalized);
 const minimal=normalizeProfileBundles(normalized,{flavor:'core',protocol:'file',repo});
 assert.equal(minimal.dependencies['@junjiangao/assistant-bundle'],undefined);
});

test('拒绝旧路由与重复插入的原生行，不改写实例补丁',t=>{
 const dir=mkdtempSync(join(tmpdir(),'dsh-legacy-rows-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'cordis.patch.yml'),legacy="- id: channel-core\n  config: {owners: {telegram: ['7']}, agents: {ops: {persona: '先核对'}}}\n";
 writeFileSync(file,legacy);assert.throws(()=>checkProfileRows(dir),/旧版声明 channel-core/u);assert.equal(readFileSync(file,'utf8'),legacy);
 writeFileSync(file,"- insert:\n    - id: im\n      name: '@deepseek-ai/dsh-im'\n");
 assert.throws(()=>checkProfileRows(dir),/重复插入保留行 im/u);
});

test('RC 预检按 Profile 与实例覆盖顺序检查实际声明，不执行表达式或改写', t => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-rc-profile-'));
  t.after(() => rmSync(home, {recursive:true, force:true}));
  const profile = join(home, 'profiles/assistant');
  mkdirSync(profile, {recursive:true});
  const patch = join(profile, 'cordis.patch.yml'), overlay = join(home, 'cordis.patch.yml');
  const check = () => checkProfileRows(profile, home);
  const retired = "- id: agent-loop\n  config: {agents: []}\n";
  writeFileSync(patch, retired);
  assert.throws(check, /agent-loop\.config\.agents.*跨基座迁移/u);
  assert.equal(readFileSync(patch, 'utf8'), retired);
  writeFileSync(overlay, "- id: agent-loop\n  config: { maxParallelToolCalls: 2 }\n");
  check();
  writeFileSync(patch, "- id: im-session-commands\n  config: { passthrough: [model] }\n");
  assert.throws(check, /passthrough.*assistant-model/u);
  writeFileSync(overlay, "- id: im-session-commands\n  config: { passthrough: [think] }\n");
  check();
  writeFileSync(overlay, "- id: environment-ssh-config\n  config: {}\n");
  writeFileSync(patch, "- id: assistant-runtime\n  config: { agents: {} }\n- id: environment\n  name: custom-plugin\n  config: !!js ctx.custom\n");
  assert.throws(check, /environment-ssh-config/u);
  writeFileSync(overlay, "- insert:\n    - group: true\n      config:\n        - id: custom-host\n          name: '@deepseek-ai/dsh-environment-ssh'\n");
  assert.throws(check, /dsh-environment-ssh/u);
  writeFileSync(overlay, "- insert:\n    - group: true\n      disabled: true\n      config:\n        - name: '@deepseek-ai/dsh-environment-ssh'\n- id: exec-host-ssh-config\n  config: {}\n");
  check();
});

test('RC 预检只阻断已选中的旧 bundle，不因普通依赖或已迁移名称误报', t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-rc-bundles-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const write = name => writeFileSync(join(dir, 'package.json'), JSON.stringify({
    dsh:{profile:{bundles:[name]}}, dependencies:{'@deepseek-ai/dsh-environment':'0.2.3-alpha.4'}
  }));
  for (const name of ['@deepseek-ai/dsh-client-ui-environment', '@deepseek-ai/dsh-client-ui-rewind']) {
    write(name);
    assert.throws(() => checkProfileRows(dir), /dsh\.profile\.bundles/u);
  }
  write('@deepseek-ai/dsh-client-ui-exec-host');
  checkProfileRows(dir);
});

test('工作区锁文件覆盖拆包后的每个内部依赖声明',()=>{
 const lock=yaml.load(readFileSync(join(repo,'pnpm-lock.yaml'),'utf8'));
 for(const row of localPackageClosure(join(repo,'packages/assistant-bundle')).packages) {
   const key='packages/'+row.name.split('/')[1],entry=lock.importers[key];assert.ok(entry,key);
   for(const [name,spec] of Object.entries(row.manifest.dependencies ?? {})) {
     assert.equal(entry.dependencies[name].specifier,spec,key+' → '+name);
     if(/^(file|link):/u.test(spec))assert.equal(entry.dependencies[name].version,'link:'+spec.replace(/^(file|link):/u,''));
   }
 }
});

test('alpha.2 只对明确停用的 PTC 配置提示迁移，保留默认值和其他插件配置',t=>{
  const dir=mkdtempSync(join(tmpdir(),'assistant-ptc-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const check=patch=>{
    writeFileSync(join(dir,'cordis.patch.yml'),patch);
    checkProfileRows(dir);
  };
  for (const setting of ['executionMode: per-call','scriptPersistence: true','replScoped: false']) {
    assert.throws(()=>check('- id: ptc-runtime\n  config: {'+setting+'}'),/ptc-runtime\.config\./u);
    assert.throws(()=>check('- id: ui-cua\n  config: {standaloneRunCode: {runtime: {'+setting+'}}}'),
      /ui-cua\.config\.standaloneRunCode\.runtime\./u);
  }
  check(`- id: ptc-runtime
  config: {executionMode: persistent-in-memory, scriptPersistence: false, replScoped: true}
- id: ui-cua
  disabled: true
  config: {standaloneRunCode: {runtime: {executionMode: per-call}}}
- name: custom
  config: {executionMode: per-call}
- name: '@deepseek-ai/dsh-ptc-runtime-node'
  config: {replScoped: !!js ctx.method()}`);
});

test('0.4 预检识别旧预设和辅助模型配置，保留禁用行', t => {
  const dir=mkdtempSync(join(tmpdir(),'assistant-alpha-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const write = text=>writeFileSync(join(dir,'cordis.patch.yml'),text);
  for (const row of ['preset-standard, config: {plugins: [{id: tool-workflow}]}',
    'preset-standard, config: {plugins: [{id: delegation, group: true, config: [{id: workflow-ptc}]}]}',
    'session-title-llm, config: {provider: local}', 'timeline-experimental, config: {reportReasoningEffort: low}',
    'translator, config: {provider: deepseek-official}']) {
    write('- {id: '+row+'}');
    assert.throws(()=>checkProfileRows(dir),/旧版声明/u);
  }
  write('- {id: workflow, disabled: true}\n- {id: auxiliary-model-session-title, config: {model: primary}}');
  checkProfileRows(dir);
});

test('0.4.1 预检拒绝无 name 的陈旧 preset-cordis，但不按插件列表特征误阻断自定义预设', t => {
  const dir=mkdtempSync(join(tmpdir(),'assistant-041-preset-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const write = text=>writeFileSync(join(dir,'cordis.patch.yml'),text);
  const check = ()=>checkProfileRows(dir);
  write('- {id: preset-cordis, config: {}}');
  assert.throws(check,/preset-cordis/u);
  // 显式带 name 的同名自定义预设与精简插件列表不再被非必要特征门禁阻断。
  write("- {id: preset-cordis, name: '@deepseek-ai/dsh-agent-preset', config: {id: cordis, plugins: []}}");
  check();
  write("- {id: preset-ptc, name: '@junjiangao/custom-preset', config: {id: ptc}}");
  check();
  write("- {id: preset-ptc, name: '@deepseek-ai/dsh-agent-preset', config: {id: custom}}");
  check();
  write("- {id: preset-standard, config: {id: standard, plugins: [{id: tool-ask-user, config: {timeout: 600}}, {id: tool-plugin-manager, disabled: true}]}}");
  check();
  write("- {id: preset-standard, config: {id: standard, plugins: [{id: persona}, {id: tool-cua}]}}");
  check();
  write("- {id: preset-ptc, config: {id: ptc, plugins: [{id: persona}, {id: tool-cua}, {id: tool-registry-ptc}]}}");
  check();
});

test('机器人预设迁移预览只读识别 standard 候选并跳过其他模式，不读取密钥', t => {
  const home=mkdtempSync(join(tmpdir(),'assistant-bot-preview-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  mkdirSync(join(home,'storages'),{recursive:true});
  writeFileSync(join(home,'storages','im_connector.json'),JSON.stringify({unit:{name:'im_connector',version:1},
    tables:{bots:{
      'bot-a':{id:'bot-a',platform:'telegram',label:'A',satoriId:'telegram:1',access:{dispatch:{agentPreset:'standard'}}},
      'bot-b':{id:'bot-b',platform:'wecom',label:'B',satoriId:'wecom:2',access:{dispatch:{agentPreset:'ptc'}}},
      'bot-c':{id:'bot-c',platform:'qq',label:'C',satoriId:'qq:3',access:{dispatch:{}}}
    }}}));
  const preview=previewBotPresetMigration(home);
  assert.equal(preview.schema,1);
  assert.equal(preview.source,'storages/im_connector.json');
  assert.deepEqual(preview.affected,[{botId:'bot-a',platform:'telegram',label:'A',satoriId:'telegram:1',from:'standard',to:'ptc'}]);
  assert.deepEqual(preview.skipped.map(row=>[row.botId,row.reason]),[['bot-b','other-mode'],['bot-c','no-dispatch']]);
  assert.doesNotMatch(JSON.stringify(preview),/secret|credential/u);
});
