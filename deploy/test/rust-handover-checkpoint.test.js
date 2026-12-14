import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connectRustHandoverCheckpoint, openRustHandoverCheckpoint } from '../rust-handover-checkpoint.mjs';

function fixture(t,action) {
  const home=mkdtempSync(join(tmpdir(),'handover-checkpoint-'));
  const binary=join(home,'checkpoint-probe');
  writeFileSync(binary,`#!/usr/bin/env node
const {createInterface}=require('node:readline');
if (process.argv[2]!=='__native-handover' || process.argv[3]!=='--home' || process.argv[4]!==${JSON.stringify(home)}) process.exit(22);
createInterface({input:process.stdin}).on('line',line=>{
 const record=JSON.parse(line);
 ${action}
});
`,{mode:0o700});
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  return {home,binary};
}

test('Rust stdio transport matches each ordered checkpoint acknowledgement',async t=>{
  const args=fixture(t,"console.log(JSON.stringify({ok:true,phase:record.phase}));");
  const transport=openRustHandoverCheckpoint(args);
  await transport.write({schema:1,phase:'pausing'});
  await transport.write({schema:1,phase:'fencing'});
  await transport.close();
});

test('missing acknowledgement forbids further writes on the pipe without hiding preceding success',async t=>{
  const args=fixture(t,"if(record.phase==='pausing') console.log(JSON.stringify({ok:true,phase:record.phase}));");
  const transport=openRustHandoverCheckpoint({...args,timeoutMs:400});
  try {
    await transport.write({schema:1,phase:'pausing'});
    await assert.rejects(transport.write({schema:1,phase:'fencing'}),/not acknowledged/u);
    await assert.rejects(transport.write({schema:1,phase:'fencing'}),/not acknowledged/u);
  } finally {await assert.rejects(transport.close(),/not acknowledged/u);}
});

test('an acknowledgement for a different phase is not accepted',async t=>{
  const args=fixture(t,"console.log(JSON.stringify({ok:true,phase:'claiming'}));");
  const transport=openRustHandoverCheckpoint(args);
  try {
    await assert.rejects(transport.write({schema:1,phase:'fencing'}),/not acknowledged/u);
    await assert.rejects(transport.write({schema:1,phase:'claiming'}),/not acknowledged/u);
  } finally {await assert.rejects(transport.close(),/not acknowledged/u);}
});

test('a clean EOF after a complete receipt closes the borrowed pipe successfully',async()=>{
  const incoming=new PassThrough(), outgoing=new PassThrough();
  const pipe=connectRustHandoverCheckpoint({incoming,outgoing});
  const completed=pipe.write({schema:1,phase:'pausing'});
  const closed=once(incoming,'close');
  incoming.write('{"ok":true,');
  incoming.end('"phase":"pausing"}\n');
  await completed;
  await closed;
  assert.equal(pipe.disconnect(),true);
  await assert.rejects(pipe.write({schema:1,phase:'fencing'}),/not acknowledged/u);
});

test('disconnect stays failed after a receipt or stream failure',async()=>{
  for (const failure of ['partial','missing','unexpected ACK','error','premature close']) {
    const incoming=new PassThrough(), outgoing=new PassThrough();
    const pipe=connectRustHandoverCheckpoint({incoming,outgoing});
    const closed=once(incoming,'close');
    if (failure==='error') {
      const error=once(outgoing,'error');
      outgoing.destroy(new Error('fixture unavailable'));
      await error;
      incoming.end();
    } else if (failure==='unexpected ACK') {
      incoming.end('{"ok":true,"phase":"pausing"}\n');
    } else if (failure==='premature close') {
      incoming.destroy();
    } else {
      const pending=pipe.write({schema:1,phase:'pausing'});
      incoming.end(failure==='partial'?'{"ok":true':'');
      await assert.rejects(pending,/not acknowledged/u);
    }
    await closed;
    assert.equal(pipe.disconnect(),false,failure);
    assert.equal(pipe.disconnect(),false,failure);
    await assert.rejects(pipe.write({schema:1,phase:'pausing'}),/not acknowledged/u);
  }
});
