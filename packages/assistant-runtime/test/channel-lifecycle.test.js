import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createChannelLifecycles } from '../src/channel-lifecycle.js';
import { assertOperationActive } from '../src/operation-scope.js';
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};};
const spec=(extra={})=>({drainTimeoutMs:30,stopTimeoutMs:30,pending:()=>false,seal:async()=>{},stop:async()=>{},finalize:async()=>{},...extra});

test('draining 拒绝新请求，已受理 lease 可排空；旧注销不能移除新 epoch',async()=>{
 const registry=createChannelLifecycles(),gate=deferred(),calls=[];
 const first=registry.mount('telegram',spec({pause:()=>calls.push('pause'),seal:timeout=>calls.push('seal:'+timeout),stop:async()=>{calls.push('stop');},finalize:()=>calls.push('finalize')}));
 const accepted=first.run(async()=>{await gate.promise;assertOperationActive();return 'done';});
 const stopping=first.stop();assert.equal(first.phase,'draining');assert.equal(first.stop(),stopping);
 await assert.rejects(first.run(()=>{}),/排空/u);
 gate.resolve();assert.equal(await accepted,'done');await stopping;
 assert.deepEqual(calls,['pause','seal:false','stop','finalize']);
 const next=registry.mount('telegram',spec());assert.equal(next.epoch,2);
 await first.stop();assert.equal(registry.get('telegram'),next);await next.stop();
});

test('排空超时封口：晚返回的旧 lease 无法继续写入',async()=>{
 const registry=createChannelLifecycles(),gate=deferred();let timedOut;
 const channel=registry.mount('telegram',spec({seal:timeout=>{timedOut=timeout;}}));
 const accepted=channel.run(async()=>{await gate.promise;assertOperationActive();return 1;});
 const rejected=assert.rejects(accepted,/封口|失效/u);
 await channel.stop();assert.equal(timedOut,true);gate.resolve();await rejected;
 const next=registry.mount('telegram',spec());await next.stop();
});

test('stop 独立超时进入隔离态，同 ID 禁止争用，其他通道正常工作',async()=>{
 const registry=createChannelLifecycles(),stuck=deferred();
 const first=registry.mount('telegram',spec({stop:()=>stuck.promise}));
 await first.stop();assert.equal(first.phase,'quarantined');
 assert.throws(()=>registry.mount('telegram',spec()),/隔离/u);
 const other=registry.mount('wecom',spec());assert.equal(await other.run(()=>42),42);await other.stop();
 stuck.resolve();assert.equal(first.phase,'quarantined','超时后不自动猜测资源已经清理，需受管重启');
});
