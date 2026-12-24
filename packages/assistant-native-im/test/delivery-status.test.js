import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { installImDeliveryStatus } from '../src/delivery-status.js';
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
    async scopeOf(sessionId){return {sessionId,workspaceRoot:'/work/project'};},
    async stat(scope,file){assert.equal(scope.sessionId,input.sessionId);assert.equal(file,path);return stat(content);},
    async readBytes(scope,file,{range}){
      assert.deepEqual(range,{offset:0,length:Buffer.byteLength(content)});
      return {...stat(content),offset:0,data:Buffer.from(content),eof:true};
    }
  });
  const f=fixture(home,['confirmed','failed'],{workspace:workspace('original')});
  assert.equal(await f.publish({...input,files:[path]}),'partial');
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

test('超限附件不读取或上传，重启后仍可查看原因和处理建议',async t=>{
  const home=instance(t);
  const path='/work/private/report.zip';
  let reads=0;
  const workspace={
    scopeOf:sessionId=>({sessionId,workspaceRoot:'/work'}),
    stat:()=>({absolutePath:path,version:'v1',bytes:10*1024*1024+1}),
    readBytes(){reads++;}
  };
  const f=fixture(home,[],{workspace});
  assert.equal(await f.publish({...input,files:[path]}),'unavailable');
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
