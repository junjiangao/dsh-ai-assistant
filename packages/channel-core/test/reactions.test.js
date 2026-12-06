import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createReactions } from '../src/reactions.js';

/** 等到条件成立（句柄的贴/撤都在微任务链上）。 */
async function eventually(check, label) {
  for (let index = 0; index < 50; index += 1) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  assert.fail('等待超时：' + String(label));
}

/** @param {{ messageId?: string, withoutTelegram?: boolean, text?: string }} [options] */
function event({ messageId = '99', withoutTelegram = false, text = '你好' } = {}) {
  return /** @type {any} */ ({
    channel: 'telegram',
    account: 'default',
    chatId: '42',
    userId: '7',
    text,
    ...(withoutTelegram ? {} : { telegram: { messageId } })
  });
}

describe('回执表情句柄', () => {
  it('贴 👀 与撤销挂在同一条链上，clear 幂等', async () => {
    /** @type {Array<string|null>} */
    const calls = [];
    const reactions = createReactions({
      adapterFor: () => ({ react: async (_chat, messageId, emoji) => { calls.push(emoji); assert.equal(messageId, '99'); } }),
      warn: () => {}
    });
    const handle = reactions.open(event());
    assert.ok(handle);
    await eventually(() => calls.length === 1, '贴 👀');
    handle.clear();
    void handle.clear();
    await eventually(() => calls.length === 2, '撤 👀');
    assert.deepEqual(calls, ['👀', null], '只撤一次，且永远在 👀 之后');
  });

  it('适配器已经取不到（解绑路由/撤销 owner）时仍能撤掉已发出的 👀', async () => {
    /** @type {Array<string|null>} */
    const calls = [];
    let available = true;
    const reactions = createReactions({
      adapterFor: () => (available ? { react: async (_chat, _id, emoji) => { calls.push(emoji); } } : undefined),
      warn: () => {}
    });
    const handle = /** @type {any} */ (reactions.open(event()));
    await eventually(() => calls.length === 1, '贴 👀');
    available = false;
    await handle.clear();
    assert.deepEqual(calls, ['👀', null], '句柄绑定了打开时的适配器，清理不依赖当前路由');
  });

  it('撤权后轮到执行时不补贴 👀，也不多发 null', async () => {
    /** @type {Array<string|null>} */
    const calls = [];
    let allowed = true;
    const reactions = createReactions({
      adapterFor: () => ({ react: async (_chat, _id, emoji) => { calls.push(emoji); } }),
      isAuthorized: () => allowed,
      warn: () => {}
    });
    const handle = /** @type {any} */ (reactions.open(event()));
    allowed = false;
    handle.clear();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(calls, [], '既没贴过也没撤过，平台完全看不到动作');
  });

  it('没有平台消息 id 或适配器不支持时不给句柄，贴失败只告警一次', async () => {
    const reactions = createReactions({ adapterFor: () => ({ react: async () => {} }), warn: () => {} });
    assert.equal(reactions.open(event({ withoutTelegram: true })), undefined);
    const unsupported = createReactions({ adapterFor: () => undefined, warn: () => {} });
    assert.equal(unsupported.open(event()), undefined);

    /** @type {string[]} */
    const warns = [];
    const failing = createReactions({ adapterFor: () => ({ react: async () => { throw new Error('nope'); } }), warn: (message) => warns.push(message) });
    failing.open(event());
    failing.open(event({ messageId: '100' }));
    await eventually(() => warns.length === 1, '告警一次');
    assert.match(warns[0], /入站回执表情失败/u);
  });

  it('closeChannel 之后 reopenChannel 恢复受理（同进程重注册）', async () => {
    /** @type {Array<string|null>} */
    const calls = [];
    const reactions = createReactions({
      adapterFor: () => ({ react: async (_chat, _id, emoji) => { calls.push(emoji); } }),
      warn: () => {}
    });
    await reactions.closeChannel('telegram');
    assert.equal(reactions.open(event()), undefined, '关闭中不建新句柄');
    reactions.reopenChannel('telegram');
    const handle = /** @type {any} */ (reactions.open(event()));
    assert.ok(handle, '重注册后恢复');
    await eventually(() => calls.length === 1, '贴 👀');
    await handle.clear();
    assert.deepEqual(calls, ['👀', null]);
  });

  it('clearUnauthorized / clearChannel 只清未领取的句柄', async () => {
    /** @type {Array<string|null>} */
    const calls = [];
    const reactions = createReactions({
      adapterFor: () => ({ react: async (_chat, messageId, emoji) => { calls.push(`${messageId}:${emoji}`); } }),
      warn: () => {}
    });
    const revoked = event({ messageId: '1', text: '撤权' });
    const kept = event({ messageId: '2', text: '保留' });
    const other = { ...event({ messageId: '3', text: '别的通道' }), channel: 'wecom' };
    reactions.track('s1', 'r1', /** @type {any} */ (reactions.open(revoked)), revoked);
    reactions.track('s2', 'r2', /** @type {any} */ (reactions.open(kept)), kept);
    reactions.track('s3', 'r3', /** @type {any} */ (reactions.open(other)), other);
    await eventually(() => calls.length === 3, '三条都贴了 👀');
    await reactions.clearUnauthorized((item) => item.text !== '撤权');
    await eventually(() => calls.length === 4, '撤掉撤权那条');
    assert.deepEqual(calls.slice(3), ['1:null']);
    assert.equal(reactions.size(), 2, '未命中的句柄留在注册表里');
    await reactions.clearChannel('wecom');
    await eventually(() => calls.length === 5, '撤掉通道那条');
    assert.deepEqual(calls.slice(4), ['3:null']);
    assert.equal(reactions.size(), 1);
  });
});
