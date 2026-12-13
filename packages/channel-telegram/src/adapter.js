import { rm } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { writeJsonAtomicSync } from '@junjiangao/channel-core';
import { extname, join } from 'node:path';
import { createCommandMenuPublisher } from './command-menus.js';
import { createTelegramBudget } from './budget.js';
import { createTopicManager } from './topics.js';
import { createReceiver } from './receiver.js';
import { setTimeout as delay } from 'node:timers/promises';
import { threadForAction, threadForSend } from './normalize.js';
import { clampText, inlineKeyboard } from './render.js';
import { renderMarkdown, splitMarkdown } from './markdown.js';

/** 不把缺失的 id 转成 "undefined" 交给核心记为已送达；回执不明也不能换格式重发。
 * @param {{ message_id: number }} sent */
function receiptId(sent) {
  if (!Number.isSafeInteger(sent?.message_id) || sent.message_id <= 0) {
    throw Object.assign(Error('Telegram 消息回执未确认'), { published: 'unknown' });
  }
  return String(sent.message_id);
}

/**
 * Telegram 适配器：长轮询 + 出站调用 + 探活。
 *
 * core 管理 DSH 会话、输入收据和终稿账本；适配器持有 Telegram 接收队列与平台共享配额。
 * 1. 把 `getUpdates` 的 update 归一化后交给 `host.ingest`；
 * 2. 把 send/edit 翻成 Bot API 调用（含 `callback_data` 与 General 话题的处理）；
 * 3. 失败退避并上报 `host.reportError`，成功轮询上报 `reportPoll`。
 *
 * @param {object} options
 * @param {string} [options.id]
 * @param {string} [options.account]
 * @param {any} options.transport
 * @param {string} [options.stateDir]
 * @param {'legacy'|'mention'|'all'|'off'} [options.groupTrigger]
 * @param {string[]} [options.allowedChats]
 * @param {import('./command-menus.js').MenuTarget[]} [options.commandMenuCleanup]
 * @param {number} [options.pollIntervalMs]
 * @param {'auto'|'edit'|'off'} [options.streaming] 默认 auto：私聊先试原生草稿，群聊只用编辑
 * @param {() => boolean} [options.showProgress]
 * @param {number} [options.initialBackoffMs]
 * @param {number} [options.backoffMaxMs]
 * @param {{ now: () => number }} [options.clock]
 * @param {{ info?: (m: string) => void, warn?: (m: string) => void, error?: (m: string) => void }} [options.logger]
 * @param {import('./normalize.js').normalizeUpdate | ((update: any, context: any) => any)} [options.normalize]
 */
export function createTelegramAdapter({
  id = 'telegram',
  account = 'default',
  transport,
  stateDir,
  groupTrigger = 'legacy',
  allowedChats = [],
  commandMenuCleanup = [],
  pollIntervalMs = 1000,
  streaming = 'auto',
  showProgress,
  initialBackoffMs = 1000,
  backoffMaxMs = 30000,
  clock = { now: () => Date.now() },
  logger,
  normalize
}) {
  /** @type {AbortController | undefined} */
  let polling;
  /** @type {Promise<void> | undefined} */
  let loop;
  /**
   * 见过 `chat.is_forum === true` 的聊天。Telegram 的 General 主题没有 thread id，
   * 但 typing 必须带 `message_thread_id = 1` 才会显示——发消息则相反，传 1 会报错。
   * 用户回合一定发生在本聊天的一条消息之后，所以这里用入站消息暖缓存就够。
   * @type {Set<string>}
   */
  const forumChats = new Set();
  let botUsername = '';
  let botId = '';
  let identityUpdatedAt = 0;
  let hasTopics = false;
  const budget = createTelegramBudget();
  /** @type {ReturnType<typeof createTopicManager>|undefined} */
  let topics;
  let rawPrefix = '';
  /** @type {ReturnType<typeof createReceiver>|undefined} */
  let receiver;
  /** @type {NodeJS.Timeout|undefined} */
  let receiverTimer;
  /** @type {Map<string,string>} */
  const replyAnchors = new Map();
  const anchorKey = (/** @type {{chatId:string,threadId?:string}} */ chat) => JSON.stringify([chat.chatId, chat.threadId ?? '']);
  /** @param {import('@junjiangao/channel-core').InboundEvent} event @param {import('../../channel-core/src/entry-settings.js').EntryView} view */
  async function admit(event, view) {
    if (!botId || clock.now() - identityUpdatedAt > 60000) await probe();
    if (event.telegram?.senderBot) return false;
    if (allowedChats.length && !allowedChats.includes(event.chatId)) return false;
    if (event.otherBotCommand) return false;
    topics?.observe(event);
    const mentions = event.telegram?.mentions ?? [];
    // text_mention 实体（点了人就变成纯文本）没有 @username，只能按 user id 认自己。
    const mentionIds = event.telegram?.mentionIds ?? [];
    const mentionsMe = mentions.includes(botUsername) || (botId !== '' && mentionIds.includes(botId));
    // 显式点名了别人（@username 或 text_mention）就没轮到自己：all 模式也照样拒绝，
    // 否则"@某人 这条该怎么写"会被助理抢答。
    const namesOthers = (mentions.length > 0 || mentionIds.length > 0) && !mentionsMe;
    if (namesOthers) return false;
    if (event.chatType === 'group' || event.chatType === 'supergroup') {
      const mode = view.source.trigger === '默认' ? groupTrigger : view.policy.trigger;
      if (mode === 'off' && event.kind !== 'callback') return false;
      if (mode === 'mention' && event.kind !== 'callback' && event.telegram?.replyToBot !== botId && !mentionsMe) return false;
    }
    if (event.telegram?.messageId) replyAnchors.set(anchorKey(event), event.telegram.messageId);
    if (replyAnchors.size > 512) replyAnchors.delete(replyAnchors.keys().next().value ?? '');
    return true;
  }

  /** @param {{chatId:string,threadId?:string,replyTo?:string|null}} chat */
  function replyFor(chat) {
    const id = Object.hasOwn(chat, 'replyTo') ? chat.replyTo : replyAnchors.get(anchorKey(chat));
    return id ? { replyTo: id } : {};
  }

  /**
   * 降级（换一种发送方式重发）的前提是"平台明确没有接受这条消息"。
   * published 'unknown' 表示结果不确定，重发会变成重复消息，必须原样上抛交给账本核对。
   * @param {unknown} error
   * @returns {boolean}
   */
  function mayRetry(error) {
    return /** @type {any} */ (error)?.published !== 'unknown';
  }

  /** @param {string} text @param {boolean} markdown @param {(content:{text:string,entities?:import('./markdown.js').Entity[]})=>Promise<any>} sendText */
  async function transmit(text, markdown, sendText) {
    const plain = { text: clampText(text) };
    if (!markdown) return await sendText(plain);
    const formatted = renderMarkdown(plain.text);
    if (formatted.entities.length === 0) return await sendText(plain);
    try { return await sendText(formatted); }
    catch (error) {
      const rejected = /** @type {any} */ (error)?.telegramCode === 400 &&
        /entit|pars/iu.test(error instanceof Error ? error.message : '');
      if (!rejected || !mayRetry(error)) throw error;
      return await sendText(plain);
    }
  }

  /**
   * @param {{ chatId: string, threadId?: string, replyTo?:string|null }} chat
   * @param {string} text
   * @param {{ buttons?: import('@junjiangao/channel-core').Button[][], markdown?: boolean }} [options]
   * @returns {Promise<{ messageId: string }>}
   */
  async function send(chat, text, options = {}) {
    const chatId = numericChatId(chat.chatId);
    const threadId = threadForSend(chat.threadId, chatId > 0);
    const keyboard = inlineKeyboard(options.buttons);
    if (options.markdown === true && typeof transport.sendRichMessage === 'function') {
      try {
        const result = await transport.sendRichMessage({
          chatId,
          threadId,
          markdown: clampText(text, 32768),
          keyboard, ...replyFor(chat)
        });
        return { messageId: receiptId(result) };
      } catch (error) {
        const code = /** @type {any} */ (error)?.telegramCode;
        if ((code !== 400 && code !== 404) || !mayRetry(error)) throw error;
      }
    }
    const result = await transmit(text, options.markdown === true, (content) => transport.sendMessage({
      chatId,
      threadId,
      ...content,
      keyboard, ...replyFor(chat)
    }));
    return { messageId: receiptId(result) };
  }

  /**
   * @param {{ chatId: string, threadId?: string, replyTo?:string|null }} chat
   * @param {string} messageId
   * @param {string} text
   * @param {{ buttons?: import('@junjiangao/channel-core').Button[][], markdown?: boolean }} [options]
   * @returns {Promise<'ok' | 'unchanged'>}
   */
  async function edit(chat, messageId, text, options = {}) {
    if (options.markdown === true && typeof transport.editRichMessage === 'function') {
      try {
        await transport.editRichMessage({ chatId: numericChatId(chat.chatId), messageId: Number(messageId), markdown: text, keyboard: inlineKeyboard(options.buttons) });
        return 'ok';
      } catch (error) {
        if (![400, 404].includes(/** @type {any} */ (error)?.telegramCode) || !mayRetry(error)) throw error;
      }
    }
    const result = await transmit(text, options.markdown === true, (content) => transport.editMessageText({
      chatId: numericChatId(chat.chatId),
      messageId: Number(messageId),
      ...content,
      keyboard: inlineKeyboard(options.buttons)
    }));
    return result?.unchanged === true ? 'unchanged' : 'ok';
  }

  /**
   * 发送 `present` 产出的交付物（文件）。
   * @param {{ chatId: string, threadId?: string, replyTo?:string|null }} chat
   * @param {{ path: string, caption?: string }} input
   * @returns {Promise<{ messageId: string }>}
   */
  async function sendDocument(chat, { path, caption }) {
    if (typeof transport.sendDocument !== 'function') throw new Error('channel-telegram: 传输不支持发送文件');
    const input = { chatId: numericChatId(chat.chatId), threadId: threadForSend(chat.threadId, numericChatId(chat.chatId) > 0), path, ...(caption === undefined ? {} : { caption: clampText(caption, 1024) }) };
    const extension = extname(path).toLowerCase();
    const kind = ['.jpg', '.jpeg', '.png', '.webp'].includes(extension) ? 'photo'
      : ['.mp4', '.mov'].includes(extension) ? 'video' : ['.mp3', '.m4a'].includes(extension) ? 'audio'
        : ['.ogg', '.opus'].includes(extension) ? 'voice' : extension === '.gif' ? 'animation' : 'document';
    if (kind !== 'document' && typeof transport.sendMedia === 'function') {
      try { const media = await transport.sendMedia(kind, input); return { messageId: receiptId(media) }; }
      catch (error) { if (/** @type {any} */ (error)?.telegramCode !== 400 || !mayRetry(error)) throw error; }
    }
    const result = await transport.sendDocument({
      chatId: numericChatId(chat.chatId),
      threadId: threadForSend(chat.threadId, numericChatId(chat.chatId) > 0),
      path,
      ...(caption === undefined ? {} : { caption: clampText(caption, 1024) })
    });
    return { messageId: receiptId(result) };
  }

  /**
   * @param {string} callbackId
   * @param {string} [text]
   * @returns {Promise<void>}
   */
  async function ackCallback(callbackId, text) {
    await transport.answerCallbackQuery({ callbackId, ...(text === undefined ? {} : { text }) });
  }

  /**
   * 入站消息的一次性回执表情（贴 👀 / 传 null 撤销）。
   *
   * 刻意不进 pacer 的发送队列、也不占 token bucket：表情只是"我收到了"的提示，
   * 不该排在终稿后面，更不能因为限速把正文投递拖住。失败原样抛给调用方处理。
   * @param {{ chatId: string, threadId?: string, replyTo?:string|null }} chat
   * @param {string} messageId
   * @param {string|null} emoji
   */
  async function react(chat, messageId, emoji) {
    if (typeof transport.setMessageReaction !== 'function') return;
    await transport.setMessageReaction({ chatId: numericChatId(chat.chatId), messageId: Number(messageId), emoji });
  }

  /**
   * 回合进行中的“正在输入”。Telegram 侧 5 秒过期，由 core 按间隔续期。
   * @param {{ chatId: string, threadId?: string, replyTo?:string|null }} chat
   * @returns {Promise<void>}
   */
  async function typing(chat) {
    await chatAction(chat, 'typing');
  }

  /** @param {{ chatId: string, threadId?: string, replyTo?:string|null }} chat @param {string} action */
  async function chatAction(chat, action) {
    if (typeof transport.sendChatAction !== 'function') return;
    // General 主题：路由里没有 threadId，但 typing 必须显式带 1。
    const threadId = chat.threadId ?? (forumChats.has(chat.chatId) ? '1' : undefined);
    await transport.sendChatAction({
      chatId: numericChatId(chat.chatId),
      threadId: threadForAction(threadId),
      action
    });
  }

  /**
   * 原生草稿（sendMessageDraft）只在两种情况下尝试：
   * - streaming === 'auto'（默认）：私聊（chatId > 0）优先用原生草稿，群聊（chatId < 0）不走；
   * - streaming === 'off' 且入口这次显式要流式（override）：保留旧的兜底语义。
   *
   * streaming === 'edit' 一律返回 false —— 即使入口设置里 effectiveReply === 'stream'，
   * 也只能走 editMessageText 编辑同一条消息。
   *
   * 返回 false 或抛非 429 异常时由调用方保住 messageId，回退到 editMessageText；
   * 429（retryAfterMs）原样抛出，交给限速器，不静默降级。
   * @param {{ chatId:string, threadId?:string }} chat @param {number} draftId @param {string} text @param {boolean} [override]
   */
  async function preview(chat, draftId, text, override) {
    const chatId = numericChatId(chat.chatId);
    const allowDraft = streaming === 'auto' || (streaming === 'off' && override === true);
    if (!allowDraft || chatId < 0 || typeof transport.sendMessageDraft !== 'function') return false;
    try {
      return await transport.sendMessageDraft({ chatId, threadId: threadForSend(chat.threadId, numericChatId(chat.chatId) > 0), draftId, text: clampText(text) }) === true;
    } catch (error) {
      // 429 原样抛出，交给 core 的限速器重排队。
      if (Number.isFinite(/** @type {any} */ (error)?.retryAfterMs)) throw error;
      const code = /** @type {any} */ (error)?.telegramCode;
      if (code !== 400 && code !== 404) {
        // 5xx / 网络错误：草稿"能不能用"还没被平台否定，只是这一次没渲染出来。
        // 按"本回合预览跳过"处理，绝不当成"不支持草稿"永久降级（终稿仍会正常投递）。
        logger?.warn?.('Telegram 原生草稿这一次没渲染成功（' + (error instanceof Error ? error.message : String(error)) + '），继续尝试草稿');
        return true;
      }
      logger?.warn?.('Telegram 原生草稿不被该聊天支持，本回合改用消息编辑');
      return false;
    }
  }

  const setCommandMenu = createCommandMenuPublisher(transport, commandMenuCleanup);

  /** @returns {Promise<{ ok: boolean, detail?: string }>} */
  async function probe() {
    try {
      const me = await transport.getMe();
      if (typeof me.username === 'string') botUsername = me.username.toLowerCase();
      if (me.id !== undefined) botId = String(me.id);
      identityUpdatedAt = clock.now();
      hasTopics = me.has_topics_enabled === true;
      return { ok: true, detail: `@${me.username ?? 'unknown'}${transport.id === 'simulated' ? '（占位符传输）' : ''}` };
    } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : String(error) };
    }
  }

  /**
   * @param {import('@junjiangao/channel-core').ChannelHost} registered
   * @returns {Promise<void>}
   */
  async function start(registered) {
    polling = new AbortController();
    // 只有伴随客户端的设备证明可进入业务；Bot API 更新没有设备身份。
    loop = registered.deviceRequired === true ? Promise.resolve() : runLoop(registered, polling.signal);
    // 启动时做一次探活：心跳里的 lastGetMeOk 不该等到第一次出站才有值。
    void probe().then((result) => registered.reportHealth({ ok: result.ok,
      ...(registered.deviceRequired === true ? { state: 'device-only' } : {}),
      ...(result.detail === undefined ? {} : { detail: result.detail }) }));
    await Promise.resolve();
  }

  function pause() {polling?.abort();clearInterval(receiverTimer);receiver?.pause();}
  /** @returns {Promise<void>} */
  async function stop() {
    pause();
    transport.stop?.();
    await loop;
    await receiver?.stop();
    polling = undefined;
    loop = undefined;
  }

  /** @param {import('@junjiangao/channel-core').ChannelHost} current @param {AbortSignal} signal */
  async function runLoop(current, signal) {
    /** @param {number} ms */
    const sleep = (ms) => delay(ms, undefined, { signal }).catch((error) => {
      if (!signal.aborted) throw error;
    });
    let backoff = initialBackoffMs;
    while (!signal.aborted) {
      try {
        if (stateDir && !receiver) {
          const me = await transport.getMe();
          if(signal.aborted)break;
          if (!Number.isSafeInteger(me.id)) throw new Error('Telegram 身份响应缺少有效 Bot ID');
          botId = String(me.id);
          hasTopics = me.has_topics_enabled === true;
          identityUpdatedAt = clock.now();
          const identityPath = join(stateDir, 'bot-identity.json');
          const identity = existsSync(identityPath) ? JSON.parse(readFileSync(identityPath, 'utf8')) : { legacyBot: botId };
          rawPrefix = identity.legacyBot === botId ? '' : botId + ':';
          writeJsonAtomicSync(identityPath, { ...identity, currentBot: botId });
          topics = createTopicManager(join(stateDir, 'topics-' + botId + '.json'), transport);
          botUsername = String(me.username ?? '').toLowerCase();
          receiver = createReceiver({ path: join(stateDir, 'receiver-' + botId + '.json'),
            initialOffset: rawPrefix ? 0 : Number(current.cursor.get() ?? 0),
            ingest: async (event) => await current.ingest(event, { prepareAttachments: (accepted) => attachFiles(current, accepted) }),
            error: (error) => current.reportError(error),
            warn: (message) => logger?.warn?.(message) });
          receiver.refreshGeneration();
          receiverTimer = setInterval(() => receiver?.pump(), 100).unref();
        }
        receiver?.refreshGeneration();
        const cursor = receiver?.offset() ?? current.cursor.get();
        const offset = typeof cursor === 'number' ? cursor : 0;
        const updates = await transport.getUpdates({ offset, timeoutSeconds: transport.longPoll === true ? 25 : 0, signal });
        if (signal.aborted) break;
        // 空轮询也要记一笔：否则 `lastPoll` 永远是 null，doctor/健康检查会把"安静"误判成"停摆"。
        current.reportPoll(clock.now());
        current.reportHealth({ ok: true, state: 'polling', botId, pending: receiver?.size() ?? 0 });
        if (!Array.isArray(updates) || updates.length === 0) {
          await sleep(pollIntervalMs);
          continue;
        }
        const acceptedEvents = [];
        const rejected = [];
        let nextOffset = offset;
        let consumed = 0;
        for (const update of updates) {
          // 中止检查必须在消费任何 update 之前：先推进 offset 再 break，会让"没落盘的消息"
          // 被标记成已消费，平台不会再投，重启后它就永久丢了。
          if (signal.aborted) break;
          /** 这条 update 已被本轮接管（归一化入队 / 明确 unsupported / 已提交），才允许推进游标。 */
          const consume = () => {
            if (Number.isSafeInteger(update.update_id)) nextOffset = Math.max(nextOffset, update.update_id + 1);
            consumed += 1;
          };
          let event;
          try { event = (normalize ?? fallbackNormalize)(update, { channel: id, account, receivedAt: clock.now() }); }
          catch (error) {
            if (!receiver) throw error;
            rejected.push({ id: update.update_id, update, reason: '归一化失败' });
            current.reportError(error);
            consume();
            continue;
          }
          // 记住 forum 聊天：General 的 typing 需要 message_thread_id=1，而路由里没有 threadId。
          if (event.rawId !== undefined) event.rawId = rawPrefix + event.rawId;
          const addressed = /^\/[a-z][a-z0-9_-]*@([a-z0-9_]+)(?:\s|$)/iu.exec(event.text ?? '')?.[1];
          if (addressed !== undefined) {
            if (botUsername === '') await probe();
            if (addressed.toLowerCase() !== botUsername) event.otherBotCommand = true;
          }
          if (event.isForum === true && typeof event.chatId === 'string') forumChats.add(event.chatId);
          if (event.unsupported === true) {
            // 未识别的 update 类型：只推进游标，不写收据（丢了也不影响正确性）。
            if (!receiver) await current.advanceCursor(event.nextCursor);
            consume();
            continue;
          }
          if (receiver) { acceptedEvents.push(event); consume(); continue; }
          const result = await current.ingest(event, { prepareAttachments: (accepted) => attachFiles(current, accepted) });
          if (result.status === 'failed') {
            logger?.warn?.(`ingest 失败，退避 ${backoff}ms 后重投：${String(result.error)}`);
            await sleep(backoff);
            backoff = Math.min(backoff * 2, backoffMaxMs);
            break;
          }
          backoff = initialBackoffMs;
          consume();
        }
        if (receiver) {
          // 一条都没消费（例如刚拿到 updates 就被信号打断）时不要 accept：
          // accept 会把 offset 一起落盘，等于替平台认领了从未落盘的消息。
          if (consumed > 0) receiver.accept(acceptedEvents, nextOffset, rejected);
          receiver.pump();
          current.reportHealth({ ok: true, pending: receiver.size(), botId });
        }
      } catch (error) {
        if (signal.aborted) break;
        current.reportError(error);
        const code = /** @type {any} */ (error)?.telegramCode;
        current.reportHealth({ ok: false, state: code === 409 ? 'conflict' : code === 401 ? 'auth-error' : 'backoff', backoffMs: backoff, pending: receiver?.size() ?? 0 });
        logger?.error?.(`轮询失败：${error instanceof Error ? error.message : String(error)}`);
        const wait = /** @type {any} */ (error)?.retryAfterMs;
        await sleep(Number.isFinite(wait) ? Math.max(backoff, wait) : backoff);
        backoff = Math.min(backoff * 2, backoffMaxMs);
      }
    }
  }

  /**
   * 附件下载到 `workspace/inbox/<date>/`，把本地路径填回事件。
   * 下载失败只记录，不挡这条消息：文字往往已经足够表达意图。
   * @param {import('@junjiangao/channel-core').ChannelHost} current
   * @param {any} event
   * @returns {Promise<void>}
   */
  async function attachFiles(current, event) {
    for (const attachment of event.attachments ?? []) {
      if (attachment.fileId === undefined || typeof transport.downloadFile !== 'function') continue;
      try {
        if (attachment.size > 20 * 1024 * 1024) throw new Error('文件超过当前下载限制 20 MB，请拆分后重传');
        const file = await transport.downloadFile({ fileId: attachment.fileId });
        try {
          attachment.path = await current.saveAttachment({ name: attachment.name ?? file.name, bytes: file.bytes, sourcePath: file.sourcePath });
        } finally { if (file.sourcePath) await rm(file.sourcePath, { force: true }); }
      } catch (error) {
        attachment.downloadError = '附件未下载，请重传或拆分文件';
        current.reportError(error);
        void send(event, '附件下载失败 · ' + (attachment.name ?? attachment.kind) + '。请重传，云 API 文件限 20 MB。').catch(() => undefined);
        logger?.warn?.(`附件下载失败（${attachment.kind}）：${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  /** @type {import('@junjiangao/channel-core').ChannelAdapter & {account:string,transport:any,prepareAttachments:typeof attachFiles,setCommandMenu:typeof setCommandMenu,topicOverview:()=>{hasTopics:boolean,botId:string,created:any[]}}} */
  const adapter = { id, account, transport, start, pause, stop, admit, prepareAttachments:attachFiles,
    topicOverview: () => ({ hasTopics, botId, created: topics?.list() ?? [] }), command: async (event) => await topics?.command(event),
    send: (chat, text, options) => required(budget.run(chat.chatId, 'send', () => send(chat, text, options))),
    edit: (chat, messageId, text, options) => required(budget.run(chat.chatId, 'send', () => edit(chat, messageId, text, options))),
    sendDocument: (chat, input) => {
      void budget.run(chat.chatId, 'typing', () => chatAction(chat, 'upload_document')).catch(() => undefined);
      return required(budget.run(chat.chatId, 'send', () => sendDocument(chat, input)));
    },
    ...(typeof transport.sendAlbum === 'function' ? {
      sendAlbum: (/** @type {import('@junjiangao/channel-core').ChatRef} */ chat, /** @type {Array<{path:string,caption?:string}>} */ files) => required(budget.run(chat.chatId, 'send', async () => {
        const sent = await transport.sendAlbum({ chatId: numericChatId(chat.chatId), threadId: threadForSend(chat.threadId, numericChatId(chat.chatId) > 0), files });
        if (!Array.isArray(sent) || sent.length !== files.length || !sent.length) {
          throw Object.assign(Error('Telegram 相册回执不完整，请核对'), { published: 'unknown' });
        }
        const ids = sent.map(receiptId);
        return { messageId: ids[0], messageIds: ids };
      }))
    } : {}),
    showProgress,
    typing: async (chat) => { await budget.run(chat.chatId, 'typing', () => typing(chat)); },
    preview: async (chat, draftId, text, override) => (await budget.run(chat.chatId, 'preview', () => preview(chat, draftId, text, override))) ?? true,
    splitFinal: (text, limit = 4080) => splitMarkdown(text, Math.min(4080, limit)),
    capabilities: { streaming: streaming !== 'off' }, ackCallback, react, probe, setCommandMenu };
  return adapter;
}

/**
 * 默认归一化（允许注入，便于测试与将来接入别的平台方言）。
 * @param {any} update
 * @param {{ channel: string, account: string, receivedAt?: number }} context
 * @returns {any}
 */
function fallbackNormalize(update, context) {
  throw new Error(`channel-telegram: 没有注入 normalize，无法处理 update（${JSON.stringify(context)}）`);
}

/**
 * Telegram 的 chat id 是整数；字符串形式保留给上层做路由键。
 * @param {string} chatId
 * @returns {number}
 */
function numericChatId(chatId) {
  const numeric = Number(chatId);
  if (!Number.isSafeInteger(numeric)) throw new Error(`channel-telegram: 非法的 chat id ${JSON.stringify(chatId)}`);
  return numeric;
}

/** @template T @param {Promise<T|undefined>} work @returns {Promise<T>} */
async function required(work) {
  const result = await work;
  if (result === undefined) throw new Error("Telegram 操作未完成");
  return result;
}
