import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Status, h } from '@deepseek-ai/cordis-plugin-im-core';

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { effectiveDisplay, inputMode, installImCommands, notifyDefault, renderTurn } from '../src/commands.js';

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!content || typeof content !== 'object') return '';
  if (content.type === 'text') return content.attrs?.content ?? '';
  return content.children?.map(contentText).join('') ?? '';
}

function host(t) {
  const dshHome = mkdtempSync(join(tmpdir(),'assistant-im-commands-'));
  t.after(() => rmSync(dshHome,{force:true,recursive:true}));
  const file = join(dshHome,'assistant','im-command-settings.json');
  const commands = new Map(), events = new Map(), deliveries = [], sent = [], history = [], admitted = new Map();
  const choices = [], flushes = [], modes = [], reads = [];
  const deploy = {provider:'alpha',model:'one',reasoningEffort:'low'};
  const bot = {platform:'telegram',id:'a',satoriId:'telegram:A',enabled:true,options:{}};
  const source = {bot:bot.satoriId,users:['u'],writable:true,dispatch:{delivery:'followup'}};
  const parent={key:bot.satoriId+'|123',ref:{id:'123',type:'direct'},source:'im-connector:a',bot:bot.satoriId};
  const chat = {key:bot.satoriId+'|thread:8',ref:{id:'8',type:'thread'},parent:parent.key,rootMessage:bot.satoriId+'|root',source:parent.source,bot:parent.bot};
  const record = {sessionId:'im-opaque',generation:0,key:'lane-a',owner:'assistant-native-im',composition:{cwd:'/work/secret',model:'one',agentPreset:'ptc'},
    chat:chat.key,output:'assistant-final',meta:{roleId:'ops',source:parent.source,bot:parent.bot,senderId:'u',chatId:parent.ref.id,chatType:parent.ref.type,topicId:chat.ref.id}};
  const base = {chat,sender:{id:'u',self:false},via:'platform',addressed:true};
  const admin = {allow:'admins',admins:['telegram:A|u']};
  let command, seq = 100, selected = {...deploy}, preset = 'ptc';
  const roster = {legacyEnabled:true, legacyIds:['standard'], presets:[
    {id:'ptc',name:'PTC',isDefault:true},{id:'standard',name:'标准'},{id:'chat',name:'聊天'}
  ]};
  const rows = [];
  const session = {id:record.sessionId,get seq(){return rows.length;},async readEvents(from,to) {
    assert.ok(to - from <= 128); reads.push([from,to]); return rows.slice(from,to);
  }};
  const agent = {id:session.id,session,inbox:{nextStep:[],nextTurn:[]},status:'idle',
    model:{current:()=>({...selected}),select(value){choices.push(value);selected=value;}},
    async runMaintenance(task){return task(new AbortController().signal);}};
  const im = {
    sources:{get:()=>source},
    sessions:{get:id=>id === session.id ? record : undefined,list:()=>[record],forChat:key=>key===record.chat ? [record] : [],setChat:async(id,key)=>{record.chat=key;return record;},
      ensure:async spec=>Object.assign(record,spec),
      deliveredTo:(lane,key)=>lane===record.key ? admitted.get(key) : undefined, trigger:()=>base},
    history:{before:(key,seq,count,keep)=>history.filter(item=>item.chat.key===key && item.seq<seq && keep(item)).slice(-count)},
    chat:key=>key===parent.key?parent:key===chat.key?chat:undefined,
    async send(chat,text,options){sent.push({chat,text,options});return {status:'confirmed'};}
  };
  const services = {
    im, assistantRuntime:{dshHome},imConnector:{list:()=>[bot]},agents:{get:id=>id===agent.id ? agent : undefined},
    commands:{register(definition){assert.ok(!commands.has(definition.name));commands.set(definition.name,definition);
      return ()=>commands.delete(definition.name);}},
    assistantNativeIm:{
      commandTrigger:id=>id === agent.id ? command : undefined,
      matches:(row,m)=>row===record && m.chat.key===record.chat && m.chat.source===chat.source && m.sender.id==='u',
      canNotify:()=>source.writable,submit:async (...args)=>deliveries.push(args)
    },
    loader:{entries:()=>[{options:{name:'@deepseek-ai/dsh-im-session-commands'},fiber:{state:2,effectiveConfig:admin}}]},
    llm:{resolveModelInfo:async()=>({reasoning:{efforts:[{id:'low'},{id:'high'}]}}),
      async resolveCallConfig(choice) {
        if (choice.reasoningEffort === 'invalid') throw new Error('private-provider-detail');
        return {reasoningEffort:'low',...choice};
      }},
    sessions:{async flush(session){flushes.push(session.id);return true;}},
    modelController:{catalog:async()=>({default:deploy,groups:[
      {id:'alpha',models:[{id:'one'},{id:'both'}]},{id:'beta',models:[{id:'two'},{id:'both'}]}
    ]})},
    agentPresets:{list:async()=>[{id:'ptc',isDefault:true},{id:'standard'},{id:'chat'}],
      remoteExportList:async()=>roster,presetForSession:()=>preset,
      async select(a,id){assert.equal(a,agent);preset=id;return id;}},
    agentTeams:{isEnabled:()=>modes.at(-1)===true,async setEnabled(a,mode){assert.equal(a,agent);modes.push(mode);}},
    assistantMemory:{scopeLabel:()=> '当前入口'},
    sessionProjections:{getProjections:()=>({values:{tokenUsage:{uncachedInputTokens:1000,outputTokens:100,
      cacheReadTokens:10,cacheWriteTokens:2},sessionStats:{turns:9,steps:21}}})}
  };
  const ctx = {im,get:key=>services[key],inject:(keys,install)=>install(ctx),effect:fn=>fn(),on:(name,fn)=>events.set(name,fn)};
  agent.ctx=ctx;
  installImCommands(ctx);
  function prepare(line,additions={}) {
    const [,name,rawInput] = /^\/(\w+)(.*)$/su.exec(line);
    const topic=additions.thread?.id;
    const target=topic ? {...chat,key:bot.satoriId+'|thread:'+topic,ref:{id:topic,type:'thread'}} : chat;
    command={...base,chat:target,key:'m-'+(++seq),seq,text:line,command:{name,rawInput},
      content:{type:'message',children:[{type:'text',attrs:{content:line}}]},...Object.fromEntries(Object.entries(additions).filter(([key])=>key!=='thread'))};
    return command;
  }
  async function call(line,additions) {
    const {command:{name,rawInput}}=prepare(line,additions);
    const result=await commands.get(name==='model' ? 'assistant-model' : name)
      .handler({agent,rawInput,signal:new AbortController().signal});
    return result.text;
  }
  return {agent,ctx,services,record,source,bot,admin,base,deploy,choices,flushes,modes,commands,rows,reads,events,
    call,prepare,deliveries,admitted,history,sent,file,roster};
}

test('DSH command registry: no duplicate builtins or last-speaker fallback for Web, wrong actor or wrong scope',async t=>{
  const {commands,call,agent,choices}=host(t);
  for(const name of ['plan','goal','compact','status','permission','agent','upgrade','model']) assert.ok(!commands.has(name));
  assert.ok(commands.has('assistant-model'));
  assert.equal(commands.size,13);
  const rejected=await commands.get('think').handler({agent,rawInput:' high'});
  assert.match(rejected.text,/消息入口/);
  assert.match(await call('/think high',{sender:{id:'other'}}),/消息入口/);
  assert.match(await call('/model two',{thread:{id:'7'}}),/消息入口/);
  assert.deepEqual(choices,[]);
});

test('think validates actual model, resets explicit effort and only changes this session after idle',async t=>{
  const {call,choices,flushes,agent,deploy}=host(t);
  assert.match(await call('/think'),/low \/ high/);
  assert.match(await call('/think max'),/当前模型支持/);
  agent.inbox.nextStep.push({id:'pending'});
  assert.match(await call('/think high'),/空闲/);
  agent.inbox.nextStep.length=0;
  assert.equal(choices.length,0);
  assert.match(await call('/think high'),/已设置.*high/);
  assert.match(await call('/think reset'),/跟随模型默认/);
  assert.deepEqual(choices,[{provider:'alpha',model:'one',reasoningEffort:'high'},{provider:'alpha',model:'one'}]);
  assert.deepEqual(flushes,[agent.id,agent.id]);
  assert.equal(deploy.reasoningEffort,'low');
});

test('model catalog handles collisions, host rejection, concurrent Web switch and a failed durability confirmation',async t=>{
  const {call,choices,services,agent}=host(t);
  assert.match(await call('/model'),/alpha\/both[\s\S]*beta\/both/);
  assert.match(await call('/model both'),/歧义/);
  assert.match(await call('/model two invalid'),/宿主未接受/);
  assert.match(await call('/model beta/both high'),/已切换.*beta\/both/);
  assert.equal(choices.length,1);
  services.llm.resolveCallConfig=async()=>{agent.model.select({provider:'beta',model:'two'});};
  assert.match(await call('/think high'),/已变化/);
  assert.equal(choices.length,2);
  services.llm.resolveCallConfig=async value=>value;
  services.sessions.flush=async()=>false;
  assert.match(await call('/model one'),/未获确认/);
});

test('team live changes, preset lock and private /whoami full use native services',async t=>{
  const {call,modes,agent,services,admin,record}=host(t);
  agent.status='running';
  assert.match(await call('/team_mode'),/关闭/);
  assert.match(await call('/team_mode on'),/开启/);
  assert.match(await call('/team_mode off'),/关闭/);
  assert.deepEqual(modes,[true,false]);
  agent.status='idle';
  assert.match(await call('/preset'),/当前会话预设 · ptc/);
  assert.match(await call('/preset'),/ptc（默认）/);
  assert.doesNotMatch(await call('/preset'),/chat/u);
  assert.match(await call('/preset chat'),/不可用/);
  assert.match(await call('/preset standard'),/当前会话预设 · standard/);
  assert.equal(record.composition.agentPreset,'standard');
  assert.match(await call('/whoami full'),/工作区 · \/work\/secret/);
  admin.allow='all';
  assert.doesNotMatch(await call('/whoami full'),/\/work\/secret/);
  services.agentPresets.select=async()=>{throw Object.assign(new Error('private'),{code:'agent-preset/locked'});};
  assert.match(await call('/preset ptc'),/已开始过回合/);
});

test('native /status replies keep DSH receipts and note a newer live model only for this operation',async t=>{
  const {events,call,prepare,record,services,bot}=host(t);
  const queried=[];
  services.imConnector.list=()=>[{...bot,id:'other'},bot];
  services.imConnector.state=id=>{queried.push(id);return {kind:'running',status:Status.RECONNECT};};
  services.assistantNativeIm.pendingDeliveryCount=()=>2;
  await call('/model two');
  const message=prepare('/status');
  const original='会话：'+record.sessionId+'\n模型：one';
  const draft={chat:message.chat.key,original,content:h('message',h('p',original)),options:{operationId:'session-commands:reply:'+message.key}};
  const send=events.get('im/publish');
  let next=0;
  await send(draft,async()=>next++);
  assert.match(contentText(draft.content),/当前会话模型 · two/);
  assert.match(contentText(draft.content),/连接 · 重连中.*未结算终稿 · 2/su);
  assert.deepEqual(queried,['a']);
  const other={...draft,content:h('message',h('p',original)),options:{operationId:'session-commands:reply:other'}};
  await send(other,async()=>next++);
  assert.equal(contentText(other.content),original);
  assert.equal(next,2);
});

test('queue/steer strip mode only on a delivery copy, preserving original attachments and trigger',async t=>{
  const {agent,call,deliveries}=host(t);
  const image={type:'img',attrs:{src:'internal:1'}};
  const content={type:'message',children:[{type:'text',attrs:{content:'/queue  检查'}},image]};
  assert.match(await call('/queue  检查',{content}),/空闲/);
  const [id,trigger,text,mode,body]=deliveries[0];
  assert.equal(id,agent.id);
  assert.equal(trigger.content.children[0].attrs.content,'/queue  检查');
  assert.equal(text,'检查');
  assert.equal(mode,'queue');
  assert.equal(body.command,undefined);
  assert.equal(body.content.children[0].attrs.content,'检查');
  assert.deepEqual(body.content.children[1],image);
  agent.status='running';
  assert.match(await call('/steer 下一步'),/插话/);
  assert.equal(deliveries[1][3],'steer');
  assert.match(await call('/queue'),/用法/);
  assert.equal(deliveries.length,2);
});

test('retry requires an admitted native message of the current actor, topic, source and session generation',async t=>{
  const {call,deliveries,admitted,history,base,agent}=host(t);
  const prior={...base,key:'m1',seq:1,text:'原始请求',content:{type:'message',children:[]}};
  const other=[{sender:{id:'other'}},{chat:{...base.chat,key:'telegram:A|thread:9',ref:{id:'9',type:'thread'}}},{chat:{...base.chat,source:'im-connector:other'}},
    {command:{name:'notify'}},{via:'self'},{addressed:false}];
  history.push(prior,...other.map((change,i)=>({...prior,seq:i+2,key:'x'+i,...change})));
  for(const item of history)admitted.set(item.key,agent.id);
  admitted.set(prior.key,'old-generation');
  assert.match(await call('/retry'),/未找到/);
  admitted.set(prior.key,agent.id);
  assert.match(await call('/retry'),/已重新提交/);
  assert.equal(deliveries.length,1);
  assert.equal(deliveries[0][4],prior);
  assert.notEqual(deliveries[0][1].key,prior.key);
  agent.status='running';
  assert.match(await call('/retry'),/空闲/);
});

test('entry settings survive a new context but not another topic, bot or source, reset fields independently',async t=>{
  const {ctx,call,base,bot}=host(t);
  assert.equal(effectiveDisplay(ctx,base).reply,'stream');
  assert.match(await call('/display steps detailed'),/入口覆盖/);
  assert.match(await call('/display replies final'),/等待最终回答/);
  await call('/input steer');
  assert.equal(inputMode({...ctx},base),'steer');
  assert.equal(effectiveDisplay({...ctx},base).steps,'detailed');
  for(const change of [{chat:{...base.chat,key:'telegram:A|thread:9',ref:{id:'9',type:'thread'}}},{chat:{...base.chat,source:'im-connector:b'}},{chat:{...base.chat,bot:'telegram:B'}}]){
    assert.equal(inputMode(ctx,{...base,...change}),undefined);
    assert.equal(effectiveDisplay(ctx,{...base,...change}).steps,'standard');
  }
  await call('/display reset steps');
  assert.equal(effectiveDisplay(ctx,base).replies,'final');
  await call('/display reset');
  assert.equal(inputMode(ctx,base),'steer');
  await call('/input reset');
  assert.equal(inputMode(ctx,base),undefined);
  bot.options={streaming:'off',showThinking:false,groupTrigger:'mention'};
  assert.match(await call('/display'),/• reply · final（默认）\n• progress · off（默认）/);
  assert.match(await call('/display reply stream'),/reply · stream（入口覆盖）/);
  assert.equal(effectiveDisplay(ctx,{...base,chat:{...base.chat,key:'telegram:A|thread:9',ref:{id:'9',type:'thread'}}}).reply,'final');
  assert.match(await call('/display reset reply'),/reply · final（默认）/);
});

test('shared settings honor source grants, damaged state is never overwritten',async t=>{
  const {source,admin,ctx,call,file,base}=host(t);
  ctx.im.chat(base.chat.parent).ref.type='group';
  source.users=['u','v'];
  admin.allow='all';
  assert.match(await call('/input queue'),/只允许/);
  admin.allow='admins';
  assert.match(await call('/input queue'),/已保存/);
  writeFileSync(file,'incomplete');
  assert.match(await call('/display usage compact'),/未获确认/);
  assert.equal(readFileSync(file,'utf8'),'incomplete');
});

test('notify here/off/auto require native admin and recheck write grant, never use a schedule fallback',async t=>{
  const {ctx,base,admin,source,sent,call,file}=host(t);
  const previous=process.env.DSH_ASSISTANT_NOTIFY_ROUTE;
  process.env.DSH_ASSISTANT_NOTIFY_ROUTE='telegram:A:123:8';
  t.after(()=>{if(previous===undefined)delete process.env.DSH_ASSISTANT_NOTIFY_ROUTE;
    else process.env.DSH_ASSISTANT_NOTIFY_ROUTE=previous;});
  admin.allow='all';
  assert.match(await call('/notify here'),/管理员/);
  admin.allow='admins';
  assert.match(await call('/notify here',{text:'private body'}),/telegram:A.*123/);
  assert.doesNotMatch(readFileSync(file,'utf8'),/private body/);
  assert.equal(await notifyDefault(ctx,'explicit','operation1'),'confirmed');
  assert.equal(sent[0].options.thread,undefined);
  source.writable=false;
  assert.equal(await notifyDefault(ctx,'explicit','operation2'),'failed');
  source.writable=true;
  await call('/notify off');
  assert.equal(await notifyDefault(ctx,'explicit','operation3'),'failed');
  assert.match(await call('/notify auto'),/DSH_ASSISTANT_NOTIFY_ROUTE/);
  assert.equal(await notifyDefault(ctx,'explicit','operation4'),'confirmed');
  assert.equal(sent.length,2);
});

test('usage uses host session projection and bounded turn events, not adjacent turns, duplicate settlements or reasoning twice',async t=>{
  const {rows,call,reads}=host(t);
  assert.match(await call('/usage'),/1,112 tokens/);
  assert.equal(reads.length,0);
  const event=(type,data={})=>({type,data:{turn:5,step:1,...data}});
  const usage={inputTokens:10,outputTokens:8,cacheReadTokens:20,cacheWriteTokens:3,reasoningTokens:4};
  const message=(content,step=1)=>event('assistant/message',{step,message:{content}});
  rows.push({type:'turn/end',data:{turn:4}},event('turn/start'),event('step/start'),
    event('assistant/attempt',{stream:[{type:'chunk',chunk:{type:'usage',usage}}]}),
    event('assistant/message',{usage,message:{content:[{type:'text',text:'公开阶段'}]}}),
    ...Array.from({length:131},()=>event('session/note')),
    message([{type:'text',text:'tool preamble'},{type:'tool-call'}],2),
    message([{type:'reasoning',text:'private'},{type:'text',text:'公开终稿'}],3),
    event('turn/end',{reason:{kind:'completed'}}));
  assert.match(await call('/usage turn'),/41 tokens/);
  assert.equal(reads.length,2);
  assert.equal(renderTurn(rows,{replies:'final',usage:'compact'}),'公开终稿\n\n本轮用量 · 41 tokens');
  assert.equal(renderTurn(rows,{replies:'all',usage:'off'}),'公开阶段\n\n公开终稿');
  assert.equal(renderTurn(rows.slice(0,-1),{replies:'all',usage:'off'}),'');
});

test('fallback order is separate from an actually observed fallback for this primary',async t=>{
  const {services,agent,call}=host(t);
  let recent;
  const backup={provider:'beta',model:'two'};
  services.assistantModelFallback={providers:()=>[backup],observed:(id,primary)=>
    id===agent.id && primary.model==='one' ? recent : undefined};
  assert.match(await call('/model'),/备用顺序 · beta\/two/);
  assert.doesNotMatch(await call('/model'),/最近记录的回退/);
  recent=backup;
  assert.match(await call('/whoami'),/最近记录的回退 · beta\/two/);
  await call('/model two');
  assert.doesNotMatch(await call('/model'),/最近记录的回退/);
});

test('WeCom bot display reflects source defaults and current preview capability, then applies entry overrides',async t=>{
  const {call,base,bot,record,services}=host(t);
  Object.assign(bot,{platform:'wecom',satoriId:'wecom:A',options:{mode:'bot',streaming:'status',showThinking:false}});
  Object.assign(base.chat,{bot:bot.satoriId,key:'wecom:A|123',ref:{id:'123',type:'direct'},parent:undefined});
  record.chat=base.chat.key;
  services.assistantWecom={capable:()=>true};
  assert.match(await call('/display'),/• reply · status（默认）\n• progress · off（默认）/);
  delete bot.options.mode;
  assert.match(await call('/display'),/• reply · status（默认）\n• progress · off（默认）/);
  assert.match(await call('/display progress on'),/progress · on（入口覆盖）/);
  services.assistantWecom.capable=()=>false;
  assert.match(await call('/display reply stream'),/此入口支持：final/);
});

test('missing projection reads only a small complete session, never a long partial tail as a total',async t=>{
  const {call,services,rows,reads}=host(t);
  delete services.sessionProjections;
  const more=n=>Array.from({length:n},()=>({type:'step/start',data:{turn:1}}));
  rows.push(...more(159),{type:'assistant/message',data:{turn:1,step:1,usage:{inputTokens:2,outputTokens:3}}});
  assert.match(await call('/usage'),/合计 · 5 tokens/);
  assert.equal(reads.length,2);
  rows.push(...more(1024));
  assert.match(await call('/usage'),/用量未知/);
  assert.equal(reads.length,2);
});

test('preset ignores retired role locks, enforces host legacy rosters, and never overwrites a newer IM binding',async t=>{
  const {call,record,services,roster}=host(t);
  const role={id:'ops',preset:'standard',presetLocked:true};
  services.assistantRoles={routing:{roles:new Map([[role.id,role]])}};
  // Q2.3: role presetLocked is retired and no longer blocks the host selection.
  assert.match(await call('/preset standard'),/当前会话预设 · standard/);
  assert.equal(record.composition.agentPreset,'standard');
  // Q2.4: legacy-off and single-option rosters only report the current mode.
  roster.legacyEnabled=false;
  assert.match(await call('/preset'),/当前会话预设 · standard[\s\S]*传统模式未开启/);
  assert.match(await call('/preset ptc'),/传统模式未开启/);
  roster.legacyEnabled=true;
  roster.presets=[{id:'ptc',name:'PTC',isDefault:true}];
  assert.match(await call('/preset'),/只有一个可用预设/);
  assert.match(await call('/preset standard'),/只有一个可用预设/);
  // Broken rows and aliases present only in legacyIds are never selectable.
  roster.presets=[{id:'ptc',name:'PTC',isDefault:true},{id:'standard',name:'标准'},{id:'broken',broken:'装配失败'}];
  roster.legacyIds=['standard','alias-only'];
  assert.match(await call('/preset broken'),/不可用/);
  assert.match(await call('/preset alias-only'),/不可用/);
  // A host selection is rejected for recovery sync if the IM binding changed meanwhile.
  services.sessions.flush=async()=>{
    services.im.sessions.get=()=>({...record,generation:1});
    return true;
  };
  const before=record.composition.agentPreset;
  const changed=before==='ptc' ? 'standard' : 'ptc';
  assert.match(await call('/preset '+changed),/未更新恢复配置/);
  assert.equal(record.composition.agentPreset,before);
});

test('IM 计划模式复用宿主命令，需求和附件通过同一原生 IM 入口提交', async t=>{
  const h=host(t);
  const calls=[];
  h.services.commands.execute=async (...args)=>{calls.push(args); return {result:{kind:'success',text:'Plan mode on'}};};
  const plan={type:'file',attrs:{src:'/asset/file'}};
  const message=h.prepare('/plan 审核文档',{content:{type:'message',children:[
    {type:'text',attrs:{content:'/plan 审核文档'}},plan
  ]}});
  const command=h.commands.get('assistant-plan-input');
  const signal=new AbortController().signal;
  const response=await command.handler({agent:h.agent,rawInput:message.command.rawInput,signal});
  assert.match(response.text,/已开启 DSH 计划模式/u);
  assert.deepEqual(calls,[[h.agent,'/plan',[],signal]]);
  assert.equal(h.deliveries.length,1);
  assert.deepEqual(h.deliveries[0].slice(0,4),[h.agent.id,message,'审核文档','steer']);
  assert.deepEqual(h.deliveries[0][4].content.children,[{type:'text',attrs:{content:'审核文档'}},plan]);
  const off=h.prepare('/plan off');
  await command.handler({agent:h.agent,rawInput:off.command.rawInput,signal});
  assert.equal(calls.at(-1)[1],'/plan off');
  assert.equal(h.deliveries.length,1);
});

test('原生命令收据保留归属，/help display 返回具体用法且不展示内部命令',async t=>{
  const h=host(t);
  const message=h.prepare('/help display');
  const original='/assistant-new — internal\n/display — setup';
  const outgoing={chat:message.chat.key,content:original,original,
    options:{operationId:'session-commands:reply:'+message.key}};
  await h.events.get('im/publish')(outgoing,async()=>{});
  assert.match(contentText(outgoing.content),/reply final\|stream\|status/u);
  assert.doesNotMatch(contentText(outgoing.content),/assistant-new/u);
});

test('帮助只补充宿主未列出的交互命令，权限详情说明原生预设',async t=>{
  const h=host(t);
  async function help(line) {
    const message=h.prepare(line);
    const original='/answer — 回答\n/skip\n/assistant-model — 查看模型\n/permission — permission preset';
    const outgoing={chat:message.chat.key,original,content:original,
      options:{operationId:'session-commands:reply:'+message.key}};
    await h.events.get('im/publish')(outgoing,async()=>{});
    return contentText(outgoing.content);
  }
  const text=await help('/help');
  assert.match(text,/\/model — 查看模型/u);
  assert.doesNotMatch(text,/assistant-model/u);
  assert.match(text,/【模型与权限】[\s\S]*\/permission/u);
  assert.match(text,/【输入与交互】[\s\S]*\/answer[\s\S]*\/skip/u);
  assert.match(text,/【展示与投递】[\s\S]*\/delivery/u);
  for (const name of ['answer','skip','delivery','permission']) assert.equal(text.split('/'+name).length,2);
  assert.match(await help('/help permission'),/【\/permission 用法】[\s\S]*\/permission <预设>/u);
});
