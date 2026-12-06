import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deliverSegments } from '../src/final-delivery.js';

test('confirmed segments are skipped while a rate-limited continuation can be retried', async () => {
  const segments = [{ kind: 'text', text: 'one', status: 'pending' }, { kind: 'text', text: 'two', status: 'pending' }];
  const calls = [];
  let fail = true;
  const send = async (part) => {
    calls.push(part.text);
    assert.equal(part.status, 'sending');
    if (part.text === 'two' && fail) { fail = false; throw Object.assign(Error('limited'), { retryAfterMs: 5 }); }
    return { messageId: part.text };
  };
  let saved;
  const save = async () => { saved = structuredClone(segments); };
  await assert.rejects(deliverSegments({ segments, save, send }));
  assert.deepEqual(saved.map((part) => part.status), ['sent', 'pending']);
  await deliverSegments({ segments, save, send });
  assert.deepEqual(calls, ['one', 'two', 'two']);
  assert.deepEqual(saved.map((part) => part.status), ['sent', 'sent']);
});

test('unknown sends are held for review while interrupted edits can safely target the same message', async () => {
  let calls = 0;
  const parts = [{ kind: 'text', text: 'final', status: 'pending' }];
  const save = async () => {};
  await assert.rejects(deliverSegments({ segments: parts, save, send: async () => { calls++; throw Error('no acknowledgement'); } }));
  assert.equal(parts[0].status, 'unknown');
  await assert.rejects(deliverSegments({ segments: parts, save, send: async () => { calls++; } }));
  assert.equal(calls, 1);
  const edit = [{ kind: 'text', text: 'final', editId: 'known', status: 'sending' }];
  await deliverSegments({ segments: edit, save, send: async () => ({ messageId: 'known' }) });
  assert.equal(edit[0].status, 'sent');
});


test("published 'no' 视为可安全重发，published 'unknown' 必须人工核对", async () => {
  const save = async () => {};
  const notSent = [{ kind: 'text', text: 'a', status: 'pending' }];
  await assert.rejects(deliverSegments({ segments: notSent, save, send: async () => { throw Object.assign(Error('rejected'), { published: 'no' }); } }));
  assert.equal(notSent[0].status, 'pending');
  assert.equal(notSent[0].error, '平台拒绝（未发布）');

  const uncertain = [{ kind: 'text', text: 'b', status: 'pending' }];
  await assert.rejects(deliverSegments({ segments: uncertain, save, send: async () => { throw Object.assign(Error('timeout'), { published: 'unknown' }); } }));
  assert.equal(uncertain[0].status, 'unknown');
  assert.equal(uncertain[0].error, '平台回执未确认');
});

test('遗留 telegramCode 只有 4xx 才算未发布，5xx 视为回执未确认', async () => {
  const saved = async () => {};
  const rejectedPart = { kind: 'text', text: 'x', status: 'pending' };
  await assert.rejects(deliverSegments({ segments: [rejectedPart], save: saved, send: async () => { throw Object.assign(Error('bad request'), { telegramCode: 400 }); } }));
  assert.equal(rejectedPart.status, 'pending');
  assert.equal(rejectedPart.error, '平台拒绝 · 400');

  const serverPart = { kind: 'text', text: 'y', status: 'pending' };
  await assert.rejects(deliverSegments({ segments: [serverPart], save: saved, send: async () => { throw Object.assign(Error('bad gateway'), { telegramCode: 502 }); } }));
  assert.equal(serverPart.status, 'unknown', '5xx 可能已经落库，绝不能盲目重发');
  assert.equal(serverPart.error, '平台回执未确认');
});

test('published 字段优先于旧字段：显式 unknown 不会被 editId 或限流降级成可重发', async () => {
  const parts = [{ kind: 'text', text: 'z', editId: 'known-message', status: 'pending' }];
  await assert.rejects(deliverSegments({ segments: parts, save: async () => {}, send: async () => {
    throw Object.assign(Error('gateway'), { published: 'unknown', retryAfterMs: 1000 });
  } }));
  assert.equal(parts[0].status, 'unknown');
});

test("相册回执未知时不得拆分成单条重发", async () => {
  const segments = [{ kind: 'album', files: [{ path: 'a.png' }, { path: 'b.png' }], status: 'pending' }];
  let calls = 0;
  await assert.rejects(deliverSegments({ segments, save: async () => {}, send: async () => {
    calls += 1;
    throw Object.assign(Error('gateway'), { telegramCode: 400, published: 'unknown' });
  } }));
  assert.equal(calls, 1, '只发一次：published unknown 不能降级重发');
  assert.equal(segments.length, 1, '不得拆分成单条');
  assert.equal(segments[0].status, 'unknown');
});

test('显式 published=no 的 400 相册仍拆分成单条重发', async () => {
  const segments = [{ kind: 'album', files: [{ path: 'a.png' }, { path: 'b.png' }], status: 'pending' }];
  const sent = [];
  await deliverSegments({ segments, save: async () => {}, send: async (part) => {
    if (part.kind === 'album') throw Object.assign(Error('unsupported group'), { telegramCode: 400, published: 'no' });
    sent.push(part.path);
    return { messageId: part.path };
  } });
  assert.deepEqual(sent, ['a.png', 'b.png']);
});

test('遗留 telegramCode 非 4xx（0 / 500 / NaN / 非数值）判为回执未确认', async () => {
  for (const code of [0, 500, Number.NaN, 'abc']) {
    const part = { kind: 'text', text: 'x', status: 'pending' };
    await assert.rejects(deliverSegments({ segments: [part], save: async () => {}, send: async () => {
      throw Object.assign(Error('rejected'), { telegramCode: code });
    } }));
    assert.equal(part.status, 'unknown', 'telegramCode=' + String(code));
    assert.equal(part.error, '平台回执未确认');
  }
});
test('a rejected album is replaced by individually tracked media operations', async () => {
  const segments = [{ kind: 'album', files: [{ path: 'a.png' }, { path: 'b.png' }], status: 'pending' }];
  const sent = [];
  await deliverSegments({ segments, save: async () => {}, send: async (part) => {
    if (part.kind === 'album') throw Object.assign(Error('unsupported group'), { telegramCode: 400 });
    sent.push(part.path);
    return { messageId: part.path };
  } });
  assert.deepEqual(sent, ['a.png', 'b.png']);
  assert.deepEqual(segments.map((part) => part.status), ['sent', 'sent']);
});
