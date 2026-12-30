import { captureHome,currentDestination,upgradeScheduleHome } from '../../assistant-tasks/src/origin.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { h as element } from '@deepseek-ai/cordis-plugin-im-core';
import { apply as applyStt } from '../../assistant-stt/src/index.js';
import { apply } from '../src/index.js';
import { installRouting, OWNER } from '../src/routing.js';
import { normalizeUpdate } from '../../channel-telegram/src/normalize.js';
import { matchRoleBinding } from '../../assistant-roles/src/role-bindings.js';

function host(options = {}, native = false) {
  const records = new Map(), agents = new Map(), sessionsById = new Map(), sources = new Map();
  const intents = new Map(), deliveries = [], replies = [], stopped = [], bots = [], listeners = [];
  const commands = new Map(), sections = new Map();
  const bindings = [];
  const events = new Map(), history = new Map(), triggers = new Map(), sent = [], mounted = [], chats = new Map();
  let renderer;
  const roles = new Map([
    ['default',{id:'default'}],['ops',{id:'ops',cwd:'/ops',persona:'先核对',preset:'review'}],
    ['docs',{id:'docs',model:{provider:'local',model:'short',reasoningEffort:'low'}}]
  ]);
  let serial = 0;
  const sessions = {
    forChat:chat => [...records.values()].filter(row => row.chat === chat),
    list:filter=>[...records.values()].filter(row=>!filter?.owner || row.owner===filter.owner),
    async setChat(id,chat) { const row=sessions.get(id); row.chat=chat; return row; },
    get:key => records.get(key) ?? [...records.values()].find(row => row.sessionId === key),
    of:id => sessions.get(id),
    trigger:id => triggers.get(id),
    async ensure(spec) {
      const prior = records.get(spec.key);
      const row = {...spec,sessionId:prior?.sessionId ?? 'im-' + (records.size+1),generation:0,
        lastActiveAt:prior?.lastActiveAt ?? Date.now(),createdAt:prior?.createdAt ?? Date.now()};
      records.set(row.key,row);
      return row;
    },
    async agent(id) {
      const {composition} = sessions.get(id);
      if (composition.agentPreset === 'missing' || ctx.failOpen) throw new Error('未能打开会话');
      if (!agents.has(id)) {
        const session = {id,header:{...composition}};
        const agent = {id,session,status:'idle',inbox:{nextStep:[],nextTurn:[]},model:{select:value=>{agent.choice=value;}}};
        agents.set(id,agent);
        sessionsById.set(id,session);
        await events.get('agent/created')?.({agent});
      }
      return agents.get(id);
    },
    async deliver(id,delivery) {
      const row = sessions.get(id);
      triggers.set(id,delivery.trigger ?? delivery.content.at(-1));
      intents.set(row.key+'|'+delivery.id,id);
      row.lastActiveAt = Date.now();
      deliveries.push({id,...delivery});
    },
    deliveredTo:(key,id) => intents.get(key+'|'+id),
    async stop(id) { stopped.push(id);agents.get(id).status='idle';return true; }
  };
  const services = {
    assistantRoles:{routing:{roles,match:entry => matchRoleBinding(entry,bindings)},workspaces:{
      prepare:(role,cwd)=>role.cwd ?? cwd,
      record:(id,role,cwd)=>mounted.push({id,role:role.id,cwd})
    }},
    tools:{guard:verify=>{services.verify=verify;}},
    agents, sessions:{get:id=>sessionsById.get(id),flush:async()=>true},llm:{resolveCallConfig:async()=>{}},
    commands:{register:spec=>commands.set(spec.name,spec)}, systemPrompt:{section:spec=>sections.set(spec.name,spec)}
  };
  const ctx = {
    im:{sessions,sources,chat:key=>chats.get(key),
      history:{get:key=>history.get(key), before:(chat,seq,limit,keep)=>[...history.values()]
        .filter(m=>m.chat.key===chat && m.seq<seq && keep(m)).slice(-limit)},
      outputs:{register:r=>{renderer=r;}},
      async send(chat,text,options) { sent.push({chat,text,options}); return {status:'confirmed'}; }
    }, imConnector:{list:()=>bots}, logger:{warn(){}}, get:name=>services[name],
    effect:fn=>fn(), inject:(names,setup)=>{if(names.every(name=>services[name])) setup(ctx);},
    provide(name,value){services[name]=value;},
    on(name,fn,opts) {
      if (name === 'im/message') opts?.prepend ? listeners.unshift(fn) : listeners.push(fn);
      else events.set(name,fn);
    }
  };
  for (const app of ['a','b']) {
    const bot = 'telegram:'+app;
    bots.push({enabled:true,id:app,satoriId:bot,updatedAt:1});
    sources.set('im-connector:'+app,{id:'im-connector:'+app,bot,users:[],chats:[],writable:true,dispatch:{
      cwd:'/work',provider:'local',model:'long',agentPreset:'standard',output:'assistant-final',delivery:'steer',
      prompt:'使用原生工具',restrict:{deny:['not-granted']}
    }});
  }
  // Model only the public RC1 waterfall and its first-home passthrough.
  listeners.push(async ({message},next) => {
    const command = message.command;
    const handler = commands.get(command?.name)?.handler;
    if (!handler) return next();
    const candidates = sessions.forChat(message.chat.key);
    assert.equal(candidates.length,1);
    const agent = await sessions.agent(candidates[0].sessionId);
    assert.equal(router.commandTrigger(agent.id).key,message.key);
    const result = await handler({agent,rawInput:command.rawInput,signal:new AbortController().signal});
    return {kind:'handled',by:'commands',sessions:[agent.id],result};
  });
  if (native) apply(ctx,options);
  const router = native ? services.assistantNativeIm : installRouting(ctx,options);
  commands.set('agent',{handler:({agent,rawInput})=>router.switchRole(agent.id,rawInput.trim())});
  commands.set('topic',{handler:({agent,rawInput})=>router.resume(agent.id,rawInput.trim(),{fromTopic:true})});
  function input({app='a',chat='room',thread,user='owner',name,args='',type='direct',addressed=true}={}) {
    const bot = 'telegram:'+app;
    const text = name ? '/'+name+' '+args : '请核对';
    const messageChat={key:bot+'|'+(thread ? chat+'#thread-'+thread : chat),bot,source:'im-connector:'+app,
      ref:thread ? {id:chat+'#thread-'+thread,type:'thread',parent:{id:chat,type},rootMessageId:thread} : {id:chat,type},
      ...(thread ? {parent:bot+'|'+chat,rootMessage:bot+'|'+chat+'|root'} : {})};
    chats.set(messageChat.key,messageChat);
    const message = {
      via:'platform',seq:serial+1,text,content:{type:'message',children:[{type:'text',attrs:{content:text}}]},
      key:bot+'|message-'+(++serial),sender:{id:user,self:false},addressed,
      chat:messageChat,
      ...(name ? {command:{name,rawInput:' '+args}} : {})
    };
    return message;
  }
  async function receive(message) {
    history.set(message.key,message);
    const event = {message,source:sources.get(message.chat.source),reply:(...args)=>replies.push(args),
      deliver:(id,options)=>sessions.deliver(id,{id:message.key,content:[message],...options})};
    let index = 0;
    const next = () => {
      const listener = listeners[index++];
      if (!listener) throw new Error('不应进入同源共享 dispatcher');
      return listener(event,next);
    };
    return await next();
  }
  // RC1: turn/start and targetOf precede inbox claims. Use a real admission
  // from im/message, never copy an expected trigger into the rendered output.
  function begin(id,turn) {
    const session = sessions.get(id), agent = agents.get(id), trigger = sessions.trigger(id);
    assert.ok(session.chat);
    const event = (type,data={}) => events.get('session/event')(agent.session,{type,data:{turn,...data}});
    event('turn/start');
    const output = renderer.begin({session,trigger,turn},{chat:session.chat});
    const claim = message => events.get('agent/inbox/claimed')({agent,turn,message});
    return {
      claim,
      im(input) {
        const digest = createHash('sha256').update(id+'|'+input.key).digest('hex');
        claim({id:'im-'+digest.slice(0,32),source:{kind:'im',form:'relay'}});
      },
      preview:()=>output.update({turn},'segment'),
      async end(text) {
        event('assistant/message',{message:{content:[{type:'text',text}]}});
        event('turn/end',{reason:{kind:'completed'}});
        await output.end();
      }
    };
  }
  const send = args => receive(input(args));
  const run = async (name,args='',entry={}) => (await send({...entry,name,args})).result;
  return {records,sessions,services,ctx,agents,commands,bindings,roles,router,input,receive,send,run,
    sections,sources,bots,deliveries,replies,stopped,events,history,intents,triggers,sent,mounted,begin};
}

// 模拟宿主预设注册表的默认/别名解析与实际挂载，不绕过 select 的正式路径。
function mountHostPresets(h, {resolve, mount, roster}) {
  const open = h.sessions.agent;
  h.sessions.agent = async id => {
    const agent = await open(id);
    const declared = h.sessions.get(id).composition.agentPreset;
    agent.ctx = {mounted: mount(declared)};
    return agent;
  };
  h.services.agentPresets = {
    resolve: async id => {
      const resolved = resolve(id);
      if (resolved === undefined) throw Object.assign(new Error('no default'),{code:'agent-preset/no-default'});
      return typeof resolved === 'string' ? {id:resolved} : resolved;
    },
    composedPreset: agentCtx => agentCtx?.mounted,
    presetForSession: session => session.header.agentPreset,
    remoteExportList: async () => roster ?? {legacyEnabled:true,legacyIds:['standard'],presets:[
      {id:'ptc',name:'PTC',isDefault:true},{id:'standard',name:'标准'}
    ]}
  };
}

test('原生 IM 按机器人、聊天、话题、发送者分区；命令与重复投递不会落入同源 dispatcher', async () => {
  const h = host();
  const first = h.input();
  const initial = (await h.receive(first)).sessions[0];
  const ids = [initial];
  for (const entry of [{chat:'other'},{app:'b'},{thread:'1'},{thread:'2'},{user:'another'}])
    ids.push((await h.send(entry)).sessions[0]);
  assert.equal(new Set(ids).size,6);
  const record = h.sessions.get(ids[2]);
  assert.equal(record.owner,OWNER);
  assert.equal(record.chat,'telegram:b|room');
  assert.deepEqual(record.composition.restrict,{deny:['not-granted','im_read','im_history','im_read_image','im_read_file']});
  assert.equal(h.sections.get('assistant:im-guidance').text({session:{id:record.sessionId}}),'使用原生工具');
  assert.equal(h.router.commandTrigger(initial),undefined);
  assert.equal((await h.send({name:'unknown'})).kind,'ignored');
  assert.equal((await h.send({addressed:false})).kind,'ignored');
  assert.equal((await h.receive(first)).sessions[0],initial);
  assert.equal(h.deliveries.length,6);
  assert.equal(h.router.matches(h.sessions.get(initial),h.input({thread:'1'})),false);
  assert.equal(h.router.matches(h.sessions.get(initial),h.input({user:'another'})),false);
  assert.equal(h.router.matches(h.sessions.get(initial),h.input({app:'b'})),false);
  assert.equal(h.deliveries[0].mode,'steer');
  assert.match(h.deliveries[0].header,/telegram:a\|room/u);
  assert.equal(h.deliveries[0].media,true);
});

test('具体入口 > 聊天 > 机器人；固定角色拒绝切换，个人选择、还原均回到各自原生会话',async()=>{
  const h = host();
  const instance = {channel:'telegram',account:'a',roleId:'ops',mode:'default'};
  h.bindings.push(instance,{...instance,chatId:'room',roleId:'docs'},{...instance,chatId:'room',threadId:'1',mode:'fixed'});
  const root = (await h.send()).sessions[0];
  const fixed = (await h.send({thread:'1'})).sessions[0];
  assert.equal(h.sessions.get(root).meta.roleId,'docs');
  assert.equal(h.agents.get(root).choice.reasoningEffort,'low');
  assert.equal(h.sessions.get(fixed).meta.persona,'先核对');
  assert.equal(h.sessions.get(fixed).composition.cwd,'/ops');
  assert.equal(h.sessions.get((await h.send({chat:'other'})).sessions[0]).meta.roleId,'ops');
  assert.equal((await h.run('agent','use default',{thread:'1'})).kind,'error');
  assert.equal((await h.run('agent','use ops')).kind,'success');
  const alternate = (await h.send()).sessions[0];
  assert.notEqual(alternate,fixed);
  assert.equal(h.sessions.get(alternate).meta.roleId,'ops');
  assert.equal(h.sessions.get((await h.send({user:'other'})).sessions[0]).meta.roleId,'docs');
  assert.equal((await h.run('agent','reset')).kind,'success');
  assert.equal((await h.send()).sessions[0],root);
  assert.equal((await h.run('agent','use ops')).kind,'success');
  assert.equal((await h.send()).sessions[0],alternate);
});

test('多话题命令只停止当前会话；列表限本人，/new 沿用实际预设，/resume 可按序号接回',async()=>{
  const h = host();
  const original = h.input();
  const root = (await h.receive(original)).sessions[0];
  const topic = (await h.send({thread:'3'})).sessions[0];
  h.agents.get(root).status='running';
  h.agents.get(topic).status='running';
  assert.equal((await h.run('new')).kind,'error');
  const stop = h.input({name:'stop'});
  assert.equal((await h.receive(stop)).result.kind,'success');
  assert.equal(stop.command.name,'stop');
  assert.deepEqual(h.stopped,[root]);
  assert.equal(h.agents.get(topic).status,'running');
  assert.equal((await h.run('new','missing')).kind,'error');
  assert.equal((await h.send()).sessions[0],root);
  h.agents.get(root).session.header.agentPreset='custom';
  assert.equal((await h.run('new')).kind,'success');
  const fresh = (await h.send()).sessions[0];
  assert.notEqual(fresh,root);
  // 无参数 /new 使用入口当前配置，不继承旧会话实际挂载的自定义模式。
  assert.equal(h.sessions.get(fresh).composition.agentPreset,'standard');
  assert.equal(h.sessions.get(root).meta.scopeKey,h.sessions.get(fresh).meta.scopeKey);
  assert.equal((await h.receive(original)).sessions[0],root);
  assert.equal((await h.run('resume','2')).kind,'error');
  const list = await h.run('sessions');
  assert.match(list.text,/共 2 个/u);
  assert.ok(!list.text.includes(topic));
  assert.equal((await h.run('resume',root,{user:'other'})).kind,'error');
  assert.equal((await h.run('resume','2')).kind,'success');
  assert.equal((await h.send()).sessions[0],root);
  // 显式自定义模式不在 Q2.4 候选内，拒绝且保留原绑定。
  assert.equal((await h.run('clear','next')).kind,'error');
  assert.equal((await h.send()).sessions[0],root);
});

test('默认关闭闲置换新；显式六小时仅对空闲入口生效，运行中、待处理、关闭或打开失败原会话仍可用',async()=>{
  const expire = row => {row.lastActiveAt = row.meta.selectedAt = Date.now() - 21600001;};
  const byDefault = host();
  const defaultId = (await byDefault.send()).sessions[0];
  expire(byDefault.sessions.get(defaultId));
  assert.equal((await byDefault.send()).sessions[0],defaultId);
  const h = host({sessionIdleTimeoutMs:21600000});
  const id = (await h.send()).sessions[0];
  const agent = h.agents.get(id);
  for (const hold of ['running','queue','failed-open']) {
    expire(h.sessions.get(id));
    agent.status = hold === 'running' ? 'running' : 'idle';
    agent.inbox.nextTurn = hold === 'queue' ? ['pending'] : [];
    h.ctx.failOpen = hold === 'failed-open';
    assert.equal((await h.send()).sessions[0],id);
  }
  h.ctx.failOpen=false;
  expire(h.sessions.get(id));
  const fresh = (await h.send()).sessions[0];
  assert.notEqual(id,fresh);
  assert.equal(h.sessions.get(id).meta.scopeKey,h.sessions.get(fresh).meta.scopeKey);
  const disabled = host({sessionIdleTimeoutMs:0});
  const first = (await disabled.send()).sessions[0];
  expire(disabled.sessions.get(first));
  assert.equal((await disabled.send()).sessions[0],first);
});

test('私聊 /topic restore 要求同一机器人、发送者、工作区和角色，迁移后旧投递目标失效',async()=>{
  const h = host();
  const original = h.input({thread:'old'});
  const id = (await h.receive(original)).sessions[0];
  const scope = h.sessions.get(id).meta.scopeKey;
  for (const entry of [{},{thread:'new',user:'other'},{thread:'new',app:'b'},{thread:'new',type:'group'}])
    assert.equal((await h.run('topic',id,entry)).kind,'error');
  await h.run('agent','use ops',{thread:'ops'});
  assert.equal((await h.run('topic',id,{thread:'ops'})).kind,'error');
  assert.equal((await h.run('topic',id,{thread:'new'})).kind,'success');
  assert.equal((await h.send({thread:'new'})).sessions[0],id);
  assert.notEqual(h.sessions.get(id).meta.scopeKey,scope);
  assert.equal(h.router.matches(h.sessions.get(id),original),false);
  assert.notEqual((await h.send({thread:'old'})).sessions[0],id);
});

test('选择性群路由只放行普通消息；语音标注后重新检查原生准入，禁用后不再提交',async()=>{
  const h = host({inputMode:()=> 'queue',groupDecision:event=>event.message.chat.ref.id!=='other'});
  h.services.assistantStt = {async annotate(message,valid,claimed){assert.equal(claimed,true);assert.equal(valid(),true);return {...message,text:'转写'};}};
  assert.equal((await h.send({addressed:false,name:'new'})).kind,'ignored');
  assert.equal((await h.send({chat:'other'})).kind,'ignored');
  const first = h.input({addressed:false});
  await h.receive(first);
  assert.equal(h.deliveries[0].trigger,first);
  assert.equal(h.deliveries[0].content[0].text,'转写');
  assert.equal(h.deliveries[0].mode,'followup');
  h.services.assistantStt.annotate=async()=>{h.bots[0].enabled=false;};
  assert.equal((await h.send()).kind,'ignored');
  assert.equal(h.deliveries.length,1);
});

test('排队与重试只提交当前入口已确认的原消息，保留媒体和当前触发者',async()=>{
  const h = host();
  const original = h.input();
  const originalId = (await h.receive(original)).sessions[0];
  h.commands.set('retry',{handler:async({agent})=>{
    const message = h.router.commandTrigger(agent.id);
    await h.router.submit(agent.id,message,'','queue',original);
    return {kind:'success'};
  }});
  const retry = h.input({name:'retry'});
  await h.receive(retry);
  const repeated = h.deliveries.at(-1);
  assert.equal(repeated.trigger.key,retry.key);
  assert.equal(repeated.content[0].key,original.key);
  assert.equal(repeated.mode,'followup');
  assert.equal(repeated.media,true);
  await assert.rejects(h.run('retry','',{thread:'1'}),/不符/u);
  await assert.rejects(h.router.submit(originalId,retry,'','queue',original),/不符/u);
});

test('RC1 的无话题绑定不允许跨话题读取；平台明确 General 时只绑定 1，保留原限制和媒体投递',async()=>{
  const h = host();
  const source = h.sources.get('im-connector:a');
  const configured = {allow:['im_read','im_history','im_send'],deny:['other','im_read']};
  source.dispatch.restrict = configured;
  const normalized = forum => normalizeUpdate({message:{
    from:{id:42},chat:{id:-200,type:'supergroup',is_forum:forum},message_id:17,
    text:'@assistant 在吗',entities:[{type:'mention',offset:0,length:10}]
  }},{id:'101',username:'assistant'});
  const general = normalized(true), plain = normalized(false);
  assert.equal(general.chat.type,'thread');
  assert.equal(general.chat.rootMessageId,'1');
  assert.equal(plain.chat.type,'group');
  const send = async event => (await h.send({chat:event.chat.parent?.id ?? event.chat.id,type:event.chat.parent?.type ?? event.chat.type,thread:event.chat.rootMessageId})).sessions[0];
  const timelineId = await send(plain);
  const timeline = h.sessions.get(timelineId);
  assert.equal(timeline.chat,'telegram:a|-200');
  assert.deepEqual(timeline.composition.restrict.allow,configured.allow);
  assert.deepEqual(timeline.composition.restrict.deny,['other','im_read','im_history','im_read_image','im_read_file']);
  assert.equal(h.deliveries[0].media,true);
  assert.deepEqual(configured.deny,['other','im_read']);
  const generalId = await send(general);
  assert.notEqual(generalId,timelineId);
  const actual = h.sessions.get(generalId);
  assert.equal(actual.chat,'telegram:a|-200#thread-1');
  assert.deepEqual(actual.composition.restrict,configured);
  const check = (sessionId,name)=>h.services.verify({agent:{session:{id:sessionId}},name});
  for (const tool of ['im_read','im_history','im_read_image','im_read_file']) {
    assert.match(check(timelineId,tool),/未确认当前话题/u);
    assert.equal(check(generalId,tool),undefined);
    assert.equal(check('unrelated-web-session',tool),undefined);
  }
  assert.equal(check(timelineId,'im_send'),undefined);
  const direct = (await h.send()).sessions[0];
  assert.match(check(direct,'im_history'),/未确认当前话题/u);
  assert.equal((await h.run('topic',direct,{thread:'42'})).kind,'success');
  assert.equal(h.sessions.get(direct).chat,'telegram:a|room#thread-42');
  assert.equal(check(direct,'im_history'),undefined);
  assert.equal((await h.send({thread:'42'})).sessions[0],direct);
});

test('角色不再锁定模式；/new 不继承旧挂载，显式预设遵守 Q2.4 候选且 /resume 保留原校验',async()=>{
  const h = host();
  const first = (await h.send()).sessions[0];
  const live = h.agents.get(first);
  live.ctx = {mounted:'custom'};
  const roster = {legacyEnabled:true, legacyIds:['standard'], presets:[
    {id:'ptc',name:'PTC',isDefault:true},{id:'standard',name:'标准'},{id:'custom',name:'自定义'}
  ]};
  h.services.agentPresets = {
    composedPreset:agentCtx=>agentCtx.mounted,
    presetForSession:session=>session.header.agentPreset,
    remoteExportList:async()=>roster
  };
  assert.equal((await h.run('new')).kind,'success');
  const second = (await h.send()).sessions[0];
  assert.notEqual(second,first);
  assert.equal(h.sessions.get(second).composition.agentPreset,'standard');
  // 旧角色 preset/presetLocked 字段已退役，不再阻断 /new 或 /resume。
  h.roles.set('default',{id:'default',preset:'standard',presetLocked:true});
  assert.equal((await h.run('new')).kind,'success');
  const third = (await h.send()).sessions[0];
  assert.notEqual(third,second);
  assert.equal(h.sessions.get(third).composition.agentPreset,'standard');
  assert.match((await h.run('new','custom')).text,/不可选择/);
  assert.equal((await h.run('new','ptc')).kind,'success');
  assert.equal(h.sessions.get((await h.send()).sessions[0]).composition.agentPreset,'ptc');
  assert.equal((await h.run('resume',first)).kind,'success');
  assert.equal((await h.send()).sessions[0],first);
  // 传统模式关闭时，显式非 PTC 新建被拒绝；ptc 本身仍可选。
  roster.legacyEnabled=false;
  assert.match((await h.run('new','standard')).text,/不可选择/);
  assert.equal((await h.run('new','ptc')).kind,'success');
});

test('机器人 standard→ptc 迁移记录只保留旧绑定，/new 只产生一个 PTC 会话并保留失败时的旧绑定',async t=>{
  const h=host();
  const home=mkdtempSync(join(tmpdir(),'assistant-routing-migration-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  h.ctx.assistantStartup={config:{dshHome:home}};
  const bot=h.bots.find(entry=>entry.id==='a');
  const first=(await h.send()).sessions[0];
  assert.equal(h.sessions.get(first).composition.agentPreset,'standard');
  h.sources.get('im-connector:a').dispatch.agentPreset='ptc';
  bot.updatedAt=11;
  mkdirSync(join(home,'run'),{recursive:true});
  writeFileSync(join(home,'run','bot-preset-migration.json'),JSON.stringify({schemaVersion:1,entries:[
    {botId:'a',satoriId:'telegram:a',from:'standard',to:'ptc',afterUpdatedAt:11,confirmed:true}
  ]}));
  // 普通消息只改配置不改绑定，仍进入旧 standard 会话。
  assert.equal((await h.send()).sessions[0],first);
  assert.equal(h.sessions.get(first).composition.agentPreset,'standard');
  // 旧会话空闲时 /new 只新建一个 PTC 会话，回执报告实际挂载值。
  const created=await h.run('new');
  assert.equal(created.kind,'success');
  assert.match(created.text,/预设 ptc/u);
  const fresh=(await h.send()).sessions[0];
  assert.notEqual(fresh,first);
  assert.equal(h.sessions.get(fresh).composition.agentPreset,'ptc');
  assert.equal([...h.records.values()].filter(row=>row.owner===OWNER).length,2);
  // 旧会话忙碌时拒绝手动换新，不增加记录、不改绑定。
  h.agents.get(fresh).status='running';
  assert.equal((await h.run('new')).kind,'error');
  assert.equal([...h.records.values()].filter(row=>row.owner===OWNER).length,2);
  assert.equal((await h.send()).sessions[0],fresh);
  h.agents.get(fresh).status='idle';
  // /resume 可接回旧 standard，保留旧 ID 与历史入口。
  assert.equal((await h.run('resume',first)).kind,'success');
  assert.equal((await h.send()).sessions[0],first);
  // 没有迁移记录的用户主动修改按正常规则换新，旧绑定不保留。
  const botB=h.bots.find(entry=>entry.id==='b');
  const firstB=(await h.send({app:'b'})).sessions[0];
  h.sources.get('im-connector:b').dispatch.agentPreset='ptc';
  botB.updatedAt=21;
  const swapped=(await h.send({app:'b'})).sessions[0];
  assert.notEqual(swapped,firstB);
  assert.equal(h.sessions.get(swapped).composition.agentPreset,'ptc');
});

test('Telegram 跨话题 /resume 只允许双方属同次迁移且仅预设不同的配对，目标缺失正常拒绝',async t=>{
  const h=host();
  const home=mkdtempSync(join(tmpdir(),'assistant-routing-topic-migration-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  h.ctx.assistantStartup={config:{dshHome:home}};
  const write=entries=>{
    mkdirSync(join(home,'run'),{recursive:true});
    writeFileSync(join(home,'run','bot-preset-migration.json'),JSON.stringify({schemaVersion:1,entries}));
  };
  const bot=h.bots.find(entry=>entry.id==='a');
  const target=(await h.send({chat:'dm',type:'direct'})).sessions[0];
  const oldThread=(await h.send({chat:'dm',thread:'old'})).sessions[0];
  assert.equal(h.sessions.get(target).composition.agentPreset,'standard');
  assert.equal(h.sessions.get(oldThread).composition.agentPreset,'standard');
  h.sources.get('im-connector:a').dispatch.agentPreset='ptc';
  bot.updatedAt=11;
  write([{botId:'a',satoriId:'telegram:a',from:'standard',to:'ptc',afterUpdatedAt:11,confirmed:true}]);
  const current=(await h.send({chat:'dm',thread:'mig'})).sessions[0];
  const fresh=(await h.send({chat:'dm',thread:'fresh'})).sessions[0];
  // 目标缺失时正常拒绝，不抛出内部错误。
  assert.equal((await h.run('topic','im-missing',{chat:'dm',thread:'mig'})).kind,'error');
  assert.equal((await h.send({chat:'dm',thread:'mig'})).sessions[0],current);
  // 旧 standard 与新 ptc 属同次迁移且仅预设不同，双向可接回。
  assert.equal((await h.run('topic',target,{chat:'dm',thread:'mig'})).kind,'success');
  assert.equal((await h.send({chat:'dm',thread:'mig'})).sessions[0],target);
  assert.equal((await h.run('topic',fresh,{chat:'dm',thread:'old'})).kind,'success');
  assert.equal((await h.send({chat:'dm',thread:'old'})).sessions[0],fresh);
});

test('Telegram 跨话题 /resume 拒绝仅单侧匹配迁移、目标策略不一致及未确认或已撤销记录',async t=>{
  const h=host();
  const home=mkdtempSync(join(tmpdir(),'assistant-routing-topic-pair-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  h.ctx.assistantStartup={config:{dshHome:home}};
  const write=entries=>{
    mkdirSync(join(home,'run'),{recursive:true});
    writeFileSync(join(home,'run','bot-preset-migration.json'),JSON.stringify({schemaVersion:1,entries}));
  };
  const base={botId:'a',satoriId:'telegram:a',from:'standard',to:'ptc',afterUpdatedAt:11};
  const writeValid=()=>write([{...base,confirmed:true}]);
  const bot=h.bots.find(entry=>entry.id==='a');
  const oldTarget=(await h.send({chat:'dm',type:'direct'})).sessions[0];
  const oldThread=(await h.send({chat:'dm',thread:'old'})).sessions[0];
  h.sources.get('im-connector:a').dispatch.agentPreset='ptc';
  bot.updatedAt=11;
  writeValid();
  // 当前侧可证明迁移，但目标除预设外模型也不同，不属于仅预设不同的配对。
  h.sources.get('im-connector:a').dispatch.model='other';
  const otherTarget=(await h.send({chat:'dm',type:'direct'})).sessions[0];
  assert.equal(h.sessions.get(otherTarget).composition.model,'other');
  h.sources.get('im-connector:a').dispatch.model='long';
  assert.equal((await h.run('topic',otherTarget,{chat:'dm',thread:'old'})).kind,'error');
  assert.equal((await h.send({chat:'dm',thread:'old'})).sessions[0],oldThread);
  // 目标侧可证明迁移，但当前是显式 standard（并非迁移后的 ptc 侧），同样拒绝。
  h.services.agentPresets={remoteExportList:async()=>({legacyEnabled:true,legacyIds:['standard'],presets:[
    {id:'ptc',isDefault:true},{id:'standard'}
  ]}),presetForSession:session=>session.header.agentPreset};
  assert.equal((await h.run('new','standard',{chat:'dm',thread:'explicit'})).kind,'success');
  const explicit=(await h.send({chat:'dm',thread:'explicit'})).sessions[0];
  assert.equal(h.sessions.get(explicit).composition.agentPreset,'standard');
  assert.equal((await h.run('topic',oldTarget,{chat:'dm',thread:'explicit'})).kind,'error');
  assert.equal((await h.send({chat:'dm',thread:'explicit'})).sessions[0],explicit);
  // 未确认、缺少 confirmed 或已撤销的迁移记录都不适用。
  const fresh=(await h.send({chat:'dm',thread:'mig'})).sessions[0];
  for (const entry of [{...base,confirmed:false},{...base},{...base,confirmed:true,revertedAt:'2026-12-30T00:00:00Z'}]) {
    write([entry]);
    assert.equal((await h.run('topic',oldTarget,{chat:'dm',thread:'mig'})).kind,'error');
    assert.equal((await h.send({chat:'dm',thread:'mig'})).sessions[0],fresh);
  }
  writeValid();
  assert.equal((await h.run('topic',oldTarget,{chat:'dm',thread:'mig'})).kind,'success');
});

test('无参数 /new 按宿主规则解析默认和别名，检查实际挂载并报告实际值',async()=>{
  const byDefault=host();
  byDefault.sources.get('im-connector:a').dispatch.agentPreset=undefined;
  mountHostPresets(byDefault,{resolve:id=>id ?? 'ptc',mount:declared=>declared ?? 'ptc'});
  const first=await byDefault.run('new');
  assert.equal(first.kind,'success');
  assert.match(first.text,/预设 ptc/u);
  const firstId=(await byDefault.send()).sessions[0];
  assert.equal(byDefault.sessions.get(firstId).composition.agentPreset,'ptc');
  assert.equal([...byDefault.records.values()].filter(row=>row.owner===OWNER && row.chat).length,1);
  const alias=host();
  alias.sources.get('im-connector:a').dispatch.agentPreset='cordis';
  mountHostPresets(alias,{resolve:id=>id==='cordis' ? 'standard' : id,
    mount:declared=>declared==='cordis' ? 'standard' : declared});
  const legacy=await alias.run('new');
  assert.equal(legacy.kind,'success');
  assert.match(legacy.text,/预设 standard/u);
  assert.doesNotMatch(legacy.text,/cordis/u);
  const aliasId=(await alias.send()).sessions[0];
  assert.equal(alias.sessions.get(aliasId).composition.agentPreset,'standard');
  const custom=host();
  custom.sources.get('im-connector:a').dispatch.agentPreset='cordis';
  mountHostPresets(custom,{resolve:id=>id,mount:declared=>declared});
  const kept=await custom.run('new');
  assert.equal(kept.kind,'success');
  assert.match(kept.text,/预设 cordis/u);
});

test('无参数 /new 宿主实际挂载冲突或解析失败时不新建、不替换原绑定',async()=>{
  const h=host();
  h.sources.get('im-connector:a').dispatch.agentPreset='ptc';
  let actual='ptc';
  mountHostPresets(h,{resolve:id=>id ?? 'ptc',mount:declared=>declared==='ptc' ? actual : declared});
  const original=(await h.send()).sessions[0];
  assert.equal(h.sessions.get(original).composition.agentPreset,'ptc');
  actual='standard';
  const rejected=await h.run('new');
  assert.equal(rejected.kind,'error');
  assert.match(rejected.text,/与宿主实际挂载不符/u);
  assert.match(rejected.text,/原绑定保留/u);
  assert.equal((await h.send()).sessions[0],original);
  assert.equal(h.sessions.get(original).composition.agentPreset,'ptc');
  assert.equal([...h.records.values()].filter(row=>row.owner===OWNER && row.chat).length,1);
  const entry=host();
  entry.sources.get('im-connector:a').dispatch.agentPreset='ptc';
  mountHostPresets(entry,{resolve:id=>id ?? 'ptc',mount:()=> 'standard'});
  assert.equal(await entry.run('new'),undefined);
  assert.match(entry.replies.at(-1)[0],/预设与实际挂载不符或不可用/u);
  assert.equal([...entry.records.values()].filter(row=>row.owner===OWNER && row.chat).length,0);
  const missing=host();
  mountHostPresets(missing,{resolve:()=>undefined,mount:()=> 'ptc'});
  assert.equal(await missing.run('new'),undefined);
  assert.match(missing.replies.at(-1)[0],/预设与实际挂载不符或不可用/u);
  assert.equal([...missing.records.values()].filter(row=>row.owner===OWNER && row.chat).length,0);
});

test('新入口 /new 只建立一个会话并校验显式预设',async()=>{
  const h=host();
  h.services.agentPresets={remoteExportList:async()=>({legacyEnabled:true,legacyIds:['standard'],presets:[
    {id:'ptc',isDefault:true},{id:'standard'}
  ]}),presetForSession:session=>session.header.agentPreset};
  const result=await h.run('new','ptc');
  assert.equal(result.kind,'success');
  assert.equal([...h.records.values()].filter(row=>row.owner===OWNER).length,1);
  const id=[...h.records.values()][0].sessionId;
  assert.equal(h.sessions.get(id).composition.agentPreset,'ptc');
});

test('/permission 查询和已准入可写入口切换交给同话题宿主命令，只读入口不可写且不投递模型',async()=>{
  const h=host();
  const calls=[];
  h.commands.set('permission',{handler:({agent,rawInput})=>{
    calls.push([agent.id,rawInput.trim()]);
    return {kind:'success'};
  }});
  const entry={name:'permission',thread:'9'};
  const first=await h.send(entry);
  await h.send({...entry,args:'read-only'});
  assert.deepEqual(calls,[[first.sessions[0],''],[first.sessions[0],'read-only']]);
  h.sources.get('im-connector:a').writable=false;
  await h.send({...entry,args:'danger-full-access'});
  assert.equal(calls.length,2);
  assert.equal(h.deliveries.length,0);
});

test('带需求的 /plan 仅改写给宿主授权命令的入口名，原输入与话题保持不变',async()=>{
  const h=host();
  const message=h.input({name:'plan',args:'审核',thread:'9'});
  h.commands.set('assistant-plan-input',{handler:({agent,rawInput})=>{
    assert.equal(h.router.commandTrigger(agent.id).command.name,'plan');
    assert.equal(h.router.commandTrigger(agent.id).chat.ref.rootMessageId,'9');
    assert.equal(rawInput,' 审核');
    return {kind:'success'};
  }});
  assert.equal((await h.receive(message)).result?.kind,'success');
  assert.equal(message.command.name,'plan');
});

test('同一机器人两个聊天、同一聊天两个话题交错输入：会话、工作区与乱序完成的终稿逐一对应',async()=>{
  const h = host({},true);
  const binding = {channel:'telegram',account:'a',chatId:'one',mode:'fixed'};
  h.bindings.push({...binding,threadId:'11',roleId:'ops'},{...binding,threadId:'12',roleId:'docs'});
  h.roles.get('docs').cwd='/docs';
  const entries = [
    {chat:'one',thread:'11',type:'group'},
    {chat:'two',thread:'11',type:'group'},
    {chat:'one',thread:'12',type:'group'}
  ];
  const runs = [];
  for (const entry of entries) {
    const message = h.input(entry);
    const [id] = (await h.receive(message)).sessions;
    const turn = h.begin(id,0);
    turn.im(message);
    runs.push({id,turn,message});
  }
  assert.equal(new Set(runs.map(r=>r.id)).size,3);
  assert.deepEqual(h.mounted,[
    {id:runs[0].id,role:'ops',cwd:'/ops'},
    {id:runs[1].id,role:'default',cwd:'/work'},
    {id:runs[2].id,role:'docs',cwd:'/docs'}
  ]);
  for (const i of [2,0,1]) {
    const {id,turn,message} = runs[i];
    assert.equal(h.router.currentTrigger(id).key,message.key);
    await turn.end('完成 '+i);
    const {chat,text,options} = h.sent.at(-1);
    assert.deepEqual([chat,text,options.session,options.quote],
      [message.chat.key,'完成 '+i,id,message.key]);
    assert.deepEqual((await h.send(entries[i])).sessions,[id]);
  }
  assert.equal(h.sent.length,3);
});

// Exercise both plugin entry points. Mock only the selected provider and the
// native media/read and session interfaces. The same UTF-8 budget guards all
// deliveries in rc.1 sessions.ts, including the trigger when one is supplied.
function voiceHost() {
  const f=host({},true);
  const reads=[],transcripts=[];
  const wave=Buffer.from('524946462600000057415645666d74201000000001000100803e0000007d00000200100064617461020000000100','hex');
  const provider={id:'local',location:'host-local',preparation:{phase:'ready'}};
  f.services.speechToText={
    snapshot:()=>({providers:[provider],selection:{providerId:provider.id,mode:'explicit'}}),
    resolve({audio}) {assert.deepEqual(audio,wave);return {provider:{info:provider}};},
    async transcribe(){return {text:transcripts.shift()};}
  };
  f.ctx.im.media={async readFile(chat,id,_signal,allow) {
    const row=[...f.history.values()].find(item=>item.chat.key===chat && id==='#'+item.seq+'.1');
    assert.ok(row && allow(row));
    reads.push([row.chat.ref.rootMessageId,id]);
    return {ref:{message:row.key,kind:'audio'},data:wave};
  }};
  f.ctx.im.config={maxInputBytes:2048,media:{maxItems:9}};
  applyStt(f.ctx,{automatic:true});
  const deliver=f.sessions.deliver;
  f.sessions.deliver=async(id,input)=>{
    assert.ok(Buffer.byteLength(JSON.stringify(input))<=f.ctx.im.config.maxInputBytes);
    return deliver(id,input);
  };
  const rule={channel:'telegram',account:'a',chatId:'-42',mode:'fixed'};
  f.bindings.push({...rule,threadId:'11',roleId:'ops'},{...rule,threadId:'12',roleId:'docs'});
  f.roles.get('docs').cwd='/docs';
  const voice=(thread,name)=>{
    const message=f.input({chat:'-42',user:'17',type:'group',thread,name});
    const frame=normalizeUpdate({message:{
      chat:{id:-42,type:'supergroup',is_forum:true},message_id:message.seq,message_thread_id:Number(thread),
      from:{id:17},reply_to_message:{message_id:98,from:{id:1}},
      voice:{file_id:'voice-'+message.seq,mime_type:'audio/ogg'},caption:name ? '/'+name+'@FixtureBot' : ''
    }},{id:'1',username:'fixturebot'});
    assert.equal(frame.mentionsSelf,true);
    const audio=frame.attachments[0];
    assert.equal(audio.kind,'audio');
    const content=element('message',...(frame.text ? [element.text(frame.text)] : []),
      element(audio.kind,{src:'satori:telegram/a/assistant-assets/'+audio.id,mime:audio.mime}));
    const row={...message,key:message.chat.bot+'|'+frame.id,text:frame.text,content,referrer:frame.referrer};
    assert.ok(Buffer.byteLength(JSON.stringify(row))+512<=f.ctx.im.config.maxInputBytes);
    return row;
  };
  return {...f,reads,transcripts,voice};
}

test('Telegram 原话题语音经过真实转写与 IM 插件，排队附件、角色工作区和逆序终稿不串线',async()=>{
  const f=voiceHost();
  const inputs=[f.voice('11'),f.voice('12','queue')];
  const saved=inputs.map(message=>JSON.stringify(message));
  f.transcripts.push('核对系统状态','整理本周清单');
  const ids=[];
  for (const message of inputs) {
    const response=await f.receive(message);
    ids.push(response.sessions[0]);
  }
  assert.deepEqual(f.mounted,[{id:ids[0],role:'ops',cwd:'/ops'},{id:ids[1],role:'docs',cwd:'/docs'}]);
  assert.deepEqual(f.reads,[['11','#1.1'],['12','#2.1']]);
  assert.deepEqual(f.deliveries.map(d=>d.mode),['steer','followup']);
  for (const i of [1,0]) {
    const message=inputs[i],d=f.deliveries[i],copy=d.content[0];
    assert.equal(d.id,message.key);
    assert.equal(d.media,true);
    assert.equal(copy.content.children[0],message.content.children.at(-1));
    assert.match(copy.content.children.at(-1).attrs.content,i ? /#2\.1.*整理本周清单/u : /#1\.1.*核对系统状态/u);
    assert.equal(JSON.stringify(f.history.get(message.key)),saved[i]);
    const turn=f.begin(ids[i],0);
    turn.im(message);
    assert.equal(f.router.currentTrigger(ids[i]).key,message.key);
    await turn.end('结论'+i);
    const {chat,text,options}=f.sent.at(-1);
    assert.deepEqual([chat,text,options.session,options.quote],
      [message.chat.key,'结论'+i,ids[i],message.key]);
  }
  await f.receive(inputs[0]);
  assert.equal(f.reads.length,2);
  assert.equal(f.deliveries.length,2);
});

test('原生输入字节预算：保留能放下的完整转写；过长时原语音只交一次，原入口获知原因',async()=>{
  const f=voiceHost();
  const transcript='转写'.repeat(90);
  f.transcripts.push(transcript);
  await f.receive(f.voice('11'));
  const first=f.deliveries[0];
  assert.ok(first.content[0].content.children.at(-1).attrs.content.endsWith(transcript));
  assert.equal(first.content[0].text,''); // the duplicated convenience field did not fit
  assert.equal(f.replies.length,0);
  f.services.commands.execute=async(_agent,command)=>{
    assert.equal(command,'/plan');
    return {result:{kind:'success'}};
  };
  for (const name of [undefined,'queue','steer','plan']) {
    const message=f.voice('11',name);
    f.transcripts.push('语音记录'.repeat(190));
    const previous=f.deliveries.length;
    const response=await f.receive(message);
    assert.equal(f.deliveries.length,previous+1);
    const delivery=f.deliveries.at(-1);
    assert.equal(delivery.id,message.key);
    assert.equal(delivery.media,true);
    assert.deepEqual(delivery.content[0].content.children,[message.content.children.at(-1)]);
    assert.equal(f.sessions.trigger(response.sessions[0]).key,message.key);
    assert.match(name ? response.result.text : f.replies[0][0],/语音转写超出 DSH 输入大小限制/u);
    if (!name) assert.ok(f.replies[0][1].operationId.endsWith(message.key));
  }
  assert.equal(f.replies.length,1);
  assert.equal(f.reads.length,5);
});

test('同入口 /steer 续接回合，审批跟随已认领输入；连续 /queue 和重启各回原消息',async()=>{
  const h = host({},true), previews = [];
  h.services.assistantTelegram={preview:({trigger})=>previews.push(trigger.key)};
  const entry = {thread:'7'};
  const a = h.input(entry);
  const [id] = (await h.receive(a)).sessions;
  const first = h.begin(id,0);
  const change = {source:{kind:'schedule'},content:[{type:'text',text:'[SCHEDULE CHANGE]\nschedule_id_json: "1"'}]};
  first.claim(change);
  assert.equal(h.router.currentTrigger(id),undefined);
  first.im(a);
  first.preview();
  const agent = h.agents.get(id);
  agent.status='running';
  const command = async (name,args) => {
    const message = h.input({...entry,name,args});
    const {result} = await h.receive(message);
    assert.equal(result.kind,'success',result.text);
    return message;
  };
  const steer = await command('steer','补充背景');
  const b = await command('queue','第二件事');
  const c = await command('queue','第三件事');
  assert.equal(h.router.currentTrigger(id).key,a.key);
  first.im(steer);
  first.claim(change);
  first.claim({source:{kind:'user-approval'}});
  first.claim({source:{kind:'plan-mode',form:'notice'}});
  first.preview();
  assert.deepEqual(previews,[a.key,a.key]);
  assert.equal(h.router.currentTrigger(id).key,steer.key);
  const answer = h.events.get('approval/request')({agent,toolName:'核对'},()=>assert.fail('审批不应绕过原入口'));
  await new Promise(setImmediate);
  const prompt = h.sent.at(-1);
  assert.equal(prompt.options.quote,steer.key);
  await h.run('skip',prompt.text.match(/\/answer ([a-f0-9]{12})/u)[1],entry);
  assert.equal(await answer,'rejected');
  await first.end('含补充的结果');
  assert.equal(h.router.currentTrigger(id),undefined);
  const second = h.begin(id,1);
  second.im(b);
  assert.equal(h.router.currentTrigger(id).key,b.key);
  await second.end('第二项');
  await h.run('sessions','',{thread:'8'});
  await h.run('sessions','',{thread:'7',user:'other'});
  h.triggers.clear(); // RC1 does not restore triggers, only its own records, history and deliveries.
  const third = h.begin(id,2);
  third.im(c);
  assert.equal(h.router.currentTrigger(id).key,c.key);
  await third.end('第三项');
  assert.deepEqual(h.sent.slice(1).map(({chat,text,options})=>[chat,text,options.quote]),
    [['telegram:a|room#thread-7','含补充的结果',a.key],['telegram:a|room#thread-7','第二项',b.key],['telegram:a|room#thread-7','第三项',c.key]]);
  assert.deepEqual(h.deliveries.map(({mode})=>mode),['steer','steer','followup','followup']);
});

test('排队后无引用的普通终稿不受后续消息影响；混入 Web 或真实提醒、缺历史或回执不确定时不回发',async()=>{
  const h = host({},true);
  h.router.effectiveDisplay=()=>({anchor:'off'});
  const messages = Array.from({length:6},()=>h.input());
  const [id] = (await h.receive(messages[0])).sessions;
  for (const m of messages.slice(1)) await h.receive(m);
  for (const [i,m] of messages.slice(0,5).entries()) {
    if (i===3) h.history.delete(m.key);
    if (i===4) h.intents.delete(h.sessions.get(id).key+'|'+m.key);
    const turn = h.begin(id,i);
    turn.im(m);
    if (i===1) turn.claim({source:{kind:'user'}});
    if (i===2) turn.claim({source:{kind:'schedule'},content:[{type:'text',text:
      '[SCHEDULE REMINDER]\nThis is a scheduled message from the user\nschedule_id_json: "1"\noccurrence_at: now\nreminder_prompt_json: "提醒"'}]});
    assert.equal(h.router.currentTrigger(id)?.key,i===0 ? m.key : undefined);
    await turn.end('结果 '+i);
  }
  assert.deepEqual(h.sent.map(({text,options})=>[text,options.quote]),[['结果 0',undefined]]);
});

test('从 IM 发起的 DSH 目标只回传同一版本实际入账的后续轮次',async()=>{
  const h=host({},true);
  const entry={thread:'19'};
  const request=h.input({...entry,name:'goal',args:'核对文档'});
  const view={id:'goal-1',revision:1,phase:'active',activation:'armed',roundsStarted:0};
  h.services.goals={get:()=>view};
  const change=(agent,operation)=>h.events.get('goal/changed')({agent,change:{
    operation,ref:{id:view.id,revision:view.revision},goal:view
  }});
  h.commands.set('goal',{handler:({agent})=>{change(agent,'create');return {kind:'success'};}});
  const {sessions:[id]}=await h.receive(request);
  const source={kind:'goal',goalId:view.id,revision:view.revision,round:1};
  h.triggers.delete(id);
  const refused=h.begin(id,1);
  refused.claim({id:'proposed-only',source});
  assert.equal(h.router.currentTrigger(id),undefined);
  await refused.end('候选未入账');
  assert.equal(h.sent.length,0);
  const run=h.begin(id,2);
  run.claim({id:'native-goal-input',source});
  assert.equal(h.router.currentTrigger(id),undefined);
  view.roundsStarted=1;
  h.events.get('session/event')(h.agents.get(id).session,{type:'user/message',data:{id:'native-goal-input',source}});
  assert.equal(h.router.currentTrigger(id).key,request.key);
  await run.end('原话题目标进展');
  assert.equal(h.sent.length,1);
  assert.equal(h.sent[0].chat,'telegram:a|room#thread-19');
  assert.equal(h.sent[0].options.quote,request.key);
  // A normal Web edit/continue has no scoped IM command frame.
  view.revision++;
  change(h.agents.get(id),'edit');
  const web=h.begin(id,3);
  const next={...source,revision:view.revision,round:2};
  web.claim({id:'web-goal-input',source:next});
  h.events.get('session/event')(h.agents.get(id).session,{type:'user/message',data:{id:'web-goal-input',source:next}});
  await web.end('Web 目标');
  assert.equal(h.sent.length,1);
});

test('Telegram 首次 /start 走原生帮助；未结算终稿只挡闲置自动换新', async()=>{
  let pending=false;
  const h=host({sessionIdleTimeoutMs:2,hasUnsettled:()=>pending});
  h.commands.set('help',{handler:({agent})=>{
    assert.equal(h.router.commandTrigger(agent.id).command.name,'start');
    return {kind:'success'};
  }});
  const first=h.input({name:'start'});
  const id=(await h.receive(first)).sessions[0];
  h.sessions.get(id).lastActiveAt=1;
  h.sessions.get(id).meta.selectedAt=1;
  pending=true;
  assert.equal((await h.send()).sessions[0],id);
  h.sessions.get(id).lastActiveAt=1;
  h.sessions.get(id).meta.selectedAt=1;
  pending=false;
  assert.notEqual((await h.send()).sessions[0],id);
});

test('真实入口校验：新建和闲置换新保留话题身份，正式绑定后才唤醒回投',async()=>{
  const h=host({sessionIdleTimeoutMs:21600000},true);
  h.services.im=h.ctx.im;
  const bound=[];
  h.ctx.emit=(name,id)=>{
    if(name!=='assistant-native-im/bound')return;
    const row=h.sessions.get(id);
    assert.ok(row.chat && !row.meta.preparing);
    bound.push(id);
  };
  const message=h.input({thread:'17'});
  const [id]=(await h.receive(message)).sessions;
  const home=captureHome(h.ctx,id,message);
  assert.deepEqual(home.trigger.chat.ref,message.chat.ref);
  assert.equal(currentDestination(h.ctx,home).sessionId,id);
  const old=h.sessions.get(id);
  old.lastActiveAt=old.meta.selectedAt=0;
  const [next]=(await h.send({thread:'17'})).sessions;
  assert.notEqual(id,next);
  assert.deepEqual(bound,[id,next]);
  await h.sessions.setChat(id,undefined);
  assert.equal(currentDestination(h.ctx,home).sessionId,next);
  await h.send({thread:'18'});
  assert.equal(currentDestination(h.ctx,home).sessionId,next);
});

test('旧定时来源按原角色、工作目录和完整话题转换，拒绝错配及多候选',async()=>{
  for(const thread of [undefined,'17']) {
    const h=host({},true);
    h.services.im=h.ctx.im;
    const msg=h.input({thread});
    const [id]=(await h.receive(msg)).sessions;
    const oldKey='telegram:a|room';
    const old={sessionId:'original',lane:'old-lane',trigger:{key:'old',sender:{id:'owner'},
      chat:{bot:msg.chat.bot,source:msg.chat.source,key:oldKey,ref:{id:'room'}},
      ...(thread ? {thread:{id:thread}} : {})}};
    const prior=(role,cwd)=>createHash('sha256').update(JSON.stringify([
      msg.chat.source,msg.chat.bot,'owner',oldKey,thread,role,cwd])).digest('hex');
    const home={...old,scope:prior('default','/work')};
    assert.equal(currentDestination(h.ctx,home),undefined);
    assert.equal(upgradeScheduleHome(h.ctx,{...home,scope:prior('ops','/work')}),undefined);
    assert.equal(upgradeScheduleHome(h.ctx,{...home,scope:prior('default','/other')}),undefined);
    const next=upgradeScheduleHome(h.ctx,home);
    assert.equal(next.sessionId,'original');
    assert.equal(next.trigger.chat.key,msg.chat.key);
    assert.equal(currentDestination(h.ctx,next).sessionId,id);
    h.sources.get(msg.chat.source).writable=false;
    assert.equal(upgradeScheduleHome(h.ctx,home),undefined);
    h.sources.get(msg.chat.source).writable=true;
    await h.run('new','',{thread});
    assert.equal(upgradeScheduleHome(h.ctx,home),undefined);
  }
});
