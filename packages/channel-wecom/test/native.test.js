import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { it } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { encryptMessage } from '../src/crypto.js';
import { buildWecom } from '../src/platform.js';
import { buildXml } from '../src/xml.js';

const encodingAESKey = 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG';

function botFixture(appId) {
  const events = [], states = [], frames = [];
  let socket;
  class FakeSocket extends EventTarget {
    constructor() { super(); socket = this; }
    send(data) {
      const frame = JSON.parse(data);
      frames.push(frame);
      const body = { msgid: 'sent-' + frames.length };
      queueMicrotask(() => this.receive({ headers: frame.headers, errcode: 0, body }));
    }
    receive(data) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(data) })); }
    close() {}
  }
  const client = buildWecom({ appId, secret: JSON.stringify({ botSecret: 'fixture-' + appId }),
    options: {}, emit: async message => events.push(message), status: state => states.push(state) },
  { WebSocketImpl: FakeSocket });
  return {
    client, events, states, frames,
    async connect() {
      await client.start();
      socket.dispatchEvent(new Event('open'));
      await setImmediate();
    },
    message(body) { socket.receive({ cmd: 'aibot_msg_callback', headers: { req_id: 'request' }, body }); }
  };
}

it('each native smart bot subscribes with its own credential and reports only confirmed sends', async t => {
  const a = botFixture('one'), b = botFixture('two');
  t.after(() => Promise.all([a.client.stop(), b.client.stop()]));
  await Promise.all([a.connect(), b.connect()]);
  assert.deepEqual(a.frames[0].body, { bot_id: 'one', secret: 'fixture-one' });
  assert.deepEqual(b.frames[0].body, { bot_id: 'two', secret: 'fixture-two' });
  assert.deepEqual(a.states, ['online']);
  a.message({ msgid: 'm1', from: { userid: 'alice' }, chattype: 'group', chatid: 'room',
    msgtype: 'text', text: { content: '@one hello' } });
  assert.equal(a.events[0].text, 'hello');
  assert.equal(a.events[0].mentionsSelf, true);
  assert.deepEqual(a.events[0].chat, { id: 'room', type: 'group' });
  assert.equal(b.events.length, 0);
  assert.deepEqual(await a.client.send({ chat: a.events[0].chat }, { text: 'Hi!' }), [{ id: 'sent-2' }]);
  assert.equal(a.frames[1].cmd, 'aibot_send_msg');
  assert.equal(a.frames[1].body.chatid, 'room');
  assert.equal(a.frames[1].body.chat_type, 2);
  b.message({ msgid: 'm2', from: { userid: 'bob' }, msgtype: 'image',
    image: { url: 'https://wework.qpic.cn/media', aeskey: encodingAESKey } });
  const [image] = b.events[0].attachments;
  assert.equal(image.kind, 'img');
  assert.ok(image.id);
  assert.doesNotMatch(JSON.stringify(b.events[0]), /wework|abcdefghijklmnopqrstuvwxyz/);
  assert.equal(await a.client.readResource(image.id), undefined);
});

it('encrypted callback on loopback ACKs only after native intake; application mode needs no UI options', async t => {
  const gates = [Promise.withResolvers(), Promise.withResolvers()];
  const events = [], states = [];
  let listener;
  const serverFactory = callback => {
    listener = callback;
    return Object.assign(new EventEmitter(), {
      listen(port, host, done) {
        assert.equal(host, '127.0.0.1');
        assert.equal(port, 8789);
        done();
      },
      address: () => null
    });
  };
  const client = buildWecom({ appId: 'ww-corp:1000002', options: {},
    secret: JSON.stringify({ encodingAESKey, corpSecret: 'secret', token: 'token', port: 8789 }),
    status: state => states.push(state),
    async emit(event) { const gate = gates[events.length]; events.push(event); await gate.promise; }
  }, { serverFactory });
  t.after(() => client.stop());
  await client.start();
  assert.deepEqual(states, ['online']);
  function callback(id) {
    const { encrypt, msgSignature } = encryptMessage({ encodingAESKey, receiveId: 'ww-corp',
      message: buildXml({ FromUserName: 'alice', AgentID: '1000002', MsgId: id, MsgType: 'text', Content: 'hello' }) });
    const signature = msgSignature({ token: 'token', timestamp: '100', nonce: 'abc' });
    const request = Object.assign(new EventEmitter(), {
      method: 'POST', url: '/wecom/callback?timestamp=100&nonce=abc&msg_signature=' + signature
    });
    const response = { writeHead(status) { this.status = status; }, end(body) { this.body = body; } };
    listener(request, response);
    request.emit('data', Buffer.from(buildXml({ Encrypt: encrypt })));
    request.emit('end');
    return response;
  }

  const first = callback('m1');
  await setImmediate();
  assert.equal(first.status, undefined);
  assert.equal(events[0].id, 'm1');
  assert.deepEqual(events[0].chat, { id: 'alice', type: 'direct' });
  gates[0].resolve();
  await setImmediate();
  assert.equal(first.status, 200);
  assert.equal(first.body, 'success');
  const second = callback('m2');
  await setImmediate();
  gates[1].reject(new Error('intake unavailable'));
  await setImmediate();
  assert.equal(second.status, 500);
});

it('partial delivery retains known ids without inventing a missing receipt', async () => {
  let count = 0;
  const client = buildWecom({
    appId: 'ww-corp:1000002', secret: JSON.stringify({ encodingAESKey, corpSecret: 'secret', token: 'token' }),
    status() {}, async emit() {}
  }, {
    serverFactory: () => ({}),
    fetchImpl: async url => {
      if (url.includes('/gettoken')) return Response.json({ errcode: 0, access_token: 'token' });
      return Response.json(++count === 1 ? { errcode: 0, msgid: 'first' } : { errcode: 0 });
    }
  });
  await assert.rejects(client.send({ chat: { type: 'direct', id: 'alice' } }, { text: 'a'.repeat(2100) }),
    { published: 'unknown', parts: [{ id: 'first' }] });
  await client.stop();
});
