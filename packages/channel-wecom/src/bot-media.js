import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename } from 'node:path';
import { decryptBotMedia } from './crypto.js';

const CHUNK_SIZE = 512 * 1024;
const MAX_BYTES = CHUNK_SIZE * 100;

/** @param {unknown} value */
function downloadUrl(value) {
  if (typeof value !== 'string' || !URL.canParse(value)) return undefined;
  const url = new URL(value);
  const host = url.hostname;
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return undefined;
  if (host === 'wework.qpic.cn' || host === 'work.weixin.qq.com' ||
      /^ww-aibot-[a-z0-9-]+-\d+\.cos\.[a-z0-9-]+\.myqcloud\.com$/u.test(host)) return url;
  return undefined;
}

/** @param {any} item @returns {import('./normalize.js').Resource | undefined} */
export function botAttachment(item) {
  const kind = item?.msgtype === 'image' ? 'img' : item?.msgtype === 'file' ? 'file'
    : item?.msgtype === 'voice' ? 'audio'
    : item?.msgtype === 'video' ? 'video' : undefined;
  if (kind === undefined) return undefined;
  const media = item[item.msgtype];
  if (downloadUrl(media?.url) === undefined || typeof media?.aeskey !== 'string' ||
      !/^[A-Za-z0-9+/]{43}=?$/u.test(media.aeskey)) return undefined;
  const name = typeof media.filename === 'string' ? media.filename : undefined;
  return { kind, fileId: JSON.stringify([media.url, media.aeskey]), ...(name ? { name } : {}) };
}

/** @param {string} fileId @param {number} timeoutMs @param {typeof fetch} fetchImpl */
export async function downloadBotFile(fileId, timeoutMs, fetchImpl) {
  const [rawUrl, key] = JSON.parse(fileId);
  const url = downloadUrl(rawUrl);
  if (url === undefined || typeof key !== 'string') throw new Error('channel-wecom: 智能机器人附件地址或密钥无效');
  const max = MAX_BYTES + 32;
  let response;
  try { response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'error' }); }
  catch { throw new Error('channel-wecom: 智能机器人附件请求失败或超时'); }
  if (!response.ok || response.body === null || Number(response.headers.get('content-length') ?? 0) > max) {
    await response.body?.cancel();
    throw new Error('channel-wecom: 智能机器人附件下载失败或大小超过上限');
  }
  const reader = response.body.getReader();
  /** @type {Buffer[]} */
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) {
        await reader.cancel();
        throw new Error('channel-wecom: 智能机器人附件超过大小上限');
      }
      chunks.push(Buffer.from(value));
    }
  } finally { reader.releaseLock(); }
  const bytes = decryptBotMedia(Buffer.concat(chunks), key);
  const disposition = response.headers.get('content-disposition') ?? '';
  const encodedName = /filename\*=UTF-8''([^;\s]+)/iu.exec(disposition)?.[1];
  let name = /filename="?([^";]+)"?/iu.exec(disposition)?.[1];
  if (encodedName !== undefined) {
    try { name = decodeURIComponent(encodedName); } catch { /* 可忽略无效文件名，二进制数据仍可用。 */ }
  }
  return { bytes, ...(name === undefined ? {} : { name }) };
}

/** @param {string} path */
async function readBoundedFile(path) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size < 1 || stat.size > MAX_BYTES) {
      // 本地前置校验：一个字节都没发出去。
      throw Object.assign(new Error('channel-wecom: 只能上传 1 字节至 50 MiB 的普通文件'), { published: /** @type {const} */ ('no') });
    }
    const bytes = Buffer.allocUnsafe(stat.size);
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) throw new Error('channel-wecom: 读取期间附件大小发生变化');
      offset += bytesRead;
    }
    return bytes;
  } finally { await handle.close(); }
}

/** @param {string} path @param {(cmd:string, body:object)=>Promise<{body?:any}>} request @param {string} [sha256] @param {string} [name] */
export async function uploadBotFile(path, request, sha256, name) {
  const bytes = await readBoundedFile(path);
  if (sha256 && createHash('sha256').update(bytes).digest('hex') !== sha256) {
    throw Object.assign(Error('channel-wecom: 附件内容已变更'), { published: 'no', code: 'WECOM_DOCUMENT_CHANGED' });
  }
  const totalChunks = Math.ceil(bytes.length / CHUNK_SIZE);
  const init = await request('aibot_upload_media_init', {
    type: 'file', filename: basename(name || path), total_size: bytes.length, total_chunks: totalChunks,
    md5: createHash('md5').update(bytes).digest('hex')
  });
  const uploadId = init.body?.upload_id;
  if (typeof uploadId !== 'string' || uploadId === '') throw new Error('channel-wecom: 上传初始化缺少素材上传 ID');
  for (let index = 0; index < totalChunks; index += 1) {
    await request('aibot_upload_media_chunk', {
      upload_id: uploadId, chunk_index: index,
      base64_data: bytes.subarray(index * CHUNK_SIZE, (index + 1) * CHUNK_SIZE).toString('base64')
    });
  }
  const complete = await request('aibot_upload_media_finish', { upload_id: uploadId });
  const mediaId = complete.body?.media_id;
  if (typeof mediaId !== 'string' || mediaId === '') throw new Error('channel-wecom: 上传完成回执缺少素材 ID');
  return mediaId;
}
