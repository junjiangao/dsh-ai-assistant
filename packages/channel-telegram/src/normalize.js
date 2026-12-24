// Telegram Bot API → DSH IM；协议范围外的权限、命令、会话都由宿主处理。

/**
 * General 话题在 Telegram 里可能没有 `message_thread_id`；项目约定把它归一为 `'1'`，
 * 这样 `(chat_id, thread_id)` 才能稳定地当会话键（发送时再把 `'1'` 转回 `None`）。
 * @param {any} message
 * @returns {string | undefined}
 */
export function threadIdOf(message) {
  if (message?.is_topic_message === true || message?.chat?.is_forum) return String(message.message_thread_id ?? 1);
  if (message?.message_thread_id === undefined || message.message_thread_id === null) return undefined;
  return String(message.message_thread_id);
}

/**
 * 发送方向：General（`'1'`）必须转成"不传 thread_id"，否则 Telegram 会把它当成另一个话题。
 * @param {string | undefined} threadId
 * @param {boolean} [privateChat]
 * @returns {number | undefined}
 */
export function threadForSend(threadId, privateChat = false) {
  if (threadId === undefined || threadId === '' || (threadId === '1' && !privateChat)) return undefined;
  const numeric = Number(threadId);
  return Number.isSafeInteger(numeric) && numeric > 0 ? numeric : undefined;
}

/**
 * 发送方向（typing 等）：与 {@link threadForSend} 相反，General（`'1'`）**必须**保留。
 * Telegram 的 sendChatAction 只有在带 `message_thread_id=1` 时才会显示在 General 上，
 * 而 sendMessage 传 1 反而会报错——两条路径故意不对称。
 * @param {string | undefined} threadId
 * @returns {number | undefined}
 */
export function threadForAction(threadId) {
  if (threadId === undefined || threadId === '') return undefined;
  const numeric = Number(threadId);
  return Number.isSafeInteger(numeric) && numeric > 0 ? numeric : undefined;
}

/**
 * @typedef {{ kind: 'photo'|'document'|'voice'|'audio'|'video', name?: string, size?: number, fileId?: string, mime?:string }} NormalizedAttachment
 */

/**
 * 引用文本：Bot API 7.0+ 的局部引用（`message.quote`）优先，
 * 其次整条被回复消息的正文，最后是它的说明文字——引用图片/文件时才是唯一可读的部分。
 * @param {any} message
 * @returns {string | undefined}
 */
function quotedTextOf(message) {
  const partial = message?.quote?.text;
  if (typeof partial === 'string' && partial.trim() !== '') return partial.slice(0, 2000);
  const replied = message?.reply_to_message;
  if (typeof replied?.text === 'string' && replied.text.trim() !== '') return replied.text.slice(0, 2000);
  if (typeof replied?.caption === 'string' && replied.caption.trim() !== '') return replied.caption.slice(0, 2000);
  return undefined;
}

/** @param {{ username?: string, first_name?: string, last_name?: string } | undefined} user @returns {string | undefined} */
function displayNameOf(user) {
  if (typeof user?.username === 'string' && user.username !== '') return '@' + user.username;
  const name = [user?.first_name, user?.last_name].filter((part) => typeof part === 'string' && part !== '').join(' ').trim();
  return name === '' ? undefined : name;
}

/**
 * 转发来源的可读标签（Bot API 7.0 的 `forward_origin`，兼容旧的 forwarding 字段）。
 *
 * 隐藏转发者只能给名字；频道/群转发给标题，没有标题再退到 @username。
 * @param {any} message
 * @returns {string | undefined}
 */
function forwardFromOf(message) {
  const origin = message?.forward_origin;
  if (origin !== undefined && origin !== null) {
    if (origin.type === 'user') return displayNameOf(origin.sender_user);
    if (origin.type === 'hidden_user') return typeof origin.sender_user_name === 'string' && origin.sender_user_name !== '' ? origin.sender_user_name : undefined;
    if (origin.type === 'chat') return origin.sender_chat?.title ?? displayNameOf(origin.sender_chat);
    if (origin.type === 'channel') return origin.chat?.title ?? displayNameOf(origin.chat);
    return undefined;
  }
  const legacyUser = displayNameOf(message?.forward_from);
  if (legacyUser !== undefined) return legacyUser;
  if (typeof message?.forward_sender_name === 'string' && message.forward_sender_name !== '') return message.forward_sender_name;
  const legacyChat = message?.forward_from_chat;
  if (legacyChat !== undefined && legacyChat !== null) return legacyChat.title ?? displayNameOf(legacyChat);
  return undefined;
}

/**
 * 一条 Telegram 消息里的附件描述（不含字节；下载由适配器完成）。
 * @param {any} message
 * @returns {NormalizedAttachment[]}
 */
export function attachmentsOf(message) {
  /** @type {NormalizedAttachment[]} */
  const attachments = [];
  if (Array.isArray(message?.photo) && message.photo.length > 0) {
    const largest = message.photo[message.photo.length - 1];
    attachments.push({ kind: 'photo', mime:'image/jpeg', size: largest.file_size, fileId: largest.file_id });
  }
  if (message?.document) {
    attachments.push({
      kind: 'document', mime:message.document.mime_type,
      ...(message.document.file_name === undefined ? {} : { name: message.document.file_name }),
      size: message.document.file_size,
      fileId: message.document.file_id
    });
  }
  for (const kind of /** @type {const} */ (['voice', 'audio', 'video'])) {
    const media = message?.[kind];
    if (media === undefined || media === null) continue;
    attachments.push({
      kind, mime:media.mime_type,
      ...(media.file_name === undefined ? {} : { name: media.file_name }),
      size: media.file_size,
      fileId: media.file_id
    });
  }
  if (message?.animation) attachments.push({ kind: 'video', fileId: message.animation.file_id, size: message.animation.file_size, name: message.animation.file_name ?? 'animation.gif' });
  if (message?.video_note) attachments.push({ kind: 'video', fileId: message.video_note.file_id, size: message.video_note.file_size, name: 'video-note.mp4' });
  if (message?.sticker && !message.sticker.is_animated && !message.sticker.is_video) attachments.push({ kind: 'photo', fileId: message.sticker.file_id, size: message.sticker.file_size, name: 'sticker.webp' });
  return attachments;
}

/**
 * DSH deduplicates and resolves quotes by bot + message ID. Telegram's
 * message_id is local to a chat, so scope it in both directions; only the
 * Bot API boundary consumes the raw number.
 * @param {string|number} chat @param {string|number} id
 */
export function telegramMessageId(chat, id) { return chat + ':' + id; }

/**
 * @param {any} update @param {{id:string,username:string}} self
 */
export function normalizeUpdate(update, self) {
  const message = update.message;
  if (!message?.from?.id || message.from.is_bot || !message.chat?.id || !message.message_id) return;
  const direct = message.chat.type === 'private';
  const chatId = String(message.chat.id);
  const id = telegramMessageId(chatId, message.message_id);
  const thread = threadIdOf(message);
  const body = String(message.text ?? message.caption ?? '');
  const entities = message.entities ?? message.caption_entities ?? [];
  const address = /^(\/[a-z][a-z0-9_]*)@([a-z0-9_]+)(?=\s|$)/iu.exec(body);
  if (address && address[2].toLowerCase() !== self.username) return;
  const named = Boolean(address) || entities.some((/** @type {any} */ e) =>
      (e.type === 'text_mention' && String(e.user?.id) === self.id) ||
      (e.type === 'mention' && body.slice(e.offset + 1, e.offset + e.length).toLowerCase() === self.username));
  // Never claim an explicit mention of another user, including in trigger=all.
  if (!direct && !named && entities.some((/** @type {any} */ e)=>['mention','text_mention'].includes(e.type))) return;
  const mentionsSelf = direct || named || String(message.reply_to_message?.from?.id) === self.id;
  let text = address ? address[1] + body.slice(address[0].length) : body;
  if (mentionsSelf && self.username && text.toLowerCase().startsWith('@' + self.username + ' ')) {
    text = text.slice(self.username.length + 1).trimStart();
  }
  const attachments = attachmentsOf(message).flatMap(file => file.fileId ? [{
    id:file.fileId, name:file.name, mime:file.mime,
    kind:file.kind === 'photo' ? 'img' : file.kind === 'document' ? 'file' : file.kind === 'voice' ? 'audio' : file.kind
  }] : []);
  if (!text.trim() && !attachments.length) return;
  const forwarded = forwardFromOf(message);
  const reply = message.reply_to_message;
  const quote = quotedTextOf(message);
  const parent={id:chatId,type:direct ? 'direct' : 'group',name:message.chat.title};
  const chat=thread ? {id:chatId+'#'+thread,type:'thread',parent,rootMessageId:thread} : parent;
  return {
    id, eventId:id, chat,
    sender:{id:String(message.from.id), name:displayNameOf(message.from)},
    text:forwarded ? '转发自 ' + forwarded + '：\n' + text : text, mentionsSelf,
    ...(reply?.message_id ? {quote:{id:telegramMessageId(chatId,reply.message_id), text:quote}} : {}),
    ...(message.date ? {time:message.date * 1000} : {}),
    referrer:{chat:chatId,message:id}, attachments
  };
}
