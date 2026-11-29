/**
 * 企业微信 / 桥接 JSON → 归一化入站事件（设计文档 §8.2）。
 *
 * 与 channel-telegram 的分工一致：这里只翻译方言，不判权限、不去重、不建会话。
 * 不认识的类型返回 \`{ unsupported: true, rawId }\`，适配器只记日志。
 */

/** 企业微信"消息"类型到附件 kind 的映射。 */
const ATTACHMENT_KINDS = { image: 'photo', voice: 'voice', video: 'video', file: 'document' };

/**
 * @typedef {object} NormalizeContext
 * @property {string} channel
 * @property {string} account
 * @property {number} [receivedAt]
 */

/**
 * 归一化企业微信回调消息（已解密的 XML 字段）。
 * @param {Record<string, string>} fields
 * @param {NormalizeContext} context
 * @returns {import('@junjiangao/channel-core').InboundEvent | { unsupported: true, rawId: string }}
 */
export function normalizeWecomMessage(fields, { channel, account, receivedAt = Date.now() }) {
  const msgType = (fields.MsgType ?? '').toLowerCase();
  const from = fields.FromUserName ?? '';
  const rawId = fields.MsgId ?? (fields.CreateTime === undefined ? '' : fields.CreateTime + '-' + from);
  if (from === '' || rawId === '') return { unsupported: true, rawId: rawId === '' ? 'unknown' : rawId };
  if (msgType === '' || msgType === 'event') return { unsupported: true, rawId };

  /** @type {import('@junjiangao/channel-core').AttachmentRef[]} */
  const attachments = [];
  let text = '';
  if (msgType === 'text') {
    text = fields.Content ?? '';
  } else if (ATTACHMENT_KINDS[/** @type {keyof typeof ATTACHMENT_KINDS} */ (msgType)] !== undefined) {
    const kind = /** @type {{ image: 'photo', voice: 'voice', video: 'video', file: 'document' }} */ (ATTACHMENT_KINDS)[/** @type {'image'|'voice'|'video'|'file'} */ (msgType)];
    const mediaId = fields.MediaId ?? '';
    if (mediaId === '') return { unsupported: true, rawId };
    attachments.push({
      kind,
      fileId: mediaId,
      ...(msgType === 'file' && fields.FileName !== undefined ? { name: fields.FileName } : {}),
      ...(msgType === 'voice' && fields.Format !== undefined ? { name: 'voice.' + fields.Format } : {}),
      ...(fields.FileSize === undefined ? {} : { size: Number(fields.FileSize) || 0 })
    });
    // 企业微信可开启"语音识别"，回调里会带 Recognition。直接当正文用，
    // 但仍保留音频附件；core 见到已有 transcript 的附件就不会再跑 STT（避免重复）。
    if (msgType === 'voice' && (fields.Recognition ?? '').trim() !== '') {
      const voice = attachments[0];
      if (voice !== undefined) voice.transcript = fields.Recognition.trim();
    }
  } else {
    return { unsupported: true, rawId };
  }

  const createTime = Number(fields.CreateTime);
  return {
    channel,
    account,
    rawId,
    userId: from,
    // 企业微信自建应用是"应用 ↔ 成员"的一对一通道：聊天标识就用成员 UserID。
    chatId: from,
    chatType: 'private',
    kind: 'message',
    text,
    ...(attachments.length === 0 ? {} : { attachments }),
    nextCursor: Number.isFinite(createTime) && createTime > 0 ? createTime * 1000 : receivedAt,
    receivedAt
  };
}

/**
 * 归一化桥接进程 / 占位符传输给的简化 JSON。
 *
 * 形状（与 \`sim/inbox.jsonl\` 一致）：
 * \`\`\`json
 * { "id": "m-1", "userId": "zhangsan", "chatId": "zhangsan", "text": "你好",
 *   "attachments": [{ "kind": "voice", "url": "http://127.0.0.1:9000/a.amr" }] }
 * \`\`\`
 * @param {any} json
 * @param {NormalizeContext} context
 * @returns {import('@junjiangao/channel-core').InboundEvent | { unsupported: true, rawId: string }}
 */
export function normalizeBridgeMessage(json, { channel, account, receivedAt = Date.now() }) {
  const userId = typeof json?.userId === 'string' ? json.userId : '';
  const rawId = typeof json?.id === 'string' && json.id !== '' ? json.id : '';
  if (userId === '' || rawId === '') return { unsupported: true, rawId: rawId === '' ? 'unknown' : rawId };
  /** @type {import('@junjiangao/channel-core').AttachmentRef[]} */
  const attachments = [];
  for (const attachment of Array.isArray(json?.attachments) ? json.attachments : []) {
    const kind = attachment?.kind;
    if (kind !== 'photo' && kind !== 'voice' && kind !== 'audio' && kind !== 'video' && kind !== 'document') continue;
    const url = typeof attachment.url === 'string' ? attachment.url : undefined;
    if (url === undefined) continue;
    attachments.push({
      kind,
      // 桥接进程给的是可下载 URL：下载阶段把它当作 fileId 直接取。
      fileId: url,
      ...(typeof attachment.name === 'string' ? { name: attachment.name } : {}),
      ...(typeof attachment.transcript === 'string' && attachment.transcript.trim() !== '' ? { transcript: attachment.transcript.trim() } : {})
    });
  }
  const text = typeof json?.text === 'string' ? json.text : '';
  const ts = Number(json?.ts);
  return {
    channel,
    account,
    rawId,
    userId,
    chatId: typeof json?.chatId === 'string' && json.chatId !== '' ? json.chatId : userId,
    chatType: 'private',
    kind: 'message',
    text,
    ...(attachments.length === 0 ? {} : { attachments }),
    nextCursor: Number.isFinite(ts) && ts > 0 ? ts : receivedAt,
    receivedAt
  };
}
