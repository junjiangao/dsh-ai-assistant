import assert from 'node:assert/strict';
import { existsSync,mkdtempSync,readFileSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createSupervisor } from '../src/supervisor.js';
const logger={info(){},warn(){},error(){}};

test('纯 Web 进程持有锁和心跳，并发 disposer 也先清理参与者再释放锁',async t=>{
  const dshHome=mkdtempSync(join(tmpdir(),'assistant-supervisor-'));t.after(()=>rmSync(dshHome,{recursive:true,force:true}));
  const supervisor=createSupervisor({dshHome,config:{watchdog:{enabled:false}},env:{},logger});
  const lock=join(dshHome,'run','host.pid'),heartbeat=join(dshHome,'run','heartbeat.json');
  assert.equal(existsSync(lock),true);assert.equal(existsSync(heartbeat),true);
  assert.throws(()=>createSupervisor({dshHome,env:{},logger}),/已|lock|持有|运行/u);
  let calls=0,release;
  const gate=new Promise(resolve=>{release=resolve;});
  const stop=supervisor.registerParticipant({id:'channels',stop:async()=>{calls++;assert.equal(existsSync(lock),true);await gate;assert.equal(existsSync(lock),true);}});
  const pending=Promise.all([stop(),supervisor.dispose(),stop()]);
  await Promise.resolve();release();await pending;
  assert.equal(calls,1);assert.equal(existsSync(lock),false);
  const last=readFileSync(heartbeat,'utf8');
  supervisor.heartbeat.write();
  assert.equal(readFileSync(heartbeat,'utf8'),last,'晚到回调不能改写停服心跳');
  const next=createSupervisor({dshHome,config:{watchdog:{enabled:false}},env:{},logger});
  await next.dispose();
});
