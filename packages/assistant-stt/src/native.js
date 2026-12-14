import { execFile } from 'node:child_process';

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

/**
 * Preserve the original attachment. Standard recordings need no process;
 * Telegram Opus and WeCom AMR need a local conversion to the host WAV format.
 * @param {Uint8Array} bytes @param {AbortSignal} signal
 */
export async function asWave(bytes, signal) {
  const audio = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (audio.length >= 46 && audio.length % 2 === 0 &&
      audio.subarray(0, 44).equals(waveHeader(audio.length - 44))) return audio;
  /** @type {Buffer} */
  const pcm = await new Promise((resolve, reject) => {
    // Only pipes: no network or local files referenced by playlist metadata.
    const child = execFile('ffmpeg', [
      '-nostdin', '-loglevel', 'error', '-protocol_whitelist', 'pipe', '-i', 'pipe:0',
      '-map', '0:a:0', '-ar', '16000', '-ac', '1', '-f', 's16le', 'pipe:1'
    ], { signal, encoding: 'buffer', maxBuffer: 8 * 1024 * 1024 - 44 },
    (error, stdout) => error ? reject(error) : resolve(stdout));
    child.stdin?.on('error', reject).end(audio);
  });
  if (!pcm.length || pcm.length % 2) throw new Error('无效的音频数据');
  return Buffer.concat([waveHeader(pcm.length), pcm]);
}
