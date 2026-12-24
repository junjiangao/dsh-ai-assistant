import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {writeFileSync,mkdtempSync,rmSync,readFileSync,existsSync,statSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createNativeSupervisor} from '../native-supervisor.mjs';

const pin={dsh:'0.4.0-alpha.1',build:'c'.repeat(64)};
const old={...pin,assistant:'commit:'+'a'.repeat(40)};
const next={...pin,assistant:'release:v1@sha256:'+'b'.repeat(64)};
const from={...old,generation:'old'}, to={...next,generation:'new'};
const artifacts=[{...old,module:join(import.meta.dirname,'support/native-supervisor-worker.mjs')},
  {...next,module:join(import.meta.dirname,'support/native-supervisor-next.mjs')}];

function fixture(t) {
  const directory=mkdtempSync(join(tmpdir(),'supervisor-test-'));
  const lock=join(directory,'native-writer.sqlite'), marker=join(directory,'native-writer.json');
  const workers=[], supervisors=[];
  function create(list=artifacts) {
    const host=createNativeSupervisor({directory,artifacts:list,bind:(generation,child)=>workers.push({generation,child})});
    supervisors.push(host);
    return host;
  }
  function calls() {
    const db=new DatabaseSync(join(directory,'fixture.sqlite'),{readOnly:true});
    try {return db.prepare('SELECT generation,action FROM calls ORDER BY rowid').all().map(r=>r.generation+':'+r.action);}
    finally {db.close();}
  }
  t.after(async()=>{
    for(const host of supervisors) await host.close();
    rmSync(directory,{recursive:true,force:true});
  });
  return {directory,lock,marker,workers,create,calls,host:create()};
}

test('worker compares the whole roster across generations without returning configuration values',async t=>{
  const f=fixture(t);
  const module=join(f.directory,'roster.mjs');
  writeFileSync(module,`
import {boot as original} from ${JSON.stringify(new URL('./support/native-supervisor-worker.mjs',import.meta.url).href)};
export async function boot(input) {
  const host=await original(input);
  const row=host.ctx.imConnector.list()[0], state=host.ctx.im.status();
  const reverse=input.generation==='reordered';
  row.options=reverse?{second:null,first:'local private configuration'}:{first:'local private configuration',second:null};
  row.access={users:[input.generation==='changed-access'?'new-fixture-user':'fixture-user']};
  state.sources[0].dispatch.prompt=input.generation==='changed-source'?'updated dispatcher prompt':'local dispatcher prompt';
  host.ctx.imConnector.list=()=>[row];
  host.ctx.im.status=()=>state;
  return host;
}
`);
  const host=f.create([{...old,module}]);
  const proofs=[];
  for (const generation of ['original','reordered','changed-access','changed-source']) {
    await host.claim({...old,generation});
    const value=await host.owner();
    assert.match(value.rosterComparison('0'),/^[0-9a-f]{64}$/u);
    assert.equal(value.rosterComparison('missing'),undefined);
    assert.deepEqual(value.ctx.imConnector.list(),[{
      id:'0',satoriId:'telegram:1',platform:'telegram',externalTransport:true,enabled:true,
    }]);
    assert.deepEqual(value.ctx.im.status().sources,[{id:'im-connector:0',bot:'telegram:1',dispatch:true}]);
    proofs.push(value.rosterComparison('0'));
    assert.equal(await host.release(generation),true);
  }
  assert.equal(proofs[0],proofs[1]);
  assert.notEqual(proofs[0],proofs[2]);
  assert.notEqual(proofs[0],proofs[3]);
});

test('real child owns the writer until a settled close, clean exit and lock readback; probe stays separate',async t=>{
  const {directory,host,workers,marker,lock,calls,create}=fixture(t);
  assert.equal(await host.owner(),null);
  await host.claim(from);
  const initial=await host.owner();
  const writer=initial.writer;
  assert.equal(initial.held,true);
  assert.equal(initial.connectorHeld,true);
  assert.equal(initial.ctx.imConnector.state('0').status,1);
  assert.equal(initial.revision('0'),'revision-0');
  assert.equal(writer.pid,workers[0].child.pid);
  assert.equal(writer.ino,String(statSync(lock,{bigint:true}).ino));
  assert.equal(writer.dev,String(statSync(lock,{bigint:true}).dev));
  assert.deepEqual(JSON.parse(readFileSync(marker,'utf8')),{schema:1,generation:'old',nonce:writer.nonce});
  const independent=new DatabaseSync(lock);
  try {assert.throws(()=>independent.exec('BEGIN EXCLUSIVE'),{errcode:5});}
  finally {independent.close();}
  const other=create();
  await assert.rejects(other.owner());
  await assert.rejects(other.claim(to));
  assert.equal(await host.open('old'),true);
  assert.equal((await host.owner()).held,false);
  await assert.rejects(host.release('old')); // cannot terminate an active worker
  assert.deepEqual(await host.prepare(to),{...to,isolated:true,barrier:true,connectorHeld:true,ready:true,externalTransport:true,eventReceipts:true});
  assert.equal(workers.length,1);
  assert.deepEqual(calls(),['old:claim','old:open']);
  assert.deepEqual((await host.owner()).writer,writer);
  assert.equal(await host.fence('old'),true);
  assert.equal(await host.waitIdle('old',1000),true);
  assert.deepEqual(await host.settle('old'),{generation:'old',settled:true});
  assert.equal(await host.release('old'),true);
  assert.equal(workers[0].child.exitCode,0);
  assert.equal(readFileSync(join(directory,'exited-old'),'utf8'),String(writer.pid));
  assert.equal(existsSync(marker),false);
  assert.equal(await host.owner(),null);
  assert.equal(await host.claim(to),true);
  const fresh=await host.owner();
  assert.equal(fresh.held,true);
  assert.equal(fresh.writer.ino,writer.ino);
  assert.notEqual(fresh.writer.nonce,writer.nonce);
  assert.equal(await host.release('new'),true); // unexposed standby
  await assert.rejects(host.claim(from)); // never recycle a retired slot
  assert.deepEqual(calls(),['old:claim','old:open','old:fence','old:whenIdle','old:settle','old:close',
    'new:claim','new:settle','new:close']);
});

test('failed isolated probe or mismatched build does not touch the active store',async t=>{
  const {host,calls,create}=fixture(t);
  await host.claim(from);
  await host.open('old');
  await assert.rejects(host.prepare({...to,generation:'unavailable'}));
  const wrong=create([{...old,module:artifacts[1].module}]);
  await assert.rejects(wrong.prepare(from));
  assert.equal((await host.owner()).held,false);
  assert.deepEqual(calls(),['old:claim','old:open']);
});

test('an isolated auth roster must remain frozen from startup through the candidate probe',async t=>{
  const {host,calls}=fixture(t);
  await host.claim(from);
  await host.open('old');
  for (const generation of ['unfrozen-at-boot','unfrozen-after-probe']) {
    await assert.rejects(host.prepare({...to,generation}));
  }
  assert.equal((await host.owner()).connectorHeld,false);
  assert.deepEqual(calls(),['old:claim','old:open']);
});

test('a native worker with held dispatch but an open Connector cannot advance release',async t=>{
  const {host,calls,marker}=fixture(t);
  const generation='inconsistent-fence';
  await host.claim({...old,generation});
  await host.open(generation);
  await assert.rejects(host.fence(generation));
  await assert.rejects(host.release(generation));
  assert.equal(existsSync(marker),true);
  assert.deepEqual(calls(),[generation+':claim',generation+':open',generation+':fence']);
});

test('idle deadline only observes; a known unsettled worker can resume in the same generation',async t=>{
  const {host,calls}=fixture(t);
  await host.claim({...old,generation:'busy'});
  await host.open('busy');
  await host.fence('busy');
  assert.equal(await host.waitIdle('busy',10),false);
  assert.deepEqual(await host.settle('busy'),{generation:'busy',settled:false});
  await assert.rejects(host.release('busy'));
  assert.equal(await host.open('busy'),true);
  assert.deepEqual(calls(),['busy:claim','busy:open','busy:fence','busy:whenIdle','busy:settle','busy:open']);
});

for(const generation of ['lost-open','lost-close','late-failure']) {
  test(generation+': no reuse after ambiguous acknowledgement, even when the child has exited',async t=>{
    const {host,marker,create,workers}=fixture(t);
    await host.claim({...old,generation});
    const failed=generation==='lost-open'?host.open(generation):host.release(generation);
    await assert.rejects(failed);
    await host.close();
    assert.notEqual(workers[0].child.exitCode,null);
    assert.equal(existsSync(marker),true);
    await assert.rejects(host.owner());
    await assert.rejects(host.claim(to));
    const restarted=create();
    await assert.rejects(restarted.owner());
    await assert.rejects(restarted.claim(to));
    assert.equal(workers.length,1);
  });
}

test('a disconnected resident pipe cannot activate a worker through its separate control pipe',async t=>{
  const {host,workers,calls,marker,create}=fixture(t);
  await host.claim(from);
  workers[0].child.disconnect(); // stand-in resident endpoint goes away
  await assert.rejects(host.open('old'));
  assert.deepEqual(calls(),['old:claim']);
  await assert.rejects(host.owner());
  await assert.rejects(create().claim(to));
  assert.equal(existsSync(marker),true);
});

test('a staged bootstrap and the installed entry must load the same bytes, not just report the same id',async t=>{
  const {directory,create}=fixture(t);
  const module=artifacts[0].module;
  const prepareModule=join(directory,'entry.mjs');
  const digest=file=>createHash('sha256').update(readFileSync(file)).digest('hex');
  writeFileSync(prepareModule,readFileSync(module));
  const entrySha256=digest(module);
  const host=create([{...old,module,prepareModule,entrySha256}]);
  const probe=await host.prepare(from);
  assert.equal(probe.entrySha256,entrySha256);
  const sentinel=join(directory,'evaluated');
  writeFileSync(prepareModule,'\nwriteFileSync('+JSON.stringify(sentinel)+',"evaluated");\n',{flag:'a'});
  assert.notEqual(digest(prepareModule),entrySha256);
  await assert.rejects(host.prepare(from),/native writer proof unavailable/);
  assert.equal(existsSync(sentinel),false);
  await host.claim(from);
  assert.equal((await host.owner()).entrySha256,entrySha256);
});
