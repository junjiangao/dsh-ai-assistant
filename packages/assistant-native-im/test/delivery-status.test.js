import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { installImDeliveryStatus } from '../src/delivery-status.js';
import { collectPresented } from '../src/presented-files.js';
import { splitMarkdown } from '../../channel-telegram/src/markdown.js';

const trigger = {key:'telegram:42|1:8',chat:{source:'source-a',bot:'telegram:42',key:'telegram:42|1#9',ref:{id:'9',type:'thread'},parent:'telegram:42|1'},
  sender:{id:'7'},addressed:true};
const input = {sessionId:'session-1',turn:1,trigger,text:'终稿',quote:trigger.key};
function fixture(home,outcomes,{segment=false,anchor='first',workspace}={}) {
  let handle, active=true;
  const sends=[], replies=[];
  const publish=installImDeliveryStatus({
    assistantStartup:{config:{dshHome:home}},logger:{warn(){}},
    get:name=>name==='workspaceFiles' ? workspace : name==='assistantTelegram' && segment ? {splitFinal:text=>splitMarkdown(text,4096)}
      : name==='assistantNativeIm' ? {effectiveDisplay:()=>({anchor})} : undefined,
    im:{history:{get:()=>trigger},async send(chat,text,options){
      sends.push({chat,text,options});
      const result=outcomes.shift()??'confirmed';
      return typeof result==='string' ? {status:result} : result;
    }},
    on(name,method){assert.equal(name,'im/message');handle=method;}
  }, (session, message)=>active && session==='session-1' && message.chat.key===trigger.chat.key);
  return {sends,replies,publish,revoke(){active=false;},command(input,key='command-id', message=trigger){
    return handle({message:{...message,key,command:{name:'delivery',rawInput:input}},source:{id:message.chat.source,writable:true},
      async reply(text){replies.push(text);}},()=>{throw new Error('command was not claimed');});
  }};
}
function instance(t) {
  const home=mkdtempSync(join(tmpdir(),'native-im-delivery-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  return home;
}

test('known no-send may be resent manually after restart using a new native operation id', async t => {
  const home=instance(t),prev=fixture(home,['failed']);
  assert.equal(await prev.publish(input),'failed');
  assert.equal(await prev.publish(input),'failed');
  assert.equal(prev.sends.length,1);
  const next=fixture(home,['confirmed']);
  await next.command('status');
  assert.match(next.replies.at(-1),/确认未送达/u);
  await next.command('retry');
  await next.command('retry');
  assert.equal(next.sends.length,1);
  assert.equal(next.sends[0].chat,trigger.chat.key);
  assert.notEqual(next.sends[0].options.operationId,prev.sends[0].options.operationId);
  assert.match(next.replies.at(-1),/已送达/u);
});

test('unknown and partial deliveries are never resent and can only be reconciled in the original thread', async t => {
  for (const state of ['uncertain','partial']) {
    const home=instance(t),f=fixture(home,[state]);
    assert.equal(await f.publish(input),state);
    await f.command('status');
    const id=f.replies.at(-1).match(/([0-9a-f]{12})/u)[1];
    await f.command('retry');
    await f.command('resolve '+id+' 1 received','other',{...trigger,chat:{...trigger.chat,key:'telegram:42|1#10',ref:{id:'10',type:'thread'}}});
    assert.match(f.replies.at(-1),/没有匹配/u);
    await f.command('resolve '+id+' 1 received');
    assert.match(f.replies.at(-1),/人工核对已收到/u);
    await f.command('retry');
    assert.equal(f.sends.length,1);
  }
});

test('Telegram 长终稿明确拒绝后从失败段继续，只结算一次同一个平台预览', async t=>{
  const home=instance(t), text='第一段\n '+ '天'.repeat(4500)+ '尾部';
  const segments=splitMarkdown(text,4096);
  assert.equal(segments.length,2);
  const f=fixture(home,['confirmed','failed'],{segment:true});
  assert.equal(await f.publish({...input,text,referrer:{oneShot:'old preview'}}),'partial');
  assert.deepEqual(f.sends.map(row=>row.text),segments);
  assert.equal(f.sends[0].options.quote,trigger.key);
  assert.equal(f.sends[1].options.quote,undefined);
  assert.equal(f.sends[1].options.referrer,undefined);
  const recovered=fixture(home,['confirmed'],{segment:true});
  await recovered.command('retry');
  assert.equal(recovered.sends.length,1);
  assert.equal(recovered.sends[0].text,segments[1]);
  assert.equal(recovered.sends[0].chat,trigger.chat.key);
  assert.notEqual(recovered.sends[0].options.operationId,f.sends[1].options.operationId);
  assert.match(recovered.replies.at(-1),/已送达/u);
});

test('Telegram 中间段未知时不重发；核对收到后只续未尝试段', async t=>{
  const home=instance(t), text='第一段\n '+ '天'.repeat(8500)+ '尾部';
  const segments=splitMarkdown(text,4096);
  assert.equal(segments.length,3);
  const f=fixture(home,['confirmed','uncertain'],{segment:true,anchor:'all'});
  assert.equal(await f.publish({...input,text}),'uncertain');
  assert.deepEqual(f.sends.map(row=>row.text),segments.slice(0,2));
  const recovered=fixture(home,['confirmed'],{segment:true,anchor:'all'});
  await recovered.command('status');
  const id=recovered.replies.at(-1).match(/([0-9a-f]{12})/u)[1];
  await recovered.command('retry','retry-1');
  assert.equal(recovered.sends.length,0);
  await recovered.command('resolve '+id+' 2 received','resolve-1');
  assert.equal(recovered.sends.length,0);
  await recovered.command('retry','retry-2');
  assert.deepEqual(recovered.sends.map(row=>row.text),segments.slice(2));
  assert.equal(recovered.sends[0].options.quote,trigger.key);
  assert.match(recovered.replies.at(-1),/人工核对已收到/u);
});

test('已声明的工作区交付物沿原生 IM 独立发送；失败后不读取不同字节来补发',async t=>{
  const home=instance(t);
  const path='/work/project/notes.md';
  const stat=content=>({absolutePath:path,version:'same-version',bytes:Buffer.byteLength(content)});
  const workspace=content=>({
    async scopeOf(sessionId){return {sessionId,roots:[{host:{kind:'local'},rootDir:'/work/project'}]};},
    async stat(scope,file){assert.equal(scope.sessionId,input.sessionId);assert.deepEqual(file,{path});return stat(content);},
    async readFileBytes(scope,file,maxBytes,signal){
      assert.equal(scope.sessionId,input.sessionId);assert.deepEqual(file,{path});
      assert.equal(maxBytes,10*1024*1024);assert.ok(signal instanceof AbortSignal);
      return {absolutePath:path,version:'same-version',data:Buffer.from(content)};
    }
  });
  const f=fixture(home,['confirmed','failed'],{workspace:workspace('original')});
  assert.equal(await f.publish({...input,files:[{path,hostId:null}]}),'partial');
  assert.equal(f.sends.length,2);
  assert.equal(f.sends[1].text.children[0].attrs.name,'notes.md');
  assert.equal(f.sends[1].chat,trigger.chat.key);
  assert.equal(f.sends[1].text.children[0].attrs.src,'data:application/octet-stream;base64,b3JpZ2luYWw=');
  const next=fixture(home,['confirmed'],{workspace:workspace('altered!')});
  await next.command('retry');
  assert.equal(next.sends.length,0);
  assert.match(next.replies.at(-1),/附件不可用/u);
  assert.match(next.replies.at(-1),/附件内容已变化/u);
});

test('正文先失败也持久化远端主机，重启后只用原坐标经原生读取续发',async t=>{
  const home=instance(t),path='D:\\work\\report.pdf',hostId='build';
  const roots=[{host:{kind:'exec-host',id:hostId},rootDir:'D:\\work'}];
  const size=1024*1024+17,info={absolutePath:path,version:'v1',bytes:size},calls=[];
  const workspace={
    scopeOf:sessionId=>({sessionId,roots}),
    stat(scope,location){calls.push([scope.sessionId,location]);return info;},
    readFileBytes(scope,location,maxBytes) {
      calls.push([scope.sessionId,location,maxBytes]);
      return {absolutePath:path,version:'v1',data:Buffer.alloc(size)};
    }
  };
  const declared=new Map();
  collectPresented({get:()=>workspace},input.sessionId,{callId:'p',files:[{path},{path}]},declared);
  const files=await Promise.all(declared.values());
  assert.deepEqual(files,[{path,hostId}]);
  const f=fixture(home,['failed'],{workspace});
  assert.equal(await f.publish({...input,files}),'failed');
  assert.deepEqual(calls,[]);
  const [saved]=JSON.parse(readFileSync(join(home,'run/native-im-final-receipts.json'),'utf8'));
  assert.deepEqual(saved.parts[1].artifact,{path,hostId});
  const retry=fixture(home,['confirmed','confirmed'],{workspace});
  await retry.command('retry');
  assert.deepEqual(calls,[[input.sessionId,{path,hostId}],
    [input.sessionId,{path,hostId},10*1024*1024],[input.sessionId,{path,hostId}]]);
  assert.equal(retry.sends[1].text.children[0].attrs.name,'report.pdf');
});

test('远端附件明确失败后，重启只补发原主机相同内容，保留已确认正文',async t=>{
  const home=instance(t),rootDir=String.raw`\\share\docs\work`,path=rootDir+'\\notes.md',hostId='worker';
  const data=Buffer.from('same bytes'),info={absolutePath:path,version:'v1',bytes:data.length};
  const roots=[{host:{kind:'exec-host',id:hostId},rootDir}];
  const calls=[];
  const workspace={
    scopeOf:sessionId=>({sessionId,roots}),
    stat(_scope,location){calls.push(location);return info;},
    readFileBytes(_scope,location,maxBytes){calls.push(location);assert.equal(maxBytes,10*1024*1024);return {absolutePath:path,version:'v1',data};}
  };
  const declared=new Map();
  collectPresented({get:()=>workspace},input.sessionId,{callId:'p',files:[{path}]},declared);
  const first=fixture(home,['confirmed','failed'],{workspace});
  assert.equal(await first.publish({...input,files:await Promise.all(declared.values())}),'partial');
  const retry=fixture(home,['confirmed'],{workspace});
  await retry.command('retry');
  assert.deepEqual(calls,Array(6).fill({path,hostId}));
  assert.equal(retry.sends.length,1);
  assert.equal(retry.sends[0].text.children[0].attrs.src,first.sends[1].text.children[0].attrs.src);
  assert.notEqual(retry.sends[0].options.operationId,first.sends[1].options.operationId);
});

test('原生读取报告超限、读中变化或读后核对不一致时禁止上传附件',async t=>{
  const path='/work/a',bytes=1024*1024+1,info={absolutePath:path,version:'v1',bytes};
  const cases=[
    {error:Object.assign(new Error('too large'),{code:'workspace-file/too-large'}),reason:/附件.*10 MiB|超过/u},
    {error:Object.assign(new Error('changed'),{code:'workspace-file/changed'}),reason:/附件读取结果不一致/u},
    {result:{absolutePath:path,version:'v2',data:Buffer.alloc(bytes)},reason:/附件读取结果不一致/u},
    {result:{absolutePath:path,version:'v1',data:Buffer.alloc(bytes-1)},reason:/附件读取结果不一致/u},
    {result:{absolutePath:path,version:'v1',data:Buffer.alloc(bytes)},after:{absolutePath:path,version:'v2',bytes},reason:/附件读取结果不一致/u},
    {result:{absolutePath:path,version:'v1',data:Buffer.alloc(bytes)},after:{absolutePath:path,version:'v1',bytes:bytes+1},reason:/附件读取结果不一致/u}
  ];
  for (const item of cases) {
    const workspace={
      scopeOf:sessionId=>({sessionId,roots:[{host:{kind:'local'},rootDir:'/work'}]}),
      stat:()=>item.after ?? info,
      readFileBytes(){
        if(item.error)throw item.error;
        return item.result;
      }
    };
    const f=fixture(instance(t),[],{workspace});
    assert.equal(await f.publish({...input,files:[{path,hostId:null}]}),'unavailable');
    assert.equal(f.sends.length,1);
    await f.command('status');
    assert.match(f.replies.at(-1),item.reason);
  }
});

test('最多登记十六个不同的附件，同一声明只解析一次授权范围',async()=>{
  let count=0;
  const scopeOf=sessionId=>{count++;return {sessionId,roots:[{host:{kind:'local'},rootDir:'/work'}]};};
  const files=Array.from({length:18},(_,i)=>({path:'/work/'+i}));
  const declared=new Map();
  collectPresented({get:()=>({scopeOf})},input.sessionId,{callId:'p',files:[files[0],...files]},declared);
  assert.deepEqual(await Promise.all(declared.values()),files.slice(0,16).map(file=>({...file,hostId:null})));
  assert.equal(count,1);
});

test('旧回执缺少主机，或原主机不再授权时，不改从同路径的本机读取',async t=>{
  for(const artifact of [{path:'/work/report'},{path:'/work/report',hostId:'remote'}]) {
    const home=instance(t);
    const first=fixture(home,['failed']);
    await first.publish({...input,files:[artifact]});
    let stats=0;
    const workspace={
      scopeOf:sessionId=>({sessionId,roots:[{host:{kind:'local'},rootDir:'/work'}]}),
      stat(){stats++;}
    };
    const next=fixture(home,['confirmed'],{workspace});
    await next.command('retry');
    assert.equal(stats,0);
    assert.equal(next.sends.length,1);
    assert.match(next.replies.at(-1),/原执行主机/u);
  }
});

test('超限附件不读取或上传，重启后仍可查看原因和处理建议',async t=>{
  const home=instance(t);
  const path='/work/private/report.zip';
  let reads=0;
  const workspace={
    scopeOf:sessionId=>({sessionId,roots:[{host:{kind:'local'},rootDir:'/work'}]}),
    stat:()=>({absolutePath:path,version:'v1',bytes:10*1024*1024+1}),
    readFileBytes(){reads++;}
  };
  const f=fixture(home,[],{workspace});
  assert.equal(await f.publish({...input,files:[{path,hostId:null}]}),'unavailable');
  assert.equal(reads,0);
  assert.equal(f.sends.length,1);
  const next=fixture(home,[]);
  await next.command('status');
  assert.match(next.replies[0],/第 2 段（附件）.*未发送.*10 MiB.*压缩.*\/task status/su);
  assert.doesNotMatch(next.replies[0],/private|report.zip/u);
});

test('企微仅受理和未知错误分开显示，核对前不重发或展示错误原文',async t=>{
  const origin={...trigger,chat:{...trigger.chat,bot:'wecom:1'}};
  for (const accepted of [true,false]) {
    const home=instance(t);
    const error=accepted ? 'assistant:accepted-without-id' : 'private transport error';
    const f=fixture(home,[{status:'uncertain',error}]);
    await f.publish({...input,trigger:origin});
    const next=fixture(home,[]);
    await next.command('retry','cmd',origin);
    assert.equal(next.sends.length,0);
    assert.equal(next.replies[0].includes('企业微信已受理'),accepted);
    assert.match(next.replies[0],/不会自动重发.*\/delivery resolve [a-f0-9]{12} 1 received/u);
    assert.doesNotMatch(next.replies[0],/private/u);
  }
});
