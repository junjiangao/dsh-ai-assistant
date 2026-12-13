import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const maxBytes = 4 * 1024 * 1024;

/** Retain the administrator's quoted argv syntax; no shell or expansion.
 * @param {string} text */
function commandArgs(text) {
  const argv = [];
  let current = '', quote = '', started = false;
  for (const c of text) {
    if (quote) {
      if (c === quote) quote = '';
      else current += c;
    } else if (c === '"' || c === "'") {
      started = true;
      quote = c;
    } else if (/\s/u.test(c)) {
      if (started) argv.push(current);
      current = '';
      started = false;
    } else {
      current += c;
      started = true;
    }
  }
  if (started) argv.push(current);
  if (quote || !argv[0]) throw Error('assistant-stt: 请检查 DSH_ASSISTANT_STT_CMD 的可执行文件与引号');
  return argv;
}

/** @param {string[]} argv @param {Uint8Array} audio @param {AbortSignal} signal */
async function local(argv, audio, signal) {
  const dir = await mkdtemp(join(tmpdir(), 'assistant-stt-'));
  const path = join(dir, 'voice.wav');
  try {
    await writeFile(path, audio, {mode:0o600, signal});
    return (await run(argv[0], [...argv.slice(1), path], {
      signal, maxBuffer:maxBytes, encoding:'utf8', killSignal:'SIGKILL'
    })).stdout;
  } finally {
    await rm(dir, {recursive:true, force:true});
  }
}

/** @param {typeof fetch} request @param {URL} url @param {string} model
 * @param {string | undefined} key @param {string | undefined} language
 * @param {Uint8Array} audio @param {AbortSignal} signal */
async function http(request, url, model, key, language, audio, signal) {
  const body = new FormData();
  body.append('file', new Blob([Uint8Array.from(audio)], {type:'audio/wav'}), 'voice.wav');
  body.append('model', model);
  if (language) body.append('language', language);
  body.append('response_format', 'json');
  const headers = key ? {authorization:'Bearer ' + key} : undefined;
  const response = await request(url, {method:'POST', body, headers, redirect:'error', signal});
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw Error();
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > maxBytes) throw Error();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Only supply missing provider types via the DSH registry. Selection, cancellation
 * and readiness remain host-owned, with no fallback to an alternate endpoint.
 * @param {NodeJS.ProcessEnv} [env] @param {typeof fetch} [request] */
export function configuredProvider(env = process.env, request = globalThis.fetch) {
  const endpoint = env.DSH_ASSISTANT_STT_URL?.trim();
  const command = env.DSH_ASSISTANT_STT_CMD?.trim();
  if (!endpoint && !command) return;
  const model = env.DSH_ASSISTANT_STT_MODEL?.trim() || 'whisper-1';
  const key = env.DSH_ASSISTANT_STT_API_KEY?.trim();
  const language = env.DSH_ASSISTANT_STT_LANGUAGE?.trim();
  const timeout = Number(env.DSH_ASSISTANT_STT_TIMEOUT_MS?.trim() || 60000);
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 2147483647) throw Error('assistant-stt: 超时配置无效');
  const url = endpoint ? URL.parse(endpoint) : null;
  if (endpoint && (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password)) {
    throw Error('assistant-stt: 请检查 DSH_ASSISTANT_STT_URL');
  }
  const argv = url ? [] : commandArgs(command || '');
  return {
    info:{
      id:url ? 'assistant-http' : 'assistant-command',
      name:url ? 'Assistant HTTP' : 'Assistant Command',
      location:url ? 'cloud' : 'host-local',
      languages:['auto']
    },
    /** @param {{audio:Uint8Array}} input @param {AbortSignal} cancellation */
    async transcribe({audio}, cancellation) {
      const signal = AbortSignal.any([cancellation, AbortSignal.timeout(timeout)]);
      const start = performance.now();
      try {
        signal.throwIfAborted();
        const raw = url ? await http(request, url, model, key, language, audio, signal) : await local(argv, audio, signal);
        let text = raw.trim();
        if (text.startsWith('{')) {
          const parsed = JSON.parse(text);
          text = (parsed.text ?? parsed.result).trim();
        }
        return {text, audioSeconds:Math.max(audio.length - 44, 0) / 32000, inferenceSeconds:(performance.now() - start) / 1000};
      } catch {
        throw Error(signal.aborted ? '转写已中止' : '转写服务未返回有效结果');
      }
    }
  };
}
