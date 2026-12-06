/**
 * Telegram Update → 归一化入站事件（设计文档 §7.2）。
 *
 * 这里只做"平台方言 → 统一契约"的翻译：不判断权限、不去重、不建会话。
 * 不认识的 update 类型返回 `{ unsupported: true }`，适配器据此只推进游标。
 */

/**
 * General 话题在 Telegram 里可能没有 `message_thread_id`；项目约定把它归一为 `'1'`，
 * 这样 `(chat_id, thread_id)` 才能稳定地当会话键（发送时再把 `'1'` 转回 `None`）。
 * @param {any} message
 * @returns {string | undefined}
 */
export function threadIdOf(message) {
  if (message?.is_topic_message === true) return String(message.message_thread_id ?? 1);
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
  return Number.isSafeInteger(numeric) ? numeric : undefined;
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
  return Number.isSafeInteger(numeric) ? numeric : undefined;
}

/**
 * @typedef {{ kind: 'photo'|'document'|'voice'|'audio'|'video', name?: string, size?: number, fileId?: string }} NormalizedAttachment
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
    attachments.push({ kind: 'photo', size: largest.file_size, fileId: largest.file_id });
  }
  if (message?.document) {
    attachments.push({
      kind: 'document',
      ...(message.document.file_name === undefined ? {} : { name: message.document.file_name }),
      size: message.document.file_size,
      fileId: message.document.file_id
    });
  }
  for (const kind of /** @type {const} */ (['voice', 'audio', 'video'])) {
    const media = message?.[kind];
    if (media === undefined || media === null) continue;
    attachments.push({
      kind,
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
 * 无法转成文本或附件的消息类型。
 *
 * 只用于诊断：没有它，这类消息在审计里只剩一条 `detail:"empty"`，
 * 事后既不知道用户发了什么，也分不清"平台推了服务消息"和"我们的归一化漏了一种类型"。
 */
const UNHANDLED_MEDIA_KEYS = /** @type {const} */ ([
  'sticker', 'animation', 'video_note', 'location', 'venue', 'contact', 'poll', 'dice', 'paid_media'
]);

/**
 * @param {any} message
 * @returns {string | undefined}
 */
export function mediaKindOf(message) {
  for (const key of UNHANDLED_MEDIA_KEYS) {
    if (message?.[key] !== undefined && message[key] !== null) return key;
  }
  for (const key of /** @type {const} */ (['pinned_message', 'new_chat_members', 'left_chat_member', 'new_chat_title', 'forum_topic_created'])) {
    if (message?.[key] !== undefined && message[key] !== null) return 'service';
  }
  return undefined;
}

/**
 * @param {any} update
 * @param {{ channel: string, account: string, receivedAt?: number }} context
 * @returns {import('@junjiangao/channel-core').InboundEvent | { unsupported: true, nextCursor: number }}
 */
export function normalizeUpdate(update, { channel, account, receivedAt = Date.now() }) {
  const updateId = Number(update?.update_id);
  if (!Number.isSafeInteger(updateId) || updateId < 0) throw new TypeError(`Telegram update_id 不是非负整数：${JSON.stringify(update?.update_id)}`);
  const nextCursor = updateId + 1;

  const message = update?.message;
  if (message !== undefined && message !== null) {
    const text = typeof message.text === 'string' ? message.text : typeof message.caption === 'string' ? message.caption : '';
    const chatType = typeof message.chat?.type === 'string' ? message.chat.type : undefined;
    const attachments = attachmentsOf(message);
    const mediaKind = text === '' && attachments.length === 0 ? mediaKindOf(message) : undefined;
    const mentionIds = (message.entities ?? message.caption_entities ?? [])
      .filter((/** @type {any} */ entity) => entity.type === 'text_mention' && entity.user?.id !== undefined)
      .map((/** @type {any} */ entity) => String(entity.user.id));
    const quote = quotedTextOf(message);
    const forwardFrom = forwardFromOf(message);
    /** @type {import('@junjiangao/channel-core').InboundEvent} */
    const event = {
      channel,
      account,
      rawId: String(updateId),
      userId: String(message.from?.id ?? message.chat?.id ?? ''),
      chatId: String(message.chat?.id ?? ''),
      ...(threadIdOf(message) === undefined ? {} : { threadId: threadIdOf(message) }),
      ...(chatType === undefined ? {} : { chatType }),
      ...(message.chat?.is_forum === true ? { isForum: true } : {}),
      kind: 'message',
      telegram: { messageId: String(message.message_id),
        ...((message.forum_topic_created?.name ?? message.forum_topic_edited?.name) ? { topicName: message.forum_topic_created?.name ?? message.forum_topic_edited?.name } : {}),
        ...(message.media_group_id ? { mediaGroupId: String(message.media_group_id) } : {}),
        replyToBot: message.reply_to_message?.from?.id === undefined ? undefined : String(message.reply_to_message.from.id),
        senderBot: message.from?.is_bot === true,
        mentions: (message.entities ?? message.caption_entities ?? []).filter((/** @type {any} */ entity) => entity.type === 'mention' || entity.type === 'bot_command')
          .map((/** @type {any} */ entity) => text.slice(entity.offset, entity.offset + entity.length)).flatMap((/** @type {string} */ value) => value.match(/@[a-zA-Z0-9_]+/gu) ?? []).map((/** @type {string} */ value) => value.slice(1).toLowerCase()),
        // text_mention 的 @用户名已被平台替换成纯文本，只剩 user id 能认出"点的是谁"。
        ...(mentionIds.length === 0 ? {} : { mentionIds }),
        ...(quote === undefined ? {} : { quote }),
        ...(forwardFrom === undefined ? {} : { forwardFrom }) },
      text,
      ...((message.entities ?? message.caption_entities)?.some((/** @type {any} */ entity) =>
        entity?.type === 'bot_command' && entity.offset === 0) ? { unrecognizedCommand: true } : {}),
      ...(attachments.length === 0 ? {} : { attachments }),
      ...(mediaKind === undefined ? {} : { mediaKind }),
      nextCursor,
      receivedAt
    };
    return event;
  }

  const callback = update?.callback_query;
  if (callback !== undefined && callback !== null) {
    const source = callback.message;
    const chatType = typeof source?.chat?.type === 'string' ? source.chat.type : undefined;
    /** @type {import('@junjiangao/channel-core').InboundEvent} */
    const event = {
      channel,
      account,
      rawId: String(updateId),
      userId: String(callback.from?.id ?? ''),
      chatId: String(source?.chat?.id ?? callback.from?.id ?? ''),
      ...(threadIdOf(source) === undefined ? {} : { threadId: threadIdOf(source) }),
      ...(chatType === undefined ? {} : { chatType }),
      ...(source?.chat?.is_forum === true ? { isForum: true } : {}),
      kind: 'callback',
      text: '',
      callback: { id: String(callback.id), data: typeof callback.data === 'string' ? callback.data : '' },
      nextCursor,
      receivedAt
    };
    return event;
  }

  return { unsupported: true, nextCursor };
}