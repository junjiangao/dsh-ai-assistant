import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { apply } from '../src/index.js';

function host() {
  const handlers = new Map(), bots = [], sessions = new Map(), sources = new Map(), triggers = new Map();
  const sent = [], warnings = [], attached = [], services = {};
  let renderer, output, currentTrigger, canNotify;
  const ctx = {
    imConnector:{list:() => bots},
    im:{
      sessions:{ get:id => sessions.get(id), trigger:id => triggers.get(id) },
      sources:{get:id => sources.get(id)},
      history:{get:key => [...triggers.values()].find(message => message.key === key)},
      outputs:{register(value) { renderer = value; return () => { renderer = undefined; }; }},
      async send(chat, text, options) { sent.push({chat,text,options}); return {status:ctx.status}; }
    },
    get(key) {
      if (services[key]) return services[key];
      if (key === 'workspaceRegistry') return {
        resolveByPath:cwd => ({attachSession:id => attached.push([cwd,id])})
      };
    },
    logger:{warn:(...args) => warnings.push(args)},
    on:(event, fn) => handlers.set(event, fn),
    effect:fn => fn(),
    provide(name, value) {
      assert.equal(name, 'assistantNativeIm');
      services[name] = value;
      output = value.output;
      currentTrigger = value.currentTrigger;
      canNotify = value.canNotify;
    },
    status:'confirmed'
  };
  apply(ctx);
  function connect(id, policy = 'assistant-final') {
    const bot = 'bot:' + id, source = 'im-connector:' + id, chat = bot + '|home#topic';
    bots.push({id, satoriId:bot, enabled:true});
    sources.set(source, {bot, writable:true, users:[], chats:[], dispatch:{output:policy}});
    const record = {
      key:'im:dispatcher:' + source, sessionId:'s-' + id, owner:'dispatcher', composition:{cwd:'/work/' + id},
      output:policy, chat
    };
    sessions.set(record.sessionId, record);
    const trigger = {key:bot + '|message', via:'platform', chat:{key:chat,bot,source,parent:bot+'|home',ref:{id:'topic',type:'thread',parent:{id:'home'}}}, sender:{id:'user',self:false}};
    triggers.set(record.sessionId, trigger);
    const agent = {session:{id:record.sessionId}};
    return {
      record,trigger,agent,
      link:() => handlers.get('agent/created')({agent}),
      toolsResult: (exec,result) => handlers.get('tools/result')({agent:{session:agent.session},...exec},result),
      begin(turn = 0) {
        const event = (type, data = {}) => handlers.get('session/event')(agent.session,{type,data:{turn,...data}});
        event('turn/start');
        const output = renderer.begin({session:record,trigger,turn},{chat});
        return {
          toolsResult: (exec,result) => handlers.get('tools/result')({agent:{session:agent.session},...exec},result),
          claim(kind = 'im', key = trigger.key) {
            const digest = createHash('sha256').update(record.sessionId + '|' + key).digest('hex');
            handlers.get('agent/inbox/claimed')({agent,turn,message:{source:{kind,form:'relay'},id:'im-' + digest.slice(0,32)}});
          },
          event,
          preview:() => output.update({turn},'segment'),
          async end(text = '结论', reason = 'completed') {
            event('assistant/message',{message:{content:[{type:'reasoning',text:'分析'},{type:'text',text}]}});
            event('turn/end',{reason:{kind:reason}});
            await output.end();
          },
          replay:() => output.end()
        };
      }
    };
  }
  return {ctx, services, currentTrigger, canNotify, handlers, connect, sent, warnings, attached, renderer, output, sources};
}

test('Web 新建机器人保留 DSH 默认工具与命令，同一插件关联多个调度会话的工作区', async () => {
  const h = host();
  assert.equal(h.output, 'assistant-final');
  assert.equal(h.renderer.id, h.output);
  assert.equal(h.handlers.has('im/message'), true);
  const a = h.connect('a','none'), b = h.connect('b');
  await a.link();
  await b.link();
  assert.deepEqual(h.attached, [['/work/a','s-a'],['/work/b','s-b']]);
  assert.equal(h.sources.get('im-connector:a').dispatch.output, 'none');
});

test('仅向各自原会话发送可见终稿，一次原生 operationId，未确认不重发', async () => {
  const h = host();
  const first = h.connect('a').begin(), second = h.connect('b').begin();
  first.claim();
  second.claim();
  first.event('assistant/message',{message:{content:[{type:'text',text:'计划'},{type:'tool-call'}]}});
  await first.end('结果一');
  h.ctx.status = 'uncertain';
  await second.end('结果二');
  await second.replay();
  assert.deepEqual(h.sent, ['a','b'].map((id,index) => ({
    chat:'bot:' + id + '|home#topic', text:index ? '结果二' : '结果一',
    options:{session:'s-' + id, operationId:'assistant-final:' + createHash('sha256')
      .update(JSON.stringify(['s-' + id,0,'bot:' + id + '|message'])).digest('hex') + ':0',
      quote:'bot:' + id + '|message'}
  })));
  assert.equal(h.warnings.length, 1);
  assert.equal(h.warnings[0].at(-1), 'uncertain');
});

test('Web、调度、混合输入、过期 trigger 和已用原生发布工具的回合均不补发', async () => {
  const h = host();
  const bot = h.connect('a');
  let index = 0;
  for (const source of ['user','schedule','mixed','other']) {
    const run = bot.begin(index++);
    if (source === 'mixed') run.claim();
    if (source === 'other') run.claim('im','bot:a|other');
    else run.claim(source === 'mixed' ? 'user' : source);
    await run.end();
  }
  for (const name of ['im_reply','im_send','im_send_file']) {
    const run = bot.begin(index++);
    run.claim();
    run.event('tool/call',{name,callId:name});
    run.event('tool/result',{message:{source:{callId:name},content:[{type:'text',text:'{"status":"confirmed"}'}]}});
    await run.end();
  }
  const run = bot.begin(index);
  run.claim();
  h.sources.get('im-connector:a').writable = false;
  await run.end();
  assert.deepEqual(h.sent, []);
});

test('默认工具模式也能读取已认领的当前消息，回合结束即失效', async () => {
  const h = host();
  const bot = h.connect('a', 'none');
  const run = bot.begin();
  assert.equal(h.currentTrigger('s-a'), undefined);
  run.claim();
  const original = h.currentTrigger('s-a');
  assert.equal(original.key, 'bot:a|message');
  await run.end();
  assert.equal(h.currentTrigger('s-a'), undefined);
  assert.equal(h.canNotify('s-a', original), true);
  h.sources.get('im-connector:a').writable = false;
  assert.equal(h.canNotify('s-a', original), false);
  const web = bot.begin(1);
  web.claim('user');
  assert.equal(h.currentTrigger('s-a'), undefined);
  await web.end();
  assert.deepEqual(h.sent, []);
});

test('分区会话原地投递，严格复核用户与话题；预览不绕过认领、终稿回执和撤销', async () => {
  for (const [platform,service] of [['telegram','assistantTelegram'],['wecom','assistantWecom'],['discord','assistantDiscord']]) {
    const h = host();
    const bot = h.connect(platform);
    const {record,trigger} = bot;
    const name = platform + ':app';
    h.ctx.imConnector.list()[0].satoriId = name;
    const source = h.sources.get(trigger.chat.source);
    source.bot = trigger.chat.bot = name;
    record.owner = 'assistant-native-im';
    record.key = 'assistant-native-im:key';
    record.meta = {source:trigger.chat.source,bot:name,senderId:trigger.sender.id,chatId:trigger.chat.ref.id,chatType:trigger.chat.ref.type,
      parentChatId:trigger.chat.ref.parent?.id,roleId:'ops',name:'运维',persona:'先核实'};
    const calls = [];
    h.services.assistantRoles = {workspaces:{record:(...args)=>calls.push(args)}};
    await bot.link();
    assert.equal(calls[0][1].id,'ops');
    assert.equal(calls[0][1].persona,'先核实');
    assert.equal(h.canNotify(record.sessionId,trigger),true);
    assert.equal(h.canNotify(record.sessionId,{...trigger,sender:{id:'another'}}),false);
    assert.equal(h.canNotify(record.sessionId,{...trigger,chat:{...trigger.chat,key:name+'|home',ref:{id:'home'}}}),false);
    const referrer = {edit:'preview'};
    h.services[service] = {
      preview({activity,change,canPublish}) { assert.equal(canPublish(),true);calls.push([change,activity.turn]); },
      finish(message,turn,id) {calls.push(['finish',turn,id]);return referrer;},
      cancel(message,turn,id) {calls.push(['cancel',turn,id]);}
    };
    h.services.assistantNativeIm.effectiveDisplay = () => ({anchor:'off'});
    const run = bot.begin();
    run.preview();
    assert.equal(calls.length,1);
    run.claim();
    run.preview();
    await run.end();
    assert.deepEqual(calls.slice(1),[['segment',0],['finish',0,record.sessionId]]);
    assert.deepEqual(h.sent[0].options.referrer,referrer);
    assert.equal(h.sent[0].options.quote,undefined);
    assert.equal(h.sent[0].chat,trigger.chat.key);
    const noLongerAdmitted = bot.begin(1);
    noLongerAdmitted.claim();
    source.users = ['another'];
    noLongerAdmitted.preview();
    await noLongerAdmitted.end();
    assert.equal(h.sent.length,1);
    assert.deepEqual(calls.at(-1),['cancel',1,record.sessionId]);
  }
});

test('超出展示缓存预算的已提交长终稿保留完整文字，不回退成早期步骤',async()=>{
  const h=host(),run=h.connect('long').begin();
  run.claim();
  run.event('assistant/message',{step:0,message:{content:[{type:'text',text:'前序说明'}]}});
  const text='完整答复'.repeat(10000)+'尾部';
  await run.end(text);
  assert.equal(h.sent.length,1);
  assert.equal(h.sent[0].text,text);
});

test('入队只为准确匹配的本地来源开启提示，认领沿用预览，撤销时清理',async()=>{
  for (const [platform,service] of [['telegram','assistantTelegram'],['wecom','assistantWecom']]) {
    const h=host(),bot=h.connect(platform),row=h.ctx.imConnector.list()[0];
    const {trigger,record}=bot, session={id:record.sessionId};
    row.satoriId=trigger.chat.bot=h.sources.get(trigger.chat.source).bot=platform+':app';
    const calls=[];
    h.services[service]={
      preview({turn,change,canPublish}) {calls.push([change,turn,canPublish()]);},
      finish(_,turn) {calls.push(['finish',turn]);},
      cancel(_,turn) {calls.push(['cancel',turn]);}
    };
    const message={source:{kind:'im',form:'relay'},id:h.services.assistantNativeIm.inboxId(session.id,trigger.key)};
    const insert=(target='next-turn',input=message)=>h.handlers.get('session/event')(session,
      {type:'agent/inbox/spliced',data:{target,start:0,inserted:[input]}});
    insert('next-turn',{...message,id:'other'});
    assert.deepEqual(calls,[]);
    insert('next-step');
    assert.deepEqual(calls,[['inbox',-1,true]]);
    const first=bot.begin();
    first.claim();
    first.preview();
    trigger.key+='-next';
    message.id=h.services.assistantNativeIm.inboxId(session.id,trigger.key);
    insert('next-step');
    insert();
    insert();
    await first.end();
    const next=bot.begin(1);
    next.claim();
    await next.end();
    assert.deepEqual(calls.slice(1),[['segment',-1,true],['queued',-2,true],['finish',-1],['claimed',-2,true],['finish',-2]]);
    insert();
    h.handlers.get('agent/inbox/discarded')({agent:{session},message});
    assert.deepEqual(calls.at(-1),['cancel',-3]);
    insert();
    h.handlers.get('agent/disposed')({agent:{session}});
    assert.deepEqual(calls.at(-1),['cancel',-4]);
  }
});

test('PTC 嵌套调用优先使用原生 tools/result 结构化结果，预览或未知不证明成功', async () => {
  // 嵌套 confirmed 抑制终稿补发。
  {
    const h=host(),run=h.connect('a').begin();
    run.claim();
    run.event('tool/ptc-dispatch-start',{name:'im_send',subCallId:'outer:ptc:1'});
    run.toolsResult({name:'im_send',callId:'outer:ptc:1'},{isError:false,value:{status:'confirmed'}});
    run.event('tool/ptc-dispatch',{name:'im_send',subCallId:'outer:ptc:1',content:'preview only'});
    await run.end('公开终稿');
    assert.deepEqual(h.sent,[]);
  }
  // 只有持久预览/未知结果时提醒且不补发原文。
  {
    const h=host(),run=h.connect('a').begin();
    run.claim();
    run.event('tool/ptc-dispatch-start',{name:'im_send',subCallId:'outer:ptc:2'});
    run.event('tool/ptc-dispatch',{name:'im_send',subCallId:'outer:ptc:2',content:'{"status":"confirmed"}'});
    await run.end('公开终稿');
    assert.equal(h.sent.length,1);
    assert.doesNotMatch(h.sent[0].text,/公开终稿/u);
    assert.match(h.sent[0].text,/未自动补发/u);
  }
  // 直接调用没有 tool/call 事件，仍可由 tools/result 确认；声明式错误按已知失败处理。
  {
    const h=host(),run=h.connect('a').begin();
    run.claim();
    run.toolsResult({name:'im_send_file',callId:'direct-1'},{isError:false,value:{status:'error',code:'capacity',message:'too large'}});
    await run.end('公开终稿');
    assert.equal(h.sent.length,1);
    assert.match(h.sent[0].text,/公开终稿/u);
    assert.match(h.sent[0].text,/未发出附件/u);
  }
  // isError 的未知失败按 uncertain 提醒，不当作已确认也不重放。
  {
    const h=host(),run=h.connect('a').begin();
    run.claim();
    run.toolsResult({name:'im_reply',callId:'direct-2'},{isError:true,error:{message:'unknown'},content:[]});
    await run.end('公开终稿');
    assert.equal(h.sent.length,1);
    assert.doesNotMatch(h.sent[0].text,/公开终稿/u);
    assert.match(h.sent[0].text,/未自动补发/u);
  }
});

test('工具只确认未发送才回传终稿；未知或部分送达只提醒，不补发原文', async () => {
  for (const [status,name] of [['failed','im_reply'],['failed','im_send_file'],['partial','im_reply'],
    ['uncertain','im_send'],[undefined,'im_reply']]) {
    const h=host(),run=h.connect('a').begin();
    run.claim();
    run.event('tool/call',{name,callId:'native-call'});
    if(status) run.event('tool/result',{message:{source:{callId:'native-call'},
      content:[{type:'text',text:JSON.stringify({status})}]}});
    await run.end('公开终稿');
    assert.equal(h.sent.length,1);
    if (status==='failed') assert.match(h.sent[0].text,/公开终稿/u);
    else {
      assert.doesNotMatch(h.sent[0].text,/公开终稿/u);
      assert.match(h.sent[0].text,/未自动补发/u);
    }
    if (name==='im_send_file') assert.match(h.sent[0].text,/未发出附件/u);
    await run.replay();
    assert.equal(h.sent.length,1);
  }
});

test('只有原生认领回合的 DSH 交付物声明才随原入口终稿发布',async()=>{
  for (const kind of ['im','user']) {
    const h=host(),run=h.connect('a').begin();
    const bytes=Buffer.from('ready');
    h.services.workspaceFiles={
      async scopeOf(sessionId){return {sessionId,roots:[{host:{kind:'local'},rootDir:'/work/a'}]};},
      async stat(_scope,{path}){return {absolutePath:path,version:'v1',bytes:bytes.length};},
      async readFileBytes(_scope,{path}){return {absolutePath:path,version:'v1',data:bytes};}
    };
    run.claim(kind);
    run.event('deliverables/presented',{callId:'present-1',files:[{path:'/work/a/notes.md'}]});
    await run.end('这里是结果');
    assert.equal(h.sent.length,kind==='im' ? 2 : 0);
    if (kind==='im') assert.equal(h.sent[1].text.children[0].attrs.name,'notes.md');
  }
});

test('主机在声明后发生变化或多个主机都能匹配时，保留正文，不猜测附件来源',async()=>{
  const local={host:{kind:'local'},rootDir:'/work/a'};
  const remote={host:{kind:'exec-host',id:'remote'},rootDir:'/work/a'};
  for (const initial of [[remote],[local,remote],[]]) {
    const h=host(),run=h.connect('a').begin();
    let roots=initial,stats=0;
    h.services.workspaceFiles={
      scopeOf:sessionId=>({sessionId,roots}),
      stat(){stats++;}
    };
    run.claim();
    run.event('deliverables/presented',{callId:'p',files:[{path:'/work/a/notes.md'}]});
    roots=[local];
    await run.end('完成');
    assert.equal(stats,0);
    assert.deepEqual(h.sent.map(item=>item.text),['完成']);
    assert.ok(h.warnings.some(row=>row.includes('unavailable')));
  }
});
