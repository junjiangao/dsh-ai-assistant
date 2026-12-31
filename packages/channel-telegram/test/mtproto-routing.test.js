import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { apply } from '../src/native.js';
import {
  buildMtprotoAdapterConfig,
  createMtprotoBotClass,
  resolveBotTransport,
  resolveMtprotoCredentials
} from '../src/mtproto.js';

const { Context, Session } = createRequire(import.meta.resolve('@junjiangao/assistant-native-im/package.json'))('@deepseek-ai/cordis-plugin-im-core');
const VALID_HASH = '0123456789abcdef0123456789abcdef';

function createFakeHost({ hasStore = false } = {}) {
  const services = new Map();
  const cleanups = [];
  const mounted = [];
  const registrations = [];
  const warnings = [];
  if (hasStore) services.set('telegram-store', { fixture: true });
  const ctx = {
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === 'function') cleanups.push(dispose);
      return dispose;
    },
    provide(key, value) { services.set(key, value); },
    get(key) { return services.get(key); },
    inject() {},
    logger: { warn: (...args) => warnings.push(args) },
    use(plugin, cfg) {
      let disposed = false;
      const fiber = {
        get disposed() { return disposed; },
        await: async () => {},
        dispose: async () => { disposed = true; }
      };
      mounted.push({ plugin, cfg, fiber });
      return fiber;
    },
    imConnector: {
      list: () => [],
      registerPlatform(registration) {
        registrations.push(registration);
        return () => {};
      }
    }
  };
  return { ctx, services, cleanups, mounted, registrations, warnings };
}

test('empty, partial or invalid MTProto env values (including int32 overflow and non-hex hash) silently fall back to Bot API', () => {
  const cases = [
    {},
    { DSH_TELEGRAM_API_ID: '', DSH_TELEGRAM_API_HASH: '   ' },
    { DSH_TELEGRAM_API_ID: '12345' },
    { DSH_TELEGRAM_API_HASH: VALID_HASH },
    { DSH_TELEGRAM_API_ID: 'abc', DSH_TELEGRAM_API_HASH: VALID_HASH },
    { DSH_TELEGRAM_API_ID: '0', DSH_TELEGRAM_API_HASH: VALID_HASH },
    { DSH_TELEGRAM_API_ID: '-5', DSH_TELEGRAM_API_HASH: VALID_HASH },
    { DSH_TELEGRAM_API_ID: '2147483648', DSH_TELEGRAM_API_HASH: VALID_HASH },
    { DSH_TELEGRAM_API_ID: '12345', DSH_TELEGRAM_API_HASH: 'hash-fixture' },
    { DSH_TELEGRAM_API_ID: '12345', DSH_TELEGRAM_API_HASH: '0123456789abcdef0123456789abcde' }
  ];
  for (const env of cases) {
    let storeLoaded = false;
    let adapterLoaded = false;
    const host = createFakeHost();
    apply(host.ctx, {
      env,
      mtproto: {
        loadStore: async () => { storeLoaded = true; return {}; },
        loadAdapter: async () => { adapterLoaded = true; return {}; }
      }
    });
    assert.equal(resolveMtprotoCredentials(env), null);
    assert.equal(typeof host.services.get('assistantTelegram').preview, 'function');
    assert.equal(typeof host.services.get('assistantTelegram').splitFinal, 'function');
    assert.equal(storeLoaded, false);
    assert.equal(adapterLoaded, false);
    const reg = host.registrations[0];
    assert.equal(reg.id, 'telegram');
    assert.equal(reg.options({}).transport, 'auto');
    for (const transport of ['auto', 'mtproto', 'bot-api']) {
      const cfg = reg.adapterConfig({ appId: '101' }, reg.options({ transport }), '101:fixture');
      assert.equal(cfg.appId, '101');
      assert.equal(cfg.options.transport, transport);
    }
  }
});

test('per-bot transport decision and option mapping under valid MTProto credentials', () => {
  const credentials = resolveMtprotoCredentials({ DSH_TELEGRAM_API_ID: '2147483647', DSH_TELEGRAM_API_HASH: VALID_HASH.toUpperCase() });
  assert.deepEqual(credentials, { apiId: 2147483647, apiHash: VALID_HASH.toUpperCase() });

  assert.equal(resolveBotTransport({ options: {}, credentials }), 'mtproto');
  assert.equal(resolveBotTransport({ options: { transport: 'auto' }, credentials }), 'mtproto');
  assert.equal(resolveBotTransport({ options: { transport: 'mtproto' }, credentials }), 'mtproto');
  assert.equal(resolveBotTransport({ options: { transport: 'bot-api' }, credentials }), 'bot-api');
  assert.equal(resolveBotTransport({ options: { transport: 'auto', proxy: 'http://127.0.0.1:7890' }, credentials }), 'bot-api');
  assert.equal(resolveBotTransport({ options: { transport: 'mtproto', proxy: 'http://127.0.0.1:7890' }, credentials }), 'bot-api');
  assert.equal(resolveBotTransport({ options: { transport: 'mtproto' }, credentials: null }), 'bot-api');

  const autoCfg = buildMtprotoAdapterConfig({
    bot: { appId: '101' },
    options: { markdown: true, streaming: 'auto' },
    secret: 'fixture',
    credentials
  });
  assert.equal(autoCfg.mode, 'mtproto');
  assert.equal(autoCfg.token, '101:fixture');
  assert.equal(autoCfg.telegramConfig.richMessages, 'auto');
  assert.equal(autoCfg.telegramConfig.stream.draft, true);
  assert.equal(autoCfg.telegramConfig.stream.canStop, false);

  const editCfg = buildMtprotoAdapterConfig({
    bot: { appId: '101' },
    options: { markdown: false, streaming: 'edit' },
    secret: 'fixture',
    credentials
  });
  assert.equal(editCfg.telegramConfig.richMessages, 'off');
  assert.equal(editCfg.telegramConfig.stream.draft, false);

  const offCfg = buildMtprotoAdapterConfig({
    bot: { appId: '101' },
    options: { markdown: true, streaming: 'off' },
    secret: 'fixture',
    credentials
  });
  assert.equal(offCfg.telegramConfig.stream.draft, false);
});

test('MTProto wrapper enforces groupTrigger/topic overrides and scopes bare message ids across supergroups', async () => {
  const received = [];
  const calls = [];
  class FakeBase {
    static inject = ['satori', 'http', 'telegram-store'];
    receive(session) { received.push(session); }
    async sendPayload(payload, target, sendContext) {
      calls.push({ op: 'sendPayload', payload, target, quote: sendContext?.quote });
      return { id: '99', kind: 'message', time: 1 };
    }
    async getMessage(chat, id) {
      calls.push({ op: 'getMessage', chat, id });
      return { id, chat, quote: { id: '40' } };
    }
    async createReaction(message, emoji) { calls.push({ op: 'createReaction', id: message.id, emoji }); }
    async deleteReaction(message, emoji) { calls.push({ op: 'deleteReaction', id: message.id, emoji }); }
  }

  const overrides = new Map([['-1001:8', 'all'], ['-1002:9', 'off']]);
  const Wrapped = createMtprotoBotClass(FakeBase, {
    options: { groupTrigger: 'mention' },
    display: (chatId, thread) => ({ trigger: overrides.get(`${chatId}:${thread}`) })
  });
  const bot = new Wrapped();
  const fakeSessionBot = { id: 'telegram:101', platform: 'telegram', ctx: { satori: { _sessionSeq: 0 } } };
  const makeSession = event => new Session(fakeSessionBot, { id: 'e-' + (++fakeSessionBot.ctx.satori._sessionSeq), timestamp: 1, ...event });

  // 1) 同机器人不同超级群相同消息号 63：必须保留真实 Session 原型/getter，并将顶层与 event 统一隔离为 -1001:63 与 -1002:63
  const group1 = { id: '-1001', type: 'group' };
  const group2 = { id: '-1002', type: 'group' };
  bot.receive(makeSession({ type: 'message', message: { id: '63', chat: group1, mentions: { self: true }, quote: { id: '12' } } }));
  bot.receive(makeSession({ type: 'message', message: { id: '63', chat: group2, mentions: { self: true } } }));
  assert.equal(received[0] instanceof Session, true);
  assert.equal(received[0].type, 'message');
  assert.equal(received[0].bot, fakeSessionBot);
  assert.equal(received[0].message.id, '-1001:63');
  assert.equal(received[0].event.message.id, '-1001:63');
  assert.equal(received[0].message.quote.id, '-1001:12');
  assert.equal(received[1] instanceof Session, true);
  assert.equal(received[1].message.id, '-1002:63');
  assert.equal(received[1].event.message.id, '-1002:63');

  // 2) mention 默认拦截未提及群消息；话题覆盖 all 放行并标记 self；off 拦截 @ 消息
  bot.receive(makeSession({ type: 'message', message: { id: '64', chat: group1, mentions: { self: false } } }));
  assert.equal(received.length, 2);
  bot.receive(makeSession({
    type: 'message',
    message: { id: '65', chat: { id: '-1001#8', type: 'thread', parent: group1, rootMessageId: '8' }, mentions: { self: false } }
  }));
  assert.equal(received.length, 3);
  assert.equal(received[2] instanceof Session, true);
  assert.equal(received[2].type, 'message');
  assert.equal(received[2].bot, fakeSessionBot);
  assert.equal(received[2].message.id, '-1001:65');
  assert.equal(received[2].event.message.id, '-1001:65');
  assert.equal(received[2].message.mentions.self, true);
  assert.equal(received[2].event.message.mentions.self, true);
  bot.receive(makeSession({
    type: 'message',
    message: { id: '66', chat: { id: '-1002#9', type: 'thread', parent: group2, rootMessageId: '9' }, mentions: { self: true } }
  }));
  assert.equal(received.length, 3);

  // 3) 按钮回调保留真实 Session 原型/getter，且顶层与 event 内 message.id 一致
  bot.receive(makeSession({ type: 'interaction/button', button: { id: 'ok', message: { id: '63', chat: group1 } } }));
  assert.equal(received[3] instanceof Session, true);
  assert.equal(received[3].type, 'interaction/button');
  assert.equal(received[3].bot, fakeSessionBot);
  assert.equal(received[3].button.message.id, '-1001:63');
  assert.equal(received[3].event.button.message.id, '-1001:63');

  // 4) 出站 quote/getMessage/reaction 双向剥离与补齐前缀
  const sent = await bot.sendPayload({}, { chat: group1 }, { quote: '-1001:63' });
  assert.equal(sent.id, '-1001:99');
  assert.equal(calls[0].quote, '63');
  const fetched = await bot.getMessage(group1, '-1001:63');
  assert.equal(calls[1].id, '63');
  assert.equal(fetched.id, '-1001:63');
  assert.equal(fetched.quote.id, '-1001:40');
  await bot.createReaction({ chat: group1, id: '-1001:63' }, '👀');
  await bot.deleteReaction({ chat: group1, id: '-1001:63' }, '👀');
  assert.equal(calls[2].id, '63');
  assert.equal(calls[3].id, '63');
});

test('real Cordis context: delayed store, pending/failed store rejection, mixed bots, and parent dispose cleanup', async () => {
  const apiCalls = [];
  const createTransport = () => ({
    async setMyCommands(params) { apiCalls.push({ method: 'setMyCommands', params }); return true; },
    async deleteMyCommands(params) { apiCalls.push({ method: 'deleteMyCommands', params }); return true; },
    async getUpdates() { throw new Error('MTProto mode must never poll getUpdates'); }
  });

  let botDisposed = 0;
  let capturedBotCfg;
  class FakeTelegramBot {
    static inject = ['satori', 'http', 'telegram-store'];
    constructor(ctx, cfg) {
      capturedBotCfg = cfg;
      ctx.effect(() => () => { botDisposed += 1; });
    }
  }

  // Case A: store 延迟就绪 + 混合 MTProto 与 Bot API 机器人 + 父 fiber 自动清理
  {
    const ctx = new Context();
    ctx.provide('satori', {});
    ctx.provide('http', {});
    let reg;
    ctx.provide('imConnector', {
      list: () => [],
      registerPlatform(r) { reg = r; return () => {}; }
    });
    let storeLoads = 0;
    let revokeStore;
    const storePlugin = {
      name: 'delayed-store',
      async apply(sCtx) {
        await new Promise(resolve => setTimeout(resolve, 15));
        revokeStore = sCtx.provide('telegram-store', { ready: true });
      }
    };
    apply(ctx, {
      passthrough: ['task', 'topic'],
      env: { DSH_TELEGRAM_API_ID: '12345', DSH_TELEGRAM_API_HASH: VALID_HASH },
      mtproto: {
        loadStore: async () => { storeLoads += 1; return storePlugin; },
        loadAdapter: async () => ({ default: FakeTelegramBot }),
        createTransport
      }
    });
    assert.equal(storeLoads, 0);

    const mtCfg = reg.adapterConfig({ appId: '101' }, reg.options({}), '101:fixture');
    assert.equal(mtCfg.mode, 'mtproto');
    const mtFiber = ctx.use(reg.adapter, mtCfg);
    await mtFiber.await();
    assert.equal(storeLoads, 1);
    assert.deepEqual(ctx.get('telegram-store'), { ready: true });
    assert.equal(capturedBotCfg.apiId, 12345);
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(apiCalls.some(call => call.method === 'setMyCommands'));
    assert.equal(apiCalls.some(call => call.method === 'getUpdates'), false);

    // 显式 bot-api 与 proxy 配置仍走 Bot API 路径
    const botApiCfg = reg.adapterConfig({ appId: '202' }, reg.options({ transport: 'bot-api' }), '202:fixture');
    assert.equal(botApiCfg.mode, 'bot-api');
    const proxyCfg = reg.adapterConfig({ appId: '303' }, reg.options({ transport: 'mtproto', proxy: 'http://127.0.0.1:7890' }), '303:fixture');
    assert.equal(proxyCfg.mode, 'bot-api');

    // 服务后续被撤销时，再次启动 MTProto 机器人必须实时失败，不得沿用旧的已完成 Promise
    revokeStore();
    assert.equal(ctx.get('telegram-store'), undefined);
    await assert.rejects(() => reg.adapter.apply(ctx, mtCfg), /telegram-store/u);
    assert.equal(storeLoads, 1);

    await ctx.fiber.dispose();
    assert.equal(botDisposed, 1);
  }

  // Case B: store 处于 pending（未提供 telegram-store）时明确拒绝，重试不重复挂载
  {
    const ctx = new Context();
    ctx.provide('satori', {});
    ctx.provide('http', {});
    let reg;
    ctx.provide('imConnector', {
      list: () => [],
      registerPlatform(r) { reg = r; return () => {}; }
    });
    let pendingLoads = 0;
    const pendingStore = {
      name: 'pending-store',
      inject: ['missingServiceNeverProvided'],
      apply(sCtx) { sCtx.provide('telegram-store', { ready: true }); }
    };
    apply(ctx, {
      env: { DSH_TELEGRAM_API_ID: '12345', DSH_TELEGRAM_API_HASH: VALID_HASH },
      mtproto: {
        loadStore: async () => { pendingLoads += 1; return pendingStore; },
        loadAdapter: async () => ({ default: FakeTelegramBot }),
        createTransport
      }
    });
    const mtCfg = reg.adapterConfig({ appId: '101' }, reg.options({}), '101:fixture');
    await assert.rejects(
      () => reg.adapter.apply(ctx, mtCfg),
      /telegram-store/u
    );
    await assert.rejects(
      () => reg.adapter.apply(ctx, mtCfg),
      /telegram-store/u
    );
    assert.equal(pendingLoads, 1);
    await ctx.fiber.dispose();
  }
});
