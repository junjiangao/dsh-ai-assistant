// node deploy/test/support/verify-lark-resident.mjs --source <pinned DSH checkout> --runtime <DSH node_modules>
// Optional --adapter <unpacked cordis-plugin-im-adapter-lark@4.0.1> runs the released JS instead of vendor TS.
// The npm 4.0.1 package predates the RC2 CommonMark fixes in modes/{card-markdown,card,post,shared}.ts.
// Neither receive trial exercises those outbound renderers or claims installed rendering parity.
// Physical side: real Connector, LarkBot, WsClient, Satori. HTTP and socket are local fixtures.
// Worker: Satori FakeAdapter, real ImMediaStore, JSON round trip (not a process),
// fixture Connector and attachments. Positive image reads run the receipt-patched ImService
// on memory tables; other cases control readback explicitly. No network or actual credentials.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync, mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import ts from 'typescript';
import { pin, release, releasedAdapter } from './official-adapter.mjs';

const {values:{source,runtime,adapter:published,core}} = parseArgs({options:{source:{type:'string'},runtime:{type:'string'},adapter:{type:'string'},core:{type:'string'}}});
assert(source && runtime,'Pass --source <DSH checkout> --runtime <DSH node_modules>');
const env={PATH:process.env.PATH,GIT_NO_LAZY_FETCH:'1',GIT_NO_REPLACE_OBJECTS:'1',
  GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null'};
const git=(cwd,...args)=>execFileSync('git',args,{cwd,env,encoding:'utf8'});
assert.equal(git(source,'rev-parse','--verify','HEAD').trim(),pin,'Wrong DSH checkout');
const blob=path=>git(source,'cat-file','blob',pin+':'+path);
const lark='packages/experimental/im-connector-lark/src/', sdk='vendor/im/adapter-lark/';
const deps=realpathSync(runtime), im=realpathSync(core ?? resolve(import.meta.dirname,'../../../node_modules/@deepseek-ai'));
const url=path=>pathToFileURL(path).href;
const version=dir=>JSON.parse(readFileSync(join(dir,'package.json'),'utf8')).version;
const packageEntry=releasedAdapter('lark',published);
assert.equal(JSON.parse(blob(sdk+'package.json')).version,'4.0.1');
assert.equal(JSON.parse(blob('packages/experimental/im-connector-lark/package.json')).version,release);
const codec=version(join(deps,'protobufjs'));
assert.equal(codec,'8.8.1','Expected the RC2 Lark protobufjs lock');
console.log('DSH',pin,'protobufjs',codec,'adapter',packageEntry?'npm':'vendor');
assert.equal(version(join(im,'cordis-plugin-im-core')),'5.0.1');
assert.equal(version(join(im,'cordis')),'4.2.0');
assert.equal(version(join(im,'schemastery')),'3.20.0');
for (const name of ['brand','credentials','storage-domain','attachment','fs','llm','session','tools']) assert.equal(version(join(deps,'@deepseek-ai/dsh-'+name)),release);
assert.equal(version(join(deps,'zod')),'4.6.6');
assert.equal(ts.version,'5.9.3');
const patchDir=mkdtempSync(join(tmpdir(),'lark-claim-'));
const entry='packages/experimental/im/src/index.ts';
let candidate,imSource;
try {
  git(patchDir,'apply',resolve(import.meta.dirname,'../../../docs/design/upstream-candidates/bb6cdc3-lark-resident.patch'));
  mkdirSync(join(patchDir,'packages/experimental/im/src'),{recursive:true});
  writeFileSync(join(patchDir,entry),blob(entry));
  git(patchDir,'apply','--include='+entry,resolve(import.meta.dirname,'../../../docs/design/upstream-candidates/bb6cdc3-im-ingress-receipt.patch'));
  imSource=readFileSync(join(patchDir,entry),'utf8');
  candidate=readFileSync(join(patchDir,lark,'resident.ts'),'utf8');
} finally {rmSync(patchDir,{recursive:true,force:true});}
const imports=new Map([
  ['@deepseek-ai/cordis-plugin-im-adapter-lark','src:/'+sdk+'src/index.ts'],
  ['@deepseek-ai/cordis-plugin-im-core',url(join(im,'cordis-plugin-im-core/lib/index.js'))],
  ['@deepseek-ai/satori-element',url(join(im,'satori-element/lib/index.js'))],
  ['@deepseek-ai/cordis',url(join(im,'cordis/lib/index.js'))],
  ['@deepseek-ai/schemastery',url(join(im,'schemastery/lib/index.mjs'))],
  ['protobufjs/light.js',url(join(deps,'protobufjs/light.js'))],
  ['zod',url(join(deps,'zod/index.js'))],
  ...['brand','credentials','storage-domain','attachment','fs','llm','session','tools'].map(id=>['@deepseek-ai/dsh-'+id,url(join(deps,'@deepseek-ai/dsh-'+id+'/lib/index.js'))]),
]);
// The text and image intake never renders cards, markdown or output.
const unused='data:text/javascript,'+encodeURIComponent(`
  const unused=()=>{throw Error('outside the receive trial')};
  export const fromMarkdown=unused, toMarkdown=unused, gfmToMarkdown=()=>({});
`);
for (const name of ['@deepseek-ai/cordis-plugin-im-markdown','@deepseek-ai/cordis-plugin-http','mdast-util-gfm','mdast-util-to-markdown']) imports.set(name,unused);
registerHooks({
  resolve(id,ctx,next) {
    if (id.startsWith('src:/')) return {shortCircuit:true,url:id};
    if (!ctx.parentURL?.startsWith('src:/') || id.startsWith('node:')) return next(id,ctx);
    if (id.startsWith('.')) return {shortCircuit:true,url:new URL(id,ctx.parentURL).href};
    assert.ok(imports.has(id),'Unexpected import: '+id);
    return {shortCircuit:true,url:imports.get(id)};
  },
  load(id,ctx,next) {
    if (!id.startsWith('src:/')) return next(id,ctx);
    const file=id.slice('src:/'.length);
    if (packageEntry && file===sdk+'src/index.ts') return {shortCircuit:true,format:'module',source:packageEntry};
    const code=file===lark+'resident.ts' ? candidate : file===entry ? imSource : blob(file);
    return {shortCircuit:true,format:'module',source:ts.transpileModule(code,{
      compilerOptions:{target:ts.ScriptTarget.ES2024,module:ts.ModuleKind.ESNext},
    }).outputText};
  },
});
const {Context,Satori}=await import(imports.get('@deepseek-ai/cordis-plugin-im-core'));
const {ImConnector}=await import('src:/packages/experimental/im-connector/src/index.ts');
const {WsClient,FrameType,MessageType}=await import('src:/'+sdk+'src/index.ts');
const {registerLarkResident,mountLarkReceiver}=await import('src:/'+lark+'resident.ts');
const {FakeAdapter,createTextMode}=await import(url(join(im,'cordis-plugin-im-core/lib/testing.js')));
const {ImService}=await import('src:/'+entry);
const {Config}=await import('src:/packages/experimental/im/src/config.ts');
const {ImMediaStore}=await import('src:/packages/experimental/im/src/media.ts');
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+XxnQAAAAASUVORK5CYII=','base64');
const localGet=ctx=>async(src,{signal})=>{
  assert.equal(new URL(src).protocol,'satori:');
  const response=await ctx.satori.handleInternalRoute(new Request(src,{signal}));
  assert.equal(response.status,200);
  return response;
};
class Socket extends EventTarget {
  sent=[];
  readyState=1;
  send(data){ this.sent.push(data.slice()); }
  close(code=1000,reason=''){
    this.readyState=3;
    this.dispatchEvent(Object.assign(new Event('close'),{code,reason}));
  }
}
const fixture=name=>JSON.parse(blob(sdk+'tests/fixtures/'+name+'.json'));
const wait=async action=>{
  for(let i=0;i<150;i++){
    if(action()) return;
    await new Promise(r=>setTimeout(r,10));
  }
  assert.fail('Lark fixture did not settle');
};

async function setup(t,product,{native=false,stock=false}={}) {
  const ctx=new Context(), records=new Map(), grants=new Map(), rules=new Map(), socket=new Socket();
  t.after(()=>ctx.fiber.dispose());
  const observed={messages:[],frames:[],resources:[],saved:[]};
  const http=async (uri,request)=>{
    if (uri.endsWith('/messages/om_image/resources/img_v2_photo')) {
      assert.equal(request.method,'GET');
      assert.equal(request.params.type,'image');
      assert.equal(request.headers.Authorization,'Bearer fixture-token');
      observed.resources.push(uri);
      await observed.beforeDownload?.();
      return new Response(observed.body ?? png,{headers:{'content-type':'image/png'}});
    }
    assert.ok(uri.endsWith('/bot/v3/info'));
    return Response.json({code:0,bot:{open_id:'ou_bot'}});
  };
  http.get=localGet(ctx);
  http.ws=()=>socket;
  http.post=async uri=>{
    if (uri.endsWith('/callback/ws/endpoint')) return {code:0,data:{
      URL:'wss://fixture.invalid/callback?service_id=7',ClientConfig:{PingInterval:120}}};
    assert.ok(uri.endsWith('/auth/v3/tenant_access_token/internal'));
    return {code:0,tenant_access_token:'fixture-token',expire:7200};
  };
  ctx.provide('http',http);
  await ctx.plugin(Satori);
  ctx.provide('im',{sources:{get:id=>rules.get(id),check(){},provide(rule){rules.set(rule.id,rule);return ()=>rules.delete(rule.id);}}});
  const bots={entries:()=>records.entries(),put:(id,v)=>records.set(id,v),delete:id=>records.delete(id)};
  ctx.provide('storageDomain',{async open(){return {async close(){},table:()=>bots};}});
  ctx.provide('credentials',{
    modifyRecord:async(id,fn)=>grants.set(JSON.stringify(id),await fn()),
    readRecord:id=>grants.get(JSON.stringify(id)),deleteRecord:id=>grants.delete(JSON.stringify(id)),
  });
  await ctx.plugin(ImConnector);
  let port, resident;
  if (stock) await ctx.plugin(await import('src:/'+lark+'index.ts'));
  else ctx.effect(()=>{
    resident=registerLarkResident(ctx,()=>port);
    return resident.dispose;
  });
  const row=await ctx.imConnector.create({platform:'lark',appId:'cli_lark',label:'fixture',
    options:product==='feishu'?{}:{platform:product},
    secret:'fixture-only',access:{users:['ou_user'],chats:[],writable:true}});
  assert.equal(row.satoriId,'lark:cli_lark');
  const [bot]=ctx.bots;
  assert.equal(bot.platform,product);
  assert.ok(bot.adapter instanceof WsClient);
  await wait(()=>bot.adapter.socket===socket);
  socket.dispatchEvent(new Event('open'));
  await wait(()=>socket.sent.length>0);
  assert.equal(bot.selfId,'ou_bot');
  assert.equal(ctx.imConnector.state(row.id).status,1);
  const codecType=bot.adapter._frame;
  function deliver(body) {
    const payload=Buffer.from(JSON.stringify(body));
    const bytes=codecType.encode({method:FrameType.data,service:7,SeqID:1,LogID:0,payload,
      headers:Object.entries({type:MessageType.event,message_id:'frame-1',sum:'1',seq:'0'}).map(([key,value])=>({key,value}))}).finish();
    const data=bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.byteLength);
    socket.dispatchEvent(Object.assign(new Event('message'),{data}));
    assert.equal(bot.adapter.pendingEvents,1);
    return wait(()=>bot.adapter.pendingEvents===0);
  }
  const acks=()=>socket.sent.map(data=>codecType.decode(data)).filter(frame=>frame.method===FrameType.data)
    .map(frame=>JSON.parse(Buffer.from(frame.payload)));
  if (stock) {
    assert.equal(rules.get('im-connector:'+row.id).bot,row.satoriId);
    ctx.on('satori/receive',s=>{if (s.type==='message') observed.messages.push(s);});
    return Object.assign(observed,{acks,deliver});
  }
  const worker=new Context(), receipts=new Map(), history=new Map();
  t.after(()=>worker.fiber.dispose());
  await worker.plugin(Satori);
  await worker.plugin(FakeAdapter,{id:row.satoriId,platform:product,selfId:bot.selfId,modes:{text:createTextMode()}});
  worker.provide('imConnector',{list:()=>[{...row,externalTransport:true}],
    state:()=>({kind:'running',status:worker.bots[0].status})});
  history.after=(chat,seq)=>[...history.values()].filter(m=>m.chat.key===chat && m.seq>seq);
  if (!native) worker.provide('im',{sources:{get:id=>rules.get(id)},getReceivedEvent:(bot,id)=>receipts.get(bot+'|'+id),
    bot:()=>worker.bots[0],history});
  worker.provide('http',{get:localGet(worker)});
  worker.provide('attachments',{async saveImages(images) {
    observed.saved.push(...images);
    return images.map(({mediaType})=>({id:'fixture-image',mediaType,width:1,height:1}));
  }});
  const media=new ImMediaStore(worker,{media:{
    download:true,maxItems:1,maxBytes:10485760,timeoutMs:5000,source:{file:false,internal:false},
  }},{resolveHost:assert.fail});
  if (native) {
    for (const service of ['agents','sessions','sessionPersistence']) worker.provide(service,{});
    worker.provide('storageDomain',{async open(){
      const tables=new Map();
      return {async close(){},table(name) {
        if (!tables.has(name)) tables.set(name,new Map());
        const map=tables.get(name);
        return {entries:()=>map.entries(),put:(id,value)=>map.set(id,value),delete:id=>map.delete(id)};
      }};
    }});
    await worker.plugin(ImService,Config({}));
    worker.effect(()=>worker.im.sources.provide(rules.get('im-connector:'+row.id)));
  }
  const route={source:'im-connector:'+row.id,product,bot:row.satoriId,revision:'rev1',generation:'old',selfId:bot.selfId};
  Object.assign(observed,{route,worker:route,history,receipts,rules,media});
  if (native) Object.assign(observed,{history:worker.im.history,media:worker.im.media,im:worker.im});
  const json=value=>JSON.parse(JSON.stringify(value));
  const incoming=mountLarkReceiver(worker,worker.bots[0],()=>observed.worker,
    async (input,signal)=>json(await resident.read(json(input),signal)));
  function bind(account) {
    port={...account,async accept(frame) {
      observed.frames.push(json(frame));
      return json(await incoming.receive(json(frame)));
    }};
  }
  bind(route);
  if (!native) worker.on('satori/receive',async s=>{
    const {sender,chat,id,thread}=s.message;
    const key=route.bot+'|'+id;
    observed.messages.push(s);
    await observed.beforeStore?.();
    if (observed.noReceipt) return;
    receipts.set(key,{receivedAt:Date.now(),...observed.filtered ? {} : {message:key}});
    if (!observed.filtered) history.set(key,{key,seq:1,content:s.message.content,via:'platform',sender:{...sender,self:false},thread,
      chat:{key:route.bot+'|'+chat.id,source:observed.otherSource ?? route.source,bot:route.bot,ref:chat}});
  });
  return Object.assign(observed,{acks,deliver,bind});
}

for (const product of ['feishu','lark']) {
  test(product+': unmodified official registration owns the stock adapter and receives thread text',async t=>{
    const f=await setup(t,product,{stock:true});
    await f.deliver(fixture('text-thread'));
    assert.equal(f.messages.length,1);
    const [session]=f.messages;
    assert.equal(session.bot.id,'lark:cli_lark');
    assert.equal(session.bot.platform,product);
    assert.equal(session.event.id,'om_text_thread');
    assert.deepEqual(session.message.thread,{id:'omt_thread',root:'om_root'});
    assert.deepEqual(f.acks(),[{code:200}]); // SDK receive, not a proof of durable storage.
  });
  test(product+': message_id, quote and thread survive the relay; no ACK before worker readback',async t=>{
    const f=await setup(t,product);
    const gate=Promise.withResolvers();
    f.beforeStore=()=>gate.promise;
    const pending=f.deliver(fixture('text-thread'));
    try {
      await wait(()=>f.messages.length===1);
      assert.deepEqual(f.acks(),[]);
    } finally {gate.resolve();}
    await pending;
    assert.deepEqual(f.acks(),[{code:200}]);
    const [session]=f.messages;
    assert.equal(session.event.id,'om_text_thread');
    assert.deepEqual(session.message.thread,{id:'omt_thread',root:'om_root'});
    assert.equal(session.message.quote.id,'om_root');
    assert.equal(session.message.referrer.event_id,'ev_text_thread');
    assert.match(session.message.content.toString(),/这条属于话题/u);
    f.worker={...f.route,generation:'next'};
    f.bind(f.worker);
    await f.deliver(fixture('text-mentions'));
    assert.equal(f.messages[1].message.mentions.self,true);
    assert.equal(f.messages[1].message.mentions.all,true);
    assert.equal(f.frames[1].route.generation,'next');
    assert.doesNotMatch(JSON.stringify(f.frames),/fixture-token|fixture-only|tenant_key|union_id|"raw"|"token"/u);
    assert.deepEqual(f.acks(),[{code:200},{code:200}]);
  });
  test(product+': a single image restores through native media admission only after readback',async t=>{
    const f=await setup(t,product,{native:true});
    await f.deliver(fixture('image'));
    assert.deepEqual(f.acks(),[{code:200}]);
    assert.deepEqual(f.resources,[]);
    const key=f.route.bot+'|om_image',chat=f.route.bot+'|oc_chat';
    const stored=f.history.get(key);
    assert.equal(f.im.getReceivedEvent(f.route.bot,'om_image').message,key);
    assert.equal(f.im.getReceivedEvent(f.route.bot,'ev_image'),undefined);
    await f.deliver(fixture('image')); // A platform redelivery, never an adapter-initiated resend.
    assert.deepEqual(f.acks(),[{code:200},{code:200}]);
    assert.equal(f.history.after(chat,0,2).length,1);
    assert.deepEqual(f.resources,[]);
    const src=stored.content.children[0].attrs.src;
    assert.ok(src.startsWith('satori:'+product+'/ou_bot/lark-resident/'));
    assert.doesNotMatch(JSON.stringify([f.frames,stored]),/img_v2_photo|fixture-token|fixture-only|tenant_key|resources\//u);
    const image=await f.media.read(chat,'#1.1');
    assert.equal(image.image?.attachment?.id,'fixture-image',image.skipped);
    assert.equal(image.mime,'image/png');
    assert.deepEqual([...f.saved[0].data],[...png]);
    assert.equal(f.resources.length,1);
    assert.equal(new URL(f.resources[0]).hostname,product==='feishu'?'open.feishu.cn':'open.larksuite.com');
  });
  test(product+': missing history proof, revoked chat or stale generation blocks the resource without another ACK',async t=>{
    const f=await setup(t,product), chat=f.route.bot+'|oc_chat';
    f.otherSource='im-connector:prior';
    await f.deliver(fixture('image'));
    assert.deepEqual(f.acks(),[]);
    assert.ok((await f.media.read(chat,'1.1')).skipped);
    assert.deepEqual(f.resources,[]);
    assert.deepEqual(f.saved,[]);
    assert.equal(f.frames.length,1);
    const active=await setup(t,product);
    await active.deliver(fixture('image'));
    const rule=active.rules.get(active.route.source);
    rule.chats=['other'];
    assert.ok((await active.media.read(chat,'1.1')).skipped);
    rule.chats=[];
    active.worker={...active.route,generation:'next'};
    active.bind(active.worker);
    assert.ok((await active.media.read(chat,'1.1')).skipped);
    assert.deepEqual(active.resources,[]);
    assert.deepEqual(active.saved,[]);
    assert.deepEqual(active.acks(),[{code:200}]);
  });
  test(product+': byte limit and a change of owner during a read discard the result without retrying',async t=>{
    const f=await setup(t,product), chat=f.route.bot+'|oc_chat';
    await f.deliver(fixture('image'));
    f.body=Buffer.concat([png,Buffer.alloc(128*1024)]);
    assert.ok((await f.media.read(chat,'1')).skipped);
    assert.equal(f.resources.length,1);
    f.body=undefined;
    f.beforeDownload=()=>{f.worker={...f.route,generation:'next'}; f.bind(f.worker);};
    assert.ok((await f.media.read(chat,'1')).skipped);
    assert.equal(f.resources.length,2);
    assert.deepEqual(f.saved,[]);
    assert.deepEqual(f.acks(),[{code:200}]);
  });
  test(product+': a stale lease, wrong source or unsupported attachment never reaches worker intake',async t=>{
    const f=await setup(t,product);
    for(const patch of [{source:'im-connector:other'},{product:product==='lark'?'feishu':'lark'},
      {selfId:'prior'},{revision:'prior'},{generation:'prior'}]){
      f.bind({...f.route,...patch});
      await f.deliver(fixture('text-thread'));
    }
    f.bind(f.route);
    await f.deliver(fixture('file'));
    assert.equal(f.messages.length,0);
    assert.deepEqual(f.acks(),[]);
    f.filtered=true;
    await f.deliver(fixture('text-thread'));
    assert.deepEqual(f.acks(),[{code:200}]); // DSH persisted an ignored event; not a business delivery.
  });
  test(product+': missing receipt, wrong history or rebinding in flight withholds the platform ACK',async t=>{
    const f=await setup(t,product);
    f.noReceipt=true;
    await f.deliver(fixture('text-thread'));
    f.noReceipt=false;
    f.otherSource='im-connector:other';
    await f.deliver(fixture('text-thread'));
    f.otherSource=undefined;
    f.beforeStore=()=>f.bind({...f.route,generation:'next'});
    await f.deliver(fixture('text-mentions'));
    assert.equal(f.messages.length,3);
    assert.deepEqual(f.acks(),[]);
  });
}
