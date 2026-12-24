import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setImmediate } from 'node:timers/promises';
import { createResidentIngress, residentBuild } from '../../packages/assistant-native-im/src/resident-ingress.js';
import { handover } from '../native-handover.mjs';

const dsh = '0.4.0-alpha.1', build = 'c'.repeat(64);
const from = {generation:'old',dsh,build,assistant:'commit:'+'a'.repeat(40)};
const to = {generation:'new',dsh,build,assistant:'release:v1@sha256:'+'b'.repeat(64)};

// The SQLite reception buffer and all generation routing are real. Only
// platform I/O and the host/supervisor (not supplied by the stock host) are fixtures.
async function fixture(t, options={}) {
  const directory = mkdtempSync(join(tmpdir(),'native-handover-'));
  const journal = join(directory,'run','upgrade-transaction');
  mkdirSync(journal,{recursive:true});
  const marker = join(journal,'native-handover.json');
  const accounts = ['telegram:1','telegram:2','wecom:3','discord:4'].map((bot,i)=>
    ({source:'im-connector:'+i,bot,revision:'revision-'+i}));
  const ingress = createResidentIngress({directory,accounts,retentionMs:60000,...options});
  t.after(async()=>{await ingress.close();rmSync(directory,{recursive:true,force:true});});
  const f = {ingress,marker,journal,calls:[],received:[],sent:[],links:new Map(),hooks:[],starts:[],stops:[]};
  f.emit = (i,id)=>f.hooks[i].emit({id,chat:{id:'chat',type:'group',rootMessageId:'topic'},sender:{id:'user'},text:'question'});
  for (const [i,account] of accounts.entries()) {
    await ingress.start(account,hooks=>{
      f.hooks.push(hooks);
      return {
        async start(){f.starts.push(i);hooks.status('online');},
        async stop(){f.stops.push(i);},
        async send(target,input){f.sent.push({target,input});return await f.send?.() ?? [{id:'ack'}];}
      };
    });
  }
  const bots = accounts.map(({bot},i)=>({id:String(i),enabled:true,externalTransport:true,satoriId:bot,platform:bot.split(':')[0],
    options:{},access:{users:['user']}}));
  const sources = accounts.map(({source,bot})=>({id:source,bot,dispatch:{cwd:'/fixture'},users:['user']}));
  const agent = {status:'idle',inbox:{nextTurn:[],nextStep:[]},whenIdle:async()=>{await f.idle?.();}};
  const status=new Map(), history=new Map(), receipts=new Map();
  const ctx = {
    get:name=>ctx[name],
    agents:{list:()=>[agent]},
    imConnector:{list:()=>bots,state:id=>({kind:'running',status:status.get(id)})},
    im:{history,getReceivedEvent:(bot,id)=>receipts.get(bot+'|'+id),sources:{get:id=>sources.find(s=>s.id===id)},
      status:()=>({bots:bots.map(b=>({id:b.satoriId,platform:b.platform,status:status.get(b.id)})),sources,
      pendingMessages:f.messages ?? 0,pendingDeliveries:f.deliveries ?? 0})}
  };
  async function mount(target,held) {
    assert.equal(f.owner,null);
    const {generation}=target;
    f.owner={...target,ctx,held,connectorHeld:held,barrier:true,links:[],revision:id=>accounts[Number(id)].revision};
    for(const [i,account] of accounts.entries()) {
      status.set(String(i),2);
      const build=residentBuild(ingress,generation,()=>generation===f.owner?.generation &&
        !(generation==='new' && i===f.notReady));
      const endpoint=build({ctx,...account,
        status:value=>status.set(String(i),generation==='new' && f.noOnline===i ? 2 : value==='online'?1:4),
        async emit(frame) {
          f.received.push([generation,account.bot,frame.id,frame.chat.rootMessageId]);
          await f.accept?.();
          const key=account.bot+'|'+frame.id;
          if (f.ignored) {
            receipts.set(account.bot+'|'+(frame.eventId ?? frame.id),{receivedAt:Date.now()});
            return;
          }
          receipts.set(account.bot+'|'+(frame.eventId ?? frame.id),{receivedAt:Date.now(),message:key});
          history.set(key,{key,via:'platform',sender:{...frame.sender,self:false},
            chat:{source:account.source,key:account.bot+'|'+frame.chat.id,bot:account.bot,ref:frame.chat}});
        }});
      await endpoint.start();
      f.owner.links.push(endpoint);
      if (!i) f.links.set(generation,endpoint);
    }
  }
  f.owner=null;
  await mount(from,false);
  ingress.resume('old');
  await Promise.resolve();
  f.supervisor = {
    owner:()=>f.owner,
    async prepare(target) {
      f.calls.push('prepare');
      assert.deepEqual(Object.keys(target).sort(),['assistant','build','dsh','generation']);
      await f.probe?.(sources);
      return {...target,isolated:true,ready:true,barrier:true,connectorHeld:true,externalTransport:true,eventReceipts:true,...f.proof};
    },
    async fence(gen) {
      assert.equal(f.owner.generation,gen);
      f.calls.push('fence');
      f.owner.held=true;
      f.owner.connectorHeld=gen!==f.unfrozenGeneration;
      return true;
    },
    async settle(gen) {
      f.calls.push('settle');
      assert.equal(f.owner.generation,gen);
      return {generation:gen,settled:(await f.settle?.()) ?? true};
    },
    async release(gen) {
      assert.equal(f.owner.generation,gen);
      assert.equal(f.owner.held,true);
      assert.equal(ingress.snapshot().drained,true);
      f.calls.push('release:'+gen);
      await Promise.all(f.owner.links.map(endpoint=>endpoint.stop()));
      f.owner=null;
      return true;
    },
    async claim(target) {
      f.calls.push('claim:'+target.generation);
      if (target.generation==='new') await f.beforeClaim?.();
      await mount(target,true);
      return true;
    },
    open(gen) {
      f.calls.push('open:'+gen);
      assert.equal(f.owner.generation,gen);
      assert.equal(ingress.snapshot().generation,gen);
      f.owner.held=false;
      f.owner.connectorHeld=false;
      return !f.lostOpen;
    }
  };
  f.switch = options=>handover({ingress,journal,from,to,supervisor:f.supervisor,...options});
  f.mark = ()=>JSON.parse(readFileSync(existsSync(marker)?marker:join(directory,'run','native-handover-last.json'),'utf8'));
  return f;
}

test('same pin: wait for already dispatched intake, still send while draining, then resume staged frames on the sole new host',async t=>{
  const f=await fixture(t);
  const receipt=Promise.withResolvers(), turn=Promise.withResolvers();
  f.accept=()=>receipt.promise;
  await f.emit(0,'already-dispatched');
  await setImmediate();
  f.idle=()=>turn.promise;
  const switching=f.switch();
  await setImmediate();
  assert.equal(f.ingress.snapshot().paused,true);
  assert.deepEqual(f.calls,['prepare']);
  receipt.resolve();
  await t.waitFor(()=>assert.ok(f.calls.includes('fence')));
  assert.deepEqual(f.calls,['prepare','fence']);
  for(let i=0;i<4;i++) await f.emit(i,'while-draining');
  await f.emit(0,'while-draining');
  assert.equal(f.ingress.snapshot().pending,4);
  const old=f.links.get('old');
  assert.deepEqual(await old.send({chat:{id:'chat',rootMessageId:'topic'}},{text:'finishing'}),[{id:'ack'}]);
  turn.resolve();
  const result=await switching;
  assert.deepEqual(result,{status:'activated',generation:'new',assistant:to.assistant});
  await t.waitFor(()=>assert.equal(f.ingress.snapshot().pending,0));
  assert.deepEqual(f.calls,['prepare','fence','settle','release:old','claim:new','open:new']);
  assert.deepEqual(f.received,[['old','telegram:1','already-dispatched','topic'],
    ...['telegram:1','telegram:2','wecom:3','discord:4'].map(bot=>['new',bot,'while-draining','topic'])]);
  assert.equal(f.ingress.snapshot().pending,0);
  assert.deepEqual(f.starts,[0,1,2,3]);
  assert.deepEqual(f.stops,[]);
  await assert.rejects(old.send({},{}),{published:'no'});
  assert.equal(f.sent.length,1);
  assert.equal(existsSync(f.journal),false);
  assert.equal(f.mark().phase,'activated');
  assert.deepEqual(Object.keys(f.mark()).sort(),['next','old','phase','restore','schema']);
  assert.equal((await f.switch()).status,'blocked');
});

test('with no supervisor, a different pin or no matching isolated probe, the current generation is untouched',async t=>{
  const f=await fixture(t);
  assert.equal((await f.switch({supervisor:undefined})).status,'blocked');
  assert.equal((await f.switch({to:{...to,dsh:'0.4.0'}})).status,'blocked');
  assert.equal((await f.switch({from:{...from,dsh:'0.3.0-rc.1'}})).status,'blocked');
  assert.equal((await f.switch({to:{...to,assistant:'release:v1'}})).status,'blocked');
  assert.equal((await f.switch({to:{...to,build:'d'.repeat(64)}})).status,'blocked');
  const {im}=f.owner.ctx;
  const read=im.getReceivedEvent;
  im.getReceivedEvent=undefined;
  assert.equal((await f.switch()).status,'blocked');
  im.getReceivedEvent=read;
  f.owner.barrier=false;
  assert.equal((await f.switch()).status,'blocked');
  f.owner.barrier=true;
  const [first]=f.owner.ctx.imConnector.list();
  first.externalTransport=false;
  assert.equal((await f.switch()).status,'blocked');
  first.externalTransport=true;
  assert.deepEqual(f.calls,[]);
  for (const proof of [{ready:false},{isolated:false},{assistant:from.assistant},{externalTransport:false},{barrier:false},{eventReceipts:false}]) {
    f.proof=proof;
    assert.equal((await f.switch()).status,'blocked');
  }
  f.proof={};
  f.probe=sources=>{sources[0].users=['operator'];};
  assert.equal((await f.switch()).status,'blocked');
  assert.equal(f.ingress.snapshot().paused,false);
  assert.equal(existsSync(f.marker),false);
  assert.ok(f.calls.every(c=>c==='prepare'));
});

test('rejects a probe without native Connector hold proof before pausing the old generation',async t=>{
  const f=await fixture(t);
  f.proof={connectorHeld:false};
  assert.equal((await f.switch()).status,'blocked');
  assert.deepEqual(f.calls,['prepare']);
  assert.equal(f.ingress.snapshot().paused,false);
  assert.equal(existsSync(f.marker),false);
});

test('a missing or changed worker roster comparison blocks before writing the first checkpoint',async t=>{
  const f=await fixture(t);
  let comparison;
  f.supervisor.owner=async()=>({...f.owner,rosterComparison:()=>comparison});
  assert.equal((await f.switch()).status,'blocked');
  assert.deepEqual(f.calls,[]);
  comparison='a'.repeat(64);
  f.probe=()=>{comparison='b'.repeat(64);};
  assert.equal((await f.switch()).status,'blocked');
  assert.deepEqual(f.calls,['prepare']);
  assert.equal(f.ingress.snapshot().paused,false);
  assert.equal(existsSync(f.marker),false);
});

test('held host with writable Connector roster remains paused and cannot release ownership',async t=>{
  const f=await fixture(t);
  f.unfrozenGeneration='old';
  assert.equal((await f.switch()).status,'reconciliation-required');
  assert.deepEqual(f.calls,['prepare','fence']);
  assert.equal(f.ingress.snapshot().fenced,true);
  assert.equal(f.mark().phase,'reconciliation-required');
});

test('a bounded process trial is never a full online handover inventory',async t=>{
  for (const payloadMode of ['text-only','bounded-media','bounded-interactions']) {
    const f=await fixture(t,{payloadMode});
    assert.equal((await f.switch()).status,'blocked');
    assert.deepEqual(f.calls,[]);
    assert.equal(f.ingress.snapshot().generation,'old');
    assert.equal(f.ingress.snapshot().paused,false);
    assert.equal(existsSync(f.marker),false);
  }
});

test('a result with no positive platform receipt is never sent again; unproven global drain retains the old generation',async t=>{
  const f=await fixture(t);
  f.send=()=>{throw Error('unavailable');};
  f.settle=async()=>{
    await assert.rejects(f.links.get('old').send({chat:{id:'chat'}},{text:'once'}),/unavailable/);
    await f.emit(2,'later');
    return false;
  };
  assert.equal((await f.switch()).status,'retained');
  await setImmediate();
  assert.deepEqual(f.received,[['old','wecom:3','later','topic']]);
  assert.equal(f.sent.length,1);
  assert.equal(existsSync(f.journal),false);
  assert.deepEqual(f.calls,['prepare','fence','settle','open:old']);
});

test('even a positive settle cannot override outstanding DSH delivery work',async t=>{
  const f=await fixture(t);
  f.deliveries=1;
  assert.equal((await f.switch()).status,'retained');
  assert.equal(f.owner.generation,'old');
  assert.equal(f.owner.held,false);
  assert.equal(f.ingress.snapshot().paused,false);
});

test('one unavailable endpoint: release the still-fenced candidate and reacquire the old artifact under a fresh generation',async t=>{
  const f=await fixture(t);
  f.notReady=3;
  f.beforeClaim=async()=>{await f.emit(1,'held');};
  const result=await f.switch();
  await setImmediate();
  assert.equal(result.status,'restored');
  assert.equal(existsSync(f.journal),false);
  assert.equal(result.assistant,from.assistant);
  assert.notEqual(result.generation,'old');
  assert.notEqual(result.generation,'new');
  assert.equal(result.generation,f.mark().restore.generation);
  assert.deepEqual(f.received,[[result.generation,'telegram:2','held','topic']]);
  assert.deepEqual(f.calls.slice(-3),['release:new','claim:'+result.generation,'open:'+result.generation]);
  assert.deepEqual(f.stops,[]);
});

test('lost claim or ambiguous activation: keep staged frames and never guess an owner or roll back after exposure',async t=>{
  for(const failure of ['claim','open']) {
    const f=await fixture(t);
    f.beforeClaim=async()=>{
      await f.emit(0,'parked');
      if (failure==='claim') throw Error('unknown claim');
    };
    f.lostOpen=failure==='open';
    assert.equal((await f.switch()).status,'reconciliation-required');
    await setImmediate();
    assert.equal(f.ingress.snapshot().paused,true);
    assert.equal(f.ingress.snapshot().fenced,true);
    if (failure==='open') await assert.rejects(f.links.get('new').send({},{}),{published:'no'});
    assert.equal(f.ingress.snapshot().pending,1);
    assert.deepEqual(f.received,[]);
    assert.equal(f.mark().phase,'reconciliation-required');
    assert.equal(f.calls.filter(c=>c.startsWith('claim:')).length,1);
    assert.equal((await f.switch()).status,'blocked');
  }
});

test('uncertain native intake ACK halts the handover before the old host is touched',async t=>{
  const f=await fixture(t);
  const receipt=Promise.withResolvers();
  f.accept=()=>receipt.promise;
  await f.emit(0,'stored');
  await setImmediate();
  const switching=f.switch();
  await setImmediate();
  receipt.reject(Error('ack unavailable'));
  assert.equal((await switching).status,'reconciliation-required');
  assert.deepEqual(f.calls,['prepare']);
  assert.equal(f.ingress.snapshot().uncertain,1);
  assert.deepEqual(f.received,[['old','telegram:1','stored','topic']]);
});

test('waiting for an agent expires without cancelling an existing turn or forcing a shutdown',async t=>{
  const f=await fixture(t);
  const turn=Promise.withResolvers();
  f.idle=()=>turn.promise;
  const result=await f.switch({idleTimeoutMs:5});
  assert.equal(result.status,'retained');
  assert.deepEqual(f.calls,['prepare','fence','open:old']);
  turn.resolve();
  await setImmediate();
  assert.equal(f.ingress.snapshot().generation,'old');
  assert.equal(f.ingress.snapshot().paused,false);
});

test('a secondary journal write failure does not hide an unknown transfer outcome',async t=>{
  const f=await fixture(t);
  f.beforeClaim=()=>{
    // Simulate a now-unavailable checkpoint destination with local test files.
    rmSync(f.marker);
    mkdirSync(f.marker);
    throw Error('no claim acknowledgement');
  };
  const result=await f.switch();
  assert.deepEqual(result,{status:'reconciliation-required',fenced:true,checkpoint:false});
  assert.equal(f.calls.at(-1),'claim:new');
});

test('negative final ONLINE readback restores the old artifact before any candidate activation',async t=>{
  const f=await fixture(t);
  f.noOnline=3;
  f.beforeClaim=()=>f.emit(0,'waiting');
  const result=await f.switch();
  assert.equal(result.status,'restored');
  assert.equal(f.calls.includes('open:new'),false);
  assert.ok(f.calls.includes('release:new'));
  await t.waitFor(()=>assert.deepEqual(f.received,[[result.generation,'telegram:1','waiting','topic']]));
  await t.waitFor(()=>assert.equal(f.ingress.snapshot().pending,0));
});

test('all production checks use new IPC observations, not live objects captured before notifications',async t=>{
  const f=await fixture(t);
  let observed=0;
  f.supervisor.owner=async()=>{
    const live=f.owner;
    if (live===null) return null;
    const status=structuredClone(live.ctx.im.status());
    const rows=structuredClone(live.ctx.imConnector.list());
    const states=new Map(rows.map(row=>[row.id,live.ctx.imConnector.state(row.id)]));
    observed++;
    return {...live,ctx:{...live.ctx,im:{...live.ctx.im,status:()=>status},
      imConnector:{list:()=>rows,state:id=>states.get(id)}}};
  };
  f.supervisor.waitIdle=async(gen,ms)=>{
    assert.equal(gen,'old');
    assert.equal(ms,30000);
    return true;
  };
  f.beforeClaim=()=>f.emit(2,'queued');
  assert.equal((await f.switch()).status,'activated');
  assert.ok(observed>=9);
  await t.waitFor(()=>assert.deepEqual(f.received,[['new','wecom:3','queued','topic']]));
});

test('authoritative owner readback failure after old release never permits claiming a new writer',async t=>{
  const f=await fixture(t);
  f.supervisor.owner=async()=>{
    if (f.owner===null) throw Error('owner observation unavailable');
    return f.owner;
  };
  assert.equal((await f.switch()).status,'reconciliation-required');
  assert.ok(f.calls.includes('release:old'));
  assert.equal(f.calls.includes('claim:new'),false);
  assert.equal(f.ingress.snapshot().fenced,true);
});

test('Rust-owned checkpoint receives independently observed phases and the JS fallback never writes the journal',async t=>{
  const f=await fixture(t);
  const received=[];
  const checkpoint={async write(record){received.push(structuredClone(record));}};
  assert.equal((await f.switch({journal:undefined,checkpoint})).status,'activated');
  assert.equal(existsSync(f.marker),false);
  assert.deepEqual(received.map(x=>x.phase),['pausing','fencing','releasing','claiming','resuming-activated',
    'opening-activated','activated']);
  const [, ,closed,claim,resume,open,active]=received.map(x=>x.proof);
  assert.equal(closed.owner.generation,'old');
  assert.equal(closed.drained,true);
  assert.equal(claim.owner,null);
  assert.equal(resume.owner.generation,'new');
  assert.equal(resume.generation,'old');
  assert.equal(open.generation,'new');
  assert.equal(open.held,true);
  assert.equal(open.connectorHeld,true);
  assert.equal(open.fenced,true);
  assert.equal(active.held,false);
  assert.equal(active.connectorHeld,false);
  assert.equal(active.fenced,false);
});

test('loss of Rust acknowledgement before opening does not fall back or reopen the old writer',async t=>{
  const f=await fixture(t);
  const stages=[];
  const checkpoint={async write(record){
    stages.push(record.phase);
    if (record.phase.startsWith('opening-') || record.phase==='reconciliation-required') throw Error('pipe closed');
  }};
  const result=await f.switch({journal:undefined,checkpoint});
  assert.deepEqual(result,{status:'reconciliation-required',fenced:true,checkpoint:false});
  assert.deepEqual(stages.slice(-2),['opening-activated','reconciliation-required']);
  assert.equal(existsSync(f.marker),false);
  assert.equal(f.calls.includes('open:new'),false);
  assert.equal(f.calls.includes('release:new'),false);
});

test('a durable event-only receipt settles staging but is not a business delivery',async t=>{
  const f=await fixture(t);
  f.ignored=true;
  f.beforeClaim=()=>f.emit(3,'filtered');
  assert.equal((await f.switch()).status,'activated');
  await t.waitFor(()=>assert.equal(f.ingress.snapshot().pending,0));
  assert.equal(f.ingress.snapshot().uncertain,0);
  assert.equal(f.owner.ctx.im.history.size,0);
  assert.deepEqual(f.sent,[]);
});

test('first checkpoint ACK lost: no retry, no change of owner and not a preflight refusal',async t=>{
  const f=await fixture(t);
  const phases=[];
  const checkpoint={async write(record){
    phases.push(record.phase);
    throw Error('lost acknowledgement');
  }};
  const result=await f.switch({journal:undefined,checkpoint});
  assert.deepEqual(phases,['pausing']);
  assert.deepEqual(result,{status:'reconciliation-required',fenced:false,checkpoint:false});
  assert.equal(f.ingress.snapshot().generation,'old');
  assert.equal(f.ingress.snapshot().paused,false);
  assert.equal(f.calls.includes('release:old'),false);
  assert.equal(existsSync(f.marker),false);
});
