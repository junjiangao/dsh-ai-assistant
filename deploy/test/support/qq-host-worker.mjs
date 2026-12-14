// Loaded only by verify-qq-resident.mjs with the pinned compiled candidate
// from verify-host.mjs. Control uses stdin/stdout, not the adapter's IPC.
import assert from 'node:assert/strict';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { residentBuild } from '../../../packages/assistant-native-im/src/resident-ingress.js';
import { residentQQTrialPort } from '../../../packages/assistant-native-im/src/resident-ipc.js';

const [stage,generation,config]=process.argv.slice(2);
const { compose }=await import(pathToFileURL(join(stage,'build/experimental/im-connector/tests/native-profile-host.mjs')));
const transport=new URL('../../../packages/assistant-native-im/src/transport.js',import.meta.url).href;
const directory=process.cwd(),settings=JSON.parse(config);
const seed=generation==='seed';
const port=seed ? undefined : residentQQTrialPort(process,generation,[settings],8000);
const {ctx,model,dispose}=await compose(directory,transport,seed,generation,{
  platform:'qq',
  build:port && residentBuild(port,generation,()=>process.connected && ctx.imConnector.isConfigurationHeld()),
});
const line=value=>console.log(JSON.stringify(value));
if (seed) {
  const record=await ctx.imConnector.createExternal({platform:'qq',appId:'123',label:'QQ offline',
    access:{...settings,writable:true,dispatch:{agentPreset:'fixture',cwd:directory,provider:'mock',model:'mock'}}});
  assert.deepEqual(await ctx.credentials.listRecords(),[]);
  await dispose();
  line({source:'im-connector:'+record.id,bot:record.satoriId,revision:'fixture'});
} else {
  const [record]=ctx.imConnector.list();
  assert.equal(record.satoriId,settings.bot);
  assert.equal(record.externalTransport,true);
  assert.equal('im-connector:'+record.id,settings.source);
  const dispatched=[];
  ctx.on('im/message',({message})=>{
    dispatched.push(message.key);
    return {kind:'ignored',reason:'fixture'};
  });
  const held=ctx.im.holdDispatchForHandover();
  assert.equal(typeof held,'symbol');
  const deadline=Date.now()+5000;
  while (ctx.imConnector.state(record.id).kind!=='running') {
    if (Date.now()>deadline) throw Error('QQ worker did not mount');
    await delay(10);
  }
  line(['ready',process.pid]);
  for await (const raw of createInterface({input:process.stdin})) {
    const [n,command,id,operationId]=JSON.parse(raw);
    assert.equal(ctx.imConnector.isConfigurationHeld(),true);
    assert.equal(model.requests.length,0);
    if (command==='close') {
      const token=ctx.im.holdDispatchForHandover();
      assert.equal(typeof token,'symbol');
      assert.equal(await ctx.im.waitHeldDispatch(token),true);
      assert.equal(ctx.im.trySealHeldImWork(token),true);
      await dispose();
      port.close();
      line([n,true]);
      break;
    }
    if (command==='online') {
      const current=ctx.imConnector.state(record.id);
      line([n,current.kind==='running' && current.status===1 &&
        ctx.im.status().bots.some(b=>b.id===settings.bot && b.platform==='qq' && b.status===1) &&
        ctx.im.releaseHeldDispatch(held)]);
      continue;
    }
    const receipt=ctx.im.getReceivedEvent(settings.bot,id);
    assert.equal(receipt?.message,settings.bot+'|'+id);
    const message=ctx.im.history.get(receipt.message);
    assert.equal(message.via,'platform');
    assert.equal(message.sender.self,false);
    assert.equal(message.chat.source,settings.source);
    assert.equal(message.chat.bot,settings.bot);
    assert.deepEqual(Object.keys(message.referrer),['qqPassiveV1']);
    if (command==='history') {
      const end=Date.now()+3000;
      while (ctx.im.status().pendingMessages!==0 && Date.now()<end) await delay(10);
      line([n,{key:message.key,text:message.text,chat:message.chat.ref.id,source:message.chat.source,
        pending:ctx.im.status().pendingMessages,dispatched}]);
      continue;
    }
    assert.equal(command,'reply');
    const result=await ctx.im.send(message.chat.key,'收到',{referrer:message.referrer,operationId});
    line([n,{status:result.status,key:result.message?.key,physical:result.handle?.parts[0]?.id}]);
  }
}
