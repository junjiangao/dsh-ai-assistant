import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync,writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { runProfile } from '@deepseek-ai/dsh/profile-boot';
import { createLaunchEnvironmentSnapshot } from '@deepseek-ai/dsh-launch-environment';
const frames=[],updates=[],sockets=[];let messageId=0,polls=0;
class Socket extends EventTarget {
 constructor(){super();this.closed=false;sockets.push(this);queueMicrotask(()=>this.dispatchEvent(new Event('open')));}
 recv(frame){if(!this.closed)this.dispatchEvent(new MessageEvent('message',{data:JSON.stringify(frame)}));}
 send(data){if(this.closed)throw new Error('socket closed');const frame=JSON.parse(data);frames.push({kind:'wecom',frame});queueMicrotask(()=>this.recv({headers:frame.headers,errcode:0}));}
 close(){this.closed=true;}
}
globalThis.WebSocket=Socket;
const api=createServer(async(req,res)=>{
 const chunks=[];for await(const chunk of req)chunks.push(chunk);
 const body=JSON.parse(Buffer.concat(chunks).toString()),method=req.url.split('/').at(-1);
 let result=true;
 if(method==='getUpdates'){polls++;result=updates.filter(row=>row.update_id>=(body.offset ?? 0));}
 else if(method==='getMe')result={id:123,is_bot:true,username:'fixture_bot'};
 else if(method==='sendMessage')result={message_id:++messageId};
 if(method!=='getUpdates')frames.push({kind:'telegram',method,body});
 res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({ok:true,result}));
});
await new Promise(resolve=>api.listen(0,'127.0.0.1',resolve));
const port=api.address().port,home=process.env.DSH_HOME,profile=join(home,'profiles/assistant'),patch=join(profile,'cordis.patch.yml');
Object.assign(process.env,{TELEGRAM_BOT_TOKEN:'99999:local-hmr-fixture',TELEGRAM_OWNER_ID:'7',DSH_WECOM_INSTANCES:'ops',DSH_WECOM_OPS_MODE:'bot',DSH_WECOM_OPS_BOT_ID:'fixture-ops',DSH_WECOM_OPS_BOT_SECRET:'fixture',DSH_WECOM_OPS_ALLOWED_USERS:'7'});
writeFileSync(patch,`- id: channel-core\n  config: {owners: {telegram: ['7'], ops: ['7']}, adapterDrainTimeoutMs: 100, adapterStopTimeoutMs: 500}\n- id: channel-telegram\n  config: {apiBase: 'http://127.0.0.1:${port}', pollIntervalMs: 25}\n`);
const {ctx,shutdown}=await runProfile({profile:'assistant',environment:createLaunchEnvironmentSnapshot([{source:'process',values:process.env}]),patchFiles:[],args:[]});
let status=1;
const wait=async(check,label)=>{const end=Date.now()+10000;while(Date.now()<end){const value=await check();if(value)return value;await delay(25);}throw new Error('Timeout: '+label);};
const add=(id,text)=>updates.push({update_id:id,message:{message_id:id,from:{id:7},chat:{id:7,type:'private'},text,entities:[{type:'bot_command',offset:0,length:9}]}});
const wx=(id,text)=>sockets.findLast(row=>!row.closed).recv({cmd:'aibot_msg_callback',headers:{req_id:'wx-'+id},body:{msgid:'wx-'+id,chattype:'single',from:{userid:'7'},text:{content:text}}});
const visible=text=>frames.some(row=>row.kind==='telegram' && (row.body.text ?? '').includes(text));
const wxVisible=text=>frames.some(row=>row.kind==='wecom' && JSON.stringify(row.frame.body ?? {}).includes(text));
try {
 await ctx.get('loader').await();console.log('M4B STEP loaded');
 const core=ctx.get('channelCore'),runtime=ctx.get('assistantRuntime'),hmr=ctx.get('hmr'),manager=ctx.get('pluginManager'),web=ctx.get('webServer');
 assert.ok(hmr?.runExclusive && hmr?.reconcileProfile,'必须有真实 HMR 服务');
 const watchdog=runtime.daemon.watchdog;assert.ok(watchdog);
 const origin=web.getOrigin();
 const webReady=async()=>{const response=await fetch(origin+'/');assert.ok(response.status>0);};
 await webReady();
 const pid=readFileSync(join(home,'run/host.pid'),'utf8');
 core.registerCommand({name:'m4b_echo',description:'热重载协议验收命令',handler:command=>'HMR:'+command.command.args});
 console.log('M4B STEP registering done');
 const plugins=await manager.listPlugins();console.log('M4B STEP plugins listed');
 const tg=plugins.find(row=>row.moduleName==='@junjiangao/channel-telegram'),wc=plugins.find(row=>row.moduleName==='@junjiangao/channel-wecom');
 assert.ok(tg && wc,'独立行必须出现在宿主管理器中');
 await wait(()=>frames.some(row=>row.frame?.cmd==='aibot_subscribe'),'WeCom subscription');
 add(1,'/m4b_echo before');await wait(()=>visible('HMR:before'),'initial TG command');
 const first=core.adapterLifecycles().find(row=>row.id==='telegram').epoch;
 console.log('M4B STEP initial command done');
 await manager.setPluginEnabled(tg.entryId,false);console.log('M4B STEP TG disabled');await ctx.get('loader').await();
 await wait(()=>!core.adapterLifecycles().some(row=>row.id==='telegram'),'TG fiber unload');
 const entry=[...ctx.get('loader').entries()].find(row=>row.options.id==='channel-telegram');assert.equal(entry.disabled,true);
 assert.equal(ctx.get('channelCore').version,core.version);await webReady();assert.equal(watchdog.running,true);assert.equal(readFileSync(join(home,'run/host.pid'),'utf8'),pid);
 const after=polls;await delay(100);assert.equal(polls,after,'旧轮询必须确实停止');
 // 单个监听器抛错：Cordis 收集同步异常后抛一个 AggregateError，但**其余监听器照常执行**。
 let throwingRan=0,countingRan=0;
 const throwing=()=>{throwingRan+=1;throw new Error('listener boom');};
 const counting=()=>{countingRan+=1;};
 const offThrowing=ctx.on('dsh-assistant-hmr/probe',throwing,{global:true});
 const offCounting=ctx.on('dsh-assistant-hmr/probe',counting,{global:true});
 try {
   assert.throws(()=>ctx.emit('dsh-assistant-hmr/probe'),AggregateError,'同步异常必须汇总成 AggregateError');
 } finally {
   offThrowing();offCounting();
 }
 assert.equal(throwingRan,1,'抛错的监听器本身被执行过');
 assert.equal(countingRan,1,'抛错的监听器不能阻断其余监听器');
 wx(1,'/m4b_echo during-tg-unload');await wait(()=>wxVisible('HMR:during-tg-unload'),'other channel stays available');
 await manager.setPluginEnabled(tg.entryId,true);await ctx.get('loader').await();
 await wait(()=>core.adapterLifecycles().some(row=>row.id==='telegram' && row.epoch>first),'TG new epoch');
 add(2,'/m4b_echo after');await wait(()=>visible('HMR:after'),'TG command after remount');
 const second=core.adapterLifecycles().find(row=>row.id==='telegram').epoch;
 writeFileSync(patch,readFileSync(patch,'utf8').replace('pollIntervalMs: 25','pollIntervalMs: 35'));
 const reload=await hmr.runExclusive(()=>hmr.reconcileProfile(['channel-telegram']));assert.equal(reload.restartReason,undefined);
 await ctx.get('loader').await();await wait(()=>core.adapterLifecycles().some(row=>row.id==='telegram' && row.epoch>second),'TG configuration reload');
 await manager.setPluginEnabled(wc.entryId,false);await ctx.get('loader').await();
 await wait(()=>!core.adapterLifecycles().some(row=>row.id==='ops'),'WeCom unload');assert.equal(sockets.filter(row=>!row.closed).length,0);
 add(3,'/m4b_echo without-wx');await wait(()=>visible('HMR:without-wx'),'TG survives WeCom unload');
 await manager.setPluginEnabled(wc.entryId,true);await ctx.get('loader').await();
 await wait(()=>sockets.some(row=>!row.closed),'WeCom remount');wx(2,'/m4b_echo restored');await wait(()=>wxVisible('HMR:restored'),'WeCom command after remount');
 assert.equal(watchdog.running,true);await webReady();
 console.log('M4B HOST HMR PASS: native row/fiber disable-enable, config reload, fresh epochs, stopped polls/sockets, other channel/Web/watchdog retained');status=0;
} catch(error){console.error('M4B HOST HMR FAILURE:',error.stack ?? String(error));} finally {api.close();await shutdown.shutdown(status);}
