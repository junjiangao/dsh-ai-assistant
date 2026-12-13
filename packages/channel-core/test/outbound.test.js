import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { AuditLog } from '../src/audit.js';
import { resolveCoreConfig } from '../src/config.js';
import { Heartbeat } from '../src/heartbeat.js';
import { createOutbound } from '../src/outbound.js';
import { ChatPacer } from '../src/rate-limit.js';
import { createReactions } from '../src/reactions.js';
import { RuntimeState } from '../src/runtime.js';
import { ChannelStores } from '../src/stores.js';
import { parseRouteKey } from '../src/util.js';
import { createFakeAdapter } from './support/fake-dsh.js';
import { eventually, settle } from './support/wait.js';

/**
 * 直接装配出站编排（不启动整个插件），时间与 sleep 完全可控。
 */
async function harness({ channel = 'telegram', editIntervalMs = 20, maxMessageChars, typingIntervalMs, entryPolicy, logger, sessionAllowed, authorize, isAuthorized } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'assistant-outbound-'));
  const channelDir = join(dir, 'channels', channel);
  const clock = { now: () => now };
  let now = 1000;
  const stores = new ChannelStores({ dir: channelDir, channel, clock });
  await stores.routes.bind(`${channel}:default:42:`, { sessionId: 'session-1', userId: '7' });
  const config = {
    ...resolveCoreConfig({ home: dir }),
    editIntervalMs,
    ...(maxMessageChars === undefined ? {} : { maxMessageChars }),
    ...(typingIntervalMs === undefined ? {} : { typingIntervalMs })
  };
  const adapter = createFakeAdapter({ id: channel });
  const state = new RuntimeState({ clock });
  const heartbeat = new Heartbeat({ path: join(dir, 'run', 'heartbeat.json'), clock });
  const audit = new AuditLog({ dir: join(dir, 'audit') });
  const pacer = new ChatPacer({ perMinute: 6000, burst: 100, clock, sleep: async () => {} });
  /** @type {Array<[string, string, string|null]>} */
  const reacted = [];
  adapter.adapter.react = async (/** @type {any} */ chat, /** @type {string} */ messageId, /** @type {string|null} */ emoji) => {
    reacted.push([chat.chatId, messageId, emoji]);
  };
  const reactions = createReactions({ adapterFor: (id) => (id === channel ? adapter.adapter : undefined), warn: () => {} });

  const resolveRoute = (sessionId) => {
    const found = stores.routes.bySession(sessionId);
    if (found === undefined) return undefined;
    return { routeKey: found.key, route: parseRouteKey(found.key), entry: found.entry, stores };
  };
  const allRoutes = () => stores.routes.keys().map((key) => ({ routeKey: key, route: parseRouteKey(key), entry: /** @type {any} */ (stores.routes.get(key)), stores }));

  const outbound = createOutbound({
    config,
    clock,
    logger: logger ?? { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    audit,
    state,
    heartbeat,
    pacer,
    resolveRoute,
    adapterFor: (id) => (id === channel ? adapter.adapter : undefined),
    allRoutes, entryPolicy, reactions, storeFor: () => stores,
    ...(sessionAllowed === undefined ? {} : { sessionAllowed }),
    ...(authorize === undefined ? {} : { authorize }),
    ...(isAuthorized === undefined ? {} : { isAuthorized })
  });

  /** @param {string} sessionId @param {any} event */
  function sessionEvent(sessionId, event) {
    const session = { id: sessionId, events: [], seq: 0, snapshotEvents: () => session.events };
    session.events.push(event);
    return outbound.onSessionEvent(session, event);
  }

  return {
    dir,
    stores,
    adapter,
    outbound,
    reactions,
    reacted,
    state,
    config,
    logger,
    advance(ms) {
      now += ms;
    },
    /** @param {string} text */
    delta(text, { turn = 1, step = 0 } = {}) {
      outbound.onAssistantStream({ agent: { id: 'session-1', session: { id: 'session-1' } }, frame: { type: 'chunk', turn, step, chunk: { type: 'text-delta', text } } });
    },
    start(turn = 1, { step = 0 } = {}) {
      outbound.onAssistantStream({ agent: { id: 'session-1', session: { id: 'session-1' } }, frame: { type: 'start', turn, step } });
    },
    sessionEvent
  };
}

/** 构造一条带平台消息 id 的入站事件（回执表情需要 telegram.messageId）。 */
function inboundEventFor(messageId, requestId) {
  return /** @type {any} */ ({
    channel: 'telegram', account: 'default', rawId: requestId, userId: '7', chatId: '42',
    kind: 'message', text: '你好', telegram: { messageId }, nextCursor: 1, receivedAt: 1000
  });
}

/** 模拟入站→出站的一次认领：登记句柄 + 记住输入 + onInputClaim。 */
function claim(h, sessionId, requestId, messageId, turn) {
  const event = inboundEventFor(messageId, requestId);
  h.reactions.track(sessionId, requestId, /** @type {any} */ (h.reactions.open(event)), event);
  h.outbound.rememberInput(sessionId, requestId, event);
  h.outbound.onInputClaim({ agent: { id: sessionId }, message: { source: { rpcId: requestId, kind: 'user' } }, turn });
}

describe('出站编排', () => {
  it('原生流式预览复用草稿 ID，终稿只写入一条持久消息', async () => {
    const h = await harness();
    const frames = [];
    h.adapter.adapter.preview = async (_chat, id, text) => { frames.push({ id, text }); return true; };
    h.state.markInFlight('telegram:default:42:', 'session-1');
    await h.sessionEvent('session-1', { type: 'turn/start', data: { turn: 1 } });
    h.start();
    h.delta('你好');
    await eventually(() => frames.length === 1);
    h.advance(1000);
    h.delta('，世界');
    await eventually(() => frames.length === 2);
    assert.equal(frames[0].id, frames[1].id);
    assert.equal(frames[1].text, '你好，世界');
    assert.equal(h.adapter.outbox.length, 0);
    await h.sessionEvent('session-1', { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
    assert.deepEqual(h.adapter.outbox.map(({ kind, text }) => [kind, text]), [['send', '你好，世界']]);
    assert.equal(h.stores.ledger.findByTurn('session-1', 1).state, 'final');
  });

  it('首个文本块新建消息，后续文本块编辑同一条', async () => {
    const h = await harness();
    h.state.markInFlight('telegram:default:42:', 'session-1');
    await h.sessionEvent('session-1', { type: 'turn/start', data: { turn: 1 } });
    h.start();
    h.delta('你好');
    await eventually(() => h.adapter.outbox.length === 1);
    assert.deepEqual(h.adapter.outbox[0].kind, 'send');
    assert.equal(h.adapter.outbox[0].text, '你好');

    h.advance(1000);
    h.delta('，世界');
    await eventually(() => h.adapter.outbox.length === 2);
    assert.equal(h.adapter.outbox[1].kind, 'edit');
    assert.equal(h.adapter.outbox[1].messageId, h.adapter.outbox[0].messageId);
    assert.equal(h.adapter.outbox[1].text, '你好，世界');
  });

  it('间隔内的文本块被合流，不会每个 token 都打一次 API', async () => {
    const h = await harness({ editIntervalMs: 300 });
    h.state.markInFlight('telegram:default:42:', 'session-1');
    await h.sessionEvent('session-1', { type: 'turn/start', data: { turn: 1 } });
    h.start();
    h.delta('a');
    await eventually(() => h.adapter.outbox.length === 1);
    h.delta('b');
    h.delta('c');
    await settle();
    assert.equal(h.adapter.outbox.length, 1, '间隔内不应发新请求');
    await eventually(() => h.adapter.outbox.length === 2, { timeoutMs: 1000 });
    assert.equal(h.adapter.outbox[1].text, 'abc');
  });

  it('turn/end 用持久日志的终稿覆盖草稿，多步文本都保留', async () => {
    const h = await harness();
    h.state.markInFlight('telegram:default:42:', 'session-1');
    const session = { id: 'session-1', events: /** @type {any[]} */ ([]), seq: 0, snapshotEvents: () => session.events };
    session.events.push(
      { type: 'assistant/message', seq: 0, data: { turn: 1, step: 0, message: { content: [{ type: 'text', text: '先看看文件' }] } } },
      { type: 'assistant/message', seq: 1, data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: '结论：没问题' }] } } }
    );
    await h.outbound.onSessionEvent(session, { type: 'turn/start', data: { turn: 1 } });
    h.outbound.onAssistantStream({ agent: { id: 'session-1' }, frame: { type: 'chunk', turn: 1, step: 0, chunk: { type: 'text-delta', text: '先看看文件' } } });
    await eventually(() => h.adapter.outbox.length === 1);
    await h.outbound.onSessionEvent(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
    const last = h.adapter.outbox.at(-1);
    assert.equal(last?.kind, 'edit');
    assert.equal(last?.text, '先看看文件\n\n结论：没问题');
    assert.equal(h.state.inFlightCount, 0, 'turn/end 必须清除在途标记');
  });

  it('无人值守回合（没有在途标记）另发一条新消息', async () => {
    const h = await harness();
    await h.sessionEvent('session-1', { type: 'turn/start', data: { turn: 3 } });
    h.start(3);
    h.delta('定时任务的报告', { turn: 3 });
    await eventually(() => h.adapter.outbox.length === 1);
    assert.equal(h.adapter.outbox[0].kind, 'send');
    const ledger = h.stores.ledger.all();
    assert.equal(ledger.at(-1)?.kind, 'unattended');
  });

  it('失败回合在终稿后附上错误码，中断回合附中断说明', async () => {
    const h = await harness();
    h.state.markInFlight('telegram:default:42:', 'session-1');
    await h.sessionEvent('session-1', { type: 'turn/start', data: { turn: 1 } });
    const session = { id: 'session-1', events: /** @type {any[]} */ ([]), seq: 0, snapshotEvents: () => session.events };
    await h.outbound.onSessionEvent(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { code: 'RATE_LIMIT', message: 'too many' } } } });
    assert.match(h.adapter.lastText(), /⚠️ 回合失败：RATE_LIMIT too many/u);

    h.state.markInFlight('telegram:default:42:', 'session-1');
    await h.sessionEvent('session-1', { type: 'turn/start', data: { turn: 2 } });
    await h.outbound.onSessionEvent(session, { type: 'turn/end', data: { turn: 2, reason: { kind: 'interrupted' } } });
    assert.match(h.adapter.lastText(), /⚠️ 本回合被中断/u);
  });

  it('重复 turn/end 不会产生第二份终稿', async () => {
    const h = await harness();
    h.state.markInFlight('telegram:default:42:', 'session-1');
    await h.sessionEvent('session-1', { type: 'turn/start', data: { turn: 1 } });
    const session = { id: 'session-1', events: /** @type {any[]} */ ([]), seq: 0, snapshotEvents: () => session.events };
    await h.outbound.onSessionEvent(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
    const count = h.adapter.outbox.length;
    await h.outbound.onSessionEvent(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
    assert.equal(h.adapter.outbox.length, count);
    assert.equal(h.stores.ledger.all().filter((entry) => entry.state === 'final').length, 1);
  });

  it('没有路由绑定的会话不投递，但留下一条 outbound-dropped', async () => {
    const h = await harness();
    const session = { id: 'session-other', events: /** @type {any[]} */ ([]), snapshotEvents: () => session.events };
    h.outbound.onAssistantStream({ agent: { id: 'session-other' }, frame: { type: 'chunk', turn: 1, step: 0, chunk: { type: 'text-delta', text: '外部会话' } } });
    await h.outbound.onSessionEvent(session, { type: 'turn/start', data: { turn: 1 } });
    await h.outbound.onSessionEvent(session, { type: 'assistant/message', data: { turn: 1, step: 0, message: { content: [{ type: 'text', text: '外部会话' }] } } });
    await h.outbound.onSessionEvent(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
    await settle();
    assert.equal(h.adapter.outbox.length, 0, '没有聊天就只能不投');
    assert.equal(h.state.droppedCount, 1, '同一 (session, turn) 只记一次，不按事件数膨胀');

    const auditDir = join(h.dir, 'audit');
    const drops = readdirSync(auditDir)
      .flatMap((name) => readFileSync(join(auditDir, name), 'utf8').trim().split('\n'))
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line))
      .filter((record) => record.kind === 'outbound-dropped');
    assert.equal(drops.length, 1);
    assert.equal(drops[0].sessionId, 'session-other');
    assert.equal(drops[0].turn, 1);
    assert.equal(drops[0].reason, 'no-route');
  });

  it('慢速出站 + 连续文本块：整轮只创建一条消息，终稿不丢字', async () => {
    const h = await harness({ editIntervalMs: 1 });
    const originalSend = h.adapter.adapter.send;
    // 模拟真实网络往返：send 要几十毫秒才返回。若没有"同一时刻只允许一个投递"的保护，
    // 后续的 flush 会再次看到 messageId=null，各发一条新消息。
    h.adapter.adapter.send = async (/** @type {any} */ chat, /** @type {any} */ text, /** @type {any} */ options) => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return await originalSend(chat, text, options);
    };
    h.state.markInFlight('telegram:default:42:', 'session-1');
    await h.sessionEvent('session-1', { type: 'turn/start', data: { turn: 1 } });
    h.start();
    const total = 200;
    for (let index = 0; index < total; index += 1) h.delta('x');
    await new Promise((resolve) => setTimeout(resolve, 350));
    const session = { id: 'session-1', events: /** @type {any[]} */ ([]), seq: 0, snapshotEvents: () => session.events };
    await h.outbound.onSessionEvent(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
    const sends = h.adapter.outbox.filter((entry) => entry.kind === 'send');
    assert.equal(sends.length, 1, '整轮只能创建一条消息');
    assert.equal(/** @type {string} */ (h.adapter.outbox.at(-1)?.text).length, total, '终稿必须是完整的累积文本');
  });

  it('present 的交付物在终稿之后作为文件发出', async () => {
    const h = await harness();
    /** @type {any[]} */
    const documents = [];
    h.adapter.adapter.sendDocument = async (/** @type {any} */ chat, /** @type {any} */ input) => {
      documents.push({ chat, ...input });
      return { messageId: 'doc-1' };
    };
    h.state.markInFlight('telegram:default:42:', 'session-1');
    await h.sessionEvent('session-1', { type: 'turn/start', data: { turn: 1 } });
    await h.sessionEvent('session-1', { type: 'deliverables/presented', data: { turn: 1, callId: 'c1', files: [{ path: '/tmp/report.pdf', description: '本周报告' }, { path: '/tmp/data.csv' }] } });
    const session = { id: 'session-1', events: /** @type {any[]} */ ([]), seq: 0, snapshotEvents: () => session.events };
    await h.outbound.onSessionEvent(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
    assert.deepEqual(documents.map((entry) => entry.path), ['/tmp/report.pdf', '/tmp/data.csv']);
    assert.equal(documents[0].caption, '本周报告');
    assert.equal(documents[0].chat.chatId, '42');
  });


  it('同类视频与同类图片各自成相册，图片+视频混排仍逐件发送', async () => {
    /** @param {Array<{ path: string, description?: string }>} files */
    const run = async (files) => {
      const h = await harness();
      /** @type {any[][]} */
      const albums = [];
      /** @type {any[]} */
      const documents = [];
      h.adapter.adapter.sendAlbum = async (_chat, media) => { albums.push(media); return { messageId: 'album-1' }; };
      h.adapter.adapter.sendDocument = async (_chat, input) => { documents.push(input); return { messageId: 'doc-' + String(documents.length) }; };
      h.state.markInFlight('telegram:default:42:', 'session-1');
      await h.sessionEvent('session-1', { type: 'turn/start', data: { turn: 1 } });
      await h.sessionEvent('session-1', { type: 'deliverables/presented', data: { turn: 1, callId: 'c1', files } });
      const session = { id: 'session-1', events: /** @type {any[]} */ ([]), seq: 0, snapshotEvents: () => session.events };
      await h.outbound.onSessionEvent(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
      return { albums, documents };
    };

    const videos = await run([{ path: '/tmp/a.mp4' }, { path: '/tmp/b.mov' }]);
    assert.equal(videos.albums.length, 1, '同类视频要成相册');
    assert.deepEqual(videos.albums[0].map((file) => file.path), ['/tmp/a.mp4', '/tmp/b.mov']);
    assert.equal(videos.documents.length, 0);

    const photos = await run([{ path: '/tmp/a.png' }, { path: '/tmp/b.webp' }]);
    assert.equal(photos.albums.length, 1, '同类图片仍成相册');
    assert.equal(photos.documents.length, 0);

    const mixed = await run([{ path: '/tmp/a.png' }, { path: '/tmp/b.mp4' }]);
    assert.equal(mixed.albums.length, 0, '图片+视频混排不得装进一个相册');
    assert.deepEqual(mixed.documents.map((file) => file.path), ['/tmp/a.png', '/tmp/b.mp4']);
  });

  it('通道不支持附件时，仅提示文件名，不发送宿主路径或描述', async () => {
    for (const channel of ['telegram', 'discord']) {
      const h = await harness({ channel });
      h.state.markInFlight(`${channel}:default:42:`, 'session-1');
      await h.sessionEvent('session-1', { type: 'turn/start', data: { turn: 1 } });
      const path = channel === 'telegram' ? '/private/workspace/report.pdf' : String.raw`C:\private\workspace\report.pdf`;
      await h.sessionEvent('session-1', { type: 'deliverables/presented', data: { turn: 1, callId: 'c1', files: [{ path, description: path }] } });
      await h.sessionEvent('session-1', { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
      assert.equal(h.adapter.outbox.at(-1)?.kind, 'send', channel);
      assert.equal(h.adapter.lastText(), '📎 交付物：\n- report.pdf', channel);
      assert.ok(h.adapter.outbox.every(row => !row.text.includes(path)), channel);
    }
  });

  it('恢复：把仍开着的投递补上中断提示并封口', async () => {
    const h = await harness();
    const entry = await h.stores.ledger.open({ routeKey: 'telegram:default:42:', sessionId: 'session-1', turn: 1, kind: 'user' });
    await h.stores.ledger.draft(entry.id, { messageId: 'm-existing', text: '一半' });
    const handled = await h.outbound.recoverInterrupted();
    assert.equal(handled, 1);
    assert.equal(h.adapter.outbox.at(-1)?.messageId, 'm-existing');
    assert.match(h.adapter.lastText(), /进程重启时中断/u);
    assert.equal(h.stores.ledger.all()[0].state, 'aborted');
  });


  it('终稿后撤掉入站消息的 👀，撤表情失败也不影响终稿', async () => {
    const h = await harness();
    h.adapter.adapter.react = async (chat, messageId, emoji) => {
      h.reacted.push([chat.chatId, messageId, emoji]);
      if (emoji === null) throw new Error('reaction unavailable');
    };
    h.state.markInFlight('telegram:default:42:', 'session-1');
    claim(h, 'session-1', 'req-1', '99', 1);
    await h.sessionEvent('session-1', { type: 'turn/start', data: { turn: 1 } });
    h.start();
    h.delta('答');
    await h.sessionEvent('session-1', { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
    await eventually(() => h.reacted.length === 2, '撤 👀');
    assert.deepEqual(h.reacted, [['42', '99', '👀'], ['42', '99', null]]);
    assert.equal(h.stores.ledger.findByTurn('session-1', 1).state, 'final', '撤表情失败不能影响终稿');
  });

  it('延迟登记 + 排队取消：平台看到的是 👀 → null，绝不倒序', async () => {
    const h = await harness();
    const event = inboundEventFor('100', 'req-2');
    h.reactions.track('session-1', 'req-2', /** @type {any} */ (h.reactions.open(event)), event);
    h.outbound.rememberInput('session-1', 'req-2', event);
    await eventually(() => h.reacted.length === 1, '贴 👀');
    // 👀 已经发出去了，取消必须排在它后面。
    h.outbound.onInputDiscard({ agent: { id: 'session-1' }, message: { source: { rpcId: 'req-2', kind: 'user' } } });
    await eventually(() => h.reacted.length === 2, '撤 👀');
    assert.deepEqual(h.reacted.map(([, , emoji]) => emoji), ['👀', null]);
  });

  it('路由已解绑或会话不再授权时，认领也要把 👀 收掉', async () => {
    const h = await harness();
    const event = inboundEventFor('101', 'req-3');
    h.reactions.track('session-2', 'req-3', /** @type {any} */ (h.reactions.open(event)), event);
    await eventually(() => h.reacted.length === 1, '贴 👀');
    // session-2 从没绑定过路由：认领会在这里短路，但表情必须清掉。
    h.outbound.onInputClaim({ agent: { id: 'session-2' }, message: { source: { rpcId: 'req-3', kind: 'user' } }, turn: 1 });
    await eventually(() => h.reacted.length === 2, '撤 👀');
    assert.deepEqual(h.reacted, [['42', '101', '👀'], ['42', '101', null]]);
    assert.equal(h.reactions.take('session-2', 'req-3'), undefined, '句柄不能留在注册表里');
  });

  it('revokeUnauthorized 同时清掉已认领与未领取的回执', async () => {
    let allowed = true;
    const h = await harness({ authorize: () => allowed, isAuthorized: (event) => allowed && event.userId === '7' });
    h.state.markInFlight('telegram:default:42:', 'session-1');
    // 已认领：挂在在途投递上。
    claim(h, 'session-1', 'req-a', '201', 1);
    // 未领取：还排在队列里，没有投递会替它清。
    const queued = inboundEventFor('202', 'req-b');
    h.reactions.track('session-1', 'req-b', /** @type {any} */ (h.reactions.open(queued)), queued);
    h.outbound.rememberInput('session-1', 'req-b', queued);
    await eventually(() => h.reacted.length === 2, '两条都贴了 👀');
    allowed = false;
    await h.outbound.revokeUnauthorized();
    await eventually(() => h.reacted.length === 4, '两条都撤了');
    assert.deepEqual(h.reacted.filter(([, , emoji]) => emoji === null).map(([, id]) => id).sort(), ['201', '202']);
    assert.equal(h.outbound.activeDeliveries, 0, '撤权后投递也要清掉');
    assert.equal(h.reactions.size(), 0, '未领取的句柄不能留在注册表里');
  });

  it('同一回合多条输入的 👀 全部撤掉，不互相覆盖', async () => {
    const h = await harness();
    h.state.markInFlight('telegram:default:42:', 'session-1');
    for (const [index, messageId] of ['301', '302', '303'].entries()) claim(h, 'session-1', `req-m${index}`, messageId, 1);
    await eventually(() => h.reacted.length === 3, '三条都贴了 👀');
    await h.sessionEvent('session-1', { type: 'turn/start', data: { turn: 1 } });
    h.start();
    h.delta('答');
    await h.sessionEvent('session-1', { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
    await eventually(() => h.reacted.length === 6, '三条都撤了');
    for (const messageId of ['301', '302', '303']) {
      assert.deepEqual(h.reacted.filter(([, id]) => id === messageId).map(([, , emoji]) => emoji), ['👀', null], messageId);
    }
  });

  it('用户回合发“正在输入”，回合结束就停；无人值守不发', async () => {
    const h = await harness({ typingIntervalMs: 20 });
    h.state.markInFlight('telegram:default:42:', 'session-1');
    await h.sessionEvent('session-1', { type: 'turn/start', data: { turn: 1 } });
    await eventually(() => h.adapter.typings.length >= 1, { label: 'typing started' });
    await h.sessionEvent('session-1', { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
    const afterEnd = h.adapter.typings.length;
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(h.adapter.typings.length, afterEnd, '回合结束后不应继续 typing');

    await h.sessionEvent('session-1', { type: 'turn/start', data: { turn: 2 } });
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(h.adapter.typings.length, afterEnd, '无人值守回合不应 typing');
  });

  it('工具状态仅在临时预览单独显示，不产生普通聊天消息', async () => {
    const h = await harness();
    const frames = [];
    h.adapter.adapter.preview = async (_chat, _id, text) => { frames.push(text); return true; };
    h.state.markInFlight('telegram:default:42:', 'session-1');
    await h.sessionEvent('session-1', { type: 'turn/start', data: { turn: 1 } });
    await h.sessionEvent('session-1', {
      type: 'assistant/message',
      data: { turn: 1, step: 0, message: { content: [{ type: 'text', text: '先跑一下' }, { type: 'tool-call', id: 'call-1', name: 'bash' }] } }
    });
    await eventually(() => frames.includes('⏳ 正在执行 bash…'), { label: 'temporary tool status' });
    assert.deepEqual(h.adapter.outbox, []);

    await h.sessionEvent('session-1', { type: 'tool/result', data: { turn: 1, step: 0, message: { source: { kind: 'tool', callId: 'call-1' } } } });
    h.advance(1000);
    h.start(1, { step: 1 });
    h.delta('结果出来了', { step: 1 });
    await eventually(() => frames.at(-1) === '结果出来了', { label: 'only public text in preview' });
  });

  it('关闭思考与进度提示只隐藏工具状态行，「正在输入」照常续期', async () => {
    const h = await harness({ typingIntervalMs: 20 });
    // 部署/入口把「显示思考与进度提示」关掉。
    h.adapter.adapter.showProgress = () => false;
    const frames = [];
    h.adapter.adapter.preview = async (_chat, _id, text) => { frames.push(text); return true; };
    h.state.markInFlight('telegram:default:42:', 'session-1');
    await h.sessionEvent('session-1', { type: 'turn/start', data: { turn: 1 } });
    // typing 与 showProgress 解耦：关掉提示也要让用户看到「正在输入」。
    await eventually(() => h.adapter.typings.length >= 1, { label: 'typing without progress' });
    await h.sessionEvent('session-1', {
      type: 'assistant/message',
      data: { turn: 1, step: 0, message: { content: [{ type: 'tool-call', id: 'check', name: 'example' }] } }
    });
    await settle();
    assert.deepEqual(frames, [], '工具调用期间不出草稿：状态行归 showProgress 管');
    h.start(1, { step: 1 });
    h.delta('正文', { step: 1 });
    await eventually(() => frames.length === 1);
    assert.deepEqual(frames, ['正文']);
    await h.sessionEvent('session-1', { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
    assert.deepEqual(h.adapter.outbox.map(({ kind, text }) => [kind, text]), [['send', '正文']], '终稿不带工具摘要');
    const afterEnd = h.adapter.typings.length;
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(h.adapter.typings.length, afterEnd, '回合结束后不再 typing');
  });

  it('流式草稿超长时只显示首段并提示分条补发', async () => {
    const h = await harness({ maxMessageChars: 260, editIntervalMs: 1 });
    h.state.markInFlight('telegram:default:42:', 'session-1');
    await h.sessionEvent('session-1', { type: 'turn/start', data: { turn: 1 } });
    h.start();
    h.delta('长'.repeat(400));
    await eventually(() => h.adapter.outbox.length === 1);
    const text = /** @type {string} */ (h.adapter.outbox[0]?.text);
    assert.ok(text.length <= 260, `草稿长度 ${text.length} 超上限`);
    assert.match(text, /分条补发/u);
  });

  it('超长终稿分条发送，账本记录全部 messageIds', async () => {
    const h = await harness({ maxMessageChars: 260 });
    h.state.markInFlight('telegram:default:42:', 'session-1');
    await h.sessionEvent('session-1', { type: 'turn/start', data: { turn: 1 } });
    const session = { id: 'session-1', events: /** @type {any[]} */ ([]), seq: 0, snapshotEvents: () => session.events };
    const text = Array.from({ length: 6 }, (_, index) => `第 ${index + 1} 段：${'x'.repeat(100)}`).join('\n\n');
    session.events.push({ type: 'assistant/message', seq: 0, data: { turn: 1, step: 0, message: { content: [{ type: 'text', text }] } } });
    await h.outbound.onSessionEvent(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });

    const sends = h.adapter.outbox.filter((entry) => entry.kind === 'send');
    assert.ok(sends.length >= 3, `应分多条，实际 ${sends.length}`);
    assert.match(/** @type {string} */ (sends[1]?.text), /^（2\/\d+）\n/u);
    const ledger = h.stores.ledger.findByTurn('session-1', 1);
    assert.equal(ledger?.messageIds?.length, sends.length);
    assert.equal(ledger?.messageIds?.[0], sends[0]?.messageId);
  });

  it('同一会话连发两条消息：两个回合各自成账，不留 open 条目', async () => {
    const h = await harness();
    const session = { id: 'session-1', events: /** @type {any[]} */ ([]), seq: 0, snapshotEvents: () => session.events };
    session.events.push(
      { type: 'assistant/message', seq: 0, data: { turn: 1, step: 0, message: { content: [{ type: 'text', text: '第一条的回复' }] } } },
      { type: 'assistant/message', seq: 1, data: { turn: 2, step: 0, message: { content: [{ type: 'text', text: '第二条的回复' }] } } }
    );
    // 第一条提交并开始
    h.state.markInFlight('telegram:default:42:', 'session-1');
    await h.sessionEvent('session-1', { type: 'turn/start', data: { turn: 1 } });
    h.outbound.onAssistantStream({ agent: { id: 'session-1' }, frame: { type: 'chunk', turn: 1, step: 0, chunk: { type: 'text-delta', text: '第一条' } } });
    await eventually(() => h.adapter.outbox.length === 1);
    // 第一条还没结束，第二条已被受理（真机上排队回合的 turn/start 先到）
    h.state.markInFlight('telegram:default:42:', 'session-1');
    await h.sessionEvent('session-1', { type: 'turn/start', data: { turn: 2 } });
    h.outbound.onAssistantStream({ agent: { id: 'session-1' }, frame: { type: 'chunk', turn: 2, step: 0, chunk: { type: 'text-delta', text: '第二条' } } });
    await settle();

    await h.outbound.onSessionEvent(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
    await h.outbound.onSessionEvent(session, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } });

    const entries = h.stores.ledger.all().filter((entry) => entry.sessionId === 'session-1');
    assert.equal(entries.filter((entry) => entry.state === 'open').length, 0, '不能留下 open 条目：重启时会被误判成中断');
    assert.deepEqual(entries.map((entry) => entry.turn).sort((a, b) => Number(a) - Number(b)), [1, 2]);
    const byTurn = new Map(entries.map((entry) => [entry.turn, entry]));
    assert.equal(byTurn.get(1)?.state, 'final');
    assert.equal(byTurn.get(2)?.state, 'final');
    assert.match(byTurn.get(1)?.text ?? '', /第一条的回复/u);
    assert.match(byTurn.get(2)?.text ?? '', /第二条的回复/u);
    assert.equal(h.state.inFlightCount, 0, '两个回合都结束后在途标记必须归零');

    // 审计的事件名不能被 payload 里的字段覆盖：终稿一律叫 outbound-final，回合类型在 turnKind 上。
    const auditDir = join(h.dir, 'audit');
    const records = readdirSync(auditDir)
      .flatMap((name) => readFileSync(join(auditDir, name), 'utf8').trim().split('\n'))
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line));
    const finals = records.filter((record) => record.kind === 'outbound-final');
    assert.equal(finals.length, 2, '两条终稿都该记成 outbound-final');
    assert.deepEqual(finals.map((record) => record.turnKind), ['user', 'user']);
  });

  it('直发消息（命令回复）超长时分条，按钮挂最后一条', async () => {
    const h = await harness({ maxMessageChars: 260 });
    const result = await h.outbound.sendDirect(
      { channel: 'telegram', chatId: '42' },
      'y'.repeat(600),
      { buttons: [[{ label: '好', data: 'v1|abcd1234|0|0|o' }]] }
    );
    const sends = h.adapter.outbox.filter((entry) => entry.kind === 'send');
    assert.ok(sends.length >= 3);
    assert.equal(sends.at(-1)?.buttons?.[0]?.[0]?.label, '好');
    assert.equal(result.messageId, sends.at(-1)?.messageId);
  });

  it('草稿还在飞时并发两个超长终稿 turn/end：只发一份（reviewer #4）', async () => {
    const h = await harness({ maxMessageChars: 260, editIntervalMs: 1 });
    h.state.markInFlight('telegram:default:42:', 'session-1');

    const longText = '长'.repeat(600);
    const session = { id: 'session-1', events: /** @type {any[]} */ ([]), seq: 0, snapshotEvents: () => session.events };
    session.events.push({
      type: 'assistant/message',
      seq: 0,
      data: { turn: 1, step: 0, message: { content: [{ type: 'text', text: longText }] } }
    });
    await h.outbound.onSessionEvent(session, { type: 'turn/start', data: { turn: 1 } });

    // 让第一次草稿发送挂起：这正是竞态的窗口。
    /** @type {(() => void) | undefined} */
    let release;
    let sends = 0;
    const realSend = h.adapter.adapter.send;
    h.adapter.adapter.send = async (/** @type {any} */ chat, /** @type {string} */ text, /** @type {any} */ options) => {
      sends += 1;
      if (sends === 1) await new Promise((resolve) => { release = () => resolve(undefined); });
      return await realSend(chat, text, options);
    };

    h.outbound.onAssistantStream({
      agent: { id: 'session-1', session: { id: 'session-1' } },
      frame: { type: 'chunk', turn: 1, step: 0, chunk: { type: 'text-delta', text: '草稿段落' } }
    });
    await eventually(() => release !== undefined, { label: 'draft send in flight' });

    // 同一 (session, turn) 并发两个 turn/end：第二个必须立刻短路，不等草稿。
    const first = h.outbound.onSessionEvent(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
    const second = h.outbound.onSessionEvent(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
    assert.equal(h.outbound.activeFinalizations, 1, '先到的 turn/end 已独占处理权，第二个不再进入');
    // 释放挂起的草稿发送：修好之前两个事件都会继续往下走，终稿续段会被各发一遍。
    /** @type {any} */ (release)();
    await Promise.all([first, second]);
    await settle();

    const continuation = h.adapter.outbox.filter((entry) => entry.kind === 'send' && entry.text.startsWith('（2/'));
    assert.equal(continuation.length, 1, '续段只能发一次：并发 turn/end 不能各发一遍');
    const drafts = h.adapter.outbox.filter((entry) => entry.text.includes('草稿段落'));
    assert.equal(drafts.length, 1, '草稿只发一次，且不再调度第二轮');

    const finals = h.stores.ledger.all().filter((entry) => entry.sessionId === 'session-1' && entry.turn === 1);
    assert.equal(finals.length, 1, '账本里该回合只有一条记录');
    assert.equal(finals[0].state, 'final');
    assert.equal(finals[0].text, longText, '终稿必须是持久日志里的全文');
    assert.equal(finals[0].messageIds?.length, 3, '三条消息：草稿那条 + 两条续段');
    assert.equal(h.outbound.activeFinalizations, 0, '终稿结束后必须释放独占权');

    // 竞态窗口过去之后再来的 turn/end 也应被账本/占位挡住。
    await h.outbound.onSessionEvent(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
    assert.equal(h.adapter.outbox.filter((entry) => entry.text.startsWith('（2/')).length, 1);
    assert.equal(h.state.inFlightCount, 0);
  });

  it('终稿回执未知时保留分段待核对，重复回合事件不会重发', async () => {
    const h = await harness({ maxMessageChars: 260 });
    h.state.markInFlight('telegram:default:42:', 'session-1');
    const session = { id: 'session-1', events: /** @type {any[]} */ ([]), seq: 0, snapshotEvents: () => session.events };
    session.events.push({ type: 'assistant/message', seq: 0, data: { turn: 1, step: 0, message: { content: [{ type: 'text', text: 'x'.repeat(300) }] } } });
    await h.outbound.onSessionEvent(session, { type: 'turn/start', data: { turn: 1 } });

    h.adapter.failNextSend(new Error('platform down'));
    await h.outbound.onSessionEvent(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
    const pending = h.stores.ledger.all().find((entry) => entry.turn === 1);
    assert.equal(pending?.state, 'open');
    assert.equal(pending?.segments?.[0]?.status, 'unknown');
    assert.equal(h.outbound.activeFinalizations, 0, '失败路径也必须释放独占权');

    // 失败回合不会被自动重投（aborted 是"这一轮已经结束"的结论），也不会卡住下一轮。
    const before = h.adapter.outbox.length;
    await h.outbound.onSessionEvent(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
    assert.equal(h.adapter.outbox.length, before, '同一回合重复 turn/end 不能重投');
    assert.equal(h.outbound.activeFinalizations, 0);
    assert.equal(h.outbound.activeDeliveries, 0, '投递槽位已清理');
  });

  it('“正在输入”刷新失败只在本回合记一次 warn，投递不受影响', async () => {
    /** @type {string[]} */
    const warns = [];
    const h = await harness({
      typingIntervalMs: 10,
      logger: { debug: () => {}, info: () => {}, warn: (m) => warns.push(m), error: () => {} }
    });
    h.adapter.adapter.typing = async () => { throw new Error('chat action boom'); };
    h.state.markInFlight('telegram:default:42:', 'session-1');
    await h.sessionEvent('session-1', { type: 'turn/start', data: { turn: 1 } });
    // 间隔 10ms，几十毫秒内会续期多次：warn 必须只有一条。
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(warns.filter((line) => line.includes('正在输入')).length, 1, '同一回合只记一次');
    h.delta('照常投递');
    await eventually(() => h.adapter.outbox.length === 1);
    await h.sessionEvent('session-1', { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
    assert.equal(h.adapter.outbox.at(-1)?.text, '照常投递');
  });

  it('首帧草稿做短聚合：不抢发一两个字，攒够 40 字立即发', async () => {
    const h = await harness({ editIntervalMs: 1000 });
    h.state.markInFlight('telegram:default:42:', 'session-1');
    await h.sessionEvent('session-1', { type: 'turn/start', data: { turn: 1 } });
    h.delta('你');
    await settle();
    assert.equal(h.adapter.outbox.length, 0, '首帧不能因为 lastEditAt=0 就抢跑，把整个窗口锁死');
    h.delta('好'.repeat(39));
    await eventually(() => h.adapter.outbox.length === 1);
    assert.equal(/** @type {string} */ (h.adapter.outbox[0]?.text).length, 40, '攒够 40 字立即发，不等窗口');
  });

  it('首帧攒够 40 字立即发送时清掉已挂的短窗口定时器，不会在节流窗口内二次刷新', async () => {
    const h = await harness({ editIntervalMs: 1000 });
    h.state.markInFlight('telegram:default:42:', 'session-1');
    await h.sessionEvent('session-1', { type: 'turn/start', data: { turn: 1 } });
    // 5 个字：按首帧短窗口挂起 200ms 定时器。
    h.delta('一二三四五');
    await settle();
    assert.equal(h.adapter.outbox.length, 0, '首帧先挂起，不抢发');
    // 再补 35 个字，合计 40 字触发立即发送；此时旧的 200ms 定时器必须被清掉。
    h.delta('字'.repeat(35));
    await eventually(() => h.adapter.outbox.length === 1);
    assert.equal(/** @type {string} */ (h.adapter.outbox[0]?.text).length, 40);
    // 等到旧定时器本该到点之后再确认：没有第二次草稿（那会绕过 editIntervalMs=1000 的节流）。
    await new Promise((resolve) => setTimeout(resolve, 260));
    assert.equal(h.adapter.outbox.length, 1, '旧定时器未清理时会在这里多发一条草稿');
  });

  it('首帧短窗口到点也会发出去，不必等到完整的 editIntervalMs', async () => {
    const h = await harness({ editIntervalMs: 1000 });
    h.state.markInFlight('telegram:default:42:', 'session-1');
    await h.sessionEvent('session-1', { type: 'turn/start', data: { turn: 1 } });
    h.delta('两字');
    await eventually(() => h.adapter.outbox.length === 1, { timeoutMs: 500, label: 'first draft within short window' });
    assert.equal(h.adapter.outbox[0]?.text, '两字');
  });

  it('终稿取消还没触发的首帧定时器，直接用当前正文收尾', async () => {
    const h = await harness({ editIntervalMs: 1000 });
    h.state.markInFlight('telegram:default:42:', 'session-1');
    await h.sessionEvent('session-1', { type: 'turn/start', data: { turn: 1 } });
    h.delta('短句');
    await settle();
    assert.equal(h.adapter.outbox.length, 0);
    await h.sessionEvent('session-1', { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
    assert.deepEqual(h.adapter.outbox.map(({ kind, text }) => [kind, text]), [['send', '短句']]);
    await new Promise((resolve) => setTimeout(resolve, 260));
    assert.equal(h.adapter.outbox.length, 1, '定时器已取消，终稿之后不能再补一条草稿');
  });

  it('chunk 帧不带 step 时归位到上一个 start 帧的 step：多步旁白不粘连、重试只覆盖本步', async () => {
    const h = await harness({ editIntervalMs: 1 });
    /** DSH 的 chunk 帧没有 step 字段。 @param {string} text */
    const chunkNoStep = (text) => h.outbound.onAssistantStream({
      agent: { id: 'session-1', session: { id: 'session-1' } },
      frame: { type: 'chunk', turn: 1, chunk: { type: 'text-delta', text } }
    });
    h.state.markInFlight('telegram:default:42:', 'session-1');
    await h.sessionEvent('session-1', { type: 'turn/start', data: { turn: 1 } });
    h.start(1, { step: 0 });
    h.delta('第一步');
    await eventually(() => h.adapter.outbox.length === 1);

    h.start(1, { step: 1 });
    chunkNoStep('第二步');
    h.advance(1000);
    chunkNoStep('的续写');
    await eventually(() => h.adapter.lastText().includes('的续写'));
    assert.equal(h.adapter.lastText(), '第一步\n\n第二步的续写', '两个 step 之间必须分段，不能粘成一行');

    // 同一 step 重试：只覆盖这一步，别的步骤保留。
    h.start(1, { step: 1 });
    chunkNoStep('第二步重来');
    h.advance(1000);
    await eventually(() => h.adapter.lastText().includes('重来'));
    assert.equal(h.adapter.lastText(), '第一步\n\n第二步重来', '重试要清掉该步的残句');
  });
});

it('仅最后回答 suppresses intermediate drafts and appends usage from the same turn', async () => {
  const h = await harness({ entryPolicy: () => ({
    effectiveReply: 'final', policy: { reply: 'stream', replies: 'final', progress: 'off', steps: 'standard', usage: 'compact', input: 'queue' }
  }) });
  h.state.markInFlight('telegram:default:42:', 'session-1');
  await h.sessionEvent('session-1', { type: 'turn/start', data: { turn: 1 } });
  h.delta('阶段旁白');
  await settle();
  assert.equal(h.adapter.outbox.length, 0);
  const events = [
    { type: 'assistant/message', data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: '阶段旁白' }, { type: 'tool-call', id: 'a', name: 'task' }] } } },
    { type: 'assistant/message', data: { turn: 2, usage: { inputTokens: 99 }, message: { content: [] } } },
    { type: 'assistant/message', data: { turn: 1, step: 2, usage: { inputTokens: 5, outputTokens: 2 }, message: { content: [{ type: 'text', text: '最终回答' }] } } }
  ];
  await h.outbound.onSessionEvent({ id: 'session-1', snapshotEvents: () => events },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  assert.equal(h.adapter.lastText(), '最终回答\n\n本轮用量 · 7 tokens');
  assert.equal(h.adapter.outbox.length, 1);
});

it('仅最后回答不会把无答案的工具步骤兜底为终稿，中断时仍保留下一步尚未提交的正文', async () => {
  for (const withPartial of [false, true]) {
    const h = await harness({ entryPolicy: () => ({
      effectiveReply: 'final', policy: { reply: 'final', replies: 'final', progress: 'on', steps: 'detailed', usage: 'off' }
    }) });
    h.state.markInFlight('telegram:default:42:', 'session-1');
    await h.sessionEvent('session-1', { type: 'turn/start', data: { turn: 1 } });
    h.delta('工具步骤的旁白');
    const event = { type: 'assistant/message', data: { turn: 1, step: 0, message: { content: [
      { type: 'text', text: '工具步骤的旁白' }, { type: 'tool-call', name: 'example', id: 'a' }
    ] } } };
    await h.sessionEvent('session-1', event);
    if (withPartial) { h.start(1, { step: 1 }); h.delta('已确认的部分', { step: 1 }); }
    await h.outbound.onSessionEvent({ id: 'session-1', snapshotEvents: () => [event] },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'interrupted' } } });
    assert.equal(h.adapter.lastText(), (withPartial ? '已确认的部分\n\n' : '') + '⚠️ 本回合被中断');
  }
});

it('原生预览异步失败时不把已经识别为工具步骤的旁白降级成新消息', async () => {
  const h = await harness();
  let finishPreview;
  h.adapter.adapter.preview = () => new Promise(resolve => { finishPreview = resolve; });
  h.state.markInFlight('telegram:default:42:', 'session-1');
  await h.sessionEvent('session-1', { type: 'turn/start', data: { turn: 1 } });
  h.delta('正在检查。');
  await eventually(() => typeof finishPreview === 'function');
  await h.sessionEvent('session-1', { type: 'assistant/message', data: { turn: 1, step: 0,
    message: { content: [{ type: 'text', text: '正在检查。' }, { type: 'tool-call', id: 'a', name: 'check' }] } } });
  finishPreview(false);
  await settle();
  h.start(1, { step: 1 });
  h.delta('公开结论', { step: 1 });
  await eventually(() => h.adapter.lastText() === '公开结论');
  assert.deepEqual(h.adapter.outbox.map(row => row.text), ['公开结论']);
  await h.sessionEvent('session-1', { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
});

it('RC 原生终态与有界读取：半稿标明取消、阻断或达上限，不带工具旁白和思考', async () => {
  for (const [kind, label] of [['aborted','已取消'], ['blocked','已阻断'], ['max-tokens','输出上限']]) {
    const h = await harness();
    let reads = 0;
    const session = {
      id:'session-1',seq:50000,snapshotEvents:assert.fail,
      async readEvents(from,to) {
        assert.equal(to,50000);
        assert.ok(from >= to-128);
        reads++;
        return [
          {type:'turn/start',data:{turn:3}},
          {type:'assistant/message',data:{turn:3,step:0,message:{content:[{type:'text',text:'工具旁白'},{type:'tool-call'}]}}},
          {type:'assistant/message',data:{turn:3,step:1,message:{content:[{type:'reasoning',text:'思考'},{type:'text',text:'半稿'}]}}}
        ];
      }
    };
    await h.outbound.onSessionEvent(session,{type:'turn/start',data:{turn:3}});
    await h.outbound.onSessionEvent(session,{type:'turn/end',data:{turn:3,reason:{kind}}});
    assert.equal(reads,1);
    assert.match(h.adapter.lastText(),/半稿/u);
    assert.ok(h.adapter.lastText().includes(label));
    assert.doesNotMatch(h.adapter.lastText(),/工具旁白|思考/u);
  }
});

it('实时长回合按起止序号分批读取，不受恢复扫描上限或后续回合影响',async()=>{
  const h=await harness();
  const first=50000;
  const rows=[
    {type:'turn/start',data:{turn:7}},
    ...Array.from({length:1024},(_,step)=>({type:'step/start',data:{turn:7,step}})),
    {type:'assistant/message',data:{turn:7,step:1023,message:{content:[{type:'text',text:'本轮结论'}]}}},
    {type:'turn/end',data:{turn:7,reason:{kind:'completed'}}}
  ].map((event,i)=>({...event,seq:first+i}));
  let cursor=first;
  const session={
    id:'session-1',seq:first+rows.length+3000,snapshotEvents:assert.fail,
    async readEvents(from,to) {
      assert.equal(from,cursor);
      assert.ok(to>from && to<=from+128 && to<=first+rows.length);
      cursor=to;
      return rows.slice(from-first,to-first);
    }
  };
  await h.outbound.onSessionEvent(session,rows[0]);
  await h.outbound.onSessionEvent(session,rows.at(-1));
  assert.equal(cursor,first+rows.length);
  assert.equal(h.adapter.lastText(),'本轮结论');
});

it('Discord 终稿已送达的首段、未确认的续段均不随回合重放而重发', async () => {
  const h = await harness({ channel: 'discord' });
  h.adapter.adapter.splitFinal = () => ['正文', '续段'];
  const sent = [];
  h.adapter.adapter.send = async (_chat, text) => {
    sent.push(text);
    if (sent.length === 2) throw Object.assign(Error('未确认'), { published: 'unknown' });
    return { messageId: 'first' };
  };
  const replay = async () => {
    await h.sessionEvent('session-1', { type: 'turn/start', data: { turn: 1 } });
    await h.sessionEvent('session-1', { type: 'turn/end', data: { turn: 1 } });
  };
  await replay();
  await replay();
  await h.outbound.recoverInterrupted();
  assert.deepEqual(sent, ['正文', '（2/2）\n续段']);
  const entries = h.stores.ledger.all();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].abandonReason, 'final-ack-unknown');
  assert.deepEqual(entries[0].segments.map(part => part.status), ['sent', 'unknown']);
});

it('企微原生回复只负责第一段，后续主动消息复用同一份分段回执', async () => {
  const h = await harness({ channel: 'wecom' });
  const sent = [];
  const reply = { mode: 'stream', update() {}, async finish(text) {
    sent.push(['native', text]);
    return { messageId: 'native-1' };
  } };
  h.adapter.adapter.openReply = () => reply;
  h.adapter.adapter.splitFinal = () => ['首段', '后续'];
  h.adapter.adapter.send = async (_chat, text, options) => {
    sent.push([options.proactive, text]);
    return { messageId: 'send-2' };
  };
  h.outbound.trackReply('session-1', 'request', reply);
  h.outbound.onInputClaim({ agent: { id: 'session-1' }, turn: 1,
    message: { source: { kind: 'user', rpcId: 'request' } } });
  await h.sessionEvent('session-1', { type: 'turn/end', data: { turn: 1 } });
  assert.deepEqual(sent, [['native', '首段'], [true, '（2/2）\n后续']]);
  const entry = h.stores.ledger.findByTurn('session-1', 1);
  assert.equal(entry.state, 'final');
  assert.deepEqual(entry.messageIds, ['native-1', 'send-2']);
});

it('任务按平台拆段，重读已送达记录不重新切分和发布', async () => {
  const h = await harness({ channel: 'discord' });
  const route = { channel: 'discord', account: 'default', chatId: '42', threadId: 'topic' };
  const task = { childId: 'child-2' };
  let plans = 0;
  h.adapter.adapter.splitFinal = text => { plans++; return [text.slice(0, 2), text.slice(2)]; };
  const receipt = await h.outbound.sendDirect(route, '报告完成', { task, owner: '7' });
  assert.equal(receipt.delivery, 'sent');
  assert.equal((await h.outbound.sendDirect(route, '报告完成', { task, owner: '7' })).delivery, 'sent');
  assert.equal(plans, 1);
  assert.deepEqual(h.adapter.outbox.map(row => [row.threadId, row.text]), [['topic', '报告'], ['topic', '（2/2）\n完成']]);
});
