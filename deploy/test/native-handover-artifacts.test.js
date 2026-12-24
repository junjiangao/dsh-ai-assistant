import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createResidentIngress } from '../../packages/assistant-native-im/src/resident-ingress.js';
import { handover } from '../native-handover.mjs';
import { createNativeSupervisor } from '../native-supervisor.mjs';
import { openRustHandoverCheckpoint } from '../rust-handover-checkpoint.mjs';

const account={bot:'telegram:1',source:'im-connector:0',revision:'revision-0'};
const digest=file=>createHash('sha256').update(readFileSync(file)).digest('hex');
const binary=process.env.DSH_NATIVE_HANDOVER_TEST_RUST;

// Two executable local modules, not release archives. Only the substitute
// host is shared. Neither the expected digest nor a path to the instance is
// embedded in the artifact. Both use the same tag to rule out label checks.
function artifacts(root) {
  const host=join(root,'host.mjs');
  copyFileSync(new URL('./support/native-supervisor-worker.mjs',import.meta.url),host);
  const build=digest(host);
  function write(name,transform) {
    const module=join(root,name+'.mjs');
    writeFileSync(module,`
import { boot as start } from './host.mjs';
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
const sha256=url=>createHash('sha256').update(readFileSync(new URL(url,import.meta.url))).digest('hex');
const render=${transform};
export async function boot(input) {
  const host=await start(input);
  host.build=sha256('./host.mjs');
  host.assistant='release:v1-local@sha256:'+sha256(import.meta.url);
  if (input.mode==='claim') {
    const actor={generation:input.generation,pid:process.pid,assistant:host.assistant};
    const log=action=>appendFileSync('loaded.jsonl',JSON.stringify({...actor,action})+'\\n');
    log('claim');
    const open=host.open;
    host.open=async()=>{const ok=await open(); if (ok) log('open'); return ok;};
    process.on('message',frame=>{
      if (host.held || host.connectorHeld) throw Error('message reached a held host');
      process.send({...actor,eventId:frame.eventId,output:render(frame.text)});
    });
  }
  return host;
}
`,{flag:'wx',mode:0o400});
    return {module,build,dsh:'0.4.0-alpha.1',assistant:'release:v1-local@sha256:'+digest(module)};
  }
  const old=write('previous','text=>text.toLowerCase()');
  const next=write('candidate','text=>text.toUpperCase()');
  assert.notEqual(digest(old.module),digest(next.module));
  return {old,next};
}

function setup(t) {
  const root=mkdtempSync(join(tmpdir(),'local-im-builds-'));
  const resources={};
  t.after(async()=>{
    try {
      await resources.checkpoint?.close().catch(()=>{});
      await resources.supervisor?.close();
      await resources.ingress?.close();
    } finally {rmSync(root,{recursive:true,force:true});}
  });
  const home=join(root,'instance'), directory=join(home,'run'), journal=join(directory,'upgrade-transaction');
  mkdirSync(journal,{recursive:true,mode:0o700});
  const {old,next}=artifacts(root);
  const target=({assistant,dsh,build},generation)=>({assistant,dsh,build,generation});
  return {old,next,home,directory,journal,resources,from:target(old,'old'),to:target(next,'next')};
}

test('a stale path under the same release tag is refused during isolated preparation',async t=>{
  const {old,next,from,to,directory,resources}=setup(t);
  const supervisor=createNativeSupervisor({directory,artifacts:[old,{...next,module:old.module}]});
  resources.supervisor=supervisor;
  await supervisor.claim(from);
  await supervisor.open(from.generation);
  const live=await supervisor.owner();
  await assert.rejects(supervisor.prepare(to),/native writer proof unavailable/u);
  const retained=await supervisor.owner();
  assert.deepEqual(retained.writer,live.writer);
  assert.equal(retained.assistant,old.assistant);
  assert.equal(retained.held,false);
});

// The SQLite staging queue, IPC, writer lease and activation are real.
// The host and message receipt are fixtures, not a platform delivery proof.
for (const outcome of ['activated','restored','reconciliation-required']) {
  const mode=binary?'Rust checkpoint':'local journal';
  test(`loaded assistant digest and behavior: ${outcome} (${mode})`,{timeout:15000},async t=>{
    const {old,next,from,to,home,directory,journal,resources}=setup(t);
    const ingress=createResidentIngress({directory:home,accounts:[account],retentionMs:60_000});
    const replies=[], workers=new Map();
    let platform, refusals=0;
    resources.ingress=ingress;
    const supervisor=createNativeSupervisor({directory,artifacts:[old,next],bind(generation,child) {
      workers.set(generation,child.pid);
      ingress.attach(generation,{
        account,ready:()=>child.connected,
        status(value) {
          if (outcome==='restored' && generation===to.generation && value==='online') {
            refusals++;
            throw Error('standby transport unavailable before opening');
          }
        },
        async accept(frame) {
          const reply=once(child,'message',{signal:AbortSignal.timeout(3000)});
          child.send(frame);
          const [result]=await reply;
          replies.push(result);
          return {bot:account.bot,source:account.source,eventId:result.eventId};
        },
      });
    }});
    resources.supervisor=supervisor;
    await ingress.start(account,hooks=>{
      platform=hooks;
      return {
        async start(){hooks.status('online');},async stop(){},
        async send(){throw Error('no real platform');},
      };
    });
    await supervisor.claim(from);
    await supervisor.open(from.generation);
    await ingress.resumeVerified(from.generation,()=>true);
    const emit=id=>platform.emit({id,eventId:'event:'+id,chat:{id:'one',type:'direct'},
      sender:{id:'user'},text:'Hello'});
    const actor=({generation,assistant})=>({generation,assistant,pid:workers.get(generation)});
    const before={...actor(from),eventId:'event:before',output:'hello'};
    await emit('before');
    await t.waitFor(()=>assert.deepEqual(replies,[before]));
    const checkpoint=binary?openRustHandoverCheckpoint({home,binary}):undefined;
    resources.checkpoint=checkpoint;
    const result=await handover({from,to,ingress,...(checkpoint?{checkpoint}:{journal}),supervisor:{
      ...supervisor,
      async claim(target) {
        if (target.generation===to.generation) await emit('waiting');
        return supervisor.claim(target);
      },
      async open(generation) {
        const opened=await supervisor.open(generation);
        if (outcome==='reconciliation-required' && opened) throw Error('open receipt lost');
        return opened;
      },
    }});
    assert.equal(result.status,outcome);
    await checkpoint?.close();
    resources.checkpoint=undefined;
    const live=await supervisor.owner();
    const restored=outcome==='restored', uncertain=outcome==='reconciliation-required';
    const active=restored?{...from,generation:result.generation}:to;
    if (restored) assert.ok(![from.generation,to.generation].includes(active.generation));
    assert.equal(refusals,restored?1:0);
    assert.deepEqual([...workers.keys()],restored?['old','next',active.generation]:['old','next']);
    assert.equal(live.writer.pid,workers.get(active.generation));
    assert.equal(live.build,from.build);
    assert.equal(live.assistant,active.assistant);
    assert.equal(live.generation,active.generation);
    assert.equal(live.held,false);
    const log=readFileSync(join(directory,'loaded.jsonl'),'utf8').trim().split('\n').map(line=>JSON.parse(line));
    assert.deepEqual(log,[
      {...actor(from),action:'claim'},{...actor(from),action:'open'},
      {...actor(to),action:'claim'},...(restored?[{...actor(active),action:'claim'}]:[]),
      {...actor(active),action:'open'},
    ]);
    const marker=join(journal,'native-handover.json');
    const last=join(directory,'native-handover-last.json');
    assert.equal(existsSync(marker),uncertain);
    assert.equal(existsSync(last),!uncertain);
    assert.equal(existsSync(join(directory,'upgrade-result.json')),false);
    const record=JSON.parse(readFileSync(uncertain?marker:last,'utf8'));
    assert.equal(record.phase,outcome);
    assert.deepEqual(record.old,from);
    assert.deepEqual(record.next,to);
    if (uncertain) {
      assert.deepEqual(result,{status:outcome,fenced:true,checkpoint:true});
      assert.equal(ingress.snapshot().pending,1);
      assert.equal(ingress.snapshot().fenced,true);
      assert.equal(ingress.snapshot().paused,true);
      assert.deepEqual(replies,[before]);
      if (binary) assert.deepEqual(record.lastObservation,{
        ...live.writer,generation:to.generation,phase:'opening-activated',
      });
    } else {
      assert.equal(result.assistant,active.assistant);
      assert.equal(result.generation,active.generation);
      if (restored) assert.deepEqual(record.restore,active);
      await t.waitFor(()=>assert.equal(ingress.snapshot().pending,0));
      assert.equal(ingress.snapshot().uncertain,0);
      assert.deepEqual(replies,[before,{...actor(active),eventId:'event:waiting',output:restored?'hello':'HELLO'}]);
    }
  });
}
