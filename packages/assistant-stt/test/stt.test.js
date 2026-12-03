import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createTranscriber, DEFAULT_STT_MODEL, parseTranscript, resolveSttConfig, splitCommand } from '../src/transcriber.js';

/** @param {string} bytes @returns {string} */
function audioFile(bytes = 'OggS-fake-voice') {
  const dir = mkdtempSync(join(tmpdir(), 'stt-'));
  const path = join(dir, 'voice.ogg');
  writeFileSync(path, bytes);
  return path;
}

/** @param {Record<string, string>} env */
const env = (env) => /** @type {any} */ (env);

describe('语音转写：配置', () => {
  it('没有任何配置时关闭', () => {
    const config = resolveSttConfig(env({}));
    assert.equal(config.enabled, false);
    assert.equal(config.model, DEFAULT_STT_MODEL);
  });

  it('HTTP 模式读取 URL / key / model / language，并允许 patch 覆盖 env', () => {
    const config = resolveSttConfig(env({
      DSH_ASSISTANT_STT_URL: 'http://127.0.0.1:8080/v1/audio/transcriptions',
      DSH_ASSISTANT_STT_API_KEY: 'k',
      DSH_ASSISTANT_STT_MODEL: 'whisper-large-v3',
      DSH_ASSISTANT_STT_LANGUAGE: 'zh'
    }));
    assert.equal(config.enabled, true);
    assert.equal(config.mode, 'http');
    assert.equal(config.url, 'http://127.0.0.1:8080/v1/audio/transcriptions');
    assert.equal(config.apiKey, 'k');
    assert.equal(config.model, 'whisper-large-v3');
    assert.equal(config.language, 'zh');
    assert.equal(resolveSttConfig(env({ DSH_ASSISTANT_STT_URL: 'http://a/x' }), { model: 'm' }).model, 'm');
  });

  it('命令模式解析成 argv；HTTP 与命令同时存在时 HTTP 优先', () => {
    const command = resolveSttConfig(env({ DSH_ASSISTANT_STT_CMD: 'whisper --model small --language zh' }));
    assert.equal(command.mode, 'cmd');
    assert.deepEqual(command.command, ['whisper', '--model', 'small', '--language', 'zh']);
    const both = resolveSttConfig(env({ DSH_ASSISTANT_STT_URL: 'http://a/x', DSH_ASSISTANT_STT_CMD: 'whisper' }));
    assert.equal(both.mode, 'http');
  });

  it('写错的配置直接抛错，不静默关闭', () => {
    assert.throws(() => resolveSttConfig(env({ DSH_ASSISTANT_STT_URL: 'not a url' })), /不是合法 URL/u);
    assert.throws(() => resolveSttConfig(env({ DSH_ASSISTANT_STT_URL: 'ftp://a/x' })), /http\(s\)/u);
    assert.throws(() => resolveSttConfig(env({ DSH_ASSISTANT_STT_CMD: 'whisper "unclosed' })), /引号没有闭合/u);
    assert.throws(() => resolveSttConfig(env({ DSH_ASSISTANT_STT_CMD: 'a', DSH_ASSISTANT_STT_TIMEOUT_MS: 'soon' })), /正整数/u);
  });

  it('命令拆分保留引号内的空格，不做变量展开与通配符', () => {
    assert.deepEqual(splitCommand('ffmpeg -i "a b.ogg" -f wav'), ['ffmpeg', '-i', 'a b.ogg', '-f', 'wav']);
    assert.deepEqual(splitCommand("sh -c 'echo hi'"), ['sh', '-c', 'echo hi']);
    assert.deepEqual(splitCommand('  a\t b  '), ['a', 'b']);
    assert.deepEqual(splitCommand('echo $HOME *'), ['echo', '$HOME', '*']);
  });
});

describe('语音转写：HTTP 模式', () => {
  it('用 multipart 上传文件与模型，Bearer 只出现在请求头', async () => {
    const path = audioFile();
    /** @type {any[]} */
    const calls = [];
    const transcriber = createTranscriber({
      config: resolveSttConfig(env({ DSH_ASSISTANT_STT_URL: 'http://stt.local/v1/audio/transcriptions', DSH_ASSISTANT_STT_API_KEY: 'secret', DSH_ASSISTANT_STT_LANGUAGE: 'zh' })),
      fetchImpl: async (/** @type {string} */ url, /** @type {any} */ init) => {
        calls.push({ url, init });
        return new Response(JSON.stringify({ text: '帮我看看这个方案' }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
    });
    assert.equal(transcriber.enabled, true);
    const result = await transcriber.transcribe({ path });
    assert.equal(result.text, '帮我看看这个方案');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'http://stt.local/v1/audio/transcriptions');
    assert.equal(calls[0].init.headers.authorization, 'Bearer secret');
    const form = /** @type {FormData} */ (calls[0].init.body);
    const file = /** @type {File} */ (form.get('file'));
    assert.equal(file.name, 'voice.ogg');
    assert.equal(await file.text(), 'OggS-fake-voice');
    assert.equal(form.get('model'), DEFAULT_STT_MODEL);
    assert.equal(form.get('language'), 'zh');
    assert.equal(form.get('response_format'), 'json');
  });

  it('接口报错、空文本、文件不存在都降级成 error，不抛异常', async () => {
    const path = audioFile();
    const failing = createTranscriber({
      config: resolveSttConfig(env({ DSH_ASSISTANT_STT_URL: 'http://stt.local/x' })),
      fetchImpl: async () => new Response('bad key', { status: 401 })
    });
    const failure = await failing.transcribe({ path });
    assert.match(failure.error ?? '', /HTTP 401/u);
    assert.match(failure.error ?? '', /bad key/u);

    const empty = createTranscriber({
      config: resolveSttConfig(env({ DSH_ASSISTANT_STT_URL: 'http://stt.local/x' })),
      fetchImpl: async () => new Response(JSON.stringify({ text: '   ' }), { status: 200 })
    });
    assert.match((await empty.transcribe({ path })).error ?? '', /转写结果为空/u);

    assert.match((await empty.transcribe({ path: '/nope/voice.ogg' })).error ?? '', /音频文件不存在/u);
  });

  it('解析 {text} / {result} / 纯文本三种返回', () => {
    assert.equal(parseTranscript('{"text":"你好"}'), '你好');
    assert.equal(parseTranscript('{"result":"你好"}'), '你好');
    assert.equal(parseTranscript(' 纯文本 '), '纯文本');
    assert.equal(parseTranscript('   '), '');
  });
});

describe('语音转写：命令模式', () => {
  it('音频路径作为最后一个参数，stdout 即结果，不走 shell', async () => {
    const path = audioFile();
    /** @type {any[]} */
    const calls = [];
    const transcriber = createTranscriber({
      config: resolveSttConfig(env({ DSH_ASSISTANT_STT_CMD: 'whisper --model small' })),
      execFileImpl: (/** @type {string} */ file, /** @type {string[]} */ args, /** @type {any} */ options, /** @type {any} */ callback) => {
        calls.push({ file, args, options });
        callback(null, '  本地转写结果  \n', '');
      }
    });
    const result = await transcriber.transcribe({ path });
    assert.equal(result.text, '本地转写结果');
    assert.equal(calls[0].file, 'whisper');
    assert.deepEqual(calls[0].args, ['--model', 'small', path]);
    assert.equal(calls[0].options.timeout, 60000);
  });

  it('命令失败时把 stderr 带进降级说明', async () => {
    const path = audioFile();
    const transcriber = createTranscriber({
      config: resolveSttConfig(env({ DSH_ASSISTANT_STT_CMD: 'whisper' })),
      execFileImpl: (/** @type {string} */ _file, /** @type {string[]} */ _args, /** @type {any} */ _options, /** @type {any} */ callback) => {
        callback(Object.assign(new Error('exit 1'), { code: 1 }), '', 'model not found');
      }
    });
    const result = await transcriber.transcribe({ path });
    assert.match(result.error ?? '', /STT 命令失败/u);
    assert.match(result.error ?? '', /model not found/u);
  });

  it('未配置时 transcribe 直接返回说明，不读文件', async () => {
    const transcriber = createTranscriber({ config: resolveSttConfig(env({})) });
    assert.equal(transcriber.enabled, false);
    assert.equal(transcriber.mode, 'off');
    assert.match((await transcriber.transcribe({ path: '/nope' })).error ?? '', /STT 未配置/u);
  });
});
