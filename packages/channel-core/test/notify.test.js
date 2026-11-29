import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { AuditLog } from '../src/audit.js';
import { resolveCoreConfig } from '../src/config.js';
import { Heartbeat } from '../src/heartbeat.js';
import { NotifySettings, parseNotifyRoute } from '../src/notify.js';
import { createOutbound } from '../src/outbound.js';
import { ChatPacer } from '../src/rate-limit.js';
import { RuntimeState } from '../src/runtime.js';
import { ChannelStores } from '../src/stores.js';
import { parseRouteKey } from '../src/util.js';
import { createFakeAdapter } from './support/fake-dsh.js';
import { eventually } from './support/wait.js';

describe('通知路由：解析与持久化', () => {
  it('接受 channel:chat、channel:chat:thread 与显式账号写法', () => {
    assert.deepEqual(parseNotifyRoute('telegram:42'), { channel: 'telegram', account: 'default', chatId: '42' });
    assert.deepEqual(parseNotifyRoute('telegram:42:7'), { channel: 'telegram', account: 'default', chatId: '42', threadId: '7' });
    assert.deepEqual(parseNotifyRoute('telegram:work:42:7'), { channel: 'telegram', account: 'work', chatId: '42', threadId: '7' });
    assert.equal(parseNotifyRoute(''), undefined);
    assert.equal(parseNotifyRoute(undefined), undefined);
    assert.throws(() => parseNotifyRoute('telegram'), /channel:chatId/u);
    assert.throws(() => parseNotifyRoute('telegram::42'), /不能为空/u);
    assert.throws(() => parseNotifyRoute('a:b:c:d:e'), /channel:chatId/u);
  });

  it('状态文件优先于环境变量；off 覆盖环境变量；auto 回到环境变量', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'notify-settings-'));
    const envRoute = parseNotifyRoute('telegram:100');
    const settings = new NotifySettings({ path: join(dir, 'notify.json'), envRoute });
    settings.load();
    assert.equal(settings.effective().source, 'env');
    assert.equal(settings.effective().route?.chatId, '100');

    const here = await settings.setHere({ channel: 'telegram', account: 'default', chatId: '200', threadId: '3' });
    assert.equal(here.source, 'chat');
    assert.equal(here.route?.chatId, '200');
    // 重新加载（模拟重启）：聊天里设的目标仍在，而且依然优先于环境变量。
    const reloaded = new NotifySettings({ path: join(dir, 'notify.json'), envRoute });
    reloaded.load();
    assert.equal(reloaded.effective().source, 'chat');
    assert.equal(reloaded.effective().route?.threadId, '3');

    assert.equal((await reloaded.off()).mode, 'off');
    const offReloaded = new NotifySettings({ path: join(dir, 'notify.json'), envRoute });
    offReloaded.load();
    assert.equal(offReloaded.effective().mode, 'off', '/notify off 不能被重启复活成环境变量');

    const auto = await offReloaded.reset();
    assert.equal(auto.mode, 'on');
    assert.equal(auto.source, 'env');
  });

  it('没有环境变量也没有状态文件时是关闭状态', () => {
    const dir = mkdtempSync(join(tmpdir(), 'notify-empty-'));
    const settings = new NotifySettings({ path: join(dir, 'notify.json') });
    settings.load();
    assert.deepEqual(settings.effective(), { mode: 'off', source: 'off' });
  });

  it('状态文件损坏时隔离并从环境变量继续', () => {
    const dir = mkdtempSync(join(tmpdir(), 'notify-corrupt-'));
    const path = join(dir, 'notify.json');
    writeFileSync(path, '{not json', 'utf8');
    const settings = new NotifySettings({ path, envRoute: parseNotifyRoute('telegram:9') });
    assert.equal(settings.load().recovered, true);
    assert.equal(settings.effective().route?.chatId, '9');
  });
});

/**
 * 出站 harness：一条真实路由 + 一个可选的默认通知路由。
 * @param {{ notify?: string }} [options]
 */
async function harness({ notify } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'outbound-notify-'));
  const channelDir = join(dir, 'channels', 'telegram');
  const clock = { now: () => now };
  let now = 1000;
  const stores = new ChannelStores({ dir: channelDir, channel: 'telegram', clock });
  await stores.routes.bind('telegram:default:42:', { sessionId: 'session-im', userId: '7' });
  const config = { ...resolveCoreConfig({ home: dir }), editIntervalMs: 5 };
  const adapter = createFakeAdapter();
  const state = new RuntimeState({ clock });
  const heartbeat = new Heartbeat({ path: join(dir, 'run', 'heartbeat.json'), clock });
  const audit = new AuditLog({ dir: join(dir, 'audit') });
  const pacer = new ChatPacer({ perMinute: 6000, burst: 100, clock, sleep: async () => {} });
  const resolveRoute = (sessionId) => {
    const found = stores.routes.bySession(sessionId);
    return found === undefined ? undefined : { routeKey: found.key, route: parseRouteKey(found.key), entry: found.entry, stores };
  };
  const notifyRoute = notify === undefined ? undefined : parseNotifyRoute(notify);
  const resolveNotify = () => (notifyRoute === undefined
    ? undefined
    : { routeKey: notifyRoute.channel + ':' + notifyRoute.account + ':' + notifyRoute.chatId + ':' + (notifyRoute.threadId ?? ''), route: notifyRoute, stores });

  const outbound = createOutbound({
    config,
    clock,
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    audit,
    state,
    heartbeat,
    pacer,
    resolveRoute,
    adapterFor: (channel) => (channel === 'telegram' ? adapter.adapter : undefined),
    allRoutes: () => stores.routes.keys().map((key) => ({ routeKey: key, route: parseRouteKey(key), entry: /** @type {any} */ (stores.routes.get(key)), stores })),
    resolveNotify
  });

  /** @param {string} sessionId @param {any[]} events */
  function session(sessionId, events) {
    return { id: sessionId, events, seq: events.length, snapshotEvents: () => events };
  }

  return { dir, stores, adapter, outbound, state, audit, session };
}

/** 调度注入的用户消息（与 dsh-schedule 的 createUserMessage 形状一致）。 */
const scheduleMessage = { type: 'user/message', seq: 0, data: { role: 'user', content: [{ type: 'text', text: '[SCHEDULE REMINDER] 该喝水了' }], source: { kind: 'schedule' } } };
/** 人类消息（Web 控制台里直接发的那种）。 */
const humanMessage = { type: 'user/message', seq: 0, data: { role: 'user', content: [{ type: 'text', text: '在 Web 里问一句' }], source: { kind: 'user' } } };

describe('通知路由：调度输出主动推送', () => {
  it('没有聊天绑定的调度回合，终稿推到默认通知路由', async () => {
    const h = await harness({ notify: 'telegram:99' });
    const events = [scheduleMessage, { type: 'assistant/message', seq: 1, data: { turn: 0, step: 0, message: { content: [{ type: 'text', text: '该喝水了 💧' }] } } }];
    const s = h.session('session-sched', events);
    await h.outbound.onSessionEvent(s, scheduleMessage);
    await h.outbound.onSessionEvent(s, { type: 'turn/start', data: { turn: 0 } });
    await h.outbound.onSessionEvent(s, { type: 'turn/end', data: { turn: 0, reason: { kind: 'completed' } } });
    await eventually(() => h.adapter.outbox.some((entry) => entry.text.includes('该喝水了 💧')), { label: 'notify push' });
    const sent = h.adapter.outbox.find((entry) => entry.text.includes('该喝水了 💧'));
    assert.equal(sent?.chatId, '99');
    assert.equal(sent?.kind, 'send');
    assert.equal(h.state.droppedCount, 0, '推送成功就不该记为未投递');
    const ledger = h.stores.ledger.all().find((entry) => entry.sessionId === 'session-sched');
    assert.equal(ledger?.state, 'final');
  });

  it('同一个 turn/end 重复到达不会推第二次', async () => {
    const h = await harness({ notify: 'telegram:99' });
    const events = [scheduleMessage, { type: 'assistant/message', seq: 1, data: { turn: 0, step: 0, message: { content: [{ type: 'text', text: '一次就好' }] } } }];
    const s = h.session('session-sched', events);
    await h.outbound.onSessionEvent(s, scheduleMessage);
    await h.outbound.onSessionEvent(s, { type: 'turn/end', data: { turn: 0, reason: { kind: 'completed' } } });
    await h.outbound.onSessionEvent(s, { type: 'turn/end', data: { turn: 0, reason: { kind: 'completed' } } });
    const pushes = h.adapter.outbox.filter((entry) => entry.text.includes('一次就好'));
    assert.equal(pushes.length, 1);
  });

  it('Web 控制台里用户自己开的会话不会被推到 IM', async () => {
    const h = await harness({ notify: 'telegram:99' });
    const events = [humanMessage, { type: 'assistant/message', seq: 1, data: { turn: 0, step: 0, message: { content: [{ type: 'text', text: '网页里的回答' }] } } }];
    const s = h.session('session-web', events);
    await h.outbound.onSessionEvent(s, humanMessage);
    await h.outbound.onSessionEvent(s, { type: 'turn/start', data: { turn: 0 } });
    await h.outbound.onSessionEvent(s, { type: 'turn/end', data: { turn: 0, reason: { kind: 'completed' } } });
    assert.equal(h.adapter.outbox.length, 0, '人类会话不该被推送');
    assert.ok(h.state.droppedCount >= 1, '仍要记为未投递');
  });

  it('调度会话在 Web 里被人类继续聊之后不再推送', async () => {
    const h = await harness({ notify: 'telegram:99' });
    const aired = [{ type: 'assistant/message', seq: 1, data: { turn: 0, step: 0, message: { content: [{ type: 'text', text: '第一次推送' }] } } }];
    const s = h.session('session-mixed', [scheduleMessage, ...aired]);
    await h.outbound.onSessionEvent(s, scheduleMessage);
    await h.outbound.onSessionEvent(s, { type: 'turn/end', data: { turn: 0, reason: { kind: 'completed' } } });
    await eventually(() => h.adapter.outbox.length === 1);

    // 之后用户在 Web 控制台里打开这个会话继续问：来源变成 user。
    s.events.push(humanMessage, { type: 'assistant/message', seq: 3, data: { turn: 1, step: 0, message: { content: [{ type: 'text', text: '网页里的第二轮' }] } } });
    await h.outbound.onSessionEvent(s, humanMessage);
    await h.outbound.onSessionEvent(s, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
    assert.equal(h.adapter.outbox.filter((entry) => entry.text.includes('网页里的第二轮')).length, 0);
  });

  it('没配置默认通知路由时保持"记为未投递"，并在审计里说明原因', async () => {
    const h = await harness();
    const events = [scheduleMessage, { type: 'assistant/message', seq: 1, data: { turn: 0, step: 0, message: { content: [{ type: 'text', text: '没人接' }] } } }];
    const s = h.session('session-sched', events);
    await h.outbound.onSessionEvent(s, scheduleMessage);
    await h.outbound.onSessionEvent(s, { type: 'turn/end', data: { turn: 0, reason: { kind: 'completed' } } });
    assert.equal(h.adapter.outbox.length, 0);
    assert.ok(h.state.droppedCount >= 1);
    // 审计按天分文件：把整个目录读成一段文本，确认记下了具体原因。
    const auditText = readdirSync(join(h.dir, 'audit')).map((name) => readFileSync(join(h.dir, 'audit', name), 'utf8')).join('');
    assert.match(auditText, /schedule-no-notify/u);
  });

  it('已绑定聊天的调度回合仍走原路由（不重复推给通知路由）', async () => {
    const h = await harness({ notify: 'telegram:99' });
    const events = [scheduleMessage, { type: 'assistant/message', seq: 1, data: { turn: 0, step: 0, message: { content: [{ type: 'text', text: '落到原聊天' }] } } }];
    const s = h.session('session-im', events);
    await h.outbound.onSessionEvent(s, scheduleMessage);
    await h.outbound.onSessionEvent(s, { type: 'turn/end', data: { turn: 0, reason: { kind: 'completed' } } });
    await eventually(() => h.adapter.outbox.length > 0);
    assert.equal(h.adapter.outbox.every((entry) => entry.chatId === '42'), true, '不应推到 99');
  });
});
