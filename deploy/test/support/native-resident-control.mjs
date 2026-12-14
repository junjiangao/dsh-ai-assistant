// Offline peer. There is no candidate path, candidate id or plan on argv.
// The resident is already answering before Rust takes its upgrade lock.
// The platform and receipt are fixtures, not the installed DSH Profile.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import {lstatSync, readFileSync} from 'node:fs';
import {join} from 'node:path';
import {PassThrough} from 'node:stream';
import {setTimeout as delay} from 'node:timers/promises';
import {createResidentIngress} from '../../../packages/assistant-native-im/src/resident-ingress.js';
import {readResidentRelease} from '../../native-control.mjs';
import {createNativeSupervisor} from '../../native-supervisor.mjs';

const account={bot:'telegram:1',source:'im-connector:0',revision:'revision-0'};

export function identity(root) {
  if (lstatSync(join(root,'resident-release.json'),{throwIfNoEntry:false})) return readResidentRelease(root);
  const hash=file=>createHash('sha256').update(readFileSync(join(root,file))).digest('hex');
  const manifest=JSON.parse(readFileSync(join(root,'package.json'),'utf8'));
  assert.match(manifest.assistant,/^commit:(?:[0-9a-f]{40}|[0-9a-f]{64})$/u);
  return {assistant:manifest.assistant,dsh:manifest.dependencies['@deepseek-ai/dsh-im-bundle'],
    entrySha256:hash('entry.mjs'),build:hash('host.mjs')};
}

export async function resident(home,scenario) {
  const profile=join(home,'profiles/assistant');
  const old=identity(profile);
  const replies=[],born=[];
  let platform;
  const emit=id=>platform.emit({id,eventId:id,chat:{id:'one',type:'direct'},sender:{id:'user'},text:'Hello'});
  const ingress=createResidentIngress({directory:home,accounts:[account],retentionMs:60000});
  const supervisor=createNativeSupervisor({
    directory:join(home,'run'),artifacts:[{...old,module:join(profile,'entry.mjs')}],
    bind(generation,child) {
      born.push(generation);
      if (scenario && born.length===2) void emit('held');
      ingress.attach(generation,{
        account,ready:()=>child.connected,
        status(state) {
          if (scenario==='restored' && state==='online' && generation===born[1]) throw Error('standby unavailable');
        },
        async accept(frame) {
          const received=once(child,'message',{signal:AbortSignal.timeout(3000)});
          child.send(frame);
          const [reply]=await received;
          replies.push(reply);
          return {eventId:reply.id,source:account.source,bot:account.bot};
        },
      });
    },
  });
  async function close() {await supervisor.close();await ingress.close();}
  async function settle() {
    for (let i=0;i<300 && ingress.snapshot().pending;i++) await delay(10);
    assert.equal(ingress.snapshot().pending,0);
    assert.equal(ingress.snapshot().uncertain,0);
  }
  try {
    await ingress.start(account,hooks=>{
      platform=hooks;
      return {async start(){hooks.status('online');},async stop(){},
        async send(){throw Error('no platform in fixture');}};
    });
    await supervisor.claim({...old,generation:'old'});
    await supervisor.open('old');
    await ingress.resumeVerified('old',()=>true);
    return {ingress,supervisor,old,born,emit,replies,close,settle,platform};
  } catch (e) {await close();throw e;}
}

async function exercise(scenario) {
  const home=process.cwd();
  const {ingress,supervisor,born,emit,replies,close,settle}=await resident(home,scenario);
  try {
    await emit('before');
    await settle();
    const before={id:'before',generation:'old',text:'hello'};
    assert.deepEqual(replies,[before]);
    process.stdout.write('ready\n'); // test harness only, before the managed protocol
    const result=await supervisor.control({ingress,incoming:process.stdin,outgoing:process.stdout});
    const live=await supervisor.owner();
    if (scenario.startsWith('lost-')) {
      assert.equal(result.status,'reconciliation-required');
      assert.equal(result.checkpoint,false);
      assert.deepEqual(await supervisor.control({ingress,incoming:new PassThrough(),outgoing:new PassThrough()}),
        {status:'blocked'});
      if (scenario==='lost-final') {
        // A frame may already have reached the open worker once. A missing
        // final ACK is not permission to publish it again or restore the old one.
        assert.equal(live.generation,born[1]);
        assert.equal(live.held,false);
        assert.equal(born.length,2);
        await settle();
        assert.equal(ingress.snapshot().fenced,true);
        assert.deepEqual(replies,[before,{id:'held',generation:live.generation,text:'HELLO'}]);
        return;
      }
      if (scenario==='lost-first') {
        assert.equal(live.generation,'old');
        assert.equal(ingress.snapshot().paused,false);
      } else if (scenario==='lost-swap') {
        assert.equal(live,null);
        await emit('held');
      } else {
        assert.equal(live.generation,born[1]);
        assert.equal(live.held,true);
      }
      assert.equal(ingress.snapshot().pending,scenario==='lost-first'?0:1);
      assert.equal(ingress.snapshot().fenced,scenario!=='lost-first');
      assert.equal(born.length,scenario==='lost-opening'?2:1);
      assert.deepEqual(replies,[before]);
      return;
    }
    assert.equal(result.status,scenario);
    assert.equal(result.generation,live.generation);
    assert.equal(live.held,false);
    assert.equal(born.length,scenario==='restored'?3:2);
    assert.equal(born.at(-1),live.generation);
    assert.equal(identity(join(home,'profiles/assistant')).entrySha256,live.entrySha256);
    // Closing the control connection is NOT a resident or worker shutdown.
    await emit('after');
    await settle();
    const expected={generation:live.generation,text:scenario==='restored'?'hello':'HELLO'};
    assert.deepEqual(replies,[before,{id:'held',...expected},{id:'after',...expected}]);
  } finally {await close();}
}

if (process.argv[1]===import.meta.filename) {
  const deadline=setTimeout(()=>process.exit(1),20000);
  try {await exercise(process.argv[2]);} finally {clearTimeout(deadline);}
}
