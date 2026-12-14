import { fork } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createResidentIngress } from '../src/resident-ingress.js';
import { bindResidentChild } from '../src/resident-ipc.js';

async function fixture(t) {
  const directory=mkdtempSync(join(tmpdir(),'resident-process-'));
  const accounts=['telegram:1','telegram:2','wecom:3','discord:4'].map((bot,i)=>
    ({source:'im-connector:'+i,bot,revision:'test-'+i}));
  const ingress=createResidentIngress({directory,accounts,retentionMs:60000,payloadMode:'text-only'});
  const children=[], hooks=[], calls=[], sends=[];
  const f={ingress,calls,sends};
  t.after(async()=>{
    for (const {child} of children) {
      if (child.exitCode===null && child.signalCode===null) {
        child.kill();
        await once(child,'exit');
      }
    }
    await ingress.close();
    rmSync(directory,{recursive:true,force:true});
  });
  for (const [i,account] of accounts.entries()) await ingress.start(account,link=>{
    hooks.push(link);
    return {
      async start(){calls.push(['start',i]);link.status('online');},
      async stop(){calls.push(['stop',i]);},
      async send(target,input) {
        sends.push([i,target.chat.id,target.thread?.id,input.text]);
        return f.override ? await f.override() : [{id:'confirmed'}];
      }
    };
  });
  f.emit=(i,id,fields={})=>hooks[i].emit({id,eventId:'event:'+id,chat:{id:'chat',type:'group'},thread:{id:'topic'},
    sender:{id:'one'},text:'example',...fields});
  f.worker=async generation=>{
    const child=fork(fileURLToPath(new URL('./fixtures/resident-worker.mjs',import.meta.url)),
      [generation,...accounts.map(a=>JSON.stringify(a))],{stdio:['pipe','pipe','inherit','ipc'],env:{},execArgv:[]});
    children.push({child});
    const messages=[];
    createInterface({input:child.stdout}).on('line',line=>messages.push(JSON.parse(line)));
    const processPort=bindResidentChild(ingress,generation,child,3000);
    const member={child,messages,processPort};
    let sequence=0;
    member.send=async(cmd,arg)=>{
      const id=++sequence;
      child.stdin.write(JSON.stringify([id,cmd,arg])+'\n');
      let reply;
      await t.waitFor(()=>{
        reply=messages.find(m=>['response','error'].includes(m[0])&&m[1]===id);
        assert.ok(reply);
      });
      return reply.slice(2);
    };
    await t.waitFor(()=>assert.deepEqual(messages[0],['mounted',child.pid]));
    return member;
  };
  return f;
}

test('different OS workers reuse the same resident account sessions; held frames follow only the new generation',
  {timeout:12000},async t=>{
    const f=await fixture(t);
    const old=await f.worker('old'), next=await f.worker('new');
    assert.notEqual(old.child.pid,next.child.pid);
    assert.equal((await next.send('send',{text:'standby'}))[0],'no');
    await f.ingress.resumeVerified('old',()=>true);
    await f.emit(0,'first');
    await t.waitFor(()=>assert.deepEqual(old.messages.find(m=>m[0]==='received'),['received','telegram:1','first','topic']));
    assert.deepEqual(await old.send('send',{text:'confirmed'}),[[{id:'confirmed'}]]);
    assert.equal((await old.send('send',{text:'unsupported',file:{path:'/not-read'}}))[0],'no');
    await assert.rejects(f.emit(0,'media',{attachments:[{id:'x',kind:'file'}]}),{published:'no'});
    f.ingress.pause('old');
    await f.ingress.waitAccepted('old');
    for (let i=0;i<4;i++) await f.emit(i,'held-'+i);
    await f.ingress.drain('old');
    await old.send('close');
    const supervisor=Promise.withResolvers();
    const verifying=Promise.withResolvers();
    const switching=f.ingress.resumeVerified('new',()=>{
      assert.equal(f.ingress.snapshot().fenced,true);
      verifying.resolve();
      return supervisor.promise;
    });
    await verifying.promise;
    assert.equal((await next.send('send',{text:'before host readback'}))[0],'no');
    assert.equal(next.messages.some(m=>m[0]==='received'),false);
    supervisor.resolve(true);
    await switching;
    f.ingress.detach('old');
    await t.waitFor(()=>assert.equal(f.ingress.snapshot().pending,0));
    assert.deepEqual(next.messages.filter(m=>m[0]==='received').map(m=>m.slice(1,3)).sort(),
      [['discord:4','held-3'],['telegram:1','held-0'],['telegram:2','held-1'],['wecom:3','held-2']]);
    assert.equal((await old.send('send',{text:'late'}))[0],'no');
    assert.deepEqual(f.sends,[[0,'chat','topic','confirmed']]);
    assert.deepEqual(f.calls,[['start',0],['start',1],['start',2],['start',3]]);
  });

test('lost native intake receipt fences the dead worker, keeps the staged frame and refuses automatic transfer',
  {timeout:12000},async t=>{
    const f=await fixture(t);
    const old=await f.worker('old');
    await f.ingress.resumeVerified('old',()=>true);
    await old.send('hold');
    await f.emit(0,'uncertain');
    await t.waitFor(()=>assert.ok(old.messages.some(m=>m[0]==='received')));
    const exit=once(old.child,'exit');
    old.child.stdin.write('[9,"exit"]\n');
    await exit;
    await t.waitFor(()=>assert.equal(f.ingress.snapshot().uncertain,1));
    const next=await f.worker('new');
    assert.throws(()=>f.ingress.resume('new'),{published:'no'});
    assert.equal(f.ingress.snapshot().paused,true);
    assert.equal(f.ingress.snapshot().fenced,true);
    assert.equal(next.messages.some(m=>m[0]==='received'),false);
  });

test('published parts survive an incomplete response, and an in-flight platform send is not repeated after child exit',
  {timeout:12000},async t=>{
    const f=await fixture(t);
    const old=await f.worker('old');
    await f.ingress.resumeVerified('old',()=>true);
    f.override=()=>{throw Object.assign(Error('platform-specific secret details'),{published:'unknown',parts:[{id:'first-part'}]});};
    assert.deepEqual(await old.send('send',{text:'partial'}),['unknown',[{id:'first-part'}]]);
    const finished=Promise.withResolvers();
    f.override=()=>finished.promise;
    old.child.stdin.write('[99,"send",{"text":"already issued"}]\n');
    await t.waitFor(()=>assert.equal(f.sends.length,2));
    const exit=once(old.child,'exit');
    old.child.kill();
    await exit;
    assert.equal(f.ingress.snapshot().fenced,true);
    assert.equal(f.ingress.snapshot().inflight,1);
    finished.resolve([{id:'late-confirmation'}]);
    await t.waitFor(()=>assert.equal(f.ingress.snapshot().inflight,0));
    assert.equal(f.sends.length,2);
    assert.equal(f.ingress.snapshot().online,false);
    const next=await f.worker('new');
    assert.throws(()=>f.ingress.resume('new'),{published:'no'});
    assert.equal(next.messages.some(m=>m[0]==='received'),false);
  });
