import { setTimeout as delay } from 'node:timers/promises';
import { albumIntake, settleAlbums } from './albums.js';
import { telegramMessageId, threadForSend } from './normalize.js';
import { splitMarkdown } from './markdown.js';
import { createHttpTransport, describeError, redactSecrets } from './transport.js';
import { createTelegramBudget } from './budget.js';
import { createButtons } from './buttons.js';
import { publishText } from './publication.js';

/** @param {string} message */
const refused = message => Object.assign(Error(message), { published:'no' });

/** @param {number} chatId @param {any} sent */
function receipt(chatId, sent) {
  if (!Number.isSafeInteger(sent?.message_id) || sent.message_id <= 0) {
    throw Object.assign(Error('Telegram 消息回执未确认'), {published:'unknown'});
  }
  return {id:telegramMessageId(chatId, sent.message_id)};
}

/**
 * DSH is the only intake journal. Calling getUpdates with the NEXT offset is
 * Telegram's ACK; never advance it until IM Host has persisted the message.
 * @param {{appId:string,secret:string,options?:import('./preview.js').TelegramOptions,
 *   ctx?:{logger?:{warn?:(...args:any[])=>void}},logger?:{warn?:(...args:any[])=>void},
 *   known?:(id:string)=>boolean,display?:(chat:string,thread?:string)=>{trigger?:string,anchor?:string},
 *   previews?:ReturnType<typeof import('./preview.js').createPreviews>,
 *   observeTopic?:(api:ReturnType<typeof createHttpTransport>,message:any)=>void,
 *   connected?:(api:ReturnType<typeof createHttpTransport>)=>()=>void,
 *   emit:(message:any)=>Promise<unknown>,status:(state:'online'|'offline')=>void}} config
 * @param {{transport?:ReturnType<typeof createHttpTransport>,sleep?:(ms:number, signal:AbortSignal)=>Promise<unknown>,startRetries?:number,startBackoffMs?:number}} [io]
 */
export function buildTelegram({ appId, secret, options = {}, ctx, logger, previews, connected, observeTopic, known = ()=>false, display, emit, status }, io = {}) {
  const token = secret.includes(':') ? secret : appId + ':' + secret;
  if (!/^[1-9]\d*$/u.test(appId) || !secret || !token.startsWith(appId + ':')) {
    throw refused('Telegram App ID 需与 BotFather 令牌的数字前缀一致');
  }
  const log = logger ?? ctx?.logger;
  const redact = (/** @type {unknown} */ error) => redactSecrets(describeError(error), { token, proxy: options.proxy });
  const createApi = () => io.transport ?? createHttpTransport({token, proxy:options.proxy});
  let api = createApi();
  const actions = createButtons(appId);
  /** @type {(()=>void)|undefined} */
  let disconnect;
  /** @type {(()=>Promise<unknown>)|undefined} */
  let detach;
  const sleep = io.sleep ?? ((ms,signal) => delay(ms, undefined, {signal}));
  let controller = new AbortController();
  const budget = createTelegramBudget({sleep:ms=>sleep(ms,controller.signal)});
  /** @type {Promise<void>|undefined} */
  let loop;
  /** @param {{id:string,username:string}} self @param {AbortSignal} signal */
  async function poll(self, signal) {
    const batch = albumIntake(known);
    let offset = 0;
    let lastUpdate = Date.now();
    let backoff = 1000;
    while (!signal.aborted) {
      try {
        // After a week without updates Telegram may pick a new sequence.
        // A stale high cursor must not acknowledge the new lower ids unseen.
        if (offset && Date.now()-lastUpdate >= 7*86400000) offset=0;
        const page = await api.getUpdates({offset,timeoutSeconds:25,signal});
        if (signal.aborted) return;
        const updates = await settleAlbums(page,()=>api.getUpdates({offset,timeoutSeconds:0,signal}),()=>sleep(800,signal));
        const inputs = batch(updates,self);
        for (const update of updates) {
          if (signal.aborted) return;
          if (update.callback_query) {
            const query = update.callback_query;
            const accepted = await actions.accept(query,emit);
            void api.answerCallbackQuery({callbackId:query.id,text:accepted ? undefined : '按钮已失效，请使用文字命令。'}).catch(()=>{});
          } else if (update.message?.chat?.type === 'private' &&
              (update.message.forum_topic_created || update.message.forum_topic_edited)) {
            observeTopic?.(api,update.message);
          } else {
            const input = inputs.get(update);
            if (input) {
              const event=/** @type {any} */ (input.event);
              const parent=event.chat.type==='thread' ? event.chat.parent : event.chat;
              const topic=event.chat.type==='thread' ? event.chat.rootMessageId : undefined;
              const trigger = parent?.type === 'group'
                ? display?.(parent.id,topic).trigger ?? options.groupTrigger ?? 'mention' : undefined;
              // A group may explicitly address all of its messages to this bot.
              // Satori and DSH still check the actual sender and chat allowlists.
              if (trigger === 'all' || trigger === 'legacy') event.mentionsSelf = true;
              if (trigger !== 'off' && (trigger !== 'mention' || event.mentionsSelf)) {
                await emit(event);
                input.accepted?.();
              }
            }
          }
          offset = Number(update.update_id) + 1;
          lastUpdate = Date.now();
        }
        status('online');
        backoff = 1000;
      } catch (error) {
        if (signal.aborted) return;
        status('offline');
        const failure = /** @type {any} */ (error);
        if ([401,403,409].includes(failure?.telegramCode)) return;
        await sleep(Math.max(backoff, failure?.retryAfterMs ?? 0), signal).catch(() => {});
        backoff = Math.min(30000, backoff * 2);
      }
    }
  }

  /** @param {{chat:{id:string,type:string,parent?:{id:string,type:string},rootMessageId?:string},referrer?:any}} target
   * @param {{text?:string,quote?:string,buttons?:import('./buttons.js').Action[],album?:{path:string,kind:string,name?:string,caption?:string}[],file?:{path:string,name?:string,kind:string},signal?:AbortSignal}} input */
  async function deliver(target, {text = '',quote,file,buttons,album,signal}) {
    const chat=target.chat;
    const chatId=Number(chat.type==='thread' ? chat.parent?.id : chat.id);
    if (!Number.isSafeInteger(chatId) || !chatId) throw refused('Telegram 聊天 ID 无效');
    const replyTo = quote?.startsWith(chatId + ':') ? quote.slice(String(chatId).length + 1) : undefined;
    if (quote !== undefined && (!replyTo || !/^[1-9]\d*$/u.test(replyTo) || !Number.isSafeInteger(Number(replyTo)))) {
      throw refused('Telegram 引用不属于当前聊天或消息 ID 无效');
    }
    // rc.1 im_reply and im_send_file forward the quoted message's
    // referrer even when no explicit thread is set. Keep every chunk there.
    const thread=chat.type==='thread' ? chat.rootMessageId : undefined;
    const isDirect = chat.type === 'direct' || (chat.type === 'thread' && chat.parent?.type === 'direct');
    const threadId = threadForSend(thread, isDirect);
    if (thread && !threadId && thread !== '1') throw refused('Telegram 话题 ID 无效');
    /** @type {{id:string,referrer?:{chat:string,message:string,thread?:string}}[]} */
    const parts = [];
    const anchor=display?.(String(chatId),thread).anchor;
    const token = target.referrer?.telegramEdit;
    const edit = token && previews?.consume(api,token,chatId,thread);
    if (token && (!edit || file || album)) throw refused('Telegram 预览引用已失效');
    const caption=file && !buttons?.length && text.length<=1024 ? text : undefined;
    const chunks = text && !caption ? splitMarkdown(text, 4096) : [];
    /** @param {{path:string,kind:string,name?:string,caption?:string}} item */
    async function sendFile(item) {
      signal?.throwIfAborted();
      const name = item.name || item.path;
      const kind = item.kind === 'img' ? /\.gif$/iu.test(name) ? 'animation' : 'photo'
        : item.kind === 'audio' ? /\.(?:ogg|opus)$/iu.test(name) ? 'voice' : 'audio'
        : item.kind === 'video' ? 'video' : 'document';
      const media = {chatId,threadId,path:item.path,name:item.name,caption:item.caption,
        replyTo:anchor==='off' || (parts.length && anchor!=='all') ? undefined : replyTo};
      try {
        parts.push(receipt(chatId, await api.sendMedia(kind,media)));
      } catch (error) {
        const failure = /** @type {any} */ (error);
        if (kind === 'document' || failure?.published !== 'no' || failure.telegramCode !== 400) throw error;
        signal?.throwIfAborted();
        parts.push(receipt(chatId, await api.sendMedia('document',media)));
      }
    }
    try {
      for (const chunk of chunks) {
        signal?.throwIfAborted();
        const controls=buttons?.length && parts.length===chunks.length-1 ? actions.prepare(buttons,chatId,thread) : undefined;
        const route = {chatId,threadId,replyTo:anchor==='off' || (parts.length && anchor!=='all') ? undefined : replyTo,keyboard:controls?.keyboard};
        const messageId = !parts.length ? edit?.messageId : undefined;
        const sent = await publishText(api,route,chunk,options.markdown !== false,messageId);
        if (messageId && !sent?.unchanged && sent?.message_id !== messageId) {
          throw Object.assign(Error('Telegram 编辑回执未确认'),{published:'unknown'});
        }
        const confirmed = messageId ? {message_id:messageId} : sent;
        const part = receipt(chatId,confirmed);
        // DSH stores part.referrer before target.referrer, and later resolves
        // quotes and thread-only replies from it. Do not persist a consumed edit.
        parts.push(edit ? {...part,referrer:{chat:String(chatId),message:part.id,thread}} : part);
        controls?.confirm(confirmed.message_id);
      }
      if (album) {
        signal?.throwIfAborted();
        let sent;
        try {
          sent = await api.sendAlbum({chatId,threadId,files:album,replyTo:anchor==='off' ? undefined : replyTo});
        } catch (error) {
          // Splitting a group is a resend. Only an explicit refusal of the
          // entire album is safe; never replay a partial or uncertain receipt.
          const failure = /** @type {any} */ (error);
          if (!album.length || failure?.published !== 'no' || failure.telegramCode !== 400 || failure.parts?.length) throw error;
          for (const item of album) await sendFile(item);
          return parts;
        }
        if (!Array.isArray(sent)) throw Object.assign(Error('Telegram 相册未确认'),{published:'unknown'});
        const ids = new Set();
        for (const item of sent) {
          if (!Number.isSafeInteger(item?.message_id) || item.message_id<=0 || ids.has(item.message_id)) continue;
          ids.add(item.message_id);
          parts.push(receipt(chatId,item));
        }
        if (ids.size!==album.length || sent.length!==album.length) {
          throw Object.assign(Error('Telegram 相册回执不完整'),{published:'unknown'});
        }
      }
      if (file) await sendFile({...file,caption});
    } catch (error) {
      if (parts.length && error instanceof Error) Object.assign(error,{parts});
      // Only Satori may retry, and only a definite refusal of the first
      // physical part can re-arm this one-use edit on its original connector.
      const failure = /** @type {any} */ (error);
      if (!parts.length && edit && failure?.published === 'no' && Number.isFinite(failure.retryAfterMs)) edit.restoreOnRateLimit();
      throw error;
    }
    if (!parts.length) throw refused('Telegram 不能发送空消息');
    return parts;
  }

  return {
    async start() {
      if (loop) return;
      if (controller.signal.aborted) {
        controller = new AbortController();
        api = createApi();
      }
      const {signal} = controller;
      const maxAttempts = Math.max(1, (io.startRetries ?? 4) + 1);
      let backoff = Math.max(0, io.startBackoffMs ?? 1000);
      let me;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        if (signal.aborted) return;
        try {
          me = await api.getMe({signal});
          break;
        } catch (error) {
          if (signal.aborted) return;
          const failure = /** @type {any} */ (error);
          const nonRetryable = [400, 401, 403, 404, 409].includes(failure?.telegramCode);
          if (nonRetryable || attempt >= maxAttempts) {
            log?.warn?.('Telegram(%s) 启动 getMe 失败（第 %d/%d 次，已中止）：%s', appId, attempt, maxAttempts, redact(error));
            throw error;
          }
          const waitMs = Math.max(backoff, Number.isFinite(failure?.retryAfterMs) ? failure.retryAfterMs : 0);
          log?.warn?.('Telegram(%s) 启动 getMe 失败（第 %d/%d 次，%dms 后重试）：%s', appId, attempt, maxAttempts, waitMs, redact(error));
          try {
            await sleep(waitMs, signal);
          } catch (sleepError) {
            if (signal.aborted) return;
            throw sleepError;
          }
          backoff = Math.min(30000, backoff > 0 ? backoff * 2 : 0);
        }
      }
      if (signal.aborted) return;
      if (String(me?.id) !== appId || !me.is_bot) {
        log?.warn?.('Telegram(%s) 启动校验失败：机器人身份不符', appId);
        throw refused('Telegram 机器人身份不符');
      }
      status('online');
      disconnect = connected?.(api);
      detach = previews?.attach(appId,api,options,budget);
      loop = poll({id:appId, username:String(me.username ?? '').toLowerCase()}, signal);
    },
    async stop() {
      controller.abort();
      const clearing = detach?.();
      disconnect?.();
      actions.clear();
      if (clearing) {
        // Do not abort the old connection's reaction removals mid-flight,
        // or make a stuck Bot API hold up connector disposal.
        const wait = new AbortController();
        await Promise.race([clearing, delay(300,undefined,{signal:wait.signal})]);
        wait.abort();
      }
      api.stop();
      await loop;
      loop = undefined;
      status('offline');
    },
    /** @param {string} id */
    async readResource(id) {
      const {bytes} = await api.downloadFile({fileId:id});
      if (!bytes) throw Error('Telegram 附件未返回内容');
      return {body:bytes, mime:'application/octet-stream'};
    },
    /** @param {Parameters<typeof deliver>[0]} target @param {Parameters<typeof deliver>[1]} input */
    async send(target,input) {
      try {
        const budgetChat = target.chat.type === 'thread' && target.chat.parent?.id ? target.chat.parent.id : target.chat.id;
        const parts = await budget.run(budgetChat,'send',()=>deliver(target,input));
        if (!parts) throw refused('Telegram 消息未发送');
        return parts;
      } catch (error) {
        const failure = /** @type {any} */ (error);
        const kind = failure?.retryAfterMs ? 'rate-limit' : failure?.kind === 'retryable' ? 'retryable' : 'fatal';
        log?.warn?.('Telegram(%s) 发送失败（chat=%s, published=%s, kind=%s）：%s',
          appId, String(target?.chat?.id ?? ''), String(failure?.published ?? 'unknown'), kind, redact(error));
        throw error;
      }
    }
  };
}
