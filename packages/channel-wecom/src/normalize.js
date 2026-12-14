/** @typedef {{fileId:string, kind:'img'|'audio'|'video'|'file', name?:string}} Resource */
/** @typedef {{id:string, unstableId?:boolean, chat:{id:string,type:'direct'|'group'}, sender:{id:string}, text:string, time:number, mentionsSelf?:boolean, referrer?:{transcribedAudio?:number[], groupRouting?:{messageId?:string,mentions:string[]}}, attachments?:Resource[]}} WecomMessage */

/**
 * Convert authenticated application callbacks to Satori fields. Transcripts
 * accompany, rather than replace, the original voice recording.
 * @param {Record<string,string>} fields
 * @returns {WecomMessage|undefined}
 */
export function normalizeWecomMessage(fields) {
  const type = fields.MsgType?.toLowerCase();
  const from = fields.FromUserName;
  const id = fields.MsgId || (fields.CreateTime && fields.CreateTime + '-' + from);
  if (!id || !from) return;
  /** @type {Resource[]} */
  const attachments = [];
  if (type !== 'text') {
    const kind = type === 'image' ? 'img' : type === 'voice' ? 'audio'
      : type === 'file' || type === 'video' ? type : undefined;
    if (!kind || !fields.MediaId) return;
    const name = type === 'voice' && fields.Format ? 'voice.' + fields.Format : fields.FileName;
    attachments.push({ kind, fileId: fields.MediaId, ...(name ? { name } : {}) });
  }
  return {
    id, ...(!fields.MsgId ? {unstableId:true} : {}), sender: { id: from }, chat: { id: from, type: 'direct' },
    text: type === 'text' ? fields.Content ?? '' : type === 'voice' ? fields.Recognition?.trim() ?? '' : '',
    ...(type === 'voice' && fields.Recognition?.trim() ? {referrer:{transcribedAudio:[1]}} : {}),
    time: Number(fields.CreateTime) * 1000 || Date.now(),
    ...(attachments.length ? { attachments } : {})
  };
}
