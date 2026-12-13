import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { groupRoutingConfig, installGroupRouting } from '../src/group-routing.js';

const rule={chatId:'room',primary:'总台',members:[{appId:'one',alias:'总台'},{appId:'two',alias:'运维'},{appId:'three',alias:'测试'}],
  botUsers:['reporter']};
const bots = rule.members.map(m=>({...m,enabled:true,platform:'wecom',satoriId:'wecom:'+m.appId}));
const context = home => ({assistantStartup:{config:{dshHome:home}},imConnector:{list:()=>bots},logger:{warn(){}}});
const event = (id,messageId,mentions=[],sender='owner') => ({
  source:{id:'source-'+id,bot:'wecom:'+id},
  message:{chat:{bot:'wecom:'+id,source:'source-'+id,ref:{id:'room',type:'group'}},sender:{id:sender},
    referrer:{groupRouting:{messageId,mentions}}}
});

test('WeCom group defaults to primary and bounds named responders without allowing loops',()=>{
  const decide=installGroupRouting(context(),[{...rule,maxResponders:2}]);
  assert.equal(decide(event('one','normal')),true);
  assert.equal(decide(event('two','normal')),false);
  const named=['运维','测试','总台'];
  assert.equal(decide(event('two','mention',named)),true);
  assert.equal(decide(event('three','mention',named)),true);
  assert.equal(decide(event('one','mention',named)),false);
  assert.equal(decide(event('one','automation',[],'reporter')),false);
  assert.throws(()=>groupRoutingConfig([{...rule,primary:'未知'}]),/首响别名/u);
});

test('WeCom round-robin is durable across receptions by multiple bots and a restart', t=>{
  const home=mkdtempSync(join(tmpdir(),'native-im-group-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const policy={...rule,mode:'round-robin'};
  const first=installGroupRouting(context(home),[policy]);
  assert.equal(first(event('two','shared-1')),false);
  assert.equal(first(event('one','shared-1')),true);
  const next=installGroupRouting(context(home),[policy]);
  assert.equal(next(event('three','shared-1')),false);
  assert.equal(next(event('two','shared-2')),true);
  assert.equal(next(event('one','shared-2')),false);
  assert.equal(next(event('one',undefined)),true);
});
