import { createInterface } from 'node:readline';
import { Context, Satori, h } from '@deepseek-ai/cordis-plugin-im-core';
import { registerNativePlatform, z } from '../../src/transport.js';
import { residentBuild } from '../../src/resident-ingress.js';
import { residentWorkerPort } from '../../src/resident-ipc.js';
import { installImInteractions } from '../../src/interactions.js';

const [generation,...serialized]=process.argv.slice(2),accounts=serialized.map(JSON.parse);
const ctx=new Context(),port=residentWorkerPort(process,generation,accounts,3000);
await ctx.plugin(Satori);
const line=msg=>process.stdout.write(JSON.stringify(msg)+'\n');
const bots=[],history=new Map(),receipts=new Map();
const rows=accounts.map(a=>({id:a.source.slice(13),appId:a.bot.split(':')[1],
  platform:a.bot.split(':')[0],enabled:true,externalTransport:true,satoriId:a.bot}));
// Stub only the host's receipt readback and Connector inventory, not
// Satori's send, native platform transport, asset routes or file preparation.
ctx.provide('im',{history,getReceivedEvent:(bot,event)=>receipts.get(bot+'|'+event),
  sources:new Map(accounts.map(a=>[a.source,{bot:a.bot,dispatch:{}}]))});
ctx.provide('imConnector',{list:()=>rows});
ctx.on('satori/receive',({bot,message,event})=>{
  if (!message) return;
  const key=bot.id+'|'+message.id;
  const source=accounts.find(a=>a.bot===bot.id).source;
  history.set(key,{via:'platform',key,chat:{key:bot.id+'|'+message.chat.id,bot:bot.id,source,ref:message.chat},
    thread:message.thread,referrer:message.referrer,sender:{id:message.sender.id,self:false}});
  receipts.set(bot.id+'|'+event.id,{receivedAt:Date.now(),message:key});
  line(['received',bot.id,message.id,message.content.children.find(item=>item.attrs.src)?.attrs.src]);
});
for (const row of rows) {
  let connector;
  const platform=row.satoriId.split(':')[0];
  registerNativePlatform({effect:fn=>fn(),imConnector:{registerPlatform(value){connector=value;return ()=>{};}}},{
    platform,buttons:platform!=='wecom',albums:platform==='telegram',options:z.object({}),
    build(){throw Error('No direct transport');},externalBuild:residentBuild(port,generation,()=>true)
  });
  const {adapter,configure}=connector.externalTransport;
  const bot=new adapter(ctx,await configure(row,{},new AbortController().signal));
  await bot.start();
  bots.push(bot);
}

// Mock the DSH waterfall, sender and history projections. Satori still
// renders the actual request, handles the platform event and emits the click.
const hooks=new Map(),sessions=new Map(),cards=new Map();
let seq=0;
installImInteractions({
  on(name,fn){hooks.set(name,fn);},effect(){},imConnector:{list:()=>rows},
  im:{async send(chat,content,{session,thread,quote}) {
    const origin=history.get(quote);
    if (origin?.chat.key!==chat || origin?.thread?.id!==thread) throw Error('Wrong scope');
    const bot=bots.find(b=>b.id===origin.chat.bot);
    const target={chat:origin.chat.ref,thread,referrer:origin.referrer};
    const envelope=h('quote',{id:quote.slice(bot.id.length+1)});
    const result=await bot.send(target,h('message',envelope,...(content.children ?? [content])));
    const message={key:bot.id+'|'+result.handle.parts[0].id,chat:origin.chat,thread:origin.thread,seq:++seq};
    for (const part of result.handle.parts) cards.set(bot.id+'|'+part.id,{message,session});
    setImmediate(()=>line(['announced',session]));
    return {status:'confirmed',message};
  }}
},id=>sessions.get(id),(id,origin)=>sessions.get(id)===origin);
ctx.on('interaction/button',({button})=>{
  const row=cards.get(button.bot.id+'|'+button.message.id);
  if (row) hooks.get('im/button')({...row,chat:row.message.chat,id:button.id,user:button.user,raw:button});
  line(['button',button.bot.id,button.message.id,button.user.id]);
});
ctx.on('satori/receive',async({message,bot})=>{
  const parsed=/^\/(answer|skip)\s+([\s\S]+)$/u.exec(message?.content?.children[0]?.attrs?.content);
  if (!parsed) return;
  const origin=history.get(bot.id+'|'+message.id);
  await hooks.get('im/message')({source:{id:origin.chat.source,writable:true},
    message:{...origin,addressed:true,seq:++seq,command:{name:parsed[1],rawInput:parsed[2]}},
    async reply(value){line(['reply',value]);}},()=>{throw Error('not handled');});
});
line(['mounted',process.pid]);
for await (const raw of createInterface({input:process.stdin})) {
  const [id,cmd,arg]=JSON.parse(raw);
  try {
    if (cmd==='close') {
      for (const bot of bots) await bot.dispose();
      line(['response',id,true]);
      continue;
    }
    const bot=bots[arg.index];
    if (cmd==='approval' || cmd==='question') {
      const session=generation+'-'+id;
      sessions.set(session,history.get(bot.id+'|'+arg.origin));
      const name=cmd==='approval' ? 'approval/request' : 'user-questions/request';
      const questions=[{id:'format',question:'呈现形式？',options:[{label:'文字'},{label:'表格'}]}];
      const pending=hooks.get(name)({agent:{session:{id:session}},toolName:'write_file',questions},()=> 'fallback');
      Promise.resolve(pending).then(value=>line(['settled',session,value]));
      line(['response',id,session]);
      continue;
    }
    if (cmd==='read') {
      const url=bot.getInternalUrl('/assistant-assets/'+arg.handle);
      const result=await ctx.satori.handleInternalRoute(new Request(url));
      line(['response',id,result.status,result.headers.get('content-type'),await result.text()]);
      continue;
    }
    const target={chat:{id:'42',type:'direct'},...(bot.platform==='telegram' ? {thread:'7'} : {}),...arg.target};
    if (cmd==='raw') {
      await bot.transport.send(target,arg.input);
      line(['response',id,true]);
      continue;
    }
    const files=arg.album ?? [arg.name];
    const content=h('message',...(arg.quote ? [h('quote',{id:arg.quote})] : []),...files.map(name=>h(arg.album?'img':'file',{name,
      src:'data:application/octet-stream;base64,'+Buffer.from(arg.size ? Buffer.alloc(arg.size) : name).toString('base64')})));
    if (cmd==='card') content.children.push(h('button-group',h('button',{type:'action',id:'test'},'选择')));
    const result=await bot.send(target,content);
    line(['response',id,result.handle.parts.map(p=>p.id)]);
  } catch (error) {
    line(['error',id,error.cause?.published ?? error.published,error.handle?.parts.map(p=>p.id) ?? error.parts]);
  }
}
