import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {join,resolve} from 'node:path';
import {test} from 'node:test';
import {runInNewContext} from 'node:vm';
import {normalizeProfileBundles} from '../profile-bundles.mjs';
import {checkNativeBundle} from '../profile-preflight.mjs';
import {checkProfileBundles} from '../check-profile-bundles.mjs';

const root=resolve(import.meta.dirname,'../..');
const source=process.env.DSH_SOURCE_DIR;
const read=file=>readFileSync(file,'utf8');
const catalog=JSON.parse(read(join(root,'deploy/plugin-catalog.json')));
test('通过已构建的 DSH 组合 core / full 的最终 Profile 行', {skip:!source},async()=>{
  const packages=resolve(source,'packages');
  const boot=join(packages,'boot/app-boot/lib/index.js');
  const {composeEntries}=await import(boot);
  const {parseEntryYaml}=createRequire(boot)('@deepseek-ai/cordis-plugin-include');
  const pin=read(join(root,'deploy/gen-preset.mjs')).match(/const BASELINE_VERSION = '([^']+)'/u)[1];
  checkNativeBundle(join(packages,'experimental/im-bundle'),pin);
  const layers=new Map();
  for (const dir of [join(packages,'bundle/base'),join(packages,'bundle/web-app'),join(packages,'experimental/im-bundle'),
    join(root,'packages/assistant-core-bundle'),join(root,'packages/assistant-bundle')]) {
    const pkg=JSON.parse(read(join(dir,'package.json')));
    if (pkg.name.startsWith('@deepseek-ai/')) assert.equal(pkg.version,pin);
    layers.set(pkg.name,[pkg.dsh.bundle.patch].flat().map(path=>parseEntryYaml(read(join(dir,path)))));
  }
  for (const flavor of ['core','full']) {
    const {bundles}=normalizeProfileBundles({},{flavor,repo:root,protocol:'file',imVersion:pin}).dsh.profile;
    const warnings=[];
    const rows=composeEntries(bundles.flatMap(name=>layers.get(name)),w=>warnings.push(w));
    assert.deepEqual(warnings,[]);
    const get=id=>{const found=rows.filter(row=>row.id===id);assert.equal(found.length,1,id);return found[0];};
    for (const {id,name} of catalog.nativeIm) {
      assert.equal(get(id).name,name);
      assert.equal(get(id).disabled.__jsExpr,catalog.daemonDisabled);
    }
    const gate=get('assistant-native-im').disabled.__jsExpr;
    assert.equal(gate,catalog.daemonDisabled);
    for (const arg of ['--once','--help','--doctor','-o','-h','--once=test','--profile']) {
      assert.equal(runInNewContext(gate,{process:{argv:['dsh',arg],env:{}}}),arg!=='--profile');
    }
    assert.equal(get('session-log-deepseek').config.enabled,false);
    assert.equal(get('workspace-files').name,'@deepseek-ai/dsh-api-workspace-files');
    assert.equal(get('ui-model-selection').name,'@deepseek-ai/dsh-client-ui-model-selection');
    const pass=get('im-session-commands').config.passthrough;
    assert.ok(pass.includes('assistant-model') && !pass.includes('model'));
    assert.equal(get('session-search-sqlite').config.warmup,true);
    assert.equal(get('session-query-sqlite').config.openAt,'first-search');
    for (const [service,client] of [['client-commands','ui-commands'],['input-trigger','ui-input-trigger']]) {
      assert.ok(rows.indexOf(get(service))<rows.indexOf(get(client)));
    }
    assert.equal(get('auxiliary-model-session-title').config.model,'primary');
    assert.equal(get('tool-session-control').disabled,true);
    const plugins=get('preset-ptc').config.plugins;
    assert.equal(get('preset-ptc').config.id,'ptc');
    assert.equal(plugins.some(p=>p.id==='progress-updates'),true);
    assert.equal(plugins.filter(p=>p.id==='persona').length,1);
    assert.equal(plugins.some(p=>['workflow','tool-workflow'].includes(p.id)),false);
    assert.equal(plugins.find(p=>p.id==='tool-plugin-manager').disabled.__jsExpr,"!ctx.get('profileContext')");
    assert.equal(plugins.find(p=>p.id==='tool-plugin-market').disabled.__jsExpr,"!ctx.get('profileContext')");
    assert.equal(plugins.find(p=>p.id==='tool-ask-user').config.mode,'timed');
    assert.equal(plugins.find(p=>p.id==='tool-ask-user').config.timeout,60);
    assert.equal(plugins.find(p=>p.id==='tool-cua').config.exposedTool,'cua');
    assert.equal(plugins.some(p=>p.id==='tool-registry-ptc'),true);
    assert.equal(plugins.some(p=>p.id==='tool-cordis'),true);
    assert.equal(get('preset-standard').config.id,'standard');
    for(const id of ['assistant-tasks','assistant-stt','channel-telegram','channel-discord','channel-wecom']){
      assert.deepEqual(get(id).disabled,flavor==='core'?true:get('assistant-native-im').disabled);
    }
  }
});

test('预检使用目标宿主的版本判断并报告被跳过的额外 Bundle，不改写清单', {skip:!source},async t=>{
  const {mkdtempSync,mkdirSync,writeFileSync,rmSync,readdirSync}=await import('node:fs');
  const {tmpdir}=await import('node:os');
  const dir=mkdtempSync(join(tmpdir(),'assistant-bundles-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const entry=resolve(source,'apps/cli/package.json');
  const version=JSON.parse(read(entry)).version;
  const pkg=join(dir,'node_modules/test-provider');
  mkdirSync(pkg,{recursive:true});
  const bundles=['@deepseek-ai/dsh-base','test-provider'];
  const manifest=JSON.stringify({name:'assistant',dsh:{profile:{bundles}}});
  writeFileSync(join(dir,'package.json'),manifest);
  writeFileSync(join(pkg,'cordis.patch.yml'),'[]\n');
  const provider=range=>writeFileSync(join(pkg,'package.json'),JSON.stringify({
    name:'test-provider',version:'1.0.0',engines:{dsh:range},dsh:{bundle:{patch:'./cordis.patch.yml'}}
  }));
  provider('<0.3.0');
  await assert.rejects(checkProfileBundles(entry,version,dir,dir),/跳过.*test-provider/u);
  provider(version);
  assert.deepEqual(await checkProfileBundles(entry,version,dir,dir),bundles);
  assert.equal(read(join(dir,'package.json')),manifest);
  assert.deepEqual(readdirSync(dir).sort(),['node_modules','package.json']);
  const home=join(dir,'instance');
  mkdirSync(home);
  const patch=join(home,'cordis.patch.yml');
  const previous='- id: im-session-commands\n  config: {passthrough: [model, think]}\n';
  writeFileSync(patch,previous);
  await assert.rejects(checkProfileBundles(entry,version,dir,dir,home),/passthrough.*assistant-model/u);
  assert.equal(read(patch),previous);
  writeFileSync(patch,previous.replace('model','assistant-model'));
  assert.deepEqual(await checkProfileBundles(entry,version,dir,dir,home),bundles);
});

test('宿主 WorkspaceFiles 在原会话授权范围读取呈交文件', {skip:!source},async t=>{
  const {mkdtempSync,writeFileSync,rmSync}=await import('node:fs');
  const {tmpdir}=await import('node:os');
  const {collectPresented,preparePresented}=await import('../../packages/assistant-native-im/src/presented-files.js');
  const {Context}=await import(resolve(source,'vendor/cordis/lib/index.js'));
  const {LocalFileSystem}=await import(resolve(source,'packages/fs/fs-local/lib/index.js'));
  const {WorkspaceFiles}=await import(resolve(source,'packages/api/workspace-files/lib/index.js'));
  const workspaceRoot=mkdtempSync(join(tmpdir(),'assistant-present-'));
  const ctx=new Context();
  t.after(async()=>{await ctx.fiber.dispose();rmSync(workspaceRoot,{recursive:true,force:true});});
  await ctx.plugin(LocalFileSystem,{cwd:workspaceRoot});
  ctx.provide('sandboxPolicy',{workspaceRoot,resolve:()=>({workspaceRoot,mode:'workspace-write'})});
  ctx.provide('sessions',{get:id=>id==='original'?{id,seq:1}:undefined});
  ctx.provide('workingDirectory',{host:()=>undefined});
  new WorkspaceFiles(ctx,new WorkspaceFiles.Config());
  const path=join(workspaceRoot,'成果.txt'),files=new Map();
  writeFileSync(path,'离线验证');
  collectPresented(ctx,'original',{callId:'present',files:[{path}]},files);
  const artifact=await files.get(path);
  assert.deepEqual(artifact,{path,hostId:null});
  const prepared=await preparePresented(ctx,'original',artifact);
  const {src,name}=prepared.content.children[0].attrs;
  assert.equal(name,'成果.txt');
  assert.equal(Buffer.from(src.split(',')[1],'base64').toString(),'离线验证');
});

test('停机快照经 DSH JSON 后端重开，原目录保留旧格式', {skip:!source},async t=>{
  const {mkdtempSync,writeFileSync,rmSync,copyFileSync}=await import('node:fs');
  const {tmpdir}=await import('node:os');
  const {migrateImSessions}=await import('../migrate-im-sessions.mjs');
  const {register}=await import(createRequire(resolve(source,'package.json')).resolve('tsx/esm/api'));
  const unregister=register();
  t.after(unregister);
  const load=file=>import(resolve(source,file));
  const {Context}=await load('vendor/cordis/lib/index.js');
  const {default:Storage}=await load('packages/storage/storage/lib/index.js');
  const {DomainFacility}=await load('packages/storage/storage-domain/lib/index.js');
  const {JsonStorageBackend}=await load('packages/storage/storage-json/lib/index.js');
  const {workspaceDomainSpec}=await load('packages/workspace/workspace/src/spec.ts');
  const {scheduleDomain}=await load('packages/schedule/schedule/src/storage.ts');
  const {ImSessionHost}=await load('packages/experimental/im/src/sessions.ts');
  const dir=mkdtempSync(join(tmpdir(),'assistant-domain-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const save=(name,version,tables,global)=>writeFileSync(join(dir,name+'.json'),JSON.stringify({unit:{name,version},tables,global}));
  save('workspace',2,{workspaces:{w:{path:'/work',title:'work',createdAt:'2026',updatedAt:'2026',sessionIds:['s']}}},
    {workspaceIds:['w'],initialized:true});
  save('schedule',2,{tasks:{}});
  const chat={key:'bot|room',source:'src',bot:'bot',ref:{id:'room',type:'direct'},seq:1,updatedAt:1};
  save('im_messages',1,{chats:{[chat.key]:chat}});
  save('im_sessions',1,{sessions:{a:{key:'a',owner:'assistant-native-im',sessionId:'s',generation:0,
    createdAt:1,lastActiveAt:1,bindings:[{chat:chat.key,home:true,writable:true}],
    meta:{bot:'bot',source:'src',chatId:'room',chatType:'direct',senderId:'me',scopeKey:'scope'},
    composition:{agentPreset:'standard',cwd:'/work',provider:'p',model:'m'}}}});
  const target=join(dir,'im_sessions.json'), backup=join(dir,'old.json'), candidate=join(dir,'next.json');
  copyFileSync(target,backup);
  migrateImSessions(dir,candidate);
  const ctx=new Context();
  t.after(()=>ctx.fiber.dispose());
  await ctx.plugin(Storage);
  const backend=new JsonStorageBackend(dir);
  ctx.storage.backend.register('json',backend);
  const facility=new DomainFacility(ctx,{backend:'json',routes:{}});
  ctx.storage.mount('domain',facility);
  ctx.provide('storageDomain',facility);
  const host=new ImSessionHost(ctx,{},{});
  host.hold();
  try {
    await assert.rejects(host.start(),/version/i);
    copyFileSync(candidate,target);
    await host.start();
    assert.equal(host.get('s').chat,chat.key);
    assert.equal(host.forChat(chat.key).length,1);
    const workspace=await facility.open(workspaceDomainSpec);
    assert.equal(workspace.table('workspaces').get('w').path,'/work');
    await workspace.close();
    await (await facility.open(scheduleDomain)).close();
  } finally {
    await host.dispose();
    await backend.close();
    copyFileSync(backup,target);
  }
  assert.equal(JSON.parse(read(target)).tables.sessions.a.bindings[0].chat,chat.key);
});

test('助手标题声明可与宿主内建标题共用同一辅助槽', {skip:!source},async t=>{
  const {Context}=await import(resolve(source,'vendor/cordis/lib/index.js'));
  const {default:AuxiliaryModel}=await import(resolve(source,'packages/llm/auxiliary-model/lib/index.js'));
  const {bindSessionTitleModel}=await import(resolve(source,'packages/session/session-title-llm/lib/index.js'));
  const {installImSessionTitle}=await import('../../packages/assistant-native-im/src/session-title.js');
  const ctx=new Context();
  t.after(()=>ctx.fiber.dispose());
  ctx.provide('llm',{});
  await ctx.plugin(AuxiliaryModel);
  const preference=ctx.auxiliaryModel.registerPreference('session-title',()=>({model:'primary'}));
  t.after(preference);
  const host=await ctx.plugin(child=>{bindSessionTitleModel(child);});
  const assistant=await ctx.plugin(child=>{installImSessionTitle(child);});
  await host.dispose();
  assert.deepEqual(ctx.auxiliaryModel.list().map(row=>row.id),['session-title']);
  await assistant.dispose();
  assert.deepEqual(ctx.auxiliaryModel.list(),[]);
});
