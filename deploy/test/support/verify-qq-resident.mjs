// Offline: node deploy/test/support/verify-qq-resident.mjs --source <DSH checkout> --runtime <DSH node_modules>
// Optional --adapter <unpacked cordis-plugin-im-adapter-qq@4.0.1> runs its released JS instead of vendor TS.
// Connector, fixtures and default adapter come from immutable RC Git objects.
// The default suite mocks HTTP, sockets and worker IM receipt/history.
// verify-host.mjs --qq-resident adds two Loader processes using the real
// candidate IM, JSON store and Connector, not the Rust lock or full Profile.
import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import ts from 'typescript';
import { pin, release, releasedAdapter } from './official-adapter.mjs';
import { Context, Satori } from '@deepseek-ai/cordis-plugin-im-core';
import { bindQQTrialChild, bindResidentChild } from '../../../packages/assistant-native-im/src/resident-ipc.js';
import { handover } from '../../native-handover.mjs';
import { createQQIngressTrial, residentBuild } from '../../../packages/assistant-native-im/src/resident-ingress.js';

const {values:{source,runtime,adapter:published,host}}=parseArgs({options:{
  source:{type:'string'},runtime:{type:'string'},adapter:{type:'string'},host:{type:'string'}
}});
assert(source && runtime,'Pass --source <DSH checkout> --runtime <DSH node_modules>');
const env={PATH:process.env.PATH,GIT_NO_LAZY_FETCH:'1',GIT_NO_REPLACE_OBJECTS:'1',
  GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null'};
const git=(...args)=>execFileSync('git',args,{cwd:source,env,encoding:'utf8'});
assert.equal(git('rev-parse','--verify','HEAD').trim(),pin,'Wrong DSH checkout');
// Receipt checks lazily load routing, including @junjiangao/assistant-runtime.
// Check workspace resolution before a missing dependency can look like an
// ambiguous platform receipt. The live ingress must still fail closed.
const {admitted}=await import('../../../packages/assistant-native-im/src/routing.js');
assert.equal(typeof admitted,'function');
const blob=path=>git('cat-file','blob',pin+':'+path);
const adapter='vendor/im/adapter-qq/';
const connector='packages/experimental/im-connector-qq/';
assert.equal(JSON.parse(blob(adapter+'package.json')).version,'4.0.1');
assert.equal(JSON.parse(blob(connector+'package.json')).version,release);
const packageEntry=releasedAdapter('qq',published);
const imports=new Map();
for (const [name,version] of Object.entries({'@deepseek-ai/cordis':'4.2.0','@deepseek-ai/schemastery':'3.20.0',
  '@deepseek-ai/cordis-plugin-im-core':'5.0.1','@deepseek-ai/satori-element':'4.0.1',zod:'4.6.6'})) {
  const root=name==='zod'?runtime:join(import.meta.dirname,'../../../node_modules');
  const pkg=JSON.parse(readFileSync(join(root,name,'package.json'),'utf8'));
  assert.equal(pkg.name,name);
  assert.equal(pkg.version,version,name);
  imports.set(name,name==='zod'?pathToFileURL(join(root,name,pkg.exports['.'].import)).href:import.meta.resolve(name));
}
assert.equal(ts.version,'5.9.3');
const prefix='pinned-qq:/';
const sdk=prefix+adapter+'src/index.ts';
registerHooks({
  resolve(name,ctx,next) {
    if (name.startsWith(prefix)) return {shortCircuit:true,url:name};
    if (!ctx.parentURL?.startsWith(prefix)) return next(name,ctx);
    if (name.startsWith('.')) return {shortCircuit:true,url:new URL(name,ctx.parentURL).href};
    if (name==='@deepseek-ai/cordis-plugin-im-adapter-qq') return {shortCircuit:true,url:sdk};
    if (name.startsWith('node:')) return next(name,ctx);
    assert.ok(imports.has(name),'Unexpected dependency: '+name);
    return next(imports.get(name),ctx);
  },
  load(url,ctx,next) {
    if (!url.startsWith(prefix)) return next(url,ctx);
    if (packageEntry && url===sdk) return {shortCircuit:true,format:'module',source:packageEntry};
    // QQBot uses @Inject. Let the pinned TS compiler emit the decorator.
    const name=url.slice(prefix.length);
    const result=ts.transpileModule(blob(name),{fileName:name,reportDiagnostics:true,compilerOptions:{
      target:ts.ScriptTarget.ES2023,module:ts.ModuleKind.ESNext,
    }});
    assert.deepEqual(result.diagnostics,[]);
    return {shortCircuit:true,format:'module',source:result.outputText};
  },
});
const {default:QQBot,Config,Opcode}=await import(sdk);
const {qqPlatform}=await import(prefix+connector+'src/platform.ts');
const platform=qqPlatform(assert.fail);
assert.equal(platform.adapter,QQBot);
const account={bot:platform.satoriId('123'),source:'im-connector:first',revision:'test-1'};
const direct=JSON.parse(blob(adapter+'tests/fixtures/c2c-message.json'));
const group=JSON.parse(blob(adapter+'tests/fixtures/group-at-message.json'));

class Socket extends EventTarget {
  sent=[];
  send(raw) {
    const {op,d}=JSON.parse(raw);
    this.sent.push({op,seq:d?.seq}); // No token or request headers in evidence.
  }
  close(code) {
    this.closed=code;
    this.dispatchEvent(Object.assign(new Event('close'),{code}));
  }
  receive(frame) {this.dispatchEvent(new MessageEvent('message',{data:JSON.stringify(frame)}));}
}
async function fixture(t,{accounts=[account],maxFrames=10}={}) {
  const directory=mkdtempSync(join(tmpdir(),'qq-ingress-'));
  const config={directory,accounts,maxFrames,retentionMs:60000};
  const ingress=createQQIngressTrial(config);
  const channels=[],calls=[];
  const f={ingress,calls,channels,config};
  t.after(async()=>{
    await ingress.close();
    for (const {ctx} of channels) await ctx.fiber.dispose();
    rmSync(directory,{recursive:true,force:true});
  });
  for (const row of accounts) {
    const ctx=new Context();
    await ctx.plugin(Satori);
    const sockets=[];
    const http=async(url,options)=>{
      const path=new URL(url).pathname;
      if (path.endsWith('/app/getAppAccessToken')) return Response.json({access_token:'mock',expires_in:7200});
      if (path==='/gateway') return Response.json({url:'wss://fixture.invalid/'});
      if (path==='/users/@me') return Response.json({id:'self'});
      if (options.method==='POST' && path.endsWith('/messages')) {
        calls.push({bot:row.bot,path,...options.data});
        return f.respond ? f.respond() : Response.json({id:'result-'+calls.length,ext_info:{ref_idx:'alias-'+calls.length}});
      }
      assert.fail('Unexpected QQ request');
    };
    http.ws=()=>{const socket=new Socket();sockets.push(socket);return socket;};
    ctx.provide('http',http);
    const appId=row.bot.slice(3);
    const cfg=platform.adapterConfig({appId},platform.options({}),'fixture-only');
    const bot=new QQBot(ctx,Config({...cfg,ws:{retryInterval:10,retryLazy:10}}));
    channels.push({ctx,bot,sockets});
    await ingress.startQQ(row,bot);
    await t.waitFor(()=>assert.equal(sockets.length,1));
    const [socket]=sockets;
    socket.dispatchEvent(new Event('open'));
    socket.receive({op:Opcode.HELLO,d:{heartbeat_interval:60000}});
    await t.waitFor(()=>assert.equal(socket.sent.at(-1)?.op,Opcode.IDENTIFY));
    socket.receive({op:0,t:'READY',s:1,d:{session_id:'session',user:{id:'self'}}});
    await t.waitFor(()=>assert.equal(bot.adapter.seq,1));
  }
  assert.equal(ingress.snapshot().online,true);
  f.dispatch=async(sample,seq,channel=0,age=0)=>{
    const {bot,sockets}=channels[channel];
    sockets.at(-1).receive({...sample,s:seq,d:{...sample.d,timestamp:new Date(Date.now()-age).toISOString()}});
    await t.waitFor(()=>assert.equal(bot.adapter.seq,seq));
  };
  f.worker=async(generation,index=0)=>{
    const row=accounts[index],frames=[],history=new Map(),acks=new Map();
    const ctx={get:key=>ctx[key],
      imConnector:{list:()=>[{id:row.source.slice(13),enabled:true,externalTransport:true,satoriId:row.bot}]},
      im:{sources:new Map([[row.source,{bot:row.bot,dispatch:{}}]]),history,
        getReceivedEvent:(bot,id)=>bot===row.bot?acks.get(id):undefined}};
    const transport=residentBuild(ingress,generation,()=>true)({ctx,...row,status(){},
      async emit(frame) {
        frames.push(frame);
        if (f.missing) return;
        const key=row.bot+'|'+frame.id;
        history.set(key,{via:'platform',key,referrer:frame.referrer,sender:{...frame.sender,self:false},
          chat:{bot:row.bot,source:row.source,key:row.bot+'|'+frame.chat.id,ref:frame.chat}});
        acks.set(frame.id,{receivedAt:Date.now(),...(!f.ignored?{message:key}:{})});
      }});
    await transport.start();
    const send=({chat,referrer},operation)=>transport.send({chat,referrer},{operation,text:'已收到'});
    return {frames,send,stop:()=>transport.stop()};
  };
  return f;
}

test('QQ official WS commits while held; passive owner, seq and reply limits survive a worker change',async t=>{
  const f=await fixture(t);
  const old=await f.worker('old'),next=await f.worker('new');
  await f.dispatch(direct,2);
  assert.equal(f.ingress.snapshot().pending,1);
  assert.deepEqual(old.frames,[]);
  await f.ingress.resumeVerified('old',()=>true);
  await t.waitFor(()=>assert.equal(f.ingress.snapshot().pending,0));
  const [directFrame]=old.frames;
  assert.equal(directFrame.text,direct.d.content);
  assert.deepEqual(Object.keys(directFrame.referrer),['qqPassiveV1']);
  assert.equal(directFrame.id,direct.d.id);
  assert.deepEqual(await old.send(directFrame,'op1'),[{id:'result-1',aliases:['alias-1']}]);
  await assert.rejects(next.send(directFrame,'op2'),{published:'no'});
  f.ingress.pause('old');
  await f.ingress.drain('old');
  await f.dispatch(group,3);
  assert.equal(f.ingress.snapshot().pending,1);
  await f.ingress.resumeVerified('new',()=>true);
  f.ingress.detach('old');
  await t.waitFor(()=>assert.equal(f.ingress.snapshot().pending,0));
  const [groupFrame]=next.frames;
  assert.equal(groupFrame.id,group.d.id);
  assert.equal(groupFrame.mentionsSelf,true);
  assert.doesNotMatch(JSON.stringify(groupFrame),/auth_token|message_scene|raw/u);
  await assert.rejects(old.send(directFrame,'op2'),{published:'no'});
  await assert.rejects(next.send(directFrame,'op1'),{published:'no'});
  for (let n=2;n<=4;n++) await next.send(directFrame,'op'+n);
  await assert.rejects(next.send(directFrame,'op5'),{published:'no'});
  for (let n=1;n<=5;n++) await next.send(groupFrame,'op'+n);
  await assert.rejects(next.send(groupFrame,'op6'),{published:'no'});
  assert.deepEqual(f.calls.map(c=>c.msg_seq),[2,3,4,5,2,3,4,5,6]);
  assert.ok(f.calls.slice(0,4).every(c=>c.msg_id===direct.d.id && c.path==='/v2/users/'+direct.d.author.id+'/messages'));
  assert.ok(f.calls.slice(4).every(c=>c.msg_id===group.d.id && c.path==='/v2/groups/'+group.d.group_openid+'/messages'));
  await f.dispatch(group,4);
  assert.equal(next.frames.length,1);
  assert.equal(f.channels[0].sockets.length,1);
});

test('QQ gateway resumes from the last SQLite commit, not a later dispatch refused while full',async t=>{
  const f=await fixture(t,{maxFrames:1});
  const [{bot,sockets}]=f.channels;
  await f.dispatch(direct,2);
  sockets[0].receive({...group,s:3});
  await t.waitFor(()=>assert.equal(sockets.length,2));
  assert.equal(sockets[0].closed,3000);
  assert.equal(bot.adapter.seq,2);
  sockets[1].dispatchEvent(new Event('open'));
  sockets[1].receive({op:Opcode.HELLO,d:{heartbeat_interval:60000}});
  await t.waitFor(()=>assert.deepEqual(sockets[1].sent.at(-1),{op:Opcode.RESUME,seq:2}));
  sockets[1].receive({op:0,t:'RESUMED',s:2});
  await t.waitFor(()=>assert.equal(f.ingress.snapshot().online,true));
  const worker=await f.worker('next');
  await f.ingress.resumeVerified('next',()=>true);
  await t.waitFor(()=>assert.equal(f.ingress.snapshot().pending,0));
  await f.dispatch(group,3);
  await t.waitFor(()=>assert.equal(f.ingress.snapshot().pending,0));
  assert.deepEqual(worker.frames.map(frame=>frame.id),[direct.d.id,group.d.id]);
  assert.equal(f.calls.length,0);
});

test('QQ two accounts have separate reply routes, aliases and sequence domains',async t=>{
  const second={bot:'qq:456',source:'im-connector:second',revision:'test-2'};
  const f=await fixture(t,{accounts:[account,second]});
  const a=await f.worker('same',0),b=await f.worker('same',1);
  await f.ingress.resumeVerified('same',()=>true);
  await f.dispatch(direct,2,0);
  await f.dispatch(direct,2,1);
  await t.waitFor(()=>assert.equal(f.ingress.snapshot().pending,0));
  assert.notDeepEqual(a.frames[0].referrer,b.frames[0].referrer);
  await assert.rejects(b.send(a.frames[0],'op1'),{published:'no'});
  await a.send(a.frames[0],'op1');
  await b.send(b.frames[0],'op1');
  assert.deepEqual(f.calls.map(c=>[c.bot,c.msg_seq]),[['qq:123',2],['qq:456',2]]);
});

test('QQ ignored native receipts and an expired inbound event never authorize active sends',async t=>{
  const f=await fixture(t),worker=await f.worker('old');
  await f.ingress.resumeVerified('old',()=>true);
  f.ignored=true;
  await f.dispatch(direct,2);
  await t.waitFor(()=>assert.equal(f.ingress.snapshot().pending,0));
  await assert.rejects(worker.send(worker.frames[0],'op1'),{published:'no'});
  f.ignored=false;
  await f.dispatch(group,3,0,300_000);
  await t.waitFor(()=>assert.equal(f.ingress.snapshot().pending,0));
  await f.dispatch(group,4); // new decode time must not renew the original window.
  await assert.rejects(worker.send(worker.frames[1],'op1'),{published:'no'});
  assert.equal(worker.frames.length,2);
  assert.equal(f.calls.length,0);
});

test('QQ missing native readback keeps the committed event uncertain, not replayable',async t=>{
  const f=await fixture(t),worker=await f.worker('old'),next=await f.worker('next');
  f.missing=true;
  await f.ingress.resumeVerified('old',()=>true);
  await f.dispatch(direct,2);
  await t.waitFor(()=>assert.equal(f.ingress.snapshot().uncertain,1));
  await f.dispatch(direct,3);
  await assert.rejects(worker.send(worker.frames[0],'op1'),{published:'no'});
  await assert.rejects(f.ingress.drain('old'));
  await assert.rejects(f.ingress.resumeVerified('next',()=>true));
  assert.equal(worker.frames.length,1);
  assert.equal(next.frames.length,0);
  assert.equal(f.calls.length,0);
});

for (const [name,respond] of [
  ['missing platform ID',()=>Response.json({})],
  ['platform duplicate response',()=>Response.json({code:40054005},{status:400})],
  ['lost HTTP response',()=>{throw Error('mock unavailable');}],
]) test('QQ '+name+' fences the owner without repeating, incrementing or activating',async t=>{
  const f=await fixture(t),worker=await f.worker('old');
  await f.worker('next');
  await f.ingress.resumeVerified('old',()=>true);
  await f.dispatch(group,2);
  await t.waitFor(()=>assert.equal(f.ingress.snapshot().pending,0));
  f.respond=respond;
  await assert.rejects(worker.send(worker.frames[0],'op1'),{published:'unknown'});
  assert.equal(f.ingress.snapshot().fenced,true);
  await assert.rejects(worker.send(worker.frames[0],'op1'),{published:'no'});
  await assert.rejects(f.ingress.resumeVerified('next',()=>true));
  assert.deepEqual(f.calls.map(c=>[c.msg_id,c.msg_seq]),[[group.d.id,2]]);
});

test('QQ resident restart holds queued rows without recreating an expired owner or passive budget',async t=>{
  const f=await fixture(t);
  await f.dispatch(direct,2);
  assert.equal(f.ingress.snapshot().pending,1);
  await f.ingress.close();
  const reopened=createQQIngressTrial(f.config);
  try {
    assert.equal(reopened.snapshot().pending,0);
    assert.equal(reopened.snapshot().uncertain,1);
  } finally {await reopened.close();}
});

test('QQ dedicated trial cannot enter production preflight even with a live generation',async t=>{
  const f=await fixture(t);
  await f.worker('old');
  await f.ingress.resumeVerified('old',()=>true);
  assert.equal(f.ingress.snapshot().payloadMode,'qq-passive-trial');
  const from={generation:'old',dsh:release,build:'c'.repeat(64),assistant:'commit:'+'a'.repeat(40)};
  const to={...from,generation:'next',assistant:'commit:'+'b'.repeat(40)};
  const calls=[];
  const unexpected=()=>calls.push('unexpected');
  const supervisor={owner(){
    calls.push('owner');
    return {...from,held:false,get ctx(){unexpected();return {};}};
  },prepare:unexpected,fence:unexpected,settle:unexpected,release:unexpected,claim:unexpected,open:unexpected};
  assert.deepEqual(await handover({from,to,ingress:f.ingress,supervisor,checkpoint:{write:unexpected}}),{status:'blocked'});
  assert.deepEqual(calls,['owner']);
  assert.equal(f.ingress.snapshot().paused,false);
});

// Optional path from verify-host --qq-resident. This time the worker has
// the pinned, patched IM service and native JSON storage, not a Map fixture.
if (host) test('QQ IPC: two Loader PIDs reopen the same native receipts, not a second gateway or reply budget',
  {timeout:30000},async t=>{
    const directory=mkdtempSync(join(tmpdir(),'qq-loader-'));
    const worker=join(import.meta.dirname,'qq-host-worker.mjs');
    const options={cwd:directory,env:{HOME:directory,TMPDIR:directory}};
    const execArgv=['--import',join(host,'resolve.mjs')];
    const access={chats:['user:'+direct.d.author.id,'group:'+group.d.group_openid],
      users:[direct.d.author.user_openid,group.d.author.member_openid]};
    const children=[];
    t.after(async()=>{
      for (const child of children) if (child.exitCode===null && child.signalCode===null) {
        const exit=once(child,'exit');
        child.kill();
        await exit;
      }
      rmSync(directory,{recursive:true,force:true});
    });
    const row=JSON.parse(execFileSync(process.execPath,[...execArgv,worker,host,'seed',JSON.stringify(access)],
      {...options,encoding:'utf8',timeout:8000}));
    assert.equal(row.bot,account.bot);
    const f=await fixture(t,{accounts:[row]});
    assert.equal(f.ingress.snapshot().payloadMode,'qq-passive-trial');
    async function launch(generation) {
      const child=fork(worker,[host,generation,JSON.stringify(row)],{...options,execArgv,stdio:['pipe','pipe','inherit','ipc']});
      children.push(child);
      const result=new Map();
      createInterface({input:child.stdout}).on('line',line=>{
        const [id,value]=JSON.parse(line);
        result.set(id,value);
      });
      assert.throws(()=>bindResidentChild(f.ingress,generation,child),{published:'no'});
      bindQQTrialChild(f.ingress,generation,child,8000);
      let sequence=0;
      const read=async id=>{
        await t.waitFor(()=>assert.ok(result.has(id)),{timeout:7000});
        return result.get(id);
      };
      const request=(...args)=>{
        child.stdin.write(JSON.stringify([++sequence,...args])+'\n');
        return read(sequence);
      };
      assert.equal(await read('ready'),child.pid);
      return {
        request,pid:child.pid,
        resume:()=>f.ingress.resumeVerified(generation,()=>request('online')),
        async close() {
          const exited=once(child,'exit');
          assert.equal(await request('close'),true);
          child.stdin.end();
          assert.deepEqual(await exited,[0,null]);
        },
      };
    }
    const old=await launch('old');
    await old.resume();
    await f.dispatch(direct,2);
    await t.waitFor(()=>assert.equal(f.ingress.snapshot().pending,0));
    assert.equal(f.ingress.snapshot().uncertain,0);
    const initial={key:row.bot+'|'+direct.d.id,source:row.source,chat:access.chats[0],text:direct.d.content,pending:0,dispatched:[row.bot+'|'+direct.d.id]};
    assert.deepEqual(await old.request('history',direct.d.id),initial);
    const first={status:'confirmed',key:row.bot+'|result-1',physical:'result-1'};
    assert.deepEqual(await old.request('reply',direct.d.id,'first'),first);
    f.ingress.pause('old');
    await f.ingress.drain('old');
    await old.close();
    const incoming={...group,d:{...group.d,content:'新一代普通消息'}};
    await f.dispatch(incoming,3);
    assert.equal(f.ingress.snapshot().pending,1);
    const next=await launch('next');
    assert.notEqual(next.pid,old.pid);
    assert.deepEqual(await next.request('history',direct.d.id),{...initial,dispatched:[]});
    await next.resume();
    f.ingress.detach('old');
    await t.waitFor(()=>assert.equal(f.ingress.snapshot().pending,0));
    assert.equal(f.ingress.snapshot().uncertain,0);
    assert.deepEqual(await next.request('history',group.d.id),{key:row.bot+'|'+group.d.id,source:row.source,
      chat:access.chats[1],text:incoming.d.content,pending:0,dispatched:[row.bot+'|'+group.d.id]});
    assert.deepEqual(await next.request('reply',direct.d.id,'first'),{status:'confirmed',key:first.key});
    assert.equal(f.calls.length,1); // DSH returns the recorded result without invoking QQ.
    assert.deepEqual(await next.request('reply',direct.d.id,'second'),{status:'confirmed',key:row.bot+'|result-2',physical:'result-2'});
    assert.deepEqual(await next.request('reply',group.d.id,'third'),{status:'confirmed',key:row.bot+'|result-3',physical:'result-3'});
    f.respond=()=>Response.json({});
    assert.deepEqual(await next.request('reply',group.d.id,'last'),{status:'uncertain'});
    assert.equal(f.ingress.snapshot().fenced,true);
    assert.deepEqual(await next.request('reply',group.d.id,'last'),{status:'uncertain'});
    assert.deepEqual(f.calls.map(c=>[c.msg_id,c.msg_seq]),[[direct.d.id,2],[direct.d.id,3],[group.d.id,2],[group.d.id,3]]);
    assert.equal(f.channels[0].sockets.length,1);
    await next.close();
  });
