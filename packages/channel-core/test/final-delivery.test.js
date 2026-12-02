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
