// Real supervisor child processes with the staged Git/Release fixture layout.
// The lock owner is a private stream double here; Rust's resident tests cover
// the actual per-instance flock, journal, Git checks and pointer exchange.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PassThrough} from 'node:stream';
import {test} from 'node:test';
import {identity, resident} from './support/native-resident-control.mjs';

function install(profile,name,release=false,extra=false) {
  mkdirSync(profile,{recursive:true});
  copyFileSync(new URL('./support/native-supervisor-worker.mjs',import.meta.url),join(profile,'host.mjs'));
  const assistant=release?'release:v1.'+name+'@sha256:'+name.repeat(64):'commit:'+name.repeat(40);
  const dsh='0.4.0-alpha.1';
  writeFileSync(join(profile,'package.json'),JSON.stringify({
    ...(release?{}:{assistant}),dependencies:{'@deepseek-ai/dsh-im-bundle':dsh}
  }));
  if (extra) writeFileSync(join(profile,'formatting.mjs'),'export const text = "hello";');
  writeFileSync(join(profile,'entry.mjs'),[
    ...(extra?["import './formatting.mjs';"]:[]),
    "import {boot as start} from './host.mjs';",
    "import {readFileSync} from 'node:fs';",
    "import {createHash} from 'node:crypto';",
    "export async function boot(input) {",
    "  const host=await start(input);",
    "  host.build=createHash('sha256').update(readFileSync(new URL('./host.mjs',import.meta.url))).digest('hex');",
    "  host.assistant="+JSON.stringify(assistant)+";",
    "  if (input.mode==='claim') process.on('message',frame=>{",
    "    if (host.held || host.connectorHeld) throw Error('held');",
    "    process.send({id:frame.eventId,text:"+JSON.stringify(name)+"});",
    "  });",
    "  return host;",
    "}",
  ].join('\n'));
  if (release) {
    const digest=file=>createHash('sha256').update(readFileSync(join(profile,file))).digest('hex');
    writeFileSync(join(profile,'resident-release.json'),JSON.stringify({
      schema:1,assistant,dsh,build:digest('host.mjs'),entrySha256:digest('entry.mjs'),
    }),{mode:0o400});
  }
}

async function setup(t,release=false) {
  const home=mkdtempSync(join(tmpdir(),'resident-control-'));
  const active=join(home,'profiles/assistant'), run=join(home,'run');
  mkdirSync(run);
  install(active,'a',release);
  const f=await resident(home);
  t.after(async()=>{try {await f.close();} finally {rmSync(home,{recursive:true,force:true});}});
  let next=0;
  async function stage(name,asRelease=release,extra=false) {
    const stage=process.pid+'-'+(++next);
    const root=join(home,'assistant-releases',stage), ready=join(root,'ready');
    install(ready,name,asRelease,extra);
    const owner=await f.supervisor.owner();
    const {dev,ino}=statSync(run,{bigint:true});
    return {ready,root,frame:{schema:1,phase:'staged',stage,run:{dev:String(dev),ino:String(ino)},
      writer:{...owner.writer,generation:owner.generation},old:identity(active),next:identity(ready)}};
  }
  function begin(offer,respond,ingress=f.ingress) {
    const incoming=new PassThrough(), outgoing=new PassThrough(), phases=[];
    outgoing.on('data',chunk=>{
      const frame=JSON.parse(chunk);
      phases.push(frame.phase);
      assert.equal(chunk.includes(home),false);
      assert.equal(chunk.includes('telegram:'),false);
      respond?.(frame,incoming);
    });
    const start=()=>f.supervisor.control({ingress,incoming,outgoing,timeoutMs:2000});
    const result=start();
    if (offer) incoming.write(JSON.stringify(offer)+'\n');
    return {result,incoming,outgoing,phases,start};
  }
  return {...f,active,stage,begin};
}

test('two successive controllers adopt the running worker without restarting the physical client',async t=>{
  const f=await setup(t);
  await f.emit('before');
  await f.settle();
  const replies=[{id:'before',text:'a'}];
  for (const name of ['b','c']) {
    const {frame,ready,root}=await f.stage(name);
    const pipe=f.begin(frame,(record,incoming)=>{
      if (record.phase==='claiming') {
        renameSync(f.active,join(root,'previous-profile'));
        renameSync(ready,f.active);
        void f.emit('held-'+name);
      }
      incoming.write(JSON.stringify({ok:true,phase:record.phase})+'\n');
    });
    const value=await pipe.result;
    assert.equal(value.status,'activated');
    assert.equal(value.assistant,frame.next.assistant);
    assert.notEqual(value.generation,frame.writer.generation);
    assert.equal(pipe.outgoing.writableEnded,true);
    assert.deepEqual(pipe.phases,['pausing','fencing','releasing','claiming','resuming-activated',
      'opening-activated','activated']);
    assert.deepEqual(await pipe.start(),{status:'blocked'}); // never reuse the completed pipe
    await f.emit('after-'+name);
    await f.settle();
    replies.push({id:'held-'+name,text:name},{id:'after-'+name,text:name});
    assert.deepEqual(f.replies,replies);
  }
  assert.equal(f.born.length,3);
});

test('a distinct controller cannot take over a pending session; disconnect before any offer is inert',async t=>{
  const f=await setup(t);
  const {frame}=await f.stage('b');
  const first=f.begin();
  const second=f.begin(frame);
  assert.deepEqual(await second.result,{status:'blocked'});
  assert.deepEqual(second.phases,[]);
  assert.equal(first.outgoing.writableEnded,false);
  first.incoming.end();
  assert.deepEqual(await first.result,{status:'blocked'});
  assert.deepEqual(first.phases,[]);
  assert.deepEqual((await f.supervisor.owner()).writer.pid,frame.writer.pid);
  assert.equal(f.ingress.snapshot().paused,false);
});

test('similarly configured residents cannot exchange queue, run directory or live writer proof',async t=>{
  const a=await setup(t), b=await setup(t);
  const one=(await a.stage('b')).frame, two=(await b.stage('b')).frame;
  for (const [frame,ingress] of [[one,b.ingress],[{...one,run:two.run},a.ingress],[{...one,writer:two.writer},a.ingress]]) {
    const pipe=a.begin(frame,undefined,ingress);
    assert.deepEqual(await pipe.result,{status:'blocked'});
    assert.deepEqual(pipe.phases,[]);
  }
  for (const f of [a,b]) {
    assert.deepEqual(f.born,['old']);
    assert.equal(f.ingress.snapshot().paused,false);
  }
});

test('missing readiness, incomplete staging or an old peer without a staged offer never pause ingress',async t=>{
  const f=await setup(t);
  const {frame,ready}=await f.stage('b');
  const blocked=async offer=>{
    const pipe=f.begin(offer);
    assert.deepEqual(await pipe.result,{status:'blocked'});
    assert.deepEqual(pipe.phases,[]);
  };
  f.platform.status('offline');
  await blocked(frame);
  f.platform.status('online');
  await blocked({ok:true,phase:'pausing'});
  renameSync(join(ready,'host.mjs'),join(ready,'host.mjs.pending'));
  await blocked(frame);
  install(ready,'c');
  await blocked(frame); // a newer local stage is not the measured one
  assert.deepEqual(f.born,['old']);
  assert.equal(f.ingress.snapshot().paused,false);
  assert.equal((await f.supervisor.owner()).writer.pid,frame.writer.pid);
});

test('an unacknowledged first checkpoint prevents another controller while the old worker keeps serving',async t=>{
  const f=await setup(t);
  const {frame}=await f.stage('b');
  const first=f.begin(frame,(_record,incoming)=>incoming.end());
  assert.deepEqual(await first.result,{status:'reconciliation-required',fenced:false,checkpoint:false});
  assert.deepEqual(first.phases,['pausing']);
  const later=f.begin((await f.stage('c')).frame);
  assert.deepEqual(await later.result,{status:'blocked'});
  assert.deepEqual(later.phases,[]);
  assert.deepEqual(f.born,['old']);
  await f.emit('new-message');
  await f.settle();
  assert.deepEqual(f.replies,[{id:'new-message',text:'a'}]);
});

// The stream double models archive identities; the actual package downloads,
// hashes, extraction, installation and Rust-side checks are NOT exercised here.
test('a paired Release must report loaded bytes for both modules before and after promotion',async t=>{
  const f=await setup(t,true);
  const {frame,root,ready}=await f.stage('b');
  const old=await f.supervisor.owner();
  assert.equal(old.hostSha256,frame.old.build);
  const pipe=f.begin(frame,(record,incoming)=>{
    if (record.phase==='pausing') assert.equal(record.proof.probeSha256,frame.next.entrySha256);
    if (record.phase==='claiming') {
      renameSync(f.active,join(root,'previous-profile'));
      renameSync(ready,f.active);
      void f.emit('held');
    }
    incoming.write(JSON.stringify({ok:true,phase:record.phase})+'\n');
  });
  const result=await pipe.result;
  assert.equal(result.status,'activated');
  const current=await f.supervisor.owner();
  assert.notEqual(current.writer.pid,old.writer.pid);
  assert.equal(current.assistant,frame.next.assistant);
  assert.equal(current.hostSha256,frame.next.build);
  assert.equal(current.entrySha256,frame.next.entrySha256);
  await f.settle();
  assert.deepEqual(f.replies,[{id:'held',text:'b'}]);
});

test('a missing Release receipt, switched kind or unmeasured local dependency never pauses the old owner',async t=>{
  const f=await setup(t,true);
  const unavailable=async frame=>{
    const pipe=f.begin(frame);
    assert.deepEqual(await pipe.result,{status:'blocked'});
    assert.deepEqual(pipe.phases,[]);
    assert.deepEqual(f.born,['old']);
    assert.equal(f.ingress.snapshot().paused,false);
  };
  const missing=await f.stage('b');
  renameSync(join(missing.ready,'resident-release.json'),join(missing.ready,'resident-release.pending'));
  await unavailable(missing.frame);
  await unavailable((await f.stage('c',false)).frame);
  await unavailable((await f.stage('d',true,true)).frame);
  const old=await f.stage('e');
  renameSync(join(f.active,'resident-release.json'),join(f.active,'resident-release.pending'));
  await unavailable(old.frame);
  await f.emit('after');
  await f.settle();
  assert.deepEqual(f.replies,[{id:'after',text:'a'}]);
});
