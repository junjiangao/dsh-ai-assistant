/** @typedef {{kind:'text'|'file'|'album',text?:string,path?:string,caption?:string,editId?:string,replyTo?:string|null,status:'pending'|'sending'|'sent'|'unknown',messageId?:string,messageIds?:string[],files?:Array<{path:string,caption?:string}>,error?:string,confirmedByOwner?:boolean,sha256?:string,ownerId?:string,proactive?:boolean}} Segment */

/** Persist each platform operation before starting it. Retrying an edit uses the same message id.
 * @param {{segments:Segment[],save:()=>Promise<void>,send:(part:Segment)=>Promise<{messageId:string}>}} options */
export async function deliverSegments({ segments, save, send }) {
  for (const part of segments) {
    if (part.status === 'sent') continue;
    if (part.status === 'unknown' || (part.status === 'sending' && !part.editId)) {
      part.status = 'unknown';
      await save();
      throw new Error('该分段的发送结果待核对');
    }
    part.status = 'sending';
    await save();
    try {
      const result = await send(part);
      if (typeof result?.messageId !== 'string') throw Object.assign(Error('缺少平台回执'), { published: 'unknown' });
      part.messageId = result.messageId;
      if ('messageIds' in result && Array.isArray(result.messageIds)) part.messageIds = result.messageIds;
      part.status = 'sent';
      delete part.error;
    } catch (error) {
      const failure = /** @type {any} */ (error);
      const code = failure?.telegramCode;
      const limited = Number.isFinite(failure?.retryAfterMs);
      // 投递结果只有两种可判定状态：'no'（平台明确没发出去，可以安全重发）与
      // 'unknown'（可能已经落库，必须人工核对后再续发）。
      //
      // 有效判定必须**只算一次**：显式 published 最高优先（'unknown' 不能被限流重试、
      // 相册拆分或发送降级绕过）；没有该字段时按旧字段推断，向后兼容：
      //  - retryAfterMs：限流，平台明确拒收 → 'no'；
      //  - part.editId：编辑同一个 message id 是幂等的，重试不会重复发消息 → 'no'；
      //  - 遗留 telegramCode：只有 400..499 是"明确拒绝"；0/5xx/非数值一律按未确认。
      const explicit = failure?.published;
      const state = explicit === 'no' || explicit === 'unknown' ? explicit
        : limited ? 'no'
          : part.editId !== undefined ? 'no'
            : isRejectedCode(code) ? 'no' : 'unknown';
      // 相册拆分也是重发：只有平台明确没收到时才允许把相册拆成单条。
      if (part.kind === 'album' && state === 'no' && code === 400 && part.files) {
        const index = segments.indexOf(part);
        segments.splice(index, 1, ...part.files.map((file) => ({ kind: /** @type {const} */ ('file'), path: file.path, caption: file.caption, status: /** @type {const} */ ('pending') })));
        await save();
        return await deliverSegments({ segments, save, send });
      }
      part.status = state === 'no' ? 'pending' : 'unknown';
      part.error = state === 'unknown' ? '平台回执未确认'
        : limited ? '平台限流'
          : code === undefined ? '平台拒绝（未发布）' : '平台拒绝 · ' + code;
      await save();
      throw error;
    }
    await save();
  }
}

/** 遗留字段 `telegramCode` 只有在 400..499 时才代表"平台明确拒绝"。 @param {unknown} code */
function isRejectedCode(code) {
  const value = Number(code);
  return Number.isFinite(value) && value >= 400 && value < 500;
}

/** @param {import('./protocol.js').ChannelAdapter} adapter @param {import('./protocol.js').ChatRef} chat
 * @param {import('./rate-limit.js').ChatPacer} pacer @param {string} key @param {Segment} part */
export async function sendSegment(adapter, chat, pacer, key, part) {
  if (part.replyTo !== undefined) chat = { ...chat, replyTo: part.replyTo };
  if (part.kind === 'album') {
    const send = adapter.sendAlbum;
    if (!send || !part.files) throw new Error('相册投递能力不可用');
    const files = part.files;
    return await pacer.run(key, () => send(chat, files));
  }
  if (part.kind === 'file') {
    const upload = adapter.sendDocument;
    const path = part.path;
    if (!upload || !path) throw new Error('文件投递能力不可用');
    return await pacer.run(key, () => upload(chat, { path, caption: part.caption }));
  }
  const options = {
    ...(adapter.splitFinal ? { markdown: true } : {}),
    ...(part.proactive ? { proactive: true } : {})
  };
  const messageId = part.editId;
  if (messageId) {
    await pacer.run(key, () => adapter.edit(chat, messageId, part.text ?? '', options));
    return { messageId };
  }
  return await pacer.run(key, () => adapter.send(chat, part.text ?? '', options));
}

/** A transport with native albums can combine only homogeneous photos or videos.
 * Other kinds remain individual, receipted uploads.
 * @param {Array<{path:string, description?:string}>} files
 * @param {boolean} albums
 * @returns {Segment[]} */
export function mediaSegments(files, albums) {
  const kinds = files.map(file => /\.(jpe?g|png|webp)$/iu.test(file.path) ? 'photo'
    : /\.(mp4|mov)$/iu.test(file.path) ? 'video' : 'file');
  const size = albums && kinds[0] !== 'file' && kinds.every(kind => kind === kinds[0]) ? 10 : 1;
  /** @type {Segment[]} */
  const segments = [];
  for (let offset = 0; offset < files.length; offset += size) {
    const group = files.slice(offset, offset + size).map(file => ({ path: file.path, caption: file.description }));
    segments.push(group.length === 1 ? { kind: 'file', ...group[0], status: 'pending' }
      : { kind: 'album', files: group, status: 'pending' });
  }
  return segments;
}
