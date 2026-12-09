import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { apply } from '../../channel-core/test/support/apply-core.js';
import { createFakeDsh } from '../../channel-core/test/support/fake-dsh.js';
import { createWecomAdapter } from '../src/adapter.js';
import { WecomInbox } from '../src/inbox-store.js';
import { normalizeBridgeMessage } from '../src/normalize.js';
import { createSimulatedTransport } from '../src/transport.js';

const timeout = 60 * 60 * 1000;
const owner = 'test-owner';
const account = 'default';

function startCore(home) {
  const fake = createFakeDsh({ dshHome: home });
  apply(fake.ctx, {
    home,
    owners: { wecom: [owner], 'wecom-ops': [owner] },
    sessionIdleTimeoutMs: timeout,
    pushIdentityDiff: false,
    typingIntervalMs: 0,
    rate: { perMinute: 6000, burst: 100 }
  });
  return { fake, core: fake.ctx.get('channelCore') };
}

async function mountWecom({ fake, core }, id) {
  const dir = join(fake.home, 'channels', id, account);
  const inbox = new WecomInbox({ dir });
  const adapter = createWecomAdapter({
    id,
    account,
    inbox,
    transport: createSimulatedTransport({ dir: join(fake.home, 'simulated', id, account) }),
    pollIntervalMs: 60_000,
    normalize: (raw) => normalizeBridgeMessage(raw, { channel: id, account })
  });
  await adapter.start(core.registerAdapter(adapter));
  return { adapter, inbox };
}

const message = (id, text) => ({ id, text, userId: owner });

async function submit({ fake, core }, { adapter, inbox }, raw, turn = 0) {
  const previous = fake.prompts.length;
  assert.deepEqual(await adapter.accept(raw), { ok: true });
  await adapter.drain();
  assert.equal(inbox.pendingCount, 0, '真实适配器消费并结算该消息');
  assert.equal(fake.prompts.length, previous + 1);
  const { sessionId } = fake.prompts.at(-1);
  fake.appendSessionEvent(sessionId, { type: 'turn/start', data: { turn } });
  fake.appendSessionEvent(sessionId, { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } });
  // 回合结算由异步事件完成；只让出事件循环，不通过等待来制造过期。
  for (let i = 0; i < 50 && core.inFlightCount() !== 0; i += 1) await setImmediate();
  assert.equal(core.inFlightCount(), 0, '终稿投递完成后才视为空闲');
  return sessionId;
}

test('企业微信实例各自过期；重启重投旧消息不污染已切换的会话', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'wecom-session-expiry-'));
  let active;
  t.after(async () => {
    try { await active?.fake.dispose(); }
    finally { rmSync(home, { recursive: true, force: true }); }
  });
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  active = startCore(home);
  const first = await mountWecom(active, 'wecom');
  const second = await mountWecom(active, 'wecom-ops');
  const firstEvent = message('platform-id-1', '默认实例的首轮');
  const oldSession = await submit(active, first, firstEvent);
  now += timeout / 2;
  // 两个实例故意使用同一 account、chat、user 和消息 ID。
  const opsSession = await submit(active, second, message('platform-id-1', '运维实例的首轮'));
  assert.notEqual(opsSession, oldSession);

  now += timeout / 2 + 1;
  const rolled = await submit(active, first, message('platform-id-2', '默认实例过期后的首轮'));
  assert.notEqual(rolled, oldSession);
  assert.notEqual(rolled, opsSession);
  assert.equal(await submit(active, second, message('platform-id-2', '仍在有效期的运维会话'), 1), opsSession);

  await active.fake.dispose();
  // 仅删除外层收据：尚未压缩的队列会重放旧消息，确保它抵达核心而不是被适配器拦下。
  rmSync(first.inbox.donePath);
  active = startCore(home);
  active.fake.makeSession(rolled, join(home, 'workspace'));
  const restarted = await mountWecom(active, 'wecom');
  for (let i = 0; i < 50 && restarted.inbox.pendingCount !== 0; i += 1) await setImmediate();
  assert.equal(restarted.inbox.pendingCount, 0);
  assert.deepEqual(await restarted.adapter.accept(firstEvent), { ok: true, duplicate: true });
  assert.equal(active.fake.prompts.length, 0, '核心持久收据阻止旧消息进入新会话');
  assert.equal(active.fake.creates.length, 0, '重投不触发换会话');
  assert.equal(await submit(active, restarted, message('platform-id-3', '重启后的新消息'), 1), rolled);
});
