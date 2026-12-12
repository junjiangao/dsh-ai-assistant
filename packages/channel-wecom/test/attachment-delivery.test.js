import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { apply } from '../../channel-core/test/support/apply-core.js';
import { inboundEvent } from '../../channel-core/test/support/core.js';
import { createFakeDsh } from '../../channel-core/test/support/fake-dsh.js';
import { eventually } from '../../channel-core/test/support/wait.js';
import { createWecomAdapter } from '../src/adapter.js';
import { WecomInbox } from '../src/inbox-store.js';
import { createWecomTransport } from '../src/transport.js';

const channel = 'wx-ops';
const account = 'reports';
const threadId = 'topic-a';

async function fixture(t, { outcomes, native = false, legacy = false, home, sessionId }) {
  const fake = createFakeDsh({ dshHome: home });
  if (sessionId) fake.makeSession(sessionId, join(home, 'workspace'));
  apply(fake.ctx, { home: fake.home, owners: { [channel]: ['7', '8'] }, pushIdentityDiff: false,
    typingIntervalMs: 0, rate: { perMinute: 6000, burst: 100 } });
  const core = fake.ctx.get('channelCore');
  const documents = [], texts = [], uploaded = [], calls = [];
  // No network: exercise the real app transport through upload and then message/send.
  const transport = createWecomTransport({
    config: { apiBase: 'https://wecom.invalid', corpId: 'fixture', corpSecret: 'fixture', agentId: 1, timeoutMs: 3000 },
    fetchImpl: async (url, init) => {
      if (url.includes('/gettoken')) return Response.json({ errcode: 0, access_token: 'fixture' });
      if (url.includes('/media/upload')) {
        const name = init.body.get('media').name;
        uploaded.push(name);
        return Response.json({ errcode: 0, media_id: name });
      }
      assert.match(url, /message\/send/u);
      const body = JSON.parse(init.body);
      if (body.msgtype === 'file') {
        documents.push(body.file.media_id);
        const outcome = outcomes.shift();
        if (outcome instanceof Error) throw outcome;
        if (outcome) return Response.json(outcome);
      } else texts.push(body.text.content);
      return Response.json({ errcode: 0 }); // A successful receipt need not include a platform ID.
    }
  });
  if (native) transport.openReply = () => undefined;
  const adapter = createWecomAdapter({ id: channel, account, transport,
    inbox: new WecomInbox({ dir: join(fake.home, 'inbox') }), normalize: raw => raw });
  if (legacy) delete adapter.capabilities.documentRetry;
  const sendDocument = adapter.sendDocument;
  adapter.sendDocument = async (chat, input) => {
    calls.push({ chat, input });
    return sendDocument(chat, input);
  };
  const host = core.registerAdapter(adapter);
  await adapter.start(host);
  let closed = false;
  const close = async () => { if (!closed) { closed = true; await fake.dispose(); } };
  t.after(close);
  const ledger = () => fake.readJson(join(fake.home, 'channels', channel, 'ledger.json')).entries.at(-1);
  const ingest = (text, extra) => host.ingest(inboundEvent({ channel, account, threadId, text, ...extra }));
  async function deliver(names) {
    assert.equal((await ingest('整理报告')).status, 'accepted');
    const { sessionId } = fake.prompts.at(-1);
    const files = names.map(name => {
      const path = join(fake.home, name);
      writeFileSync(path, name);
      return { path, description: '附件说明' };
    });
    const append = (type, data = {}) => fake.appendSessionEvent(sessionId, { type, data: { turn: 1, ...data } });
    append('turn/start');
    append('deliverables/presented', { files });
    append('assistant/message', { step: 0, message: { content: [{ type: 'text', text: '报告正文' }] } });
    append('turn/end', { reason: { kind: 'completed' } });
    await eventually(() => core.inFlightCount() === 0);
    return sessionId;
  }
  return { fake, close, documents, texts, uploaded, calls, ledger, ingest, deliver };
}

const refused = { errcode: 40007, errmsg: 'invalid media_id' };
const statuses = h => h.ledger().segments.map(part => part.status);

test('企微：正文后文件明确拒收，重启后仅原入口主动补发该附件，不重跑回合', async t => {
  const h = await fixture(t, { outcomes: [refused, null], native: true });
  const sessionId = await h.deliver(['report.txt', 'notes.txt']);
  assert.equal(h.ledger().state, 'aborted');
  assert.equal(h.ledger().abandonReason, 'attachment-incomplete');
  assert.deepEqual(statuses(h), ['sent', 'pending', 'sent']);
  assert.equal(h.texts[0], '报告正文');
  assert.match(h.texts[1], /正文已送达.*\n.*未送达.*\n.*已送达/u);
  assert.ok(!h.texts[1].includes(h.fake.home));
  assert.deepEqual(h.documents, ['report.txt', 'notes.txt']);
  assert.equal(h.calls[0].input.proactive, true);
  await h.close();
  const r = await fixture(t, { outcomes: [], native: true, home: h.fake.home, sessionId });
  await r.ingest('/delivery status');
  assert.match(r.texts.at(-1), /delivery retry/u);
  await r.ingest('/delivery retry', { threadId: 'topic-b' });
  await r.ingest('/delivery retry', { userId: '8' });
  assert.deepEqual(r.documents, []);
  assert.equal((await r.ingest('/delivery retry')).status, 'command');
  assert.equal(r.ledger().state, 'final');
  assert.equal(r.ledger().abandonReason, undefined);
  assert.deepEqual(statuses(r), ['sent', 'sent', 'sent']);
  await r.ingest('/delivery retry');
  assert.deepEqual(r.documents, ['report.txt']);
  assert.equal(r.calls[0].input.proactive, true);
  assert.equal(r.calls[0].chat.threadId, threadId);
  assert.equal(r.calls[0].input.caption, '附件说明');
  assert.equal(r.fake.prompts.length, 0);
  assert.ok(!r.texts.includes('报告正文'));
});

test('企微：超时是未知，即使附带重试提示也不重发；其余拒收项单独补发', async t => {
  const h = await fixture(t, { outcomes: [Object.assign(Error('timeout'), { retryAfterMs: 1 }), refused] });
  await h.deliver(['first.txt', 'second.txt']);
  assert.deepEqual(statuses(h), ['sent', 'unknown', 'pending']);
  assert.match(h.texts.at(-1), /回执待核对/u);
  await h.ingest('/delivery retry');
  await h.ingest('/delivery retry');
  assert.deepEqual(h.documents, ['first.txt', 'second.txt', 'second.txt']);
  assert.deepEqual(statuses(h), ['sent', 'unknown', 'sent']);
  assert.equal(h.ledger().state, 'aborted');
  assert.equal(h.fake.prompts.length, 1);
  assert.ok(!JSON.stringify(h.ledger().segments).includes(h.fake.home));
});

test('企微：原文件更新后不补发新内容，不把旧回执改成成功', async t => {
  const h = await fixture(t, { outcomes: [refused] });
  await h.deliver(['doc.txt']);
  writeFileSync(join(h.fake.home, 'doc.txt'), '第二稿');
  await h.ingest('/delivery retry');
  assert.deepEqual(h.uploaded, ['doc.txt']);
  assert.deepEqual(statuses(h), ['sent', 'pending']);
  assert.equal(h.ledger().segments[1].sha256, undefined);
  assert.equal(h.ledger().state, 'aborted');
});

test('企微：重启时附件仍在发送，保留正文回执并将附件转为未知，不自动续发', async t => {
  const h = await fixture(t, { outcomes: [refused] });
  const sessionId = await h.deliver(['work.txt']);
  await h.close();
  const receipt = h.ledger();
  receipt.state = 'open';
  delete receipt.abandonReason;
  receipt.segments[1].status = 'sending';
  writeFileSync(join(h.fake.home, 'channels', channel, 'ledger.json'), JSON.stringify({ version: 1, entries: [receipt] }));
  const r = await fixture(t, { outcomes: [], home: h.fake.home, sessionId });
  await eventually(() => r.ledger().state === 'aborted');
  assert.deepEqual(statuses(r), ['sent', 'unknown']);
  assert.deepEqual(r.texts, []);
  await r.ingest('/delivery retry');
  assert.deepEqual(r.documents, []);
  assert.equal(r.fake.prompts.length, 0);
});

test('企微：旧网关没有原件校验能力，仍记录拒收但不开放附件重试', async t => {
  const h = await fixture(t, { outcomes: [refused], legacy: true });
  await h.deliver(['legacy.txt']);
  assert.deepEqual(statuses(h), ['sent', 'pending']);
  assert.equal(h.ledger().segments[1].sha256, undefined);
  assert.ok(!h.texts.at(-1).includes('/delivery retry'));
  await h.ingest('/delivery retry');
  assert.deepEqual(h.documents, ['legacy.txt']);
});
