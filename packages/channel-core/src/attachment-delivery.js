import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

/** @typedef {import('./final-delivery.js').Segment} Segment */

/** Only an unchanged, regular, locally available artifact can be retried. The first
 * send still belongs to the adapter (including bridges with non-local paths).
 * @param {string} path */
async function digest(path) {
  if (!isAbsolute(path)) return;
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > 50 * 1024 * 1024) return;
      const hash = createHash('sha256');
      for await (const bytes of file.createReadStream({ autoClose: false, end: stat.size })) hash.update(bytes);
      return hash.digest('hex');
    } finally { await file.close(); }
  } catch { return; }
}

/** Non-Telegram adapters finish the entire body before publishing any files.
 * Persist each operation separately: a failed attachment must neither invalidate
 * the body receipt nor turn the whole reply into a successful final.
 * @param {{segments:Segment[], save:()=>Promise<void>, retry:boolean,
 *   chat:import('./protocol.js').ChatRef, adapter:import('./protocol.js').ChannelAdapter,
 *   pacer:import('./rate-limit.js').ChatPacer, key:string}} input */
export async function sendDocuments({ segments, save, retry, chat, adapter, pacer, key }) {
  const send = adapter.sendDocument?.bind(adapter);
  if (!send) return;
  for (const part of segments) {
    const path = part.path;
    if (part.kind !== 'file' || !path || part.status !== 'pending') continue;
    if (retry && (!part.sha256 || adapter.capabilities?.documentRetry !== true)) continue;
    if (!retry && part.ownerId && adapter.capabilities?.documentRetry === true) part.sha256 = await digest(path);
    part.status = 'sending';
    await save();
    try {
      const result = await pacer.run(key, async (attempt) => {
        if ((retry || attempt > 0) && (adapter.capabilities?.documentRetry !== true || !part.sha256 || await digest(path) !== part.sha256)) {
          throw Object.assign(Error('附件不可用或内容已变更'), { published: 'no', code: 'WECOM_DOCUMENT_CHANGED' });
        }
        try {
          return await send(chat, { path, ...(part.caption === undefined ? {} : { caption: part.caption }),
            ...(part.proactive ? { proactive: true } : {}), ...(part.sha256 ? { sha256: part.sha256 } : {}) });
        } catch (error) {
          // A retry hint alone does not prove the platform rejected this document.
          if (/** @type {any} */ (error)?.published === 'no') throw error;
          throw Object.assign(Error('附件回执未确认'), { published: 'unknown' });
        }
      });
      part.status = 'sent';
      if (result?.messageId) part.messageId = result.messageId;
      delete part.error;
    } catch (error) {
      const failure = /** @type {any} */ (error);
      part.status = failure?.published === 'no' ? 'pending' : 'unknown';
      if (failure?.code === 'WECOM_DOCUMENT_CHANGED') delete part.sha256;
      part.error = part.status === 'unknown' ? '平台回执未确认' : part.sha256 ? '明确未送达' : '无法核验原附件，不续发';
    }
    if (part.status !== 'pending' || !part.sha256) {
      delete part.path;
      delete part.caption;
      delete part.sha256;
    }
    await save();
  }
}
