import assert from 'node:assert/strict';
import { test } from 'node:test';
import { apply } from '../src/index.js';

const wave = Buffer.from('524946462600000057415645666d74201000000001000100803e0000007d00000200100064617461020000000100', 'hex');
function mount({location = 'host-local', mode = 'auto', allowCloud, ready = true} = {}) {
  const trigger = {key:'bot|m', chat:{key:'bot|chat'}, seq:12};
  const info = {id:'selected', location, preparation:{phase:ready ? 'ready' : 'unprepared'}};
  const calls = [];
  let tool;
  const ctx = {
    inject(names, apply) { assert.ok(names.includes('speechToText')); apply(ctx); },
    effect:callback => callback(),
    tools:{register(value) { tool = value; }},
    assistantNativeIm:{currentTrigger:session => session === 's' ? trigger : undefined},
    im:{media:{async readFile(chat, id, signal, allow) {
      calls.push('read');
      assert.equal(chat, trigger.chat.key);
      assert.equal(id, '#12.1');
      assert.ok(signal instanceof AbortSignal);
      assert.equal(allow(trigger), true);
      return {ref:{message:trigger.key,kind:'audio'}, data:Buffer.from(wave)};
    }}},
    speechToText:{
      snapshot:() => ({selection:{providerId:info.id,mode}, providers:[info]}),
      resolve(request) {
        calls.push('resolve');
        assert.equal(request.providerId, info.id);
        assert.deepEqual(request.audio, wave);
        return {provider:{info}};
      },
      async transcribe(spec, signal) {
        calls.push('transcribe');
        assert.equal(spec.provider.info, info);
        assert.ok(signal instanceof AbortSignal);
        return {text:'  原生语音  '};
      }
    }
  };
  apply(ctx, {allowCloud});
  assert.equal(tool.name, 'assistant_transcribe_voice');
  assert.deepEqual(Object.keys(tool.parameters.properties), ['id']);
  return {calls, run:() => tool.execute({id:'#12.1'}, {agent:{session:{id:'s'}}, signal:new AbortController().signal})};
}

test('当前语音编号复用原生媒体和本地识别，不改附件或重新投递', async () => {
  const host = mount();
  assert.deepEqual(await host.run(), {text:'原生语音'});
  assert.deepEqual(host.calls, ['read','resolve','transcribe']);
});

test('未准备的提供方和自动选中的云端不会读取语音或回退', async () => {
  const local = mount({ready:false});
  await assert.rejects(local.run(), /准备语音/u);
  assert.deepEqual(local.calls, []);
  const cloud = mount({location:'cloud', allowCloud:true});
  await assert.rejects(cloud.run(), /显式选择/u);
  assert.deepEqual(cloud.calls, []);
});

test('云端同时需要 IM 明确开启和 DSH 显式选择', async () => {
  const host = mount({location:'cloud',mode:'explicit'});
  await assert.rejects(host.run(), /allowCloud/u);
  assert.deepEqual(host.calls, []);
  const enabled = mount({location:'cloud',mode:'explicit',allowCloud:true});
  assert.deepEqual(await enabled.run(), {text:'原生语音'});
});
