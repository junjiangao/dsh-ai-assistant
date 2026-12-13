import assert from 'node:assert/strict';
import { it } from 'node:test';
import { normalizeWecomMessage } from '../src/normalize.js';

it('application voice keeps the original media next to the transcript', () => {
  assert.deepEqual(normalizeWecomMessage({ MsgId:'4', MsgType:'voice', FromUserName:'alice',
    MediaId:'media', Recognition:' hello ', Format:'amr', CreateTime:'25' }), {
    id:'4', sender:{ id:'alice' }, chat:{ id:'alice', type:'direct' }, time:25000,
    text:'hello', referrer:{transcribedAudio:[1]}, attachments:[{ kind:'audio', fileId:'media', name:'voice.amr' }]
  });
});
