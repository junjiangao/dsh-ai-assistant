import { execFile } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';

/** Public DSH speechToText.snapshot() distinguishes service registration from
 * the selected provider's readiness. Never prepare a model from an IM callback.
 * @param {any} service
 */
function selection(service) {
  const missing = { available: false, ready: false, provider: undefined, location: undefined };
  if (!service?.snapshot || !service.resolve || !service.transcribe) return missing;
  const { selection, providers } = service.snapshot();
  const selected = providers.find((/** @type {any} */ row) => row.id === selection.providerId);
  return {
    available: true, provider: selection.providerId, location: selected?.location,
    ready: ['ready', 'standby', 'waking'].includes(selected?.preparation.phase)
  };
}

/** Canonical 16 kHz mono PCM16 required by DSH. Header lengths cannot be
 * streamed by ffmpeg, so wrap its bounded raw PCM output locally.
 * @param {number} size */
function waveHeader(size) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(16000, 24);
  header.writeUInt32LE(32000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(size + 36, 4);
  header.writeUInt32LE(size, 40);
  return header;
}

/** @param {Buffer} audio @param {string} executable @param {AbortSignal} signal */
async function decode(audio, executable, signal) {
  /** @type {Buffer} */
  const pcm = await new Promise((resolve, reject) => {
    // Only pipes: no network or local files referenced by playlist metadata.
    const child = execFile(executable, [
      '-nostdin', '-loglevel', 'error', '-protocol_whitelist', 'pipe', '-i', 'pipe:0',
      '-map', '0:a:0', '-ar', '16000', '-ac', '1', '-f', 's16le', 'pipe:1'
    ], { signal, encoding: 'buffer', maxBuffer: 8 * 1024 * 1024 - 44 },
    (error, stdout) => error ? reject(error) : resolve(stdout));
    child.stdin?.on('error', reject).end(audio);
  });
  if (!pcm.length || pcm.length % 2) throw new Error('无效的音频数据');
  return Buffer.concat([waveHeader(pcm.length), pcm]);
}

/**
 * Explicit IM opt-in is separate from enabling the Web microphone. Select
 * exactly one provider before transcription; do not reroute failed uploads.
 * @param {{config:import('./transcriber.js').SttConfig, speech:()=>any,
 *   fallback:import('./transcriber.js').Transcriber}} deps
 */
export function speechRoute({ config, speech, fallback }) {
  const status = () => {
    const native = { configured: !!config.native, ...selection(speech()) };
    const mode = native.configured && native.ready ? 'native' : fallback.mode;
    return { enabled: mode !== 'off', mode, native, fallback: fallback.mode };
  };

  /** @param {{path:string}} input */
  async function transcribe(input) {
    if (!config.native) return fallback.transcribe(input);
    const service = speech();
    const selected = selection(service);
    if (!selected.ready) return fallback.enabled ? fallback.transcribe(input) : { error: 'DSH 转写服务或提供方未就绪' };
    const signal = AbortSignal.timeout(config.timeoutMs);
    let detail = '无法读取语音附件';
    try {
      const info = await stat(input.path);
      if (!info.isFile()) return { error: detail };
      if (info.size > 16 * 1024 * 1024) return { error: '原生转写附件超过 16 MiB' };
      let audio = await readFile(input.path, { signal });
      if (audio.length < 46 || audio.length % 2 || !audio.subarray(0, 44).equals(waveHeader(audio.length - 44))) {
        if (!config.ffmpeg) return fallback.enabled ? fallback.transcribe(input) : { error: '原生转写需 16 kHz 单声道 PCM16 WAV 或配置 ffmpeg' };
        detail = '本地音频转换失败';
        audio = await decode(audio, config.ffmpeg, signal);
      }
      detail = 'DSH 语音转写失败';
      const spec = service.resolve({ audio, providerId: selected.provider, language: config.language });
      const result = await service.transcribe(spec, signal);
      const text = result.text.trim();
      return text ? { text } : { error: '转写结果为空' };
    } catch {
      // Provider messages, process stderr and local paths do not belong in IM.
      return { error: signal.aborted ? 'DSH 语音转写超时' : detail };
    }
  }

  return { status, transcribe };
}
