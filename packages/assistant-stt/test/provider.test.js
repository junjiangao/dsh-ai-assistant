import assert from 'node:assert/strict';
import {test} from 'node:test';
import {existsSync} from 'node:fs';
import {configuredProvider} from '../src/provider.js';

const audio = Buffer.from('524946462600000057415645666d74201000000001000100803e0000007d00000200100064617461020000000100', 'hex');
const signal = new AbortController().signal;

test('管理员选择本地命令作为 DSH Provider：直接传入临时音频路径，结束后删除', async () => {
  assert.equal(configuredProvider({}), undefined);
  const command = '"' + process.execPath + '" -e "const p=process.argv[1]; if(require(\'fs\').statSync(p).size===46) console.log(JSON.stringify({result:p}))"';
  const provider = configuredProvider({DSH_ASSISTANT_STT_CMD:command});
  assert.equal(provider.info.id,'assistant-command');
  assert.equal(provider.info.location,'host-local');
  const {text,audioSeconds} = await provider.transcribe({audio},signal);
  assert.match(text,/voice\.wav$/u);
  assert.equal(existsSync(text),false);
  assert.equal(audioSeconds,2 / 32000);
});

test('HTTP Provider 使用已有 multipart 字段，交给宿主选择，不在失败时切换到命令', async () => {
  let calls = 0;
  const provider = configuredProvider({
    DSH_ASSISTANT_STT_URL:'https://stt.invalid/transcribe',
    DSH_ASSISTANT_STT_LANGUAGE:'zh',
    DSH_ASSISTANT_STT_CMD:'unused'
  }, async (url,request) => {
    calls++;
    assert.equal(url.host,'stt.invalid');
    assert.equal(request.redirect,'error');
    assert.equal(request.body.get('language'),'zh');
    assert.equal(request.body.get('model'),'whisper-1');
    assert.equal(request.body.get('file').size,audio.length);
    return calls === 1 ? Response.json({text:'你好'}) : new Response('', {status:503});
  });
  assert.equal(provider.info.id,'assistant-http');
  assert.equal(provider.info.location,'cloud');
  assert.equal((await provider.transcribe({audio},signal)).text,'你好');
  await assert.rejects(provider.transcribe({audio},signal),/转写服务/u);
  assert.equal(calls,2);
});
