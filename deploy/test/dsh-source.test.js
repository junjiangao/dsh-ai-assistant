import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {join,resolve} from 'node:path';
import {test} from 'node:test';
import {runInNewContext} from 'node:vm';
import {normalizeProfileBundles} from '../profile-bundles.mjs';
import {checkNativeBundle} from '../profile-preflight.mjs';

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
    assert.equal(get('auxiliary-model-session-title').config.model,'primary');
    assert.equal(get('tool-session-control').disabled,true);
    const plugins=get('preset-standard').config.plugins;
    assert.equal(plugins.some(p=>p.id==='progress-updates'),true);
    assert.equal(plugins.some(p=>['workflow','tool-workflow','persona'].includes(p.id)),false);
    assert.equal(plugins.find(p=>p.id==='tool-plugin-manager').disabled,true);
    for(const id of ['assistant-tasks','assistant-stt','channel-telegram','channel-discord','channel-wecom']){
      assert.deepEqual(get(id).disabled,flavor==='core'?true:get('assistant-native-im').disabled);
    }
  }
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
