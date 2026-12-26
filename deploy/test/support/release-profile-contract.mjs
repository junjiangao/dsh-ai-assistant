// Optional Linux regression from a trusted, committed checkout (not under /tmp):
// node deploy/test/support/release-profile-contract.mjs <stock dsh lib/bin.js> <stock dsh-im-bundle root> <locally built dsh-assistant> [<pnpm executable> <offline store> <metadata cache home>]
// Real: release builder, Rust install and upgrade preflight, stock dsh plugin
// commands and config composition. Downloads and systemctl are local doubles.
// Supply the optional pnpm inputs to install and measure actual file: packages
// from an existing cache; otherwise materialize only bundle declarations.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import yaml from 'js-yaml';
import { EXPRESSION_SCHEMA } from '../../plugin-bundles.mjs';
import { measureManagedProfile } from '../../profile-preflight.mjs';
import { bundleFreshness } from '../../runtime-utils.mjs';

const read=file=>readFileSync(file,'utf8');
const json=file=>JSON.parse(read(file));
const sha=file=>createHash('sha256').update(readFileSync(file)).digest('hex');
assert.ok([5,8].includes(process.argv.length),'expected stock DSH, IM bundle, Rust CLI and optional pnpm/cache inputs');
const [entry,im,cli,pnpm,store,cache]=process.argv.slice(2).map(p=>realpathSync(p));
const root=realpathSync(join(import.meta.dirname,'../../..'));
assert.equal(process.platform,'linux');
assert.ok(!/^\/(?:tmp|var\/tmp|run\/user)\//u.test(root),'use a persistent path as required by install.sh');
const pin='0.4.0-alpha.2', version='v0.0.1';
const core='@junjiangao/assistant-core-bundle', full='@junjiangao/assistant-bundle', official='@deepseek-ai/dsh-im-bundle';
const base='@deepseek-ai/dsh-base', web='@deepseek-ai/dsh-web-app';
for (const [name,path] of [['@deepseek-ai/dsh',join(dirname(entry),'../package.json')],[official,join(im,'package.json')],
  ...[base,web].map(name=>[name,createRequire(entry).resolve(name+'/package.json')])]) {
  const pkg=json(path);
  assert.deepEqual([pkg.name,pkg.version],[name,pin]);
}
const tmp=mkdtempSync(join(root,'.release-profile-'));
try {
  const home=join(tmp,'instance'), repo=join(home,'repo'), profile=join(home,'profiles/assistant');
  const source=join(tmp,'src'), out=join(source,'dist/release'), user=join(tmp,'user');
  const prefix=join(tmp,'tools/aliases/default'), bin=join(prefix,'bin'), dsh=join(bin,'dsh');
  for(const dir of [user,bin,join(prefix,'lib/node_modules/@deepseek-ai')]) mkdirSync(dir,{recursive:true});
  const shim=(name,body)=>writeFileSync(join(bin,name),'#!/bin/bash\nset -eu\n'+body+'\n',{mode:0o755});
  // One isolated npm-style prefix. Keep even the rendered service PATH on
  // our bin: install.sh resolves Node via the fnm default alias when present.
  symlinkSync(process.execPath,join(bin,'node'));
  symlinkSync(entry,dsh);
  symlinkSync(join(dirname(entry),'..'),join(prefix,'lib/node_modules/@deepseek-ai/dsh'),'dir');
  const env={HOME:user,XDG_CONFIG_HOME:join(user,'.config'),TMPDIR:tmp,PATH:bin+':/usr/bin:/bin',
    FNM_DIR:join(tmp,'tools'),npm_config_prefix:prefix,DSH_BIN:dsh,ASSISTANT_HOME:home,
    GIT_NO_LAZY_FETCH:'1',GIT_ALLOW_PROTOCOL:'file',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',
    COREPACK_ENABLE_NETWORK:'0',npm_config_offline:'true',DSH_ASSISTANT_RELEASE_API_URL:'fixture:release',
    ...(pnpm?{REAL_PNPM:pnpm,PNPM_STORE:store,XDG_CACHE_HOME:cache}:{CI:'1'}),
    OUT:out,IM:im,YAML:realpathSync(join(root,'node_modules/js-yaml')),LOG:join(tmp,'calls')};
  const opts={cwd:tmp,env,encoding:'utf8',timeout:30000};
  const run=(bin,...args)=>execFileSync(bin,args,opts);
  // Clean local clone: never include a developer's untracked files in an archive.
  const commit=run('git','-C',root,'rev-parse','HEAD').trim();
  run('git','-c','init.defaultBranch=main','clone','--quiet','--local','--shared','--no-checkout',root,source);
  run('git','-C',source,'checkout','--quiet','--detach',commit);
  const asset='dsh-assistant-linux-'+({x64:'x86_64',arm64:'aarch64'}[process.arch]??assert.fail(process.arch));
  copyFileSync(cli,join(tmp,asset));
  run(process.execPath,join(source,'deploy/build-release.mjs'),'--version',version,'--out-dir',out,'--cli-asset',join(tmp,asset));
  const manifest=json(join(out,'release-manifest.json')), {tarball}=manifest;
  assert.equal(tarball.name,'dsh-ai-assistant-'+version+'.tar.gz');
  assert.deepEqual([manifest.commit,manifest.version,manifest.dshBaseline,manifest.dshChannel],[commit,version,pin,'alpha']);
  assert.equal(tarball.sha256,sha(join(out,tarball.name)));
  assert.equal(manifest.cliAssets[0].sha256,sha(cli));
  const assistant=join(bin,'dsh-assistant');
  copyFileSync(join(out,asset),assistant);
  assert.equal(sha(assistant),sha(cli));
  writeFileSync(join(out,'release.json'),JSON.stringify({tag_name:version,assets:['release-manifest.json',tarball.name]
    .map(name=>({name,browser_download_url:'fixture:'+name}))}));

  // Only the three local release assets and the installer's exact commands.
  shim('curl',`echo "curl \${!#}" >> "$LOG"
case "\${!#}" in
  fixture:release) cat "$OUT/release.json";;
  fixture:release-manifest.json) cat "$OUT/release-manifest.json";;
  fixture:${tarball.name}) test "$2" = -o; cp "$OUT/${tarball.name}" "$3";;
  *) exit 31;;
esac`);
  shim('systemctl',`echo "systemctl $*" >> "$LOG"
case "$*" in
  "--user daemon-reload"|"--user enable dsh-assistant-reconcile-boot.service"|"--user enable dsh-assistant.service") ;;
  *) exit 33;;
esac`);
  shim('pnpm',`echo "pnpm $*" >> "$LOG"
repo="$ASSISTANT_HOME/repo"
profile="$ASSISTANT_HOME/profiles/assistant"
if [ -n "\${REAL_PNPM:-}" ]; then
  case "$*" in
    --version) exec "$REAL_PNPM" --version;;
    "--dir $repo install --frozen-lockfile") mkdir -p "$repo/node_modules"; ln -s "$YAML" "$repo/node_modules/js-yaml"; exit 0;;
    "add file:$repo/packages/assistant-bundle"|install)
      test "$PWD" = "$profile"
      exec "$REAL_PNPM" "$@" --offline --ignore-scripts --store-dir "$PNPM_STORE";;
    *) exit 32;;
  esac
fi
case "$*" in
  --version) echo 12.25.1;;
  "--dir $repo install --frozen-lockfile") mkdir -p "$repo/node_modules"; ln -s "$YAML" "$repo/node_modules/js-yaml";;
  "add file:$repo/packages/assistant-bundle")
    test "$PWD" = "$profile"
    node -e 'const p=require("./package.json");p.dependencies["${full}"]=process.argv[1];require("fs").writeFileSync("package.json",JSON.stringify(p))' "$2"
    mkdir -p node_modules/@junjiangao
    cp -R "$repo/packages/assistant-bundle" node_modules/@junjiangao/;;
  install)
    test "$PWD" = "$profile"
    cp -R "$repo/packages/assistant-core-bundle" node_modules/@junjiangao/
    mkdir -p node_modules/@deepseek-ai
    ln -s "$IM" node_modules/${official};;
  *) exit 32;;
esac`);
  const target=out=>{
    const plans=Array.from(out.matchAll(/^upgrade: target-plan (.+)$/gmu));
    assert.equal(plans.length,1,out);
    return JSON.parse(plans[0][1]);
  };
  function refuse(...args) {
    const result=spawnSync(assistant,['upgrade','--channel-online',...args],opts);
    assert.ifError(result.error);
    assert.ok(result.status>0,result.stderr);
    assert.match(result.stderr,/未停服/u);
    assert.deepEqual(target(result.stdout),{schema:1,mode:'channel-online',executable:false,reason:'native_im_handover_unsupported'});
  }
  refuse('--dry-run','--check-target');
  refuse('--maintenance','--sync');
  assert.ok(!existsSync(home) && !existsSync(env.LOG));
  run(assistant,'install','--channel','stable');
  const state=json(join(home,'run/channel.json'));
  assert.deepEqual([state.installMode,state.channel,state.currentCommit,state.currentVersion,state.currentSha256],
    ['cli','stable',commit,version,tarball.sha256]);
  assert.ok(!existsSync(join(repo,'.git')));
  for (const name of ['check-profile-bundles.mjs','migrate-im-sessions.mjs','migrate-rc4-snapshot.mjs']) {
    assert.equal(sha(join(repo,'deploy',name)),sha(join(source,'deploy',name)),name);
  }
  assert.ok(existsSync(join(profile,'cordis.patch.yml')) && existsSync(join(profile,'pnpm-workspace.yaml')));
  const pkg=json(join(profile,'package.json'));
  assert.deepEqual(pkg.dsh.profile.bundles,[base,web,official,core,full]);
  assert.deepEqual(pkg.dependencies,{[official]:pin,[core]:'file:'+join(repo,'packages/assistant-core-bundle'),
    [full]:'file:'+join(repo,'packages/assistant-bundle')});
  if(pnpm) {
    run(process.execPath,join(repo,'deploy/check-profile-bundles.mjs'),entry,pin,profile,tmp);
    const proof=measureManagedProfile(home,repo);
    assert.deepEqual([proof.dsh,proof.flavor],[pin,'full']);
    assert.equal(bundleFreshness({home,repoRoot:repo}).state,'fresh');
    const inputs=manifest.profileInputs;
    assert.equal(inputs.schema,1);
    for(const [path,digest] of Object.entries(inputs.files)) assert.equal(sha(join(repo,path)),digest,path);
    let matched=0;
    for(const [name,digest] of Object.entries(proof.files)) {
      if(!name.startsWith('@junjiangao/')) continue;
      assert.equal(inputs.files[name.replace(/^@junjiangao\//u,'packages/')],digest,name);
      matched++;
    }
    assert.equal(matched,8);
  }
  const units=join(env.XDG_CONFIG_HOME,'systemd/user'), unit=read(join(units,'dsh-assistant.service')).split('\n');
  assert.deepEqual(unit.filter(row=>row.startsWith('ExecStart=')),['ExecStart="'+assistant+'" run --home "'+home+'"']);
  for (const line of ['ExecStartPre='+repo+'/deploy/bin/identity-snapshot.sh','WorkingDirectory='+home+'/workspace',
    'Environment=DSH_HOME='+home,'Environment=ASSISTANT_HOME='+home,'Restart=on-failure']) assert.ok(unit.includes(line),line);
  assert.match(read(join(units,'dsh-assistant.service.d/50-upgrade-gate.conf')),/__upgrade-admit/u);
  const dump=execFileSync(dsh,['--profile','assistant','--dump-config'],{...opts,env:{...env,DSH_HOME:home}});
  const rows=yaml.load(dump,{schema:EXPRESSION_SCHEMA});
  const unique=id=>{const matches=rows.filter(row=>row.id===id);assert.equal(matches.length,1,id);return matches[0];};
  for (const id of ['im','im-connector','assistant-native-im','channel-telegram','channel-wecom','channel-discord',
    'im-connector-lark','im-connector-qq','session-persistence-jsonl']) unique(id);
  assert.equal(unique('storage-domain').config.backend,'json');
  assert.equal(unique('session-search-sqlite').config.warmup,true);
  assert.equal(unique('workspace-files').name,'@deepseek-ai/dsh-api-workspace-files');
  assert.equal(unique('session-query-sqlite').config.openAt,'first-search');
  assert.match(unique('session-query-sqlite').config.path.__jsExpr,/\/storages\/session-query\.sqlite/u);
  assert.doesNotMatch(dump,/^\s*startHeldForHandover:/mu);
  // Explicit --repo avoids discovering the developer checkout above tmp.
  const plan=target(run(assistant,'--repo',repo,'upgrade','--dry-run','--check-target','--no-upgrade-dsh','--no-systemd'));
  assert.deepEqual([plan.mode,plan.executable,plan.dshPin,plan.currentDsh,plan.source],['maintenance',true,pin,pin,'npm']);
  assert.deepEqual(plan.target,{kind:'release',tag:version,sha256:tarball.sha256});
  const calls=read(env.LOG);
  assert.deepEqual(calls.split('\n').filter(row=>row.startsWith('systemctl ')),['systemctl --user daemon-reload',
    'systemctl --user enable dsh-assistant-reconcile-boot.service','systemctl --user enable dsh-assistant.service']);
  // Include the lock, service units and all installed files, but never
  // descend into the borrowed npm/development packages through links.
  function tree(path) {
    const stat=lstatSync(path,{bigint:true});
    return [stat.ino,stat.ctimeNs,stat.size,stat.isDirectory()?
      readdirSync(path).sort().map(child=>[child,tree(join(path,child))]):null];
  }
  const snapshot=()=>[tree(home),tree(user),read(env.LOG)];
  const before=snapshot();
  refuse('--maintenance','--sync');
  assert.deepEqual(snapshot(),before);
  assert.equal(sha(join(out,tarball.name)),tarball.sha256);
  for(const file of ['upgrade-transaction','upgrade-result.json']) {
    assert.ok(!existsSync(join(home,'run',file)),file);
  }
  console.log('PASS: local release '+commit+' / '+tarball.sha256+'; stock DSH '+pin+
    ' config only, rendered managed service, maintenance preflight, online refused. '+
    (pnpm ? 'Real offline Profile dependencies, 8 actual installed files match the release.' : 'Mock Profile materialization.')+
    ' Mock curl and systemctl.');
} finally {
  rmSync(tmp,{recursive:true,force:true});
}
