import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {copyFileSync,mkdirSync,mkdtempSync,readFileSync,renameSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {test} from 'node:test';
import yaml from 'js-yaml';
import {normalizeProfileBundles} from '../profile-bundles.mjs';
import {measureManagedProfile} from '../profile-preflight.mjs';

const repo=resolve(import.meta.dirname,'../..');
const im='@deepseek-ai/dsh-im-bundle';
const catalog=JSON.parse(readFileSync(join(repo,'deploy/plugin-catalog.json'),'utf8'));

function fixture(t,flavor='full') {
  const home=mkdtempSync(join(tmpdir(),'managed-profile-proof-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const profile=join(home,'profiles/assistant'), modules=join(profile,'node_modules');
  for(const [name,paths] of [
    ['assistant-core-bundle',['package.json','cordis.patch.yml','generated/preset-standard.patch.yml']],
    ...(flavor==='full'?[['assistant-bundle',['package.json','cordis.patch.yml']]]:[]),
    ['assistant-native-im',['package.json','src/index.js','src/transport.js']],
  ]) {
    for(const path of paths) {
      const file=join(modules,'@junjiangao',name,path);
      mkdirSync(dirname(file),{recursive:true});
      copyFileSync(join(repo,'packages',name,path),file);
    }
  }
  const manifest=normalizeProfileBundles({name:'offline-profile',private:true},{flavor,repo,protocol:'file'});
  const save=()=>writeFileSync(join(profile,'package.json'),JSON.stringify(manifest));
  save();
  const native=join(modules,im);
  mkdirSync(native,{recursive:true});
  writeFileSync(join(native,'package.json'),JSON.stringify({name:im,version:manifest.dependencies[im],
    dsh:{bundle:{patch:'./cordis.patch.yml'}}}));
  writeFileSync(join(native,'cordis.patch.yml'),yaml.dump([{insert:catalog.nativeIm}]));
  return {home,profile,modules,native,manifest,save};
}

test('the managed entry reports installed fingerprints without the user layer or local paths',t=>{
  const f=fixture(t);
  writeFileSync(join(f.profile,'cordis.patch.yml'),'# local fixture text\n[]\n');
  const cmd=()=>execFileSync(process.execPath,[join(repo,'deploy/profile-preflight.mjs'),
    '--measure-managed',f.home,repo],{encoding:'utf8'});
  const raw=cmd(), first=JSON.parse(raw);
  assert.equal(first.schema,1);
  assert.equal(first.dsh,f.manifest.dependencies[im]);
  assert.equal(first.flavor,'full');
  assert.equal(first.instancePatchSha256,null);
  assert.equal(Object.keys(first.files).length,10);
  assert.equal(raw,cmd());
  assert.doesNotMatch(raw,/local fixture text|managed-profile-proof|profiles\/assistant/u);
  writeFileSync(join(f.profile,'cordis.patch.yml'),'# changed fixture layer\n[]\n');
  const next=JSON.parse(cmd());
  assert.notEqual(first.profilePatchSha256,next.profilePatchSha256);
  assert.deepEqual(first.files,next.files);
});

test('requires a real file: Profile and matching IM and Assistant entry bytes',t=>{
  const f=fixture(t,'core');
  assert.equal(measureManagedProfile(f.home,repo).flavor,'core');
  const core='@junjiangao/assistant-core-bundle', declared=f.manifest.dependencies[core];
  f.manifest.dependencies[core]=declared.replace(/^file:/u,'link:');f.save();
  assert.throws(()=>measureManagedProfile(f.home,repo),/file: 快照/u);
  f.manifest.dependencies[core]=declared;f.save();
  const dir=join(f.modules,'@junjiangao','assistant-native-im');
  renameSync(dir,dir+'-offline');
  symlinkSync(join(repo,'packages/assistant-native-im'),dir,'dir');
  assert.throws(()=>measureManagedProfile(f.home,repo),/不在此 Profile/u);
  rmSync(dir);renameSync(dir+'-offline',dir);
  const entry=join(dir,'src/index.js');
  writeFileSync(entry,'// locally different measured entry\n');
  assert.throws(()=>measureManagedProfile(f.home,repo),/已安装文件与候选源码不符/u);
  copyFileSync(join(repo,'packages/assistant-native-im/src/index.js'),entry);
  writeFileSync(join(f.native,'cordis.patch.yml'),'[]\n');
  assert.throws(()=>measureManagedProfile(f.home,repo),/原生 IM 插件行不匹配/u);
});
