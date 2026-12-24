import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import {
  extractImMessageText,
  fallbackSessionTitle,
  installImSessionTitle,
  normalizeSessionTitle
} from '../src/session-title.js';

function createHost({ llm, slot, managedIds = ['im-1'], withSessionTitleService = true } = {}) {
  const listeners = new Map();
  const warnings = [];
  const cleanups = [];
  const managed = new Set(managedIds);
  const liveSessions = new Map();

  function emit(name, ...args) {
    for (const fn of listeners.get(name) ?? []) fn(...args);
  }

  function createSession(id, initialEvents = [], headerConfig = undefined) {
    let nextSeq = initialEvents.reduce((max, item) => Math.max(max, item.seq ?? -1), -1) + 1;
    const events = initialEvents.map((item, idx) => ({
      seq: item.seq ?? idx,
      time: item.time ?? 1000 + idx,
      ...item
    }));
    let routeConfig = headerConfig;
    let appending = false;
    const session = {
      id,
      events,
      snapshotEvents: () => [...events],
      requestHeader: () => (routeConfig ? { config: routeConfig } : undefined),
      setHeaderConfig(config) {
        routeConfig = config;
      },
      append(type, data) {
        if (appending) {
          throw new Error('session append cannot reenter while another append is being published');
        }
        const event = { seq: nextSeq++, time: Date.now(), type, data };
        events.push(event);
        appending = true;
        try {
          emit('session/event', session, event);
        } finally {
          appending = false;
        }
        return event;
      }
    };
    liveSessions.set(id, session);
    return session;
  }

  const sessionTitleService = {
    get(session) {
      const event = [...session.snapshotEvents()].reverse().find((item) => item.type === 'session/title');
      if (!event) return undefined;
      return {
        title: event.data.title,
        messageSeqs: [...event.data.messageSeqs],
        source: event.data.source,
        eventSeq: event.seq,
        updatedAt: event.time
      };
    }
  };

  const services = {
    sessions: { get: (id) => liveSessions.get(id) },
    ...(withSessionTitleService ? { sessionTitle: sessionTitleService } : {}),
    ...(llm ? { llm } : {})
  };

  const ctx = {
    im: {
      sessions: {
        get: (id) => (managed.has(id) ? { sessionId: id, owner: 'assistant-native-im' } : undefined)
      }
    },
    get: (key) => services[key],
    logger: { warn: (...args) => warnings.push(args) },
    on(event, fn, options) {
      assert.equal(options?.global, true);
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
    },
    effect(fn) {
      const cleanup = fn();
      if (typeof cleanup === 'function') cleanups.push(cleanup);
    }
  };

  installImSessionTitle(ctx, {slot});

  return {
    ctx,
    emit,
    warnings,
    createSession,
    disposeSession(session) {
      liveSessions.delete(session.id);
      emit('session/disposed', session);
    },
    disposeAll() {
      for (const cleanup of cleanups) cleanup();
    }
  };
}

function mockLlm(handler) {
  const calls = [];
  return {
    calls,
    async prepareCall(config, signal, configure) {
      signal?.throwIfAborted();
      const modelInfo = { reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } };
      const controls = { maxTokens: config.maxTokens };
      const next = configure ? configure(controls, modelInfo) : controls;
      return {
        config: { provider: config.provider, model: config.model, ...next },
        stream(options) {
          calls.push(options);
          return handler(options);
        }
      };
    }
  };
}

async function flush() {
  await setImmediate();
  await setImmediate();
}

test('extractImMessageText 与标题规范化正确解析 IM 封装与 UTF-8 截断', () => {
  const xml = [
    '<im-chat key="wecom:1" source="im-connector:wecom" type="direct" />',
    '<im-message seq="10" from="GaoJunJian" time="22:47">  触发一次定时任务  </im-message>'
  ].join('\n');
  assert.equal(extractImMessageText([{ type: 'text', text: xml }]), '触发一次定时任务');

  const multi = [
    '<im-chat key="tg:1" type="group" />',
    '<im-message seq="1" from="Alice">第一句</im-message>',
    '<im-message seq="2" from="Bob">  </im-message>',
    '<im-message seq="3" from="Alice">第二句\u001B[31m红色\u001B[0m</im-message>'
  ].join('\n');
  assert.equal(extractImMessageText([{ type: 'text', text: multi }]), '第一句\n第二句红色');

  const fallbackXml = '<im-chat key="wecom:1" /><system-reminder>内部提示</system-reminder>\n  直接正文  ';
  assert.equal(extractImMessageText(fallbackXml), '直接正文');
  assert.equal(extractImMessageText('<im-chat key="wecom:1" /><im-message seq="1">   </im-message>'), undefined);

  assert.equal(fallbackSessionTitle('one two three four five six seven'), 'one two three four five');
  const longCjk = '这是一个非常非常长的中文会话标题用来测试四十字节的边界截断逻辑';
  const truncatedFallback = fallbackSessionTitle(longCjk);
  assert.ok(Buffer.byteLength(truncatedFallback, 'utf8') <= 40);
  assert.ok(truncatedFallback.length > 0);
  assert.equal(Buffer.from(truncatedFallback, 'utf8').toString('utf8'), truncatedFallback);

  const normalized = normalizeSessionTitle('  标题\u200B包含\n换行\u001B[32m与控制符\u001B[0m  ');
  assert.equal(normalized, '标题包含 换行与控制符');
  assert.ok(Buffer.byteLength(normalizeSessionTitle('中'.repeat(50)), 'utf8') <= 80);
});

test('新建 IM 会话收到首条消息立即写入 fallback，request/header 后经 LLM 升级为 provider 标题', async () => {
  const llm = mockLlm(async function* () {
    yield { type: 'block-start', index: 0, blockType: 'reasoning' };
    yield { type: 'reasoning-delta', index: 0, text: '思考过程' };
    yield { type: 'block-start', index: 1, blockType: 'text' };
    yield { type: 'text-delta', index: 1, text: '**定时任务' };
    yield { type: 'text-delta', index: 1, text: '触发**\n补充说明应被忽略' };
    yield { type: 'finish', reason: { kind: 'stop' } };
  });
  const host = createHost({ llm, managedIds: ['im-new'] });
  const session = host.createSession('im-new');

  const msgEvent = session.append('user/message', {
    source: { kind: 'im', form: 'relay' },
    content: [{
      type: 'text',
      text: '<im-chat key="wecom:1" type="direct" />\n<im-message seq="10" from="Gao">触发一次定时任务检查</im-message>'
    }]
  });
  await Promise.resolve();

  const titlesAfterMsg = session.events.filter((e) => e.type === 'session/title');
  assert.equal(titlesAfterMsg.length, 1);
  assert.deepEqual(titlesAfterMsg[0].data, {
    title: '触发一次定时任务检查',
    messageSeqs: [],
    source: { kind: 'user' }
  });

  session.append('request/header', {
    header: { config: { provider: 'deepseek', model: 'deepseek-chat' } }
  });
  await flush();

  const titlesAfterLlm = session.events.filter((e) => e.type === 'session/title');
  assert.equal(session.events.some(e => e.type === 'session/title-llm-request'), false);
  assert.equal(titlesAfterLlm.length, 2);
  assert.deepEqual(titlesAfterLlm[1].data, {
    title: '定时任务触发',
    messageSeqs: [],
    source: { kind: 'user' }
  });
  assert.equal(llm.calls.length, 1);
  assert.equal(llm.calls[0].purpose, 'session-title');
  assert.equal(llm.calls[0].reasoningEffort, 'low');
  assert.equal(llm.calls[0].tools, undefined);
  assert.ok(msgEvent.seq >= 0);
});

test('新 IM 会话首轮生成标题后可通过 DSH V4 历史回读', { skip: !process.env.DSH_SOURCE_DIR }, async t => {
  const packages = resolve(process.env.DSH_SOURCE_DIR, 'packages');
  const { KNOWN_SESSION_EVENT_TYPES } = await import(resolve(packages, 'core/session/lib/index.js'));
  const { restoreReleasedV4Artifact } = await import(resolve(packages, 'session/session-format-v3-to-v4/lib/index.js'));
  const llm = mockLlm(async function* () {
    yield { type: 'text-delta', index: 0, text: '周报汇总' };
    yield { type: 'finish', reason: { kind: 'stop' } };
  });
  const host = createHost({ llm });
  t.after(() => host.disposeAll());
  const session = host.createSession('im-1');
  session.append('turn/start', { turn: 1 });
  session.append('user/message', {
    id: 'm1', role: 'user', source: { kind: 'im', form: 'relay' },
    content: [{ type: 'text', text: '整理本周周报' }]
  }).surfaceOp = 'append';
  session.append('request/header', { header: { config: { provider: 'default', model: 'main' } } });
  await flush();
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
  const events = session.events;
  assert.equal(events.filter(e => e.type === 'session/title').at(-1)?.data.title, '周报汇总');
  restoreReleasedV4Artifact({
    header: { version: 4, id: session.id, createdAt: 1, isSeeded: false, delegationDepth: 0 },
    events, inheritedEventCount: 0
  }, KNOWN_SESSION_EVENT_TYPES);
});

test('已有无标题 IM 会话在 agent/created 打开时自动补齐 fallback 并触发 LLM 标题', async () => {
  const llm = mockLlm(async function* () {
    yield { type: 'text-delta', index: 0, text: '排查部署失败' };
    yield { type: 'finish', reason: { kind: 'stop' } };
  });
  const host = createHost({ llm, managedIds: ['im-existing'], withSessionTitleService: false });
  const session = host.createSession('im-existing', [
    {
      seq: 3,
      type: 'user/message',
      data: {
        source: { kind: 'im', form: 'relay' },
        content: [{ type: 'text', text: '<im-chat key="tg:1" />\n<im-message seq="1">帮我排查一下生产环境部署失败的原因</im-message>' }]
      }
    },
    {
      seq: 4,
      type: 'request/header',
      data: { header: { config: { provider: 'openai', model: 'gpt-5-mini' } } }
    }
  ]);

  host.emit('agent/created', { agent: { session } });

  const immediateTitles = session.events.filter((e) => e.type === 'session/title');
  assert.equal(immediateTitles.length, 1);
  assert.equal(immediateTitles[0].data.source.kind, 'user');
  assert.deepEqual(immediateTitles[0].data.messageSeqs, []);

  await flush();

  const finalTitles = session.events.filter((e) => e.type === 'session/title');
  assert.equal(finalTitles.length, 2);
  assert.deepEqual(finalTitles[1].data, {
    title: '排查部署失败',
    messageSeqs: [],
    source: { kind: 'user' }
  });
});

test('复用已有 requestHeader 的后续轮次未发 request/header，在 turn/end 时触发 LLM 标题', async () => {
  const llm = mockLlm(async function* () {
    yield { type: 'text-delta', index: 0, text: '整理周报草稿' };
    yield { type: 'finish', reason: { kind: 'stop' } };
  });
  const host = createHost({ llm, managedIds: ['im-reuse'] });
  const session = host.createSession('im-reuse', [], { provider: 'deepseek', model: 'deepseek-reasoner' });

  const msg = session.append('user/message', {
    source: { kind: 'im', form: 'relay' },
    content: [{ type: 'text', text: '<im-message seq="5">请帮我整理这周的研发周报草稿</im-message>' }]
  });
  await Promise.resolve();
  assert.equal(session.events.filter((e) => e.type === 'session/title').length, 1);

  session.append('turn/end', { turn: 2, reason: { kind: 'completed' } });
  await flush();

  const titles = session.events.filter((e) => e.type === 'session/title');
  assert.equal(titles.length, 2);
  assert.deepEqual(titles[1].data, {
    title: '整理周报草稿',
    messageSeqs: [],
    source: { kind: 'user' }
  });
  assert.ok(msg.seq >= 0);
});

test('用户手动重命名锁定标题，绝不被覆盖且立即中止在途生成', async () => {
  let observedSignal;
  let releaseStream;
  const streamReady = new Promise((resolve) => { releaseStream = resolve; });
  const llm = mockLlm(async function* (options) {
    observedSignal = options.signal;
    await streamReady;
    yield { type: 'text-delta', index: 0, text: '迟到的自动标题' };
    yield { type: 'finish', reason: { kind: 'stop' } };
  });
  const host = createHost({ llm, managedIds: ['im-pinned'] });
  const session = host.createSession('im-pinned');

  session.append('user/message', {
    source: { kind: 'im', form: 'relay' },
    content: [{ type: 'text', text: '<im-message seq="1">初始消息</im-message>' }]
  });
  session.append('request/header', {
    header: { config: { provider: 'deepseek', model: 'deepseek-chat' } }
  });
  await flush();
  assert.ok(observedSignal);
  assert.equal(observedSignal.aborted, false);

  // 用户手动重命名
  session.append('session/title', {
    title: '用户自定义标题',
    messageSeqs: [],
    source: { kind: 'user' }
  });
  assert.equal(observedSignal.aborted, true);

  releaseStream();
  await flush();

  // 后续新 IM 消息和 agent/created 均不得覆盖用户标题
  session.append('user/message', {
    source: { kind: 'im', form: 'relay' },
    content: [{ type: 'text', text: '<im-message seq="2">再来一条新消息</im-message>' }]
  });
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
  host.emit('agent/created', { agent: { session } });
  await flush();

  const titles = session.events.filter((e) => e.type === 'session/title');
  assert.equal(titles.length, 2);
  assert.equal(titles.at(-1).data.title, '用户自定义标题');
  assert.equal(titles.at(-1).data.source.kind, 'user');
});

test('非 IM 会话与普通 Web 消息不受影响，LLM 报错时保留 fallback 且不崩溃', async () => {
  const llm = mockLlm(async function* () {
    throw new Error('upstream 503');
  });
  const host = createHost({ llm, managedIds: ['im-fail'] });

  // 非 IM 会话完全不受影响
  const webSession = host.createSession('web-1');
  webSession.append('user/message', {
    source: { kind: 'im', form: 'relay' },
    content: [{ type: 'text', text: '<im-message seq="1">不该触发</im-message>' }]
  });
  webSession.append('request/header', {
    header: { config: { provider: 'deepseek', model: 'deepseek-chat' } }
  });
  host.emit('agent/created', { agent: { session: webSession } });
  await flush();
  assert.equal(webSession.events.filter((e) => e.type === 'session/title').length, 0);

  // IM 会话收到普通 source.kind === 'user' 消息不受影响
  const imSession = host.createSession('im-fail');
  imSession.append('user/message', {
    source: { kind: 'user' },
    content: [{ type: 'text', text: 'Web 端消息由 DSH 原生处理' }]
  });
  assert.equal(imSession.events.filter((e) => e.type === 'session/title').length, 0);

  // IM 消息写入 fallback 后，LLM 失败仅 warn 且保留 fallback
  imSession.append('user/message', {
    source: { kind: 'im', form: 'relay' },
    content: [{ type: 'text', text: '<im-message seq="9">检查数据库连接</im-message>' }]
  });
  imSession.append('request/header', {
    header: { config: { provider: 'deepseek', model: 'deepseek-chat' } }
  });
  await flush();

  const titles = imSession.events.filter((e) => e.type === 'session/title');
  assert.equal(titles.length, 1);
  assert.equal(titles[0].data.title, '检查数据库连接');
  assert.deepEqual(titles[0].data.messageSeqs, []);
  assert.equal(titles[0].data.source.kind, 'user');
  assert.equal(host.warnings.length, 1);
});

test('插件卸载（ctx.effect 清理）中止在途标题生成', async () => {
  let observedSignal;
  const llm = mockLlm(async function* (options) {
    observedSignal = options.signal;
    await new Promise(() => {});
  });
  const host = createHost({ llm, managedIds: ['im-dispose'] });
  const session = host.createSession('im-dispose');

  session.append('user/message', {
    source: { kind: 'im', form: 'relay' },
    content: [{ type: 'text', text: '<im-message seq="1">准备清理</im-message>' }]
  });
  session.append('request/header', {
    header: { config: { provider: 'deepseek', model: 'deepseek-chat' } }
  });
  await flush();

  assert.ok(observedSignal);
  assert.equal(observedSignal.aborted, false);
  host.disposeAll();
  assert.equal(observedSignal.aborted, true);
});

test('同 tick 收到首条消息后立即手动重命名时，延迟 fallback 不会覆盖用户标题', async () => {
  const host = createHost({ managedIds: ['im-sync-rename'] });
  const session = host.createSession('im-sync-rename');

  session.append('user/message', {
    source: { kind: 'im', form: 'relay' },
    content: [{ type: 'text', text: '<im-message seq="1">原始消息</im-message>' }]
  });
  session.append('session/title', {
    title: '立刻手动命名',
    messageSeqs: [],
    source: { kind: 'user' }
  });
  await flush();

  const titles = session.events.filter((e) => e.type === 'session/title');
  assert.equal(titles.length, 1);
  assert.equal(titles[0].data.title, '立刻手动命名');
  assert.equal(host.warnings.length, 0);
});

test('IM 标题使用辅助槽的实际模型与推理等级，解析失败保留本地标题', async () => {
  const llm = mockLlm(async function* () {
    yield {type:'text-delta', index:0, text:'辅助标题'};
    yield {type:'finish', reason:{kind:'stop'}};
  });
  for (const reject of [false, true]) {
    const host = createHost({llm, slot:{async resolve(primary, signal) {
      assert.equal(primary.model,'main');
      signal.throwIfAborted();
      if (reject) throw new Error('unavailable');
      return {route:{provider:'other',model:'small'},configure:c=>({...c,reasoningEffort:'high'})};
    }}});
    const session = host.createSession('im-1');
    session.append('user/message',{source:{kind:'im'},content:[{type:'text',text:'本地标题'}]});
    session.append('request/header',{header:{config:{provider:'default',model:'main'}}});
    await flush();
    assert.equal(llm.calls.length,1);
    assert.equal(llm.calls[0].model,'small');
    assert.equal(llm.calls[0].reasoningEffort,'high');
    assert.equal(session.events.some(e=>e.type==='session/title-llm-request'),false,
      'V4 禁止标题请求引用 IM 消息，即使模型失败也不能留下无效请求');
    assert.equal(session.events.filter(e=>e.type==='session/title').at(-1).data.title,reject?'本地标题':'辅助标题');
    host.disposeAll();
  }
});
