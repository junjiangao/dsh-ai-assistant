import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createWecomAdapter } from '../src/adapter.js';
import { WecomInbox } from '../src/inbox-store.js';
import { normalizeBridgeMessage } from '../src/normalize.js';
import { createSimulatedTransport } from '../src/transport.js';
import { createFakeHost, sleep } from './support/fake-host.js';

/**
 * @param {{ entries?: any[], pollIntervalMs?: number, failIngest?: number, requestTtlMs?: number, inboxDir?: string, simDir?: string, deviceRequired?: boolean, clock?: { now: () => number } }} [options]
 */
async function harness({
  entries = [],
  pollIntervalMs = 10000,
  failIngest = 0,
  requestTtlMs = 600000,
  inboxDir,
  simDir,
  deviceRequired = false,
  clock: injectedClock
} = {}) {
  let now = 1000;
  const clock = injectedClock ?? { now: () => now };
  const advance = (/** @type {number} */ ms) => {
    now += ms;
  };
  const sim = simDir ?? mkdtempSync(join(tmpdir(), 'wecom-sim-'));
  if (entries.length > 0) {
    writeFileSync(join(sim, 'inbox.jsonl'), entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n');
  }
  const inbox = new WecomInbox({ dir: inboxDir ?? join(sim, 'queue'), clock });
  const transport = createSimulatedTransport({ dir: sim });
  const adapter = createWecomAdapter({
    transport,
    inbox,
    pollIntervalMs,
    requestTtlMs,
    clock,
    normalize: (/** @type {any} */ json) => normalizeBridgeMessage(json, { channel: 'wecom', account: 'default' }),
    logger: { info: () => {}, warn: () => {}, error: () => {} }
  });
  const host = { ...createFakeHost({ failIngest }), deviceRequired };
  await adapter.start(host);
  return { sim, inbox, transport, adapter, host, clock, advance };
}

/** @param {string} dir */
function outbox(dir) {
  return readFileSync(join(dir, 'outbox.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

/** @param {string} dir @param {any} entry */
function appendInbox(dir, entry) {
  writeFileSync(join(dir, 'inbox.jsonl'), readFileSync(join(dir, 'inbox.jsonl'), 'utf8') + JSON.stringify(entry) + '\n');
}

const APPROVAL_BUTTONS = [[{ label: '批准一次', data: 'ap:nonce-1:y' }], [{ label: '拒绝', data: 'ap:nonce-1:n' }]];

describe('企业微信适配器（收件箱与短号交互）', () => {
  it('无原生回复的企业微信也预切终稿，核心的每个分段可独立结算', async () => {
    const h = await harness();
    try {
      const text = '进展🚀'.repeat(1200);
      const chunks = h.adapter.splitFinal(text, 3984);
      assert.equal(chunks.join(''), text);
      const small = h.adapter.splitFinal(text, 203);
      assert.equal(small.join(''), text);
      assert.ok(small.every(part => part.length <= 203 && part.isWellFormed()));
      for (const [i, part] of chunks.entries()) {
        const body = i ? '（' + (i + 1) + '/' + chunks.length + '）\n' + part : part;
        const receipt = await h.adapter.send({ chatId: 'zhangsan' }, body);
        assert.equal(receipt.messageId, 'sim-' + (i + 1));
        assert.equal(outbox(h.sim)[i].text, body);
      }
      assert.equal(outbox(h.sim).length, chunks.length);
    } finally { await h.adapter.stop(); }
  });

  it('多条交互消息部分已发时不让核心整批重试；未发出时保留平台拒绝语义', async () => {
    const h = await harness();
    try {
      let sends = 0;
      h.transport.sendMessage = async () => {
        if (++sends === 1) return {message_id:'part-one'};
        throw Object.assign(Error('暂时限流'), {published:'no',retryAfterMs:100});
      };
      const chat = {chatId:'zhangsan'};
      await assert.rejects(h.adapter.send(chat, '正文'.repeat(500), {buttons:APPROVAL_BUTTONS}), {published:'unknown'});
      assert.equal(sends, 2);
      assert.deepEqual(h.adapter.pendingFor(chat.chatId), []);
      await assert.rejects(h.adapter.send(chat, '正文'), {published:'no',retryAfterMs:100});
    } finally { await h.adapter.stop(); }
  });

  it('设备专用模式只确认原生回调，不把正文或附件写入收件箱', async () => {
    const h = await harness({ deviceRequired: true });
    try {
      const receipt = await h.adapter.accept({ id: 'w-strict', userId: 'zhangsan', text: '你好', attachments: [{ kind: 'document', name: 'notes.txt' }] });
      assert.deepEqual(receipt, {ok:true, skipped:true});
      assert.equal(h.inbox.pendingCount, 0);
      assert.deepEqual(h.host.ingested, []);
    } finally { await h.adapter.stop(); }
  });
  it('声明不能编辑消息、不用键盘：core 因此只发终稿', async () => {
    const h = await harness();
    try {
      assert.equal(h.adapter.capabilities.edit, false);
      assert.equal(h.adapter.capabilities.buttons, false);
      assert.equal(h.adapter.id, 'wecom');
    } finally {
      await h.adapter.stop();
    }
  });

  it('占位符入站先落盘收件箱，再由后台串行消费：附件落盘 + 平台转写', async () => {
    const h = await harness({
      pollIntervalMs: 20,
      entries: [
        { id: 'w-1', userId: 'zhangsan', text: '你好' },
        { id: 'w-2', userId: 'zhangsan', attachments: [{ kind: 'voice', name: 'v.amr', data_base64: Buffer.from('voice!').toString('base64'), transcript: '平台给的转写' }] }
      ]
    });
    try {
      await sleep(120);
      assert.equal(h.host.ingested.length, 2);
      assert.equal(h.host.ingested[0].text, '你好');
      assert.equal(h.host.ingested[1].attachments[0].path, '/tmp/inbox/v.amr');
      assert.equal(h.host.ingested[1].attachments[0].transcript, '平台给的转写');
      assert.equal(h.inbox.pendingCount, 0, '消费成功后要结算收件箱');
    } finally {
      await h.adapter.stop();
    }
  });

  it('临时失败：留在收件箱里按退避重试，成功后结算', async () => {
    const h = await harness({ failIngest: 2, entries: [{ id: 'w-1', userId: 'zhangsan', text: '会失败两次' }] });
    try {
      // accept 由 pull 循环完成；用显式 drain 控制时间，避免依赖真实定时器。
      await h.adapter.accept({ id: 'w-1', userId: 'zhangsan', text: '会失败两次' });
      await h.adapter.drain();
      assert.equal(h.host.ingested.length, 1);
      assert.equal(h.inbox.pendingCount, 1, '第一次失败要留在收件箱');

      await h.adapter.drain();
      assert.equal(h.inbox.pendingCount, 1, '退避期内不重试');
      h.advance(2000);
      await h.adapter.drain();
      assert.equal(h.host.ingested.length, 2, '退避结束后重试第二次');
      h.advance(8000);
      await h.adapter.drain();
      assert.equal(h.host.ingested.length, 3, '第三次成功');
      assert.equal(h.inbox.pendingCount, 0, '成功后结算');
    } finally {
      await h.adapter.stop();
    }
  });

  it('进程重启：从未结算收件箱继续消费，已结算的不重复提交', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wecom-restart-'));
    const inboxDir = join(dir, 'queue');
    const sim = join(dir, 'sim');
    // 第一次运行：一条成功、一条失败（留在收件箱）。
    const first = await harness({ simDir: sim, inboxDir, entries: [] });
    await first.adapter.accept({ id: 'ok-1', userId: 'zhangsan', text: '第一条' });
    await first.adapter.drain();
    assert.equal(first.host.ingested.length, 1);
    await first.adapter.stop();

    // 造一条"未结算"的记录，模拟 ACK 后崩溃。
    const survivor = new WecomInbox({ dir: inboxDir });
    survivor.load();
    survivor.enqueue({ id: 'pending-1', event: { channel: 'wecom', account: 'default', rawId: 'pending-1', userId: 'zhangsan', chatId: 'zhangsan', kind: 'message', text: '重启后要补上', nextCursor: 2, receivedAt: 2 } });

    const second = await harness({ simDir: sim, inboxDir, pollIntervalMs: 20 });
    try {
      await sleep(120);
      assert.deepEqual(second.host.ingested.map((/** @type {any} */ event) => event.text), ['重启后要补上']);
      assert.equal(second.inbox.pendingCount, 0);
      // 已结算的 ok-1 再入队会被判重复。
      assert.equal(second.inbox.enqueue({ id: 'ok-1', event: { rawId: 'ok-1' } }).duplicate, true);
    } finally {
      await second.adapter.stop();
    }
  });

  it('重复 accept 去重，不会重复提交', async () => {
    const h = await harness();
    try {
      const raw = { id: 'dup-1', userId: 'zhangsan', text: '只处理一次' };
      assert.deepEqual(await h.adapter.accept(raw), { ok: true });
      assert.deepEqual(await h.adapter.accept(raw), { ok: true, duplicate: true });
      await h.adapter.drain();
      assert.equal(h.host.ingested.length, 1);
      await h.adapter.drain();
      assert.equal(h.host.ingested.length, 1, '已结算的不再提交');
    } finally {
      await h.adapter.stop();
    }
  });

  it('不支持的消息只记日志、不入队', async () => {
    const h = await harness();
    try {
      assert.deepEqual(await h.adapter.accept({ id: 'broken' }), { ok: true, skipped: true });
      assert.equal(h.inbox.pendingCount, 0);
      await h.adapter.drain();
      assert.equal(h.host.ingested.length, 0);
    } finally {
      await h.adapter.stop();
    }
  });

  it('并发两条审批消息分配不同短号；普通消息不清空未过期的待办', async () => {
    const h = await harness();
    try {
      await h.adapter.send({ chatId: 'zhangsan' }, '第一条审批', { buttons: APPROVAL_BUTTONS });
      await h.adapter.send({ chatId: 'zhangsan' }, '第二条审批', {
        buttons: [[{ label: '批准一次', data: 'ap:nonce-2:y' }, { label: '拒绝', data: 'ap:nonce-2:n' }]]
      });
      const pending = h.adapter.pendingFor('zhangsan');
      const codes = pending.map((/** @type {any} */ entry) => entry.code);
      assert.equal(codes.length, 2);
      assert.notEqual(codes[0], codes[1], '并发两条审批必须拿到不同短号');
      for (const code of codes) assert.match(code, /^A\d+-\d+$/u, '短号形状是 <A|Q><epoch>-<seq>：' + code);
      assert.deepEqual(pending[0].options.map((/** @type {any} */ option) => option.data), ['ap:nonce-1:y', 'ap:nonce-1:n']);

      const sent = outbox(h.sim);
      assert.match(sent[0].text, new RegExp(codes[0] + ' · 1\\. 批准一次', 'u'));
      assert.match(sent[1].text, new RegExp(codes[1] + ' · 1\\. 批准一次', 'u'));

      await h.adapter.send({ chatId: 'zhangsan' }, '一条普通通知');
      assert.deepEqual(h.adapter.pendingFor('zhangsan').map((/** @type {any} */ entry) => entry.code), codes, '普通消息不能清空待办');
    } finally {
      await h.adapter.stop();
    }
  });

  it('发送失败不登记短号（用户根本没看到那条请求）', async () => {
    const h = await harness();
    try {
      h.transport.sendMessage = async () => { throw new Error('platform down'); };
      await assert.rejects(h.adapter.send({ chatId: 'zhangsan' }, '发不出去', { buttons: APPROVAL_BUTTONS }), /platform down/u);
      assert.deepEqual(h.adapter.pendingFor('zhangsan'), []);
    } finally {
      await h.adapter.stop();
    }
  });

  it('回复「<短号> <序号>」精准命中，且只回数字不再误触发审批', async () => {
    const h = await harness();
    try {
      await h.adapter.send({ chatId: 'zhangsan' }, '第一条审批', { buttons: APPROVAL_BUTTONS });
      await h.adapter.send({ chatId: 'zhangsan' }, '第二条审批', {
        buttons: [[{ label: '批准一次', data: 'ap:nonce-2:y' }, { label: '拒绝', data: 'ap:nonce-2:n' }]]
      });
      const [first, second] = h.adapter.pendingFor('zhangsan').map((/** @type {any} */ entry) => entry.code);

      await h.adapter.accept({ id: 'r-1', userId: 'zhangsan', text: String(first).toLowerCase() + ' 2' });
      await h.adapter.drain();
      const callback = h.host.ingested.at(-1);
      assert.equal(callback.kind, 'callback');
      assert.equal(callback.callback.data, 'ap:nonce-1:n', '第一条审批的第 2 项是拒绝');
      assert.deepEqual(h.adapter.pendingFor('zhangsan').map((/** @type {any} */ entry) => entry.code), [second], '用掉即删');

      await h.adapter.accept({ id: 'r-2', userId: 'zhangsan', text: '1' });
      await h.adapter.drain();
      const plain = h.host.ingested.at(-1);
      assert.equal(plain.kind, 'message');
      assert.equal(plain.text, '1');
      assert.deepEqual(h.adapter.pendingFor('zhangsan').map((/** @type {any} */ entry) => entry.code), [second], '纯数字不动待办');
    } finally {
      await h.adapter.stop();
    }
  });

  it('同一进程内的短号唯一且带 epoch 前缀（epoch 来自持久计数器）', async () => {
    const h = await harness();
    try {
      for (let index = 0; index < 20; index += 1) {
        await h.adapter.send({ chatId: 'zhangsan' }, '审批 ' + String(index), { buttons: APPROVAL_BUTTONS });
      }
      const codes = h.adapter.pendingFor('zhangsan').map((/** @type {any} */ entry) => entry.code);
      assert.equal(codes.length, 20);
      assert.equal(new Set(codes).size, 20, '进程内不能重号');
      const epochs = new Set(codes.map((code) => Number(/^A(\d+)-/u.exec(code)?.[1])));
      assert.deepEqual([...epochs], [1], '首次启动的 epoch 是 1');
      for (const code of codes) assert.match(code, /^A1-\d+$/u);
      const seqs = codes.map((code) => Number(code.split('-')[1]));
      assert.deepEqual(seqs, Array.from({ length: 20 }, (_, index) => index + 1), 'seq 单调递增');
    } finally {
      await h.adapter.stop();
    }
  });

  it('非 owner 被拒绝（denied）时短号不消耗；临时失败时也不消耗', async () => {
    const h = await harness();
    try {
      await h.adapter.send({ chatId: 'zhangsan' }, '审批', { buttons: APPROVAL_BUTTONS });
      const code = h.adapter.pendingFor('zhangsan')[0].code;

      // 同一个聊天里换一个非 owner 用户回复：core 会判 denied，短号不能被他用掉。
      h.host.setIngestStatus('denied');
      await h.adapter.accept({ id: 'r-denied', userId: '999', chatId: 'zhangsan', text: code + ' 1' });
      await h.adapter.drain();
      assert.equal(h.host.ingested.at(-1).kind, 'callback');
      assert.deepEqual(h.adapter.pendingFor('zhangsan').map((/** @type {any} */ entry) => entry.code), [code], '非 owner 的回复不能把审批点掉');
      assert.equal(h.inbox.pendingCount, 0, 'denied 已被 core 结算，收件箱不再重试');

      h.host.setIngestStatus('accepted');
      h.host.setThrowIngest(true);
      await h.adapter.accept({ id: 'r-throw', userId: 'zhangsan', text: code + ' 1' });
      await h.adapter.drain();
      assert.deepEqual(h.adapter.pendingFor('zhangsan').map((/** @type {any} */ entry) => entry.code), [code], '临时失败时短号保留');
      assert.equal(h.inbox.pendingCount, 1, '失败的记录留在收件箱里等待重试');

      h.host.setThrowIngest(false);
      h.advance(2000); // 越过 1s 退避
      await h.adapter.drain();
      assert.equal(h.inbox.pendingCount, 0);
      assert.deepEqual(h.adapter.pendingFor('zhangsan'), [], '成功受理后才消耗短号');
    } finally {
      await h.adapter.stop();
    }
  });

  it('多选题刷新（edit 带按钮）沿用同一个短号，可以继续用短号选择与提交', async () => {
    const h = await harness();
    try {
      const buttons = [
        [{ label: '日志', data: 'v1|abcd1234|0|0|o' }],
        [{ label: '配置', data: 'v1|abcd1234|0|1|o' }],
        [{ label: '提交选择', data: 'v1|abcd1234|0|-1|s' }]
      ];
      const sent = await h.adapter.send({ chatId: 'zhangsan' }, '要包含哪些内容？', { buttons });
      const code = h.adapter.pendingFor('zhangsan')[0].code;
      assert.match(outbox(h.sim).at(-1).text, new RegExp(code + ' · 1\\. 日志', 'u'));

      // core 的多选刷新：edit(chat, messageId, text, { buttons })
      const refreshed = await h.adapter.edit({ chatId: 'zhangsan' }, sent.messageId, '要包含哪些内容？（已选：日志）', { buttons });
      assert.equal(refreshed, 'ok');
      const refreshedMessage = outbox(h.sim).at(-1);
      assert.match(refreshedMessage.text, new RegExp(code + ' · 1\\. 日志', 'u'), '刷新后必须还是同一个短号');
      assert.match(refreshedMessage.text, /回复「/u);
      assert.deepEqual(h.adapter.pendingFor('zhangsan').map((/** @type {any} */ entry) => entry.code), [code]);

      // 用刷新后的消息 id 继续选择第 2 项：仍应命中同一个短号
      await h.adapter.accept({ id: 'r-multi', userId: 'zhangsan', text: code + ' 2' });
      await h.adapter.drain();
      const callback = h.host.ingested.at(-1);
      assert.equal(callback.kind, 'callback');
      assert.equal(callback.callback.data, 'v1|abcd1234|0|1|o');
    } finally {
      await h.adapter.stop();
    }
  });

  it('待办按 600s 过期：过期后短号不再匹配，也不会无限增长', async () => {
    const h = await harness({ requestTtlMs: 600000 });
    try {
      await h.adapter.send({ chatId: 'zhangsan' }, '会过期的审批', { buttons: APPROVAL_BUTTONS });
      assert.equal(h.adapter.pendingCount(), 1);

      h.advance(600001);
      await h.adapter.accept({ id: 'r-3', userId: 'zhangsan', text: 'A1 1' });
      await h.adapter.drain();
      assert.equal(h.host.ingested.at(-1).kind, 'message', '过期后只当普通文本');
      assert.equal(h.adapter.pendingCount(), 0, '过期条目在交互时被清理');

      // 定时清理路径
      await h.adapter.send({ chatId: 'zhangsan' }, '再过期一次', { buttons: APPROVAL_BUTTONS });
      h.advance(600001);
      await h.adapter.send({ chatId: 'zhangsan' }, '普通消息触发清理');
      assert.equal(h.adapter.pendingCount(), 0);
    } finally {
      await h.adapter.stop();
    }
  });


  it('跨代次隔离：旧 bootId 的收件箱记录绝不命中当前待办（即使短号相同）', async () => {
    const h = await harness();
    try {
      await h.adapter.send({ chatId: 'zhangsan' }, '当前审批', { buttons: APPROVAL_BUTTONS });
      const code = h.adapter.pendingFor('zhangsan')[0].code;

      // 模拟"重启前入队、重启后才消费"的记录：直接写进收件箱，bootId 属于上一代。
      const stale = {
        channel: 'wecom',
        account: 'default',
        rawId: 'old-1',
        userId: 'zhangsan',
        chatId: 'zhangsan',
        kind: 'message',
        text: code + ' 1',
        nextCursor: 1,
        receivedAt: 1
      };
      h.inbox.enqueue({ id: 'old-1', event: stale, bootId: 'previous-generation' });
      await h.adapter.drain();
      const first = h.host.ingested.at(-1);
      assert.equal(first.kind, 'message', '旧代次的记录只能当普通文本');
      assert.equal(first.text, code + ' 1');
      assert.equal(h.adapter.pendingFor('zhangsan').length, 1, '当前审批不受旧回复影响');

      // 旧版本文件里没有 bootId 的记录同样按旧代次处理
      const legacy = { ...stale, rawId: 'legacy-1', text: h.adapter.pendingFor('zhangsan')[0].code + ' 2' };
      h.inbox.enqueue({ id: 'legacy-1', event: legacy });
      await h.adapter.drain();
      assert.equal(h.host.ingested.at(-1).kind, 'message');
      assert.equal(h.adapter.pendingFor('zhangsan').length, 1);

      // 对照：本代次入队的回复确实命中
      const liveCode = h.adapter.pendingFor('zhangsan')[0].code;
      await h.adapter.accept({ id: 'live-1', userId: 'zhangsan', text: liveCode + ' 1' });
      await h.adapter.drain();
      assert.equal(h.host.ingested.at(-1).kind, 'callback');
      assert.equal(h.host.ingested.at(-1).callback.data, 'ap:nonce-1:y');
    } finally {
      await h.adapter.stop();
    }
  });

  it('多选刷新发生在 ingest 回调期间：短号保留，第二次仍命中 callback', async () => {
    const h = await harness();
    try {
      const buttons = [
        [{ label: '日志', data: 'v1|abcd1234|0|0|o' }],
        [{ label: '配置', data: 'v1|abcd1234|0|1|o' }],
        [{ label: '提交选择', data: 'v1|abcd1234|0|-1|s' }]
      ];
      const sent = await h.adapter.send({ chatId: 'zhangsan' }, '要包含哪些内容？', { buttons });
      const code = h.adapter.pendingFor('zhangsan')[0].code;
      assert.equal(h.adapter.pendingFor('zhangsan')[0].revision, 1);

      let refreshed = false;
      h.host.setIngestHook(async () => {
        if (refreshed) return;
        refreshed = true;
        // 正是在 core 处理这次回调的过程中刷新多选按钮（questions.redrawQuestion 的路径）
        await h.adapter.edit({ chatId: 'zhangsan' }, sent.messageId, '要包含哪些内容？（已选：日志）', { buttons });
      });

      await h.adapter.accept({ id: 'multi-1', userId: 'zhangsan', text: code + ' 1' });
      await h.adapter.drain();
      assert.equal(h.host.ingested.at(-1).kind, 'callback');
      assert.equal(h.host.ingested.at(-1).callback.data, 'v1|abcd1234|0|0|o');
      const afterFirst = h.adapter.pendingFor('zhangsan');
      assert.deepEqual(afterFirst.map((entry) => entry.code), [code], '刷新期间不能删短号');
      assert.equal(afterFirst[0].revision, 2, 'edit() 刷新把 revision 推到 2');

      // 用同一个短号继续选第 2 项：必须仍是 callback，而不是普通文本
      await h.adapter.accept({ id: 'multi-2', userId: 'zhangsan', text: code + ' 2' });
      await h.adapter.drain();
      const second = h.host.ingested.at(-1);
      assert.equal(second.kind, 'callback');
      assert.equal(second.callback.data, 'v1|abcd1234|0|1|o');
      assert.deepEqual(h.adapter.pendingFor('zhangsan'), [], '没有刷新时正常消耗短号');
    } finally {
      await h.adapter.stop();
    }
  });


  it('同一数据目录重启两次：epoch 严格递增，新旧短号永不重复', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wecom-epochs-'));
    const inboxDir = join(root, 'queue');
    const first = await harness({ inboxDir, simDir: join(root, 'sim-a') });
    /** @type {string[]} */
    const firstCodes = [];
    try {
      for (let index = 0; index < 3; index += 1) {
        await first.adapter.send({ chatId: 'zhangsan' }, '审批 ' + String(index), { buttons: APPROVAL_BUTTONS });
      }
      for (const entry of first.adapter.pendingFor('zhangsan')) firstCodes.push(entry.code);
    } finally {
      await first.adapter.stop();
    }

    const second = await harness({ inboxDir, simDir: join(root, 'sim-b') });
    /** @type {string[]} */
    const secondCodes = [];
    try {
      for (let index = 0; index < 3; index += 1) {
        await second.adapter.send({ chatId: 'zhangsan' }, '审批 ' + String(index), { buttons: APPROVAL_BUTTONS });
      }
      for (const entry of second.adapter.pendingFor('zhangsan')) secondCodes.push(entry.code);
    } finally {
      await second.adapter.stop();
    }

    assert.deepEqual(firstCodes, ['A1-1', 'A1-2', 'A1-3'], '第一次启动的 epoch 是 1');
    assert.deepEqual(secondCodes, ['A2-1', 'A2-2', 'A2-3'], '重启后 epoch 递增到 2');
    const overlap = firstCodes.filter((code) => secondCodes.includes(code));
    assert.deepEqual(overlap, [], '新旧进程分配的短号永不重叠');
  });

  it('重启后首次送达的旧短号回复：绝不命中新进程的待办', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wecom-epoch-stale-'));
    const inboxDir = join(root, 'queue');

    const first = await harness({ inboxDir, simDir: join(root, 'sim-a') });
    /** @type {string} */
    let staleCode = '';
    try {
      await first.adapter.send({ chatId: 'zhangsan' }, '上一代的审批', { buttons: APPROVAL_BUTTONS });
      staleCode = first.adapter.pendingFor('zhangsan')[0].code;
    } finally {
      await first.adapter.stop();
    }
    assert.equal(staleCode, 'A1-1');

    const second = await harness({ inboxDir, simDir: join(root, 'sim-b') });
    try {
      await second.adapter.send({ chatId: 'zhangsan' }, '本代的审批', { buttons: APPROVAL_BUTTONS });
      const liveCode = second.adapter.pendingFor('zhangsan')[0].code;
      assert.equal(liveCode, 'A2-1');

      // 重启后才首次送达的迟到回复（不在收件箱里，bootId 拦不住）：靠 epoch 隔离
      await second.adapter.accept({ id: 'late-1', userId: 'zhangsan', text: staleCode + ' 1' });
      await second.adapter.drain();
      const late = second.host.ingested.at(-1);
      assert.equal(late.kind, 'message', '旧代次短号只能当普通文本');
      assert.deepEqual(second.adapter.pendingFor('zhangsan').map((/** @type {any} */ entry) => entry.code), [liveCode]);

      // 本代短号仍然可用
      await second.adapter.accept({ id: 'live-1', userId: 'zhangsan', text: liveCode + ' 1' });
      await second.adapter.drain();
      assert.equal(second.host.ingested.at(-1).kind, 'callback');
    } finally {
      await second.adapter.stop();
    }
  });

  it('epoch 无法落盘时拒绝启动；未分配代次前不允许发短号', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wecom-epoch-start-'));
    const inboxDir = join(root, 'queue');
    mkdirSync(inboxDir, { recursive: true });
    mkdirSync(join(inboxDir, 'choice-epoch.json'), { recursive: true }); // 让 rename 落到目录上

    const sim = join(root, 'sim');
    const inbox = new WecomInbox({ dir: inboxDir });
    const adapter = createWecomAdapter({
      transport: createSimulatedTransport({ dir: sim }),
      inbox,
      pollIntervalMs: 10000,
      normalize: (/** @type {any} */ json) => normalizeBridgeMessage(json, { channel: 'wecom', account: 'default' }),
      logger: { info: () => {}, warn: () => {}, error: () => {} }
    });
    const host = createFakeHost();
    await assert.rejects(adapter.start(host), /EISDIR|ENOTEMPTY|EEXIST|EPERM/u);
    assert.equal(adapter.ready, false, '启动恢复失败后不得就绪');
    await assert.rejects(adapter.accept({ id: 'x-1', userId: 'zhangsan', text: '在吗' }), /尚未完成启动恢复/u);
    assert.throws(() => inbox.enqueue({ id: 'x-1', event: { rawId: 'x-1' } }), /停止追加/u, '收件箱未加载前拒绝入队');
    await assert.rejects(adapter.send({ chatId: 'zhangsan' }, '不该发出', { buttons: APPROVAL_BUTTONS }), /进程代次/u);
    await adapter.stop();
  });

  it('edit 是兜底；sendDocument 走传输；probe 转发', async () => {
    const h = await harness();
    try {
      assert.equal(await h.adapter.edit({ chatId: 'zhangsan' }, 'm-1', ''), 'unchanged');
      assert.equal(await h.adapter.edit({ chatId: 'zhangsan' }, 'm-1', '补发一条'), 'ok');
      assert.equal(outbox(h.sim).at(-1).text, '补发一条');
      const doc = await h.adapter.sendDocument({ chatId: 'zhangsan' }, { path: '/tmp/a.pdf', caption: '报告' });
      assert.ok(doc.messageId.startsWith('sim-doc-'));
      assert.equal((await h.adapter.probe()).ok, true);
    } finally {
      await h.adapter.stop();
    }
  });
});
