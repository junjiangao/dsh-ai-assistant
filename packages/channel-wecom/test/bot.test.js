import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { createWecomBotTransport } from '../src/bot-transport.js';
import { resolveWecomConfig } from '../src/config.js';

test('智能机器人以订阅和发送回执结算，只有授权用户能进入收件箱', async () => {
  const frames = [];
  let ws;
  class Socket extends EventTarget {
    constructor() {
      super();
      ws = this;
    }
    send(text) {
      const frame = JSON.parse(text);
      frames.push(frame);
      queueMicrotask(() => this.receive({ headers: frame.headers, errcode: 0 }));
    }
    receive(data) {
      this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(data) }));
    }
    close() {}
  }
  const config = resolveWecomConfig({}, {
    DSH_WECOM_MODE: 'bot', DSH_WECOM_BOT_ID: 'example', DSH_WECOM_BOT_SECRET: 'test-key',
    DSH_WECOM_ALLOWED_USERS: 'owner'
  });
  const accepted = [];
  const health = [];
  const transport = createWecomBotTransport({ config, WebSocketImpl: Socket });
  try {
    transport.start(async (event) => accepted.push(event), (state) => health.push(state));
    ws.dispatchEvent(new Event('open'));
    await setImmediate();
    assert.equal(health.at(-1).ok, true);
    assert.equal(frames[0].cmd, 'aibot_subscribe');
    for (const userid of ['other', 'owner']) {
      ws.receive({ cmd: 'aibot_msg_callback', headers: { req_id: 'request' },
        body: { msgid: 'message', chattype: 'single', from: { userid }, text: { content: '/status' } } });
    }
    assert.equal(accepted.length, 1);
    assert.equal(accepted[0].chatId, 'owner');
    assert.equal(accepted[0].text, '/status');
    const sent = await transport.sendMessage({ chatId: 'owner', text: '状态正常' });
    assert.equal(frames.at(-1).cmd, 'aibot_send_msg');
    assert.equal(sent.message_id, frames.at(-1).headers.req_id);
  } finally {
    transport.stop();
  }
});
