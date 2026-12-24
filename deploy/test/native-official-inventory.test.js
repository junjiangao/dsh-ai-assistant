import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createResidentIngress } from '../../packages/assistant-native-im/src/resident-ingress.js';
import { handover } from '../native-handover.mjs';

// 3c8592f: packages/experimental/im-connector-{lark,qq}/src/platform.ts and
// vendor/im/adapter-{lark,qq}/src/bot.ts. Feishu is a Lark option and
// mounted Bot.platform, NOT a separate registration or Bot.id prefix.
const official = [
  {platform:'lark',appId:'app1',satoriId:'lark:app1',options:{},product:'feishu'},
  {platform:'lark',appId:'app2',satoriId:'lark:app2',options:{platform:'lark'},product:'lark'},
  {platform:'qq',appId:'123',satoriId:'qq:123',options:{},product:'qq'},
];
const from = {generation:'old',dsh:'0.4.0-alpha.1',build:'c'.repeat(64),assistant:'commit:'+'a'.repeat(40)};
const to = {...from,generation:'next',assistant:'commit:'+'b'.repeat(40)};
const resident = {bot:'telegram:123',source:'im-connector:bot-1',revision:'v1'};

test('a registered official platform does not imply a resident adapter', t => {
  const directory = mkdtempSync(join(tmpdir(),'official-resident-'));
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  for (const {satoriId:bot} of official) {
    const accounts = [resident,{bot,source:'im-connector:bot-2',revision:'v2'}];
    assert.throws(()=>createResidentIngress({directory,accounts,retentionMs:60000}), /Incomplete native connector inventory/u);
  }
});

// Real coordinator and resident SQLite buffer. Fixture observations only:
// no DSH process, live SDK, credentials or platform connection here.
test('mixed Profile: an uncovered enabled Connector blocks before pausing the active generation', async t => {
  const directory = mkdtempSync(join(tmpdir(),'official-inventory-'));
  const ingress = createResidentIngress({directory,accounts:[resident],retentionMs:60000});
  t.after(async()=>{await ingress.close();rmSync(directory,{recursive:true,force:true});});
  await ingress.start(resident,hooks=>({
    async start(){hooks.status('online');}, async stop(){}, async send(){assert.fail('unexpected send');}
  }));
  ingress.attach(from.generation,{account:resident,ready:()=>true,async accept(){assert.fail('unexpected intake');}});
  ingress.resume(from.generation);
  const active = {id:'bot-1',enabled:true,platform:'telegram',satoriId:resident.bot,externalTransport:true};
  const source = row=>({id:'im-connector:'+row.id,bot:row.satoriId,dispatch:{cwd:'/fixture'}});
  for (const {product,...account} of official) {
    const direct = {...account,id:'bot-2',enabled:true};
    const calls = [];
    let mounted = true, admitted = true, rule = source(active), platform = active.platform;
    const ctx = {
      imConnector:{
        list:()=>[active,direct],
        state:id=>id===direct.id && !mounted ? {kind:'unavailable'} : {kind:'running',status:1},
      },
      im:{getReceivedEvent:()=>undefined,status:()=>({
        sources:[rule,...(direct.enabled && admitted ? [source(direct)] : [])],
        bots:[{id:active.satoriId,platform,status:1},...(direct.enabled && mounted ?
          [{id:direct.satoriId,platform:product,status:1}] : [])],
      })},
    };
    const unexpected = async()=>{calls.push('mutation');return false;};
    const supervisor = {
      owner:()=>({...from,ctx,held:false,connectorHeld:false,barrier:true,revision:()=>resident.revision}),
      async prepare(target) {
        calls.push('prepare');
        direct.enabled = true; // A registration became active during the isolated probe.
        return {...target,ready:true,isolated:true,barrier:true,connectorHeld:true,externalTransport:true,eventReceipts:true};
      },
      fence:unexpected,settle:unexpected,release:unexpected,claim:unexpected,open:unexpected,
    };
    const check = async expected=>{
      assert.deepEqual(await handover({from,to,ingress,supervisor,checkpoint:{write:unexpected}}),{status:'blocked'});
      assert.deepEqual(calls,expected);
      const state = ingress.snapshot();
      assert.deepEqual([state.generation,state.paused,state.fenced],['old',false,false]);
    };
    await check([]); // Direct adapter online, but not resident.
    mounted = false;
    await check([]); // Withdrawal stops the adapter but retains the enabled bot and its rule.
    admitted = false;
    await check([]); // A refused rule at boot must not hide an enabled Connector record.
    mounted = admitted = true;
    direct.enabled = false;
    // Counts now match. The rule must use the Connector record ID, and
    // equal application IDs across platforms are not the same bot.
    rule = {...source(active),id:'im-connector:123'};
    await check([]);
    rule = {...source(active),bot:direct.satoriId};
    await check([]);
    rule = source(active);
    platform = product;
    await check([]);
    platform = active.platform;
    await check(['prepare']); // Disabled records pass preflight; recheck catches the new bot.
  }
});
