import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createResidentIngress } from '../../packages/assistant-native-im/src/resident-ingress.js';
import { handover } from '../native-handover.mjs';
import { createNativeSupervisor } from '../native-supervisor.mjs';
import { openRustHandoverCheckpoint } from '../rust-handover-checkpoint.mjs';

const dsh='0.4.0-alpha.1', build='c'.repeat(64);
const from={generation:'old',dsh,build,assistant:'commit:'+'a'.repeat(40)};
const to={generation:'new',dsh,build,assistant:'release:v1@sha256:'+'b'.repeat(64)};
const account={bot:'telegram:1',source:'im-connector:0',revision:'revision-0'};
const mockPackage=name=>fileURLToPath(new URL('./support/'+name+'.mjs',import.meta.url));

/**
 * Native supervisor and worker lifetimes are real OS processes. The
 * supervisor fixtures stand in for DSH/Satori and the resident hook stands
 * in for a full platform implementation. No live accounts or installed
 * store are used. The bounded-media IPC mode is intentionally not used as
 * proof of complete production account compatibility.
 */
async function combine(t) {
  const home=mkdtempSync(join(tmpdir(),'dsh-combined-handover-'));
  const journal=join(home,'run','upgrade-transaction');
  mkdirSync(journal,{recursive:true,mode:0o700});
  const ingress=createResidentIngress({directory:home,accounts:[account],retentionMs:60_000});
  const events=[], born=new Map();
  let platform, rust;
  const supervisor=createNativeSupervisor({
    directory:dirname(journal),
    artifacts:[
      {...from,module:mockPackage('native-supervisor-worker')},
      {...to,module:mockPackage('native-supervisor-next')},
    ].map(({generation,...artifact})=>artifact),
    bind(generation,child) {
      born.set(generation,child.pid);
      ingress.attach(generation,{
        account,
        ready:()=>typeof child.pid==='number' && child.exitCode===null && child.signalCode===null,
        async accept(frame) {
          // Mock for the native durable receipt, not for the process lease.
          events.push([generation,frame.id]);
          return {source:account.source,bot:account.bot,eventId:frame.eventId};
        },
      });
    },
  });
  t.after(async()=>{
    try {await rust?.close().catch(()=>{});await supervisor.close();}
    finally {await ingress.close();rmSync(home,{recursive:true,force:true});}
  });
  await ingress.start(account,hooks=>{
    platform=hooks;
    return {
      async start(){hooks.status('online');},
      async stop(){},
      async send(){throw Error('no external platform target in fixture');},
    };
  });
  assert.equal(await supervisor.claim(from),true);
  assert.equal(await supervisor.open(from.generation),true);
  await ingress.resumeVerified(from.generation,()=>true);
  const first=await supervisor.owner();
  assert.equal(first.writer.pid,born.get('old'));
  const observed={
    ...supervisor,
    async claim(target) {
      if(target.generation==='new') await platform.emit({
        id:'held',eventId:'platform:held',chat:{id:'one',type:'direct'},sender:{id:'operator'},text:'ordinary message',
      });
      return await supervisor.claim(target);
    },
  };
  return {
    ingress, observed, supervisor, home, journal, events, born, first,
    useRust(binary) {rust=openRustHandoverCheckpoint({home,binary});return rust;},
  };
}

async function verifyActivated(t,f,result) {
  assert.deepEqual(result,{status:'activated',generation:to.generation,assistant:to.assistant});
  const active=await f.supervisor.owner();
  assert.equal(active.writer.pid,f.born.get('new'));
  assert.notEqual(active.writer.pid,f.first.writer.pid);
  assert.equal(active.writer.ino,f.first.writer.ino);
  assert.notEqual(active.writer.nonce,f.first.writer.nonce);
  assert.equal(active.held,false);
  await t.waitFor(()=>assert.equal(f.ingress.snapshot().pending,0));
  assert.deepEqual(f.events,[['new','held']]);
}

test('coordinator changes a real supervised writer and only then dispatches the held message',{timeout:15000},async t=>{
  const f=await combine(t);
  const result=await handover({ingress:f.ingress,supervisor:f.observed,journal:f.journal,from,to});
  await verifyActivated(t,f,result);
  assert.equal(existsSync(f.journal),false);
  assert.equal(JSON.parse(readFileSync(join(f.home,'run','native-handover-last.json'),'utf8')).phase,'activated');
});

const rustBinary=process.env.DSH_NATIVE_HANDOVER_TEST_RUST;
test('real Rust checkpoint, coordinator and supervised process use one ownership timeline',{
  timeout:15000,skip:!rustBinary && 'Set DSH_NATIVE_HANDOVER_TEST_RUST to the candidate binary built from this checkout',
},async t=>{
  const f=await combine(t);
  const checkpoint=f.useRust(rustBinary);
  const result=await handover({ingress:f.ingress,supervisor:f.observed,checkpoint,from,to});
  await verifyActivated(t,f,result);
  await checkpoint.close();
  assert.equal(existsSync(join(f.journal,'native-handover.json')),false);
  assert.equal(JSON.parse(readFileSync(join(f.home,'run','native-handover-last.json'),'utf8')).phase,'activated');
  assert.equal(existsSync(join(f.home,'run','upgrade-result.json')),false);
});

test('actual lock and journal restore the old artifact under a fresh writer after a pre-open refusal',{
  timeout:15000,skip:!rustBinary && 'Requires the candidate Rust binary',
},async t=>{
  const f=await combine(t);
  const checkpoint=f.useRust(rustBinary);
  let candidatePid;
  const supervisor={
    ...f.observed,
    async owner() {
      const current=await f.supervisor.owner();
      if (current?.generation!=='new') return current;
      candidatePid=current.writer.pid;
      if (f.ingress.snapshot().generation!=='new' || f.ingress.snapshot().paused) return current;
      // Platform stand-in withdraws its status before the worker is exposed.
      const im=current.ctx.im, connector=current.ctx.imConnector;
      return {...current,ctx:{...current.ctx,
        im:{...im,status:()=>({...im.status(),bots:im.status().bots.map(x=>({...x,status:2}))})},
        imConnector:{...connector,state:id=>({...connector.state(id),status:2})},
      }};
    },
  };
  const result=await handover({ingress:f.ingress,supervisor,checkpoint,from,to});
  assert.equal(result.status,'restored');
  assert.equal(result.assistant,from.assistant);
  assert.notEqual(result.generation,'old');
  assert.notEqual(result.generation,'new');
  const restored=await f.supervisor.owner();
  assert.equal(restored.writer.pid,f.born.get(result.generation));
  assert.notEqual(restored.writer.pid,candidatePid);
  assert.notEqual(restored.writer.pid,f.first.writer.pid);
  await t.waitFor(()=>assert.deepEqual(f.events,[[result.generation,'held']]));
  assert.equal(JSON.parse(readFileSync(join(f.home,'run','native-handover-last.json'),'utf8')).phase,'restored');
});

test('actual Rust retains a marker when worker activation ran but its acknowledgement is lost',{
  timeout:15000,skip:!rustBinary && 'Requires the candidate Rust binary',
},async t=>{
  const f=await combine(t);
  const checkpoint=f.useRust(rustBinary);
  const supervisor={
    ...f.observed,
    async open(generation) {
      assert.equal(await f.supervisor.open(generation),true);
      throw new Error('activation acknowledgment lost');
    },
  };
  const result=await handover({ingress:f.ingress,supervisor,checkpoint,from,to});
  assert.deepEqual(result,{status:'reconciliation-required',fenced:true,checkpoint:true});
  assert.equal((await f.supervisor.owner()).generation,'new');
  assert.equal(f.ingress.snapshot().pending,1);
  assert.deepEqual(f.events,[]);
  assert.deepEqual([...f.born.keys()],['old','new']);
  assert.equal(JSON.parse(readFileSync(join(f.journal,'native-handover.json'),'utf8')).phase,'reconciliation-required');
});
