import { execFile } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { basename } from 'node:path';

/**
 * 语音转写（设计文档 §7.7）。零三方依赖：HTTP 走 Node 内建 `fetch` + `FormData` + `Blob`，
 * 本地命令走 `execFile`（**不经过 shell**，参数逐项传递）。
 *
 * 现有 Provider 补充，由环境变量选择（HTTP 优先）。原生转写选择见 native.js：
 * - `DSH_ASSISTANT_STT_URL`：OpenAI 兼容的 multipart 转写接口（`/audio/transcriptions` 形状）；
 * - `DSH_ASSISTANT_STT_CMD`：本地可执行文件，音频路径作为**最后一个参数**传入，stdout 即转写结果。
 *
 * enabled 仅表示补充 Provider 配置；native 独立启用 DSH 转写。
 */

/** 默认超时：转写是同步阻塞入站的，卡住比失败更糟。 */
export const DEFAULT_STT_TIMEOUT_MS = 60000;

/** OpenAI 兼容接口的默认模型名；本地服务通常也接受它，或者用 env 覆盖。 */
export const DEFAULT_STT_MODEL = 'whisper-1';

/**
 * @typedef {object} SttConfig
 * @property {boolean} enabled
 * @property {boolean} [native]
 * @property {string} [ffmpeg]
 * @property {'http'|'cmd'} mode
 * @property {string} [url]
 * @property {string} [apiKey]
 * @property {string} model
 * @property {string} [language]
 * @property {string[]} [command] 命令模式：argv（第 0 项是可执行文件）
 * @property {number} timeoutMs
 */

/**
 * 解析 STT 配置。写错的值**抛出**而不是静默关闭：
 * 转写失败时用户会以为自己发了条空消息，配置错误必须让人看见。
 * @param {NodeJS.ProcessEnv} [env]
 * @param {Record<string, unknown>} [raw]
 * @returns {SttConfig}
 */
export function resolveSttConfig(env = process.env, raw = {}) {
  const native = raw.native ?? env.DSH_ASSISTANT_STT_NATIVE;
  const speech = {
    native: native === true || native === '1' || native === 'true',
    ffmpeg: stringOrUndefined(raw.ffmpeg) ?? stringOrUndefined(env.DSH_ASSISTANT_STT_FFMPEG)
  };
  const url = stringOrUndefined(raw.url) ?? stringOrUndefined(env.DSH_ASSISTANT_STT_URL);
  const commandText = stringOrUndefined(raw.command) ?? stringOrUndefined(env.DSH_ASSISTANT_STT_CMD);
  const model = stringOrUndefined(raw.model) ?? stringOrUndefined(env.DSH_ASSISTANT_STT_MODEL) ?? DEFAULT_STT_MODEL;
  const apiKey = stringOrUndefined(raw.apiKey) ?? stringOrUndefined(env.DSH_ASSISTANT_STT_API_KEY);
  const language = stringOrUndefined(raw.language) ?? stringOrUndefined(env.DSH_ASSISTANT_STT_LANGUAGE);
  const timeoutMs = positiveInt(raw.timeoutMs ?? env.DSH_ASSISTANT_STT_TIMEOUT_MS, DEFAULT_STT_TIMEOUT_MS, 'DSH_ASSISTANT_STT_TIMEOUT_MS');

  if (url !== undefined) {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error('assistant-stt: DSH_ASSISTANT_STT_URL 不是合法 URL：' + JSON.stringify(url));
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('assistant-stt: DSH_ASSISTANT_STT_URL 必须是 http(s) 地址：' + JSON.stringify(url));
    }
    return {
      ...speech, enabled: true,
      mode: 'http',
      url,
      ...(apiKey === undefined ? {} : { apiKey }),
      model,
      ...(language === undefined ? {} : { language }),
      timeoutMs
    };
  }

  if (commandText !== undefined) {
    const command = splitCommand(commandText);
    if (command.length === 0) throw new Error('assistant-stt: DSH_ASSISTANT_STT_CMD 不能为空');
    return { ...speech, enabled: true, mode: 'cmd', command, model, ...(language === undefined ? {} : { language }), timeoutMs };
  }

  return { ...speech, enabled: false, mode: 'http', model, ...(language === undefined ? {} : { language }), timeoutMs };
}

/**
 * 把一行命令拆成 argv。支持单双引号，**不做**变量展开、通配符或管道：
 * 那些都会把一条配置变成 shell 注入面。
 * @param {string} text
 * @returns {string[]}
 */
export function splitCommand(text) {
  /** @type {string[]} */
  const argv = [];
  let current = '';
  let quote = '';
  let started = false;
  for (const char of text) {
    if (quote !== '') {
      if (char === quote) {
        quote = '';
        continue;
      }
      current += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      started = true;
      continue;
    }
    if (/\s/u.test(char)) {
      if (started) {
        argv.push(current);
        current = '';
        started = false;
      }
      continue;
    }
    current += char;
    started = true;
  }
  if (quote !== '') throw new Error('assistant-stt: DSH_ASSISTANT_STT_CMD 的引号没有闭合：' + JSON.stringify(text));
  if (started) argv.push(current);
  return argv;
}

/**
 * @typedef {object} TranscriptionResult
 * @property {string} [text]
 * @property {string} [error]
 */

/**
 * @typedef {object} Transcriber
 * @property {boolean} enabled
 * @property {'http'|'cmd'|'off'} mode
 * @property {(input: { path: string, mimeType?: string, name?: string }) => Promise<TranscriptionResult>} transcribe
 */

/**
 * 建一个转写器。两条路径都被超时与异常兜住：转写失败只降级，绝不让入站失败。
 * @param {object} deps
 * @param {SttConfig} deps.config
 * @param {{ info?: (m: string) => void, warn?: (m: string) => void }} [deps.logger]
 * @param {typeof fetch} [deps.fetchImpl] 测试注入
 * @param {typeof execFile} [deps.execFileImpl] 测试注入
 * @returns {Transcriber}
 */
export function createTranscriber({ config, logger, fetchImpl, execFileImpl }) {
  if (!config.enabled) {
    return { enabled: false, mode: 'off', transcribe: async () => ({ error: 'STT 未配置' }) };
  }
  const doFetch = fetchImpl ?? globalThis.fetch;
  const doExec = execFileImpl ?? execFile;

  /**
   * @param {{ path: string, mimeType?: string, name?: string }} input
   * @returns {Promise<TranscriptionResult>}
   */
  async function transcribe(input) {
    try {
      if (!statSync(input.path).isFile()) return { error: '音频文件不存在：' + input.path };
    } catch {
      return { error: '音频文件不存在：' + input.path };
    }
    try {
      const raw = config.mode === 'http'
        ? await transcribeHttp(config, input, doFetch)
        : await transcribeCommand(config, input, doExec);
      const text = parseTranscript(raw).trim();
      if (text === '') {
        logger?.warn?.('assistant-stt: 语音转写返回空文本（' + input.path + '）');
        return { error: '转写结果为空' };
      }
      logger?.info?.('assistant-stt: 语音转写完成（' + String(text.length) + ' 字符）');
      return { text };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger?.warn?.('assistant-stt: 语音转写失败：' + message);
      return { error: message };
    }
  }

  return { enabled: true, mode: config.mode, transcribe };
}

/**
 * OpenAI 兼容的 multipart 上传。凭据只在请求头里，不进入日志。
 * @param {SttConfig} config
 * @param {{ path: string, mimeType?: string, name?: string }} input
 * @param {typeof fetch} fetchImpl
 * @returns {Promise<string>}
 */
async function transcribeHttp(config, input, fetchImpl) {
  const bytes = readFileSync(input.path);
  const FormDataCtor = /** @type {any} */ (globalThis).FormData;
  const BlobCtor = /** @type {any} */ (globalThis).Blob;
  const form = new FormDataCtor();
  form.append('file', new BlobCtor([/** @type {any} */ (bytes)], { type: input.mimeType ?? 'audio/ogg' }), input.name ?? basename(input.path));
  form.append('model', config.model);
  if (config.language !== undefined) form.append('language', config.language);
  form.append('response_format', 'json');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeoutMs);
  timer.unref?.();
  try {
    const response = await fetchImpl(/** @type {string} */ (config.url), {
      method: 'POST',
      headers: {
        accept: 'application/json',
        ...(config.apiKey === undefined ? {} : { authorization: 'Bearer ' + config.apiKey })
      },
      body: form,
      signal: controller.signal
    });
    const raw = await response.text();
    if (!response.ok) throw new Error('STT 接口 HTTP ' + String(response.status) + '：' + clip(raw));
    return raw;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 本地命令：音频路径作为最后一个参数，stdout 即结果。`execFile` 不经过 shell。
 * @param {SttConfig} config
 * @param {{ path: string }} input
 * @param {typeof execFile} execFileImpl
 * @returns {Promise<string>}
 */
async function transcribeCommand(config, input, execFileImpl) {
  const argv = /** @type {string[]} */ (config.command);
  const [file, ...args] = argv;
  return await new Promise((resolve, reject) => {
    execFileImpl(file, [...args, input.path], { timeout: config.timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error !== null && error !== undefined) {
        reject(new Error('STT 命令失败：' + (String(stderr).trim() === '' ? error.message : clip(String(stderr)))));
        return;
      }
      resolve(String(stdout));
    });
  });
}

/**
 * 兼容三种常见返回：`{text}` JSON、`{result}` JSON、纯文本。
 * @param {string} raw
 * @returns {string}
 */
export function parseTranscript(raw) {
  const text = raw.trim();
  if (text === '') return '';
  if (text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text);
      if (typeof parsed?.text === 'string') return parsed.text;
      if (typeof parsed?.result === 'string') return parsed.result;
    } catch {
      /* 不是 JSON：当成纯文本 */
    }
  }
  return text;
}

/** @param {string} text @returns {string} */
function clip(text) {
  const trimmed = text.trim();
  return trimmed.length <= 200 ? trimmed : trimmed.slice(0, 200) + '…';
}

/** @param {unknown} value @returns {string | undefined} */
function stringOrUndefined(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

/**
 * @param {unknown} value
 * @param {number} fallback
 * @param {string} label
 * @returns {number}
 */
function positiveInt(value, fallback, label) {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = typeof value === 'number' ? value : Number(String(value));
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error('assistant-stt: ' + label + ' 必须是正整数，收到 ' + JSON.stringify(value));
  }
  return parsed;
}
