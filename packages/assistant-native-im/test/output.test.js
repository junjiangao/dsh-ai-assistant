import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { apply } from '../src/index.js';

function host() {
  const handlers = new Map(), bots = [], sessions = new Map(), sources = new Map(), triggers = new Map();
  const sent = [], warnings = [], attached = [];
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
      if (key === 'workspaceRegistry') return {
        resolveByPath:cwd => ({attachSession:id => attached.push([cwd,id])})
      };
    },
    logger:{warn:(...args) => warnings.push(args)},
    on:(event, fn) => handlers.set(event, fn),
    effect:fn => fn(),
    provide(name, value) {
      assert.equal(name, 'assistantNativeIm');
      output = value.output;
      currentTrigger = value.currentTrigger;
      canNotify = value.canNotify;
    },
    status:'confirmed'
  };
  apply(ctx);
  function connect(id, policy = 'assistant-final') {
    const bot = 'bot:' + id, source = 'im-connector:' + id, chat = bot + '|home';
    bots.push({id, satoriId:bot, enabled:true});
    sources.set(source, {bot, writable:true, users:[], chats:[], dispatch:{output:policy}});
    const record = {
      key:'im:dispatcher:' + source, sessionId:'s-' + id, owner:'dispatcher', composition:{cwd:'/work/' + id},
      output:policy, bindings:[{chat,writable:true,home:true}]
    };
    sessions.set(record.sessionId, record);
    const trigger = {key:bot + '|message', chat:{key:chat,bot,source,ref:{id:'home'}}, sender:{id:'user'}, thread:{id:'topic'}};
    triggers.set(record.sessionId, trigger);
    const agent = {session:{id:record.sessionId}};
    return {
      link:() => handlers.get('agent/created')({agent}),
      begin(turn = 0) {
        const event = (type, data = {}) => handlers.get('session/event')(agent.session,{type,data:{turn,...data}});
        event('turn/start');
        const output = renderer.begin({session:record,trigger,turn},{chat});
        return {
          claim(kind = 'im', key = trigger.key) {
            const digest = createHash('sha256').update(record.sessionId + '|' + key).digest('hex');
            handlers.get('agent/inbox/claimed')({agent,turn,message:{source:{kind},id:'im-' + digest.slice(0,32)}});
          },
          event,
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
  return {ctx, currentTrigger, canNotify, handlers, connect, sent, warnings, attached, renderer, output, sources};
}

test('Web 新建机器人保留 DSH 默认工具与命令，同一插件关联多个调度会话的工作区', async () => {
  const h = host();
  assert.equal(h.output, 'assistant-final');
  assert.equal(h.renderer.id, h.output);
  assert.equal(h.handlers.has('im/message'), false);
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
    chat:'bot:' + id + '|home', text:index ? '结果二' : '结果一',
    options:{session:'s-' + id, operationId:'assistant-final:s-' + id + ':0', quote:'bot:' + id + '|message', thread:'topic'}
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
    run.event('tool/call',{name});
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
