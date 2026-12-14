// Optional, offline source regression (not part of the default test glob):
// node deploy/test/support/native-supervisor-store.mjs <clean pinned DSH git checkout> [dependency root]
// Dependency root resolves cordis, schemastery, dsh-brand and zod if the
// source tree has no install. No DSH server, account, model or network.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks, stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createNativeSupervisor } from '../../native-supervisor.mjs';
import { boot as oldHost } from './native-supervisor-worker.mjs';
import { boot as newHost } from './native-supervisor-next.mjs';

const pinned='3c8592f5417a5cb74e52832ac656260f3a3b58ee';
const pin={build:'c'.repeat(64),dsh:'0.3.0-rc.2'};
const old={...pin,assistant:'commit:'+'a'.repeat(40)};
const next={...pin,assistant:'release:v1@sha256:'+'b'.repeat(64)};

async function loadStore({source,deps,kind},directory) {
  const root=pathToFileURL(join(source,'packages')+'/').href;
  const entry=name=>root+'storage/'+name+'/src/index.ts';
  registerHooks({
    resolve(specifier,context,resolve) {
      if (context.parentURL?.startsWith(root)) {
        if (specifier==='@deepseek-ai/dsh-storage') return resolve(entry('storage'),context);
        if (specifier==='@deepseek-ai/dsh-storage-domain') return resolve(entry('storage-domain'),context);
        if (deps && !specifier.startsWith('.')) {
          return resolve(specifier,{...context,parentURL:pathToFileURL(join(deps,'package.json')).href});
        }
      }
      return resolve(specifier,context);
    },
    load(url,context,load) {
      if (!url.startsWith(root) || !url.endsWith('.ts')) return load(url,context);
      return {format:'module',shortCircuit:true,
        source:stripTypeScriptTypes(readFileSync(new URL(url),'utf8'),{mode:'transform'})};
    }
  });
  const {ImStore}=await import(root+'experimental/im/src/store.ts');
  const {DomainFacility}=await import(entry('storage-domain'));
  const {BackendRegistry}=await import(entry('storage'));
  const driver=await import(entry('storage-'+kind));
  const backend=kind==='json'?new driver.JsonStorageBackend(join(directory,'json'))
    :new driver.SqliteStorageBackend({path:join(directory,'im.sqlite'),journalMode:'wal'});
  const ctx={storage:{backend:new BackendRegistry()},emit(){}};
  const unregister=ctx.storage.backend.register(kind,backend);
  ctx.storageDomain=new DomainFacility(ctx,{backend:kind});
  const store=new ImStore(ctx,{maxRecords:20});
  await store.start();
  return {store,async close(){await store.dispose();unregister();await backend.close();}};
}

// Only the storage paths under test are native. Lifecycle, connector, account
// inventory and agent observations remain the separate offline stand-ins.
export async function bootStore(input,settings) {
  const host=await (settings.next?newHost:oldHost)(input);
  const {store,close}=await loadStore(settings,input.directory);
  const bot='telegram:1';
  host.ctx.im.getReceivedEvent=(id,key)=>store.event(id+'|'+key);
  const prior=input.mode==='prepare'?[]:input.generation==='old'?[]:
    input.generation==='new'?['old']:['old','new'];
  for (const [index,id] of prior.entries()) {
    const receipt=host.ctx.im.getReceivedEvent(bot,id);
    assert.equal(receipt.message,bot+'|'+id);
    assert.equal(store.get(receipt.message).seq,index+1);
    assert.equal(store.get(receipt.message).text,id);
  }
  assert.deepEqual(store.pending(),[]);
  if (!prior.length) assert.equal(store.event(bot+'|old'),undefined);
  const open=host.open, stop=host.close;
  host.open=async()=>{
    assert.equal(await open(),true);
    const text=input.generation, key=bot+'|'+text;
    assert.equal(store.event(key),undefined);
    const chat={key:bot+'|room',bot,ref:{id:'room',type:'direct'},source:'im-connector:0'};
    const message=await store.put({key,chat,text,content:[],sender:{id:'user'},via:'platform'},'pending');
    assert.equal(message.seq,prior.length+1);
    await store.remember(key,{message:key,receivedAt:Date.now(),digest:createHash('sha256').update(text).digest('hex')});
    await store.settle(key,{kind:'handled',by:'fixture'});
    assert.deepEqual(store.pending(),[]);
    return true;
  };
  host.close=async()=>{await close();return stop();};
  return host;
}

async function exercise(source,deps,kind) {
  const directory=mkdtempSync(join(tmpdir(),'native-im-store-'));
  const modules=mkdtempSync(join(tmpdir(),'native-im-artifacts-'));
  // Wrap only fixed test settings; the candidate gets no live directory.
  const artifacts=[old,next].map((identity,i)=>{
    const module=join(modules,'fixture-'+i+'.mjs');
    const settings={source,deps,kind,next:i===1};
    writeFileSync(module,'import {bootStore} from '+JSON.stringify(import.meta.url)+';\n'+
      'export const boot=input=>bootStore(input,'+JSON.stringify(settings)+');\n');
    return {...identity,module};
  });
  const host=createNativeSupervisor({directory,artifacts});
  try {
    const to={...next,generation:'new'};
    for (const target of [{...old,generation:'old'},to,{...old,generation:'readback'}]) {
      const {generation}=target;
      await host.claim(target);
      assert.equal((await host.owner()).held,true);
      if (generation!=='readback') {
        await host.open(generation);
        if (generation==='old') assert.equal((await host.prepare(to)).ready,true);
        await host.fence(generation);
        assert.equal(await host.waitIdle(generation,1000),true);
        assert.equal((await host.settle(generation)).settled,true);
      }
      await host.release(generation);
      assert.equal(await host.owner(),null);
    }
    console.log('PASS: '+kind+' ImStore receipt and sequence readback in a fresh held process');
  } finally {
    await host.close();
    for (const dir of [modules,directory]) rmSync(dir,{recursive:true,force:true});
  }
}

if (process.argv[1]===import.meta.filename) {
  const source=realpathSync(process.argv[2]);
  const deps=process.argv[3]?realpathSync(process.argv[3]):undefined;
  const git=(...args)=>execFileSync('git',['-C',source,...args],{encoding:'utf8'}).trim();
  assert.equal(git('rev-parse','HEAD'),pinned);
  assert.equal(git('status','--porcelain','--','packages/experimental/im/src','packages/storage'),'');
  for (const kind of ['json','sqlite']) await exercise(source,deps,kind);
}
