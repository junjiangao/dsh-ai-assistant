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
import { eventually, settle } from './support/wait.js';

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
async function harness({ notify, owners = { telegram: ['7'] }, scheduleRoute } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'outbound-notify-'));
  const channelDir = join(dir, 'channels', 'telegram');
  const clock = { now: () => now };
  let now = 1000;
  const stores = new ChannelStores({ dir: channelDir, channel: 'telegram', clock });
  await stores.routes.bind('telegram:default:42:', { sessionId: 'session-im', userId: '7' });
  // 空白名单与入站同一口径（拒绝所有人）；需要放行的用例显式配置 owner。
  const config = { ...resolveCoreConfig({ home: dir, owners }), editIntervalMs: 5 };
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

  const routeOfCalls = [];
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
    resolveNotify,
    storeFor: (channel) => (channel === 'telegram' ? stores : undefined),
    // Only the registered reminder has an authorised route. Plain notify settings
    // are not an implicit delivery destination when an ID cannot be resolved.
    resolveExtensionRoute(context) {
      if (context.source !== 'schedule') return { status: 'not-applicable' };
      routeOfCalls.push(...context.scheduleIds);
      const route = scheduleRoute ?? (context.scheduleIds[0] === 'water'
        ? resolveRoute(context.sessionId)?.route ?? notifyRoute : undefined);
      if (!route) return { status: 'not-applicable' };
      const owner = route.owner ?? '7';
      if (!(owners[route.channel] ?? []).includes(owner)) return { status: 'denied', reason: 'schedule-owner-denied' };
      return { status: 'resolved', route: { ...route, owner } };
    }
  });

  /** @param {string} sessionId @param {any[]} events */
  function session(sessionId, events) {
    return { id: sessionId, events, seq: events.length, snapshotEvents: () => events };
  }

  return { dir, stores, adapter, outbound, state, audit, session, routeOfCalls };
}

/** 调度注入的用户消息（与 dsh-schedule 的 createUserMessage 形状一致）。 */
const scheduleMessage = { type: 'user/message', seq: 0, data: { role: 'user', content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nThis is a scheduled message from the user\nschedule_id_json: "water"\noccurrence_at: 2026-01-01T00:00:00.000Z\nreminder_prompt_json: "提醒"' }], source: { kind: 'schedule' } } };
/** 普通助手消息（不带调度来源）。 */
function scheduleless(text) {
  return { type: 'assistant/message', seq: 1, data: { turn: 0, step: 0, message: { content: [{ type: 'text', text }] } } };
}

/** 人类消息（Web 控制台里直接发的那种）。 */
const humanMessage = { type: 'user/message', seq: 0, data: { role: 'user', content: [{ type: 'text', text: '在 Web 里问一句' }], source: { kind: 'user' } } };

/** @param {string} dir @returns {string} 整个审计目录拼成一段文本 */
function auditTextOf(dir) {
  return readdirSync(join(dir, 'audit')).map((name) => readFileSync(join(dir, 'audit', name), 'utf8')).join('');
}

/** @param {string} dir @returns {any[]} */
function auditRecordsOf(dir) {
  return auditTextOf(dir).trim().split('\n').filter((line) => line !== '').map((line) => JSON.parse(line));
}

describe('通知路由：调度输出主动推送', () => {
  it('没有聊天绑定的调度回合，终稿推到调度指定的聊天', async () => {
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

  it('未匹配调度路由时保持"记为未投递"，并在审计里说明原因', async () => {
    const h = await harness();
    const events = [scheduleMessage, { type: 'assistant/message', seq: 1, data: { turn: 0, step: 0, message: { content: [{ type: 'text', text: '没人接' }] } } }];
    const s = h.session('session-sched', events);
    await h.outbound.onSessionEvent(s, scheduleMessage);
    await h.outbound.onSessionEvent(s, { type: 'turn/end', data: { turn: 0, reason: { kind: 'completed' } } });
    assert.equal(h.adapter.outbox.length, 0);
    assert.ok(h.state.droppedCount >= 1);
    // 审计按天分文件：把整个目录读成一段文本，确认记下了具体原因。
    const auditText = readdirSync(join(h.dir, 'audit')).map((name) => readFileSync(join(h.dir, 'audit', name), 'utf8')).join('');
    assert.match(auditText, /schedule-route-needs-review/u);
  });

  it('不同会话在同一聊天同时 turn=0：投递互不覆盖，调度回合不扣日常在途名额', async () => {
    const h = await harness({ notify: 'telegram:42' });
    const daily = [scheduleless('日常输出')];
    const scheduled = [scheduleMessage, { type: 'assistant/message', seq: 2, data: { turn: 0, step: 0, message: { content: [{ type: 'text', text: '调度输出' }] } } }];
    const dailySession = h.session('session-im', daily);
    const scheduledSession = h.session('session-other', scheduled);
    // 日常会话正在跑 turn=0（用户回合记在途）。
    h.state.markInFlight('telegram:default:42:', 'session-im');
    await h.outbound.onSessionEvent(dailySession, { type: 'turn/start', data: { turn: 0 } });
    await h.outbound.onSessionEvent(dailySession, daily[0]);

    // 同一聊天里的另一个会话（独立调度会话）也跑 turn=0。
    await h.outbound.onSessionEvent(scheduledSession, scheduleMessage);
    await h.outbound.onSessionEvent(scheduledSession, { type: 'turn/start', data: { turn: 0 } });
    await h.outbound.onSessionEvent(scheduledSession, scheduled[1]);
    await h.outbound.onSessionEvent(scheduledSession, { type: 'turn/end', data: { turn: 0, reason: { kind: 'completed' } } });
    await eventually(() => h.adapter.outbox.some((entry) => entry.text.includes('调度输出')), { label: 'scheduled final' });

    assert.equal(h.state.inFlightCount, 1, '调度回合结束时不能把日常会话的在途标记扣掉');
    assert.equal(h.adapter.outbox.filter((entry) => entry.text.includes('调度输出')).length, 1);
    assert.equal(h.adapter.outbox.filter((entry) => entry.text.includes('日常输出')).length, 0,
      '日常会话还没结束，不该出现它的终稿（说明两条投递被并成一条）');

    await h.outbound.onSessionEvent(dailySession, { type: 'turn/end', data: { turn: 0, reason: { kind: 'completed' } } });
    await eventually(() => h.adapter.outbox.some((entry) => entry.text.includes('日常输出')), { label: 'daily final' });
    assert.equal(h.state.inFlightCount, 0);
    assert.equal(h.adapter.outbox.filter((entry) => entry.text.includes('调度输出')).length, 1, '日常终稿不覆盖调度终稿');
  });

  it('同一会话上的调度回合不消耗日常在途名额', async () => {
    const h = await harness();
    const events = [
      scheduleMessage,
      { type: 'assistant/message', seq: 2, data: { turn: 1, step: 0, message: { content: [{ type: 'text', text: '这一轮的提醒' }] } } }
    ];
    const s = h.session('session-im', events);
    h.state.markInFlight('telegram:default:42:', 'session-im');
    await h.outbound.onSessionEvent(s, scheduleMessage);
    await h.outbound.onSessionEvent(s, { type: 'turn/start', data: { turn: 1 } });
    await h.outbound.onSessionEvent(s, events[1]);
    await h.outbound.onSessionEvent(s, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
    await eventually(() => h.adapter.outbox.some((entry) => entry.text.includes('这一轮的提醒')), { label: 'scheduled final' });
    assert.equal(h.state.inFlightCount, 1, 'this_session 调度回合不能消耗日常在途标记');
  });

  it('turn/start 早于调度消息到达：把已开的投递改判为无人值守，日常在途不丢', async () => {
    const h = await harness();
    const events = [
      scheduleMessage,
      { type: 'assistant/message', seq: 2, data: { turn: 0, step: 0, message: { content: [{ type: 'text', text: '晚到的调度回合' }] } } }
    ];
    const s = h.session('session-im', events);
    h.state.markInFlight('telegram:default:42:', 'session-im');
    // 真机顺序：turn/start 先到（此时还没有调度标记），随后才收到带 source.kind 的用户消息。
    await h.outbound.onSessionEvent(s, { type: 'turn/start', data: { turn: 0 } });
    await h.outbound.onSessionEvent(s, scheduleMessage);
    await h.outbound.onSessionEvent(s, events[1]);
    await h.outbound.onSessionEvent(s, { type: 'turn/end', data: { turn: 0, reason: { kind: 'completed' } } });
    await eventually(() => h.adapter.outbox.some((entry) => entry.text.includes('晚到的调度回合')), { label: 'scheduled final' });
    assert.equal(h.state.inFlightCount, 1, '调度来源晚到也必须按无人值守结算，不能扣日常在途');
  });

  it('具名角色路由键改投物理入口：账本不终结，终稿照常发出', async () => {
    const roleKey = 'telegram:default:42::' + Buffer.from('7').toString('base64url') + ':ops';
    // 调度记录解析出的是物理入口键（不带 owner/角色段），与具名角色的路由键不同。
    const h = await harness({ scheduleRoute: { channel: 'telegram', account: 'default', chatId: '42', owner: '7' } });
    await h.stores.routes.bind(roleKey, { sessionId: 'session-role', userId: '7' });
    const scheduled = {
      type: 'user/message',
      seq: 0,
      data: {
        role: 'user',
        content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nThis is a scheduled message from the user\nschedule_id_json: "sched-ops-1"\noccurrence_at: 2026-01-01T00:00:00.000Z\nreminder_prompt_json: "提醒"' }],
        source: { kind: 'schedule' }
      }
    };
    const events = [
      scheduled,
      { type: 'assistant/message', seq: 2, data: { turn: 0, step: 0, message: { content: [{ type: 'text', text: '改投后的终稿' }] } } }
    ];
    const s = h.session('session-role', events);
    h.state.markInFlight(roleKey, 'session-role');
    await h.outbound.onSessionEvent(s, { type: 'turn/start', data: { turn: 0 } });
    await h.outbound.onSessionEvent(s, scheduled);
    await h.outbound.onSessionEvent(s, events[1]);
    await h.outbound.onSessionEvent(s, { type: 'turn/end', data: { turn: 0, reason: { kind: 'completed' } } });

    const sent = await eventually(() => {
      const hits = h.adapter.outbox.filter((entry) => entry.text.includes('改投后的终稿'));
      return hits.length > 0 ? hits : undefined;
    }, { label: 'rerouted final' });
    assert.ok(h.routeOfCalls.includes('sched-ops-1'), '必须通过 schedule_id_json 命中调度路由改投');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].chatId, '42', '投到物理入口聊天');
    assert.equal(h.state.inFlightCount, 1, '调度回合不扣日常在途名额');
    assert.equal(h.stores.ledger.findByTurn('session-role', 0)?.state, 'final', '账本在改投后仍能正常结算');
  });

  it('白名单被清空后拒绝投递并留审计（与入站同一口径）', async () => {
    const h = await harness({ notify: 'telegram:42', owners: {} });
    const events = [scheduleMessage, scheduleless('没人认领的输出')];
    const s = h.session('session-im', events);
    await h.outbound.onSessionEvent(s, scheduleMessage);
    await h.outbound.onSessionEvent(s, events[1]);
    await h.outbound.onSessionEvent(s, { type: 'turn/end', data: { turn: 0, reason: { kind: 'completed' } } });
    await settle();
    assert.equal(h.adapter.outbox.filter((entry) => entry.text.includes('没人认领的输出')).length, 0);
    assert.match(auditTextOf(h.dir), /schedule-owner-denied/u);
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

  // 真机顺序：dsh-schedule 先发 turn/start，带 source.kind 的用户消息晚一步到。
  // 早先把这两条事件按 no-route 记账的后果是：真的推成功也照样显示"丢了 2 条"，
  // 而没配通知路由时又会被去重键吞掉唯一能标明待核对的那条原因。
  it('turn/start 早于调度消息到达：投递成功时不留 outbound-dropped', async () => {
    const h = await harness({ notify: 'telegram:99' });
    const start = { type: 'turn/start', data: { turn: 3 } };
    const answer = { type: 'assistant/message', seq: 2, data: { turn: 3, step: 0, message: { content: [{ type: 'text', text: '真实的调度输出' }] } } };
    const s = h.session('session-late', [start, scheduleMessage, answer]);
    await h.outbound.onSessionEvent(s, start);
    await h.outbound.onSessionEvent(s, scheduleMessage);
    await h.outbound.onSessionEvent(s, answer);
    await h.outbound.onSessionEvent(s, { type: 'turn/end', data: { turn: 3, reason: { kind: 'completed' } } });
    await eventually(() => h.adapter.outbox.some((entry) => entry.text.includes('真实的调度输出')), { label: 'notify push' });
    assert.equal(h.state.droppedCount, 0, '推送成功就不该记为未投递');
    assert.doesNotMatch(auditTextOf(h.dir), /outbound-dropped/u);
  });

  it('turn/start 早于调度消息且没有通知路由：只记一条 schedule-route-needs-review', async () => {
    const h = await harness();
    const start = { type: 'turn/start', data: { turn: 4 } };
    const answer = { type: 'assistant/message', seq: 2, data: { turn: 4, step: 0, message: { content: [{ type: 'text', text: '没人接的调度输出' }] } } };
    const s = h.session('session-late-drop', [start, scheduleMessage, answer]);
    await h.outbound.onSessionEvent(s, start);
    await h.outbound.onSessionEvent(s, scheduleMessage);
    await h.outbound.onSessionEvent(s, answer);
    await h.outbound.onSessionEvent(s, { type: 'turn/end', data: { turn: 4, reason: { kind: 'completed' } } });
    await settle();
    assert.equal(h.adapter.outbox.length, 0);
    assert.equal(h.state.droppedCount, 1, '同一回合只记一次，不按事件数膨胀');
    const drops = auditRecordsOf(h.dir).filter((record) => record.kind === 'outbound-dropped');
    assert.equal(drops.length, 1);
    assert.equal(drops[0].reason, 'schedule-route-needs-review', '调度归属待核对');
    assert.equal(drops[0].turn, 4);
  });
});
