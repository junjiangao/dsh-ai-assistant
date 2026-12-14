// Offline peer for the Rust unit test only. Rust owns the upgrade lock,
// install plan, journal and both pointer changes. stdout carries ONLY JSONL.
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createResidentIngress} from '../../../packages/assistant-native-im/src/resident-ingress.js';
import {handover} from '../../native-handover.mjs';
import {createNativeSupervisor} from '../../native-supervisor.mjs';
import {connectRustHandoverCheckpoint} from '../../rust-handover-checkpoint.mjs';

const [scenario,stage,raw]=process.argv.slice(2);
const home=process.cwd(), directory=join(home,'run');
const module=join(home,'profiles/assistant/entry.mjs');
const {old,next}=JSON.parse(raw);
const from={...old,generation:'old'},to={...next,generation:'new'};
const account={bot:'telegram:1',source:'im-connector:0',revision:'revision-0'};
const ingress=createResidentIngress({directory:home,accounts:[account],retentionMs:60000});
const replies=[], claims=[];
const supervisor=createNativeSupervisor({directory,
  artifacts:[{...old,module},{...next,module,prepareModule:join(stage,'ready/entry.mjs')}],
  bind(generation,child) {
    claims.push(generation);
    ingress.attach(generation,{account,ready:()=>child.connected,
      status(state) {
        if (generation==='new' && state==='online' && scenario==='restored') throw Error('not ready');
      },
      async accept(frame) {
        const response=once(child,'message',{signal:AbortSignal.timeout(3000)});
        child.send(frame);
        const [reply]=await response;
        replies.push(reply);
        return {eventId:reply.id,source:account.source,bot:account.bot};
      },
    });
  },
});
const checkpoint=connectRustHandoverCheckpoint({incoming:process.stdin,outgoing:process.stdout});
const deadline=setTimeout(()=>process.exit(1),15000);
try {
  let emit;
  await ingress.start(account,hooks=>{
    emit=hooks.emit;
    return {async start(){hooks.status('online');},async stop(){},
      async send(){throw Error('no real platform');}};
  });
  await supervisor.claim(from);
  await supervisor.open('old');
  await ingress.resumeVerified('old',()=>true);
  const result=await handover({ingress,from,to,checkpoint:{
    async write(frame) {
      if (scenario==='released-early' && frame.phase==='pausing') {
        // Orderly exit after the last snapshot, before Rust checks the lease.
        assert.equal(await supervisor.fence('old'),true);
        assert.equal((await supervisor.settle('old')).settled,true);
        assert.equal(await supervisor.release('old'),true);
      }
      return checkpoint.write(frame);
    },
  },supervisor:{
    ...supervisor,
    async prepare(target) {
      const probe=await supervisor.prepare(target);
      // Older peers can report readiness without a measured bootstrap.
      if (scenario==='unmeasured') delete probe.entrySha256;
      return probe;
    },
    async claim(target) {
      if (target.generation==='new') {
        await emit({id:'queued',eventId:'queued',chat:{id:'one',type:'direct'},sender:{id:'user'},text:'Hello'});
        assert.equal(ingress.snapshot().pending,1);
      }
      return supervisor.claim(target);
    },
    async open(generation) {
      const opened=await supervisor.open(generation);
      if (scenario==='lost-open') throw Error('open acknowledgement lost');
      return opened;
    },
  }});
  const live=await supervisor.owner();
  const unknown=scenario.startsWith('lost-'),reverted=scenario==='restored';
  const refused=scenario==='released-early' || scenario==='unmeasured';
  assert.equal(result.status,unknown||refused?'reconciliation-required':scenario);
  if (refused) {
    assert.equal(result.checkpoint,false);
    assert.deepEqual(claims,['old']);
    assert.deepEqual(replies,[]);
    assert.equal(scenario==='released-early'?live===null:live?.generation==='old',true);
  } else if (scenario==='lost-swap') {
    assert.equal(live,null);
    assert.deepEqual(claims,['old']);
    assert.deepEqual(replies,[]);
    assert.equal(ingress.snapshot().paused,true);
    assert.equal(ingress.snapshot().fenced,true);
    assert.equal(result.checkpoint,false);
  } else {
    assert.equal(live.held,false);
    assert.equal(live.assistant,(reverted || scenario==='lost-first'?old:next).assistant);
    assert.deepEqual(claims,scenario==='lost-first'?['old']:reverted?['old','new',result.generation]:['old','new']);
    const file=join(directory,unknown?'upgrade-transaction/native-handover.json':'native-handover-last.json');
    const record=JSON.parse(readFileSync(file,'utf8'));
    const observed=unknown?record.lastObservation:record.activation;
    assert.equal(observed.pid,live.writer.pid);
    assert.equal(observed.nonce,live.writer.nonce);
    assert.equal(observed.generation,live.generation);
    if (unknown) {
      assert.equal(ingress.snapshot().pending,scenario==='lost-first'?0:1);
      assert.equal(ingress.snapshot().fenced,scenario!=='lost-first');
      assert.deepEqual(replies,[]);
    } else {
      assert.equal(observed.entrySha256,live.entrySha256);
      assert.equal(result.generation,live.generation);
      for(let i=0; i<200 && ingress.snapshot().pending; i++) await delay(10);
      assert.equal(ingress.snapshot().pending,0);
      assert.equal(ingress.snapshot().uncertain,0);
      assert.deepEqual(replies,[{id:'queued',generation:live.generation,text:reverted?'hello':'HELLO'}]);
    }
  }
} finally {
  checkpoint.disconnect();
  await supervisor.close();
  await ingress.close();
  clearTimeout(deadline);
}
