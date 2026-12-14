import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync,readFileSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Status } from '@deepseek-ai/cordis-plugin-im-core';
import { Heartbeat } from '@junjiangao/assistant-runtime/heartbeat';
import { connectorSnapshot } from '../src/connector-health.js';

test('原生连接状态随心跳更新，诊断不保存机器人标识、错误原文或过期快照',t=>{
  const home=mkdtempSync(join(tmpdir(),'im-snapshot-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const path=join(home,'heartbeat.json');
  const heartbeat=new Heartbeat({path});
  let status=Status.ONLINE;
  const connector={
    list:()=>[{enabled:true,platform:'telegram',id:'first'},{enabled:true,platform:'wecom',id:'second'},
      {enabled:false,platform:'discord'}],
    state:id=>id==='first' ? {kind:'running',status} : {kind:'failed',error:'private detail'}
  };
  const read=()=>JSON.parse(readFileSync(path,'utf8')).adapters.im;
  const stop=heartbeat.observe('im',()=>connectorSnapshot(connector));
  assert.deepEqual(read(),[{platform:'telegram',state:'online'},{platform:'wecom',state:'failed'}]);
  status=Status.RECONNECT;
  heartbeat.write();
  assert.equal(read()[0].state,'reconnecting');
  connector.list=()=>{throw Error('unavailable');};
  heartbeat.write();
  assert.equal(read(),undefined);
  const detach=heartbeat.observe('im',()=>[]);
  stop();
  assert.deepEqual(read(),[]);
  detach();
  assert.equal(read(),undefined);
});
