// Optional offline check:
// node deploy/test/support/assistant-profile-layout.mjs <installed dsh lib/bin.js> <pinned dsh-im-bundle root>
// Calls the official config-only composer, NOT the profile boot path.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import { EXPRESSION_SCHEMA } from '../../plugin-bundles.mjs';
import { normalizeProfileBundles } from '../../profile-bundles.mjs';
import { readBaseline } from '../../runtime-utils.mjs';

const root=fileURLToPath(new URL('../../../',import.meta.url));
const baseline=readBaseline(join(root,'deploy','gen-preset.mjs'));
const entry=realpathSync(process.argv[2]);
const officialIm=realpathSync(process.argv[3]);
const installed=JSON.parse(readFileSync(join(dirname(entry),'..','package.json'),'utf8'));
const im=JSON.parse(readFileSync(join(officialIm,'package.json'),'utf8'));
assert.equal(installed.name,'@deepseek-ai/dsh');
assert.equal(installed.version,baseline);
assert.equal(im.name,'@deepseek-ai/dsh-im-bundle');
assert.equal(im.version,baseline);
const resolveFromCli=createRequire(entry).resolve;
for (const name of ['@deepseek-ai/dsh-base','@deepseek-ai/dsh-web-app']) {
  const manifest=JSON.parse(readFileSync(resolveFromCli(name+'/package.json'),'utf8'));
  assert.equal(manifest.name,name);
  assert.equal(manifest.version,baseline,name);
}

const scratch=mkdtempSync(join(tmpdir(),'assistant-profile-config-'));
const home=join(scratch,'dsh'), profile=join(home,'profiles','assistant'), modules=join(profile,'node_modules');
try {
  for(const name of ['@deepseek-ai','@junjiangao']) mkdirSync(join(modules,name),{recursive:true});
  const manifest=normalizeProfileBundles({name:'assistant-layout-fixture',private:true},
    {flavor:'full',repo:root,protocol:'link'});
  writeFileSync(join(profile,'package.json'),JSON.stringify(manifest));
  symlinkSync(officialIm,join(modules,'@deepseek-ai','dsh-im-bundle'),'dir');
  for(const name of ['assistant-core-bundle','assistant-bundle']) {
    symlinkSync(join(root,'packages',name),join(modules,'@junjiangao',name),'dir');
  }
  const env={HOME:scratch,DSH_HOME:home,XDG_CONFIG_HOME:join(scratch,'config'),
    XDG_DATA_HOME:join(scratch,'data'),XDG_RUNTIME_DIR:join(scratch,'run'),PATH:'/usr/bin:/bin',CI:'1'};
  const dump=execFileSync(process.execPath,[entry,'--profile','assistant','--dump-config'],
    {cwd:scratch,env,encoding:'utf8',timeout:15000,maxBuffer:1024*1024});
  const rows=yaml.load(dump,{schema:EXPRESSION_SCHEMA});
  assert.ok(Array.isArray(rows));
  const unique=id=>{
    const found=rows.filter(row=>row.id===id);
    assert.equal(found.length,1,id);
    return found[0];
  };
  for (const id of ['im','im-connector','im-connector-lark','im-connector-qq','assistant-native-im',
    'channel-telegram','channel-wecom','channel-discord','webserver','schedule','session-persistence-jsonl']) {
    unique(id);
  }
  // dsh-web-app/cua.patch.yml: the dump keeps !!js as text. Check the
  // platform and service gates, never evaluate expressions or boot CUA.
  const ui=unique('ui-cua'), runtime=unique('cua-runtime');
  assert.equal(ui.name,'@deepseek-ai/dsh-cua');
  assert.equal(ui.config?.enabled,undefined,'a new profile must not opt into Computer Use');
  assert.deepEqual(ui.disabled,{__jsExpr:"process.platform !== 'darwin' && process.platform !== 'win32'"});
  assert.equal(runtime.name,'@deepseek-ai/dsh-cua/runtime-group');
  assert.equal(runtime.group,true);
  assert.deepEqual(runtime.config.map(row=>row.id),[
    'cua-provider-registry','cua-macos','cua-windows','frame-forwarding','app-cast','cua-animations',
  ]);
  for (const row of runtime.config) {
    assert.deepEqual(row.inject,['cuaEnabled'],row.id);
  }
  for (const [id,platform] of [['cua-macos','darwin'],['cua-windows','win32']]) {
    const provider=runtime.config.find(row=>row.id===id);
    assert.equal(provider.name,'@deepseek-ai/dsh-'+id);
    assert.deepEqual(provider.disabled,{__jsExpr:"process.platform !== '"+platform+"'"},id);
    assert.deepEqual(provider.config,{agentPreset:'ptc'},id);
  }
  assert.doesNotMatch(dump,/^\s*startHeldForHandover:/mu,
    'the production composition must not pick up a candidate-only setting');
  // The profile links borrow bundle source. Audit only entries written
  // into the sandbox, never walk through those symlinks.
  assert.deepEqual(readdirSync(home),['profiles']);
  assert.deepEqual(readdirSync(join(home,'profiles')),['assistant']);
  assert.deepEqual(readdirSync(profile).sort(),['cordis.yml','node_modules','package.json']);
  console.log('PASS: full assistant profile composes with stock DSH '+baseline+
    '; one IM/Connector, five adapters, CUA declarations gated, no candidate flags and no plugin boot.');
} finally {
  rmSync(scratch,{recursive:true,force:true});
}
