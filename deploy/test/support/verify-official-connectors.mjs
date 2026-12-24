// Offline: node deploy/test/support/verify-official-connectors.mjs --source <DSH checkout> --runtime <DSH node_modules>
// Executes the pinned Connector and platform registrations in Cordis. NOT a
// running DSH Profile: adapter, IM, Satori, storage, credentials and HTTP are fakes.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import ts from 'typescript';
import yaml from 'js-yaml';
import { pin, release } from './official-adapter.mjs';

const {values:{source,runtime}} = parseArgs({options:{source:{type:'string'},runtime:{type:'string'}}});
assert(source && runtime, 'Pass --source <DSH checkout> --runtime <DSH node_modules>');
const env = {PATH:process.env.PATH,GIT_NO_LAZY_FETCH:'1',GIT_NO_REPLACE_OBJECTS:'1',
  GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null'};
const git = (...args)=>execFileSync('git',args,{cwd:source,env,encoding:'utf8'});
assert.equal(git('rev-parse','--verify','HEAD').trim(),pin,'Wrong DSH checkout');
const blob = path=>git('cat-file','blob',pin+':packages/experimental/'+path);
const pkg = JSON.parse(blob('im-bundle/package.json'));
assert.equal(pkg.name,'@deepseek-ai/dsh-im-bundle');
assert.equal(pkg.version,release);
const rows = yaml.load(blob('im-bundle/cordis.patch.yml')).flatMap(row=>row.insert ?? []);
for (const id of ['im-connector','im-connector-lark','im-connector-qq']) {
  const name = '@deepseek-ai/dsh-'+id;
  const manifest = JSON.parse(blob(id+'/package.json'));
  assert.equal(manifest.name,name);
  assert.equal(manifest.version,pkg.version);
  assert.ok(pkg.dependencies[name]);
  if (id!=='im-connector') assert.ok(pkg.dependencies['@deepseek-ai/cordis-plugin-im-adapter-'+id.split('-').at(-1)]);
  assert.deepEqual(rows.filter(row=>row.id===id).map(row=>[row.name,row.isolate.http]),[[name,'im']]);
}
const deps = realpathSync(runtime);
const imports = new Map();
for (const [name,version] of Object.entries({'@deepseek-ai/cordis':'4.2.2-alpha.3','@deepseek-ai/schemastery':'3.20.2-alpha.3',
  '@deepseek-ai/dsh-credentials':pkg.version,'@deepseek-ai/dsh-brand':pkg.version,
  '@deepseek-ai/dsh-storage-domain':pkg.version,zod:'4.6.6'})) {
  const manifest = JSON.parse(readFileSync(join(deps,name,'package.json'),'utf8'));
  assert.equal(manifest.name,name);
  assert.equal(manifest.version,version,name);
  const entry = manifest.exports['.'];
  imports.set(name,pathToFileURL(join(deps,name,entry.import ?? entry.default)).href);
}

// Read immutable Git objects, not working-tree TypeScript. Only the two SDK
// imports are replaced; the registration builds the real adapter config.
registerHooks({
  resolve(id,ctx,next) {
    if (id.startsWith('pinned:/')) return {shortCircuit:true,url:id};
    if (!ctx.parentURL?.startsWith('pinned:/')) return next(id,ctx);
    if (id.startsWith('.')) return {shortCircuit:true,url:new URL(id,ctx.parentURL).href};
    const adapter = /^@deepseek-ai\/cordis-plugin-im-adapter-(lark|qq)$/u.exec(id);
    if (adapter) return {shortCircuit:true,url:'fixture:'+adapter[1]};
    if (id.startsWith('node:')) return next(id,ctx);
    assert.ok(imports.has(id),'Unexpected dependency: '+id);
    return next(imports.get(id),ctx);
  },
  load(url,ctx,next) {
    if (url.startsWith('pinned:/')) return {shortCircuit:true,format:'module',
      source:ts.transpileModule(blob(url.slice('pinned:/'.length)),{
        compilerOptions:{target:ts.ScriptTarget.ES2024,module:ts.ModuleKind.ESNext},
      }).outputText};
    if (!url.startsWith('fixture:')) return next(url,ctx);
    const platform = url.slice('fixture:'.length);
    return {shortCircuit:true,format:'module',source:`
      export const DEFAULT_TOKEN_URL='', AccessToken=class {}, LarkApiError=class {}, resolveBaseUrl=()=>{throw Error()};
      export default {name:'fixture-${platform}',apply(ctx,config) {
        const bot = {id:'${platform}:'+config.appId,platform:config.platform ?? '${platform}',status:1};
        ctx.effect(()=>{ctx.bots.push(bot);return ()=>{ctx.bots.splice(ctx.bots.indexOf(bot),1);};});
      }};`};
  },
});

const {Context} = await import(imports.get('@deepseek-ai/cordis'));
const plugin = id=>import('pinned:/im-connector'+id+'/src/index.ts');
const {ImConnector} = await plugin('');
const ctx = new Context(), records = new Map(), grants = new Map(), rules = new Map();
ctx.provide('bots',[]);
ctx.provide('satori',{});
ctx.provide('http',{post:assert.fail,get:assert.fail});
ctx.provide('im',{sources:{check(){},provide(rule){rules.set(rule.id,rule);return ()=>rules.delete(rule.id);}}});
const bots = {entries:()=>records.entries(),put:(id,v)=>records.set(id,v),delete:id=>records.delete(id)};
ctx.provide('storageDomain',{async open(){return {async close(){},table:()=>bots};}});
ctx.provide('credentials',{
  modifyRecord:async(id,fn)=>grants.set(JSON.stringify(id),await fn()),
  readRecord:id=>grants.get(JSON.stringify(id)),deleteRecord:id=>grants.delete(JSON.stringify(id)),
});
const connector = await ctx.plugin(ImConnector);
const lark = await ctx.plugin(await plugin('-lark')), qq = await ctx.plugin(await plugin('-qq'));
const im = ctx.imConnector, stored = [];
assert.deepEqual(im.platforms().sort(),['lark','qq']);
for (const [platform,appId,options,product] of [
  ['lark','a1',{},'feishu'],['lark','a2',{platform:'lark'},'lark'],['qq','123',{},'qq'],
]) {
  const row = await im.create({platform,appId,options,access:{users:['test'],chats:[],writable:true},
    label:'test',secret:'fixture-only'});
  assert.deepEqual(row.options,options);
  assert.equal(row.satoriId,platform+':'+appId);
  assert.equal(rules.get('im-connector:'+row.id).bot,row.satoriId);
  assert.equal(im.state(row.id).kind,'running');
  assert.equal(ctx.bots.find(b=>b.id===row.satoriId).platform,product);
  assert.equal(row.externalTransport,undefined);
  stored.push(row);
}
// Product is adapter configuration, not another Connector namespace.
await assert.rejects(im.create({platform:'lark',appId:stored[0].appId,options:{platform:'lark'},
  access:stored[0].access,label:'same application',secret:'fixture-only'}),{code:'conflict'});
assert.equal(records.size,stored.length);
assert.equal(grants.size,stored.length);
await lark.dispose();
for (const row of stored.slice(0,2)) {
  assert.equal(im.get(row.id).enabled,true);
  assert.equal(im.state(row.id).kind,'unavailable');
  assert.equal(rules.get('im-connector:'+row.id).bot,row.satoriId);
}
await im.update(stored[2].id,{enabled:false});
assert.equal(im.state(stored[2].id).kind,'stopped');
assert.equal(rules.has('im-connector:'+stored[2].id),false);
assert.equal(rules.size,2);
assert.equal(ctx.bots.length,0);
await qq.dispose();
await connector.dispose();
assert.equal(rules.size,0);
// Reopen stock Connector over the same fixture tables. Product and source
// survive independently; a disabled QQ bot stays stopped until enabled.
const reopened = await ctx.plugin(ImConnector);
for (const [i,row] of stored.entries()) {
  assert.equal(ctx.imConnector.get(row.id).satoriId,row.satoriId);
  assert.equal(ctx.imConnector.state(row.id).kind,i===2?'stopped':'unavailable');
}
const larkAgain = await ctx.plugin(await plugin('-lark')), qqAgain = await ctx.plugin(await plugin('-qq'));
await ctx.imConnector.update(stored[2].id,{enabled:true});
assert.equal(ctx.bots.length,stored.length);
for (const row of stored) {
  assert.equal(ctx.imConnector.state(row.id).kind,'running');
  assert.equal(rules.get('im-connector:'+row.id).bot,row.satoriId);
  assert.equal(ctx.bots.find(b=>b.id===row.satoriId).platform,row.platform==='qq'?'qq':row.options.platform ?? 'feishu');
}
await larkAgain.dispose();
await qqAgain.dispose();
await reopened.dispose();
assert.equal(rules.size,0);
assert.equal(ctx.bots.length,0);
console.log('PASS',pin,'official Feishu/Lark and QQ registration, source, product identity, withdrawal, disable and reopen (mock adapters)');
