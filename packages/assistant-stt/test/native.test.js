import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createAssistantRuntime } from '@junjiangao/assistant-runtime';
import { startCore, inboundEvent } from '../../channel-core/test/support/core.js';
import { apply } from '../src/index.js';
import { speechRoute } from '../src/native.js';
import { resolveSttConfig } from '../src/transcriber.js';

const wav = Buffer.from('524946462600000057415645666d74201000000001000100803e0000007d00000200100064617461020000000100', 'hex');
function provider() {
  return {
    calls: 0,
    snapshot: () => ({ selection: { providerId: 'local' }, providers: [
      { id: 'local', location: 'host-local', preparation: { phase: 'ready' } }
    ] }),
    resolve(request) {
      assert.equal(request.providerId, 'local');
      assert.deepEqual(request.audio, wav);
      return { ...request, provider: 'pinned' };
    },
    async transcribe(spec, signal) {
      assert.equal(spec.provider, 'pinned');
      assert.ok(signal instanceof AbortSignal);
      this.calls++;
      return { text: '  原生语音  ' };
    }
  };
}

test('IM 复用实时选择的 DSH provider，原件保留且转写失败不改投', async t => {
  const { fake, core, host } = await startCore();
  t.after(() => fake.dispose());
  fake.ctx.provide('assistantRuntime', createAssistantRuntime({ home: fake.home, env: {} }));
  const service = provider();
  fake.ctx.provide('speechToText', service);
  apply(fake.ctx, { native: true, command: 'not-used' });
  const path = join(fake.home, 'voice.bin');
  writeFileSync(path, wav);
  const send = rawId => host.ingest(inboundEvent({ rawId, text: '', attachments: [{ kind: 'voice', path }] }));
  await send('first');
  assert.match(fake.prompts.at(-1).content[0].text, /原生语音/u);
  assert.match((await core.status()).语音转写, /DSH local.*cmd/u);
  assert.equal(service.calls, 1);
  service.transcribe = async () => { throw new Error('private diagnostic'); };
  await send('second');
  const text = fake.prompts.at(-1).content[0].text;
  assert.match(text, /DSH 语音转写失败.*音频文件已保留/u);
  assert.doesNotMatch(text, /private diagnostic|not-used/u);
  assert.deepEqual(readFileSync(path), wav);
});

test('仅有 Web 语音不等于 IM 允许上传；缺少 DSH 或未知格式时只走显式配置', async () => {
  const path = join(mkdtempSync(join(tmpdir(), 'audio-')), 'voice.ogg');
  writeFileSync(path, 'OggS-fixture');
  const service = provider();
  const fallback = { enabled: true, mode: 'cmd', transcribe: async () => ({ text: '补充' }) };
  const legacy = speechRoute({ config: resolveSttConfig({}), speech: () => service, fallback });
  assert.equal(legacy.status().native.configured, false);
  assert.equal(legacy.status().mode, 'cmd');
  const config = resolveSttConfig({ DSH_ASSISTANT_STT_NATIVE: '1' });
  const route = speechRoute({ config, speech: () => service, fallback });
  assert.equal(route.status().mode, 'native');
  assert.deepEqual(await route.transcribe({ path }), { text: '补充' });
  const missing = speechRoute({ config, speech: () => undefined, fallback });
  assert.equal(missing.status().native.available, false);
  assert.deepEqual(await missing.transcribe({ path }), { text: '补充' });
  assert.equal(service.calls, 0);
});

test('本机解码只读原件，输出封装成规范 PCM WAV 后由 DSH 转写', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'speech-'));
  const path = join(dir, 'voice.ogg'), ffmpeg = join(dir, 'local-decoder');
  writeFileSync(path, 'OggS-fixture');
  writeFileSync(ffmpeg, '#!/bin/sh\ncat >/dev/null\nprintf "\\001\\000"\n', { mode: 0o700 });
  const service = provider();
  const config = resolveSttConfig({}, { native: true, ffmpeg });
  const route = speechRoute({ config, speech: () => service, fallback: { enabled: false, mode: 'off' } });
  assert.deepEqual(await route.transcribe({ path }), { text: '原生语音' });
  assert.equal(readFileSync(path, 'utf8'), 'OggS-fixture');
});
