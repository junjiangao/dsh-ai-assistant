import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { apply } from '../src/index.js';

// Run the plugin's real IM waterfall, hosted routing, registered commands and
// action elements. Only DSH storage, registry dispatch and platform I/O are local fixtures.
function host(installCommands) {
  const rows = new Map(), agents = new Map(), history = new Map(), registry = new Map(), events = new Map();
  const sent = [], calls = [], flush = [];
  const chat = {key:'telegram:a|42',bot:'telegram:a',source:'im-connector:bot',ref:{id:'42',type:'direct'}};
  const source = {id:chat.source,bot:chat.bot,writable:true,users:['42'],dispatch:{cwd:'/work',agentPreset:'standard'}};
  const policy = {allow:'all',passthrough:['assistant-model','think','sessions','resume']};
  const sessions = {
    list:({owner}={})=>[...rows.values()].filter(row=>!owner || row.owner===owner),
    forChat:key=>[...rows.values()].filter(row=>row.chat===key),
    get:id=>[...rows.values()].find(row=>row.sessionId===id),
    async ensure(spec) {
      const row = {...spec,sessionId:rows.get(spec.key)?.sessionId ?? 's-'+(rows.size+1),generation:0};
      rows.set(spec.key,row);
      return row;
    },
    async setChat(id,chat) {return sessions.ensure({...sessions.get(id),chat});},
    async agent(id) {
      if (!agents.has(id)) {
        let selected = {provider:'test',model:'m1'};
        agents.set(id,{id,session:{id},status:'idle',inbox:{nextStep:[],nextTurn:[]},
          runMaintenance:task=>task(new AbortController().signal),
          model:{current:()=>selected,select:value=>{selected=value;}}});
      }
      return agents.get(id);
    }
  };
  const commands = {
    register:entry=>registry.set(entry.name,entry),list:()=>[...registry.values()],
    async execute(agent,line,files,signal) {
      calls.push(line);
      const [,name,rawInput] = /^\/(\S+)(.*)$/u.exec(line);
      return {result:await registry.get(name).handler({agent,rawInput,signal})};
    }
  };
  const services = {agents,commands,sessions:{flush:async session=>{flush.push(session.id);return true;}},
    loader:{entries:()=>[{fiber:{state:2,effectiveConfig:policy},options:{name:'@deepseek-ai/dsh-im-session-commands'}}]},
    assistantRoles:{routing:{match:()=>undefined,roles:new Map([['default',{id:'default'}]])},workspaces:{prepare:()=>'/work'}},
    modelController:{catalog:async()=>({groups:[{id:'test',models:Array.from({length:10},(_,i)=>({id:'m'+(i+1)}))}]})},
    llm:{resolveModelInfo:async()=>({reasoning:{efforts:[{id:'low'},{id:'high'}]}}),resolveCallConfig:async v=>v}};
  const ctx = {
    get:key=>services[key], provide:(key,value)=>{services[key]=value;},
    logger:{warn:msg=>assert.fail(msg)},inject:(names,f)=>{if(names.includes('commands'))f(ctx);},effect:f=>f(),
    on(name,fn,opts) {
      if (!events.has(name)) events.set(name,[]);
      if (opts?.prepend) events.get(name).unshift(fn); else events.get(name).push(fn);
    },
    imConnector:{list:()=>[{enabled:true,satoriId:chat.bot,id:'bot',platform:'telegram'}]},
    im:{chat:key=>key===chat.key?chat:undefined,sessions,history,sources:new Map([[source.id,source]]),outputs:{register(){}},
      async send(key,content,options) {
        assert.equal(key,chat.key);
        assert.equal(options.thread,undefined);
        assert.equal(history.get(options.quote).sender.id,'42');
        const message = {key:'card-'+sent.length,via:'self',sender:{self:true},chat};
        history.set(message.key,message);
        sent.push({content,message,options});
        return {status:ctx.status ?? 'confirmed',message};
      }}
  };
  const ready = installCommands ? installCommands(ctx) : ctx.on('im/message',async ({message})=>{
    const homes = sessions.forChat(chat.key);
    assert.equal(homes.length,1);
    const agent = await sessions.agent(homes[0].sessionId);
    const {name,rawInput} = message.command;
    return (await commands.execute(agent,'/'+name+rawInput,[],new AbortController().signal)).result.text;
  });
  apply(ctx);
  async function run(line,key='input-'+history.size,reply=undefined) {
    await ready;
    const [,name,rawInput] = /^\/(\S+)(.*)$/u.exec(line);
    const message = {key,chat,sender:{id:'42'},via:'platform',
      command:{name,rawInput},addressed:true};
    history.set(message.key,message);
    let index = 0;
    const next = ()=>events.get('im/message')[index++]({message,source,reply},next);
    const result=await next();
    assert.deepEqual(message.command,{name,rawInput});
    return result;
  }
  async function choose(label,card=sent.at(-1)) {
    const button = card.content.children[1].children.find(b=>b.children[0].attrs.content===label);
    assert.ok(button,'no button: '+label);
    const event = {id:button.attrs.id,chat,bot:{id:chat.bot},session:card.options.session,user:{id:'42'},message:card.message};
    for (const handler of events.get('im/button')) await handler(event);
  }
  return {run,choose,sent,calls,flush,ctx,policy,agents,
    publish:(outgoing,send=async()=>{})=>{
      let i=0;
      const next=()=>events.get('im/publish')[i++]?.(outgoing,next)??send();
      return next();
    }};
}

test('DSH 原生命令插件通过内部注册名执行 /model，同一消息重投只返回原回执',
  {skip:!process.env.DSH_SOURCE_DIR},async t=>{
  const native=await import(resolve(process.env.DSH_SOURCE_DIR,'packages/experimental/im-session-commands/lib/index.js'));
  const catalog=JSON.parse(readFileSync(new URL('../../../deploy/plugin-catalog.json',import.meta.url),'utf8'));
  const policy=native.Config(catalog.nativeIm.find(row=>row.id==='im-session-commands').config);
  const receipts=new Map(),replies=[];
  const h=host(ctx=>native.apply({
    ...ctx,commands:ctx.get('commands'),fiber:{uid:1},effect:open=>t.after(open()),
    storageDomain:{open:async()=>({close:async()=>{},table:()=>({
      entries:()=>receipts.entries(),get:key=>receipts.get(key),put:async(key,row)=>{receipts.set(key,row);}
    })})}
  },policy));
  const reply=async(content,options)=>{replies.push({content,options});};
  for(let i=0;i<2;i++) {
    const result=await h.run('/model test/m2','incoming',reply);
    assert.deepEqual(result,{kind:'handled',by:'session-commands',sessions:['s-1']});
  }
  assert.deepEqual(h.calls,['/assistant-model test/m2']);
  assert.deepEqual(h.flush,['s-1']);
  assert.equal(receipts.get('incoming').status,'done');
  assert.equal(replies.length,2);
  assert.match(replies[0].content,/已切换.*test\/m2/u);
  assert.equal(replies[0].options.operationId,'session-commands:reply:incoming');
  assert.deepEqual(replies[1],replies[0]);
  const order=[];
  h.ctx.get('commands').register({name:'upgrade',handler:async({agent})=>{
    assert.ok(h.ctx.get('assistantNativeIm').afterCommandReply(agent.id,async status=>order.push(status)));
    return {kind:'success',text:'预检说明'};
  }});
  const receipt={status:'confirmed'};
  await h.run('/upgrade','upgrade-1',async(content,options)=>{
    assert.equal(content,'预检说明');
    const chat='telegram:a|42';
    await h.publish({chat,content,options:{operationId:'session-commands:reply:other'}},async()=>receipt);
    const result=await h.publish({chat,content,options},async()=>{order.push('sent'); return receipt;});
    assert.equal(result,receipt);
    order.push('returned');
  });
  assert.deepEqual(order,['sent','returned','confirmed']);
  let help;
  await h.run('/help','help',async(content,options)=>{
    const outgoing={chat:'telegram:a|42',content,options};
    await h.publish(outgoing);
    help=String(outgoing.content);
  });
  assert.match(help,/\/model — 在 IM 中/u);
  assert.doesNotMatch(help,/assistant-model/u);
});

test('Telegram /model pages retain the original catalog, /think applies once to the selected session through DSH',async()=>{
  const h=host();
  assert.match(await h.run('/model'),/test\/m10/);
  const first = h.sent.at(-1);
  assert.equal(first.options.session,'s-1');
  await h.choose('下一页');
  await h.choose('上一页');
  await h.choose('下一页');
  await h.choose('test/m10');
  assert.match(h.sent.at(-1).content,/已切换.*test\/m10/);
  assert.match(await h.run('/think'),/low \/ high/);
  const effort = h.sent.at(-1);
  await h.choose('high',effort);
  await h.choose('high',effort);
  assert.deepEqual(h.calls,['/assistant-model','/assistant-model test/m10','/think','/think high']);
  assert.deepEqual(h.flush,['s-1','s-1']);
  assert.deepEqual(h.agents.get('s-1').model.current(),{provider:'test',model:'m10',reasoningEffort:'high'});
});

test('Telegram /sessions pages use exact IDs, not mutable text indexes; a new session expires the previous card',async()=>{
  const h=host();
  await h.run('/model');
  const old=h.sent.at(-1);
  for(let i=1;i<10;i++) assert.match(await h.run('/new'),/已新建/);
  await h.choose('test/m2',old);
  assert.match(h.sent.at(-1).content,/已失效/);
  assert.match(await h.run('/sessions'),/10\. s-1/);
  await h.choose('下一页');
  const page=h.sent.at(-1);
  await h.run('/sessions 1');
  await h.choose('s-1',page);
  assert.equal(h.calls.at(-1),'/resume s-1');
  assert.match(h.sent.at(-1).content,/已接回会话 s-1/);
  assert.match(await h.run('/sessions 1'),/1\. s-1（当前）/);
});

test('a later model change, native command policy update or unconfirmed send leaves text controls available',async()=>{
  const h=host();
  await h.run('/think');
  const effort=h.sent.at(-1);
  await h.run('/model test/m2');
  await h.choose('high',effort);
  assert.match(h.sent.at(-1).content,/已失效/);
  h.policy.allow='admins';
  h.policy.admins=['telegram:a|42'];
  await h.run('/model');
  h.policy.passthrough=['think'];
  await h.choose('test/m3');
  h.ctx.status='uncertain';
  assert.match(await h.run('/think'),/low \/ high/);
  await h.choose('low');
  assert.deepEqual(h.flush,['s-1']);
  assert.match(await h.run('/think low'),/已设置/);
});

test('pagination keeps the five minute lifetime of the original offer',async t=>{
  const h=host();
  let now = Date.now();
  t.mock.method(Date,'now',()=>now);
  await h.run('/model');
  now += 240000;
  await h.choose('下一页');
  now += 61000;
  await h.choose('test/m10');
  assert.match(h.sent.at(-1).content,/已失效/);
  assert.deepEqual(h.calls,['/assistant-model']);
});
