import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deliverSegments, sendSegment } from '../src/final-delivery.js';
import { gatewayFailure, gatewayValue } from '../src/gateway-rpc.js';
import { createGatewayWorker } from '../src/gateway-worker.js';

// Same production error codec and worker proxy as the Unix transport, no live socket or IM.
for (const published of ['no','unknown']) test('direct/split album receipts agree: '+published, async t => {
  const id='telegram', account='default', chat={chatId:'42',threadId:'3'};
  const operations=[];
  const adapter={
    async sendAlbum(target) {
      assert.deepEqual(target,chat);
      operations.push('album');
      throw Object.assign(Error('album unavailable'),{telegramCode:400,published});
    },
    async sendDocument(target,file) {
      assert.deepEqual(target,chat);
      operations.push(file.path);
      return {messageId:file.path};
    }
  };
  let split;
  const worker=createGatewayWorker({
    generation:'test',report:error=>assert.fail(String(error)),
    registerAdapter(proxy) {
      split=proxy;
      return {unregister:async()=>{},lifecycle:()=>({phase:'stopped',leases:0})};
    },
    async rpc({op,method,args}) {
      if (op==='status') return {version:1,channels:[{id,account}]};
      if (op==='list') return [{id,account,methods:['send','edit','probe','sendAlbum','sendDocument']}];
      if (op!=='call') return null;
      let reply;
      try { reply={ok:true,value:await adapter[method](...args)}; }
      catch(error) { reply=gatewayFailure(error); }
      return gatewayValue(JSON.parse(JSON.stringify(reply)));
    }
  });
  t.after(()=>worker.stop());
  await worker.start();
  for (const transport of [adapter,split]) {
    operations.length=0;
    const segments=[{kind:'album',files:[{path:'a.png'},{path:'b.png'}],status:'pending'}];
    const delivery=deliverSegments({segments,save:async()=>{},
      send:part=>sendSegment(transport,chat,{run:(_key,action)=>action()},id,part)});
    if (published==='no') {
      await delivery;
      assert.deepEqual(operations,['album','a.png','b.png']);
      assert.deepEqual(segments.map(s=>s.messageId),['a.png','b.png']);
    } else {
      await assert.rejects(delivery);
      assert.deepEqual(operations,['album']);
      assert.equal(segments[0].status,'unknown');
    }
  }
});
