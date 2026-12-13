import { setTimeout as delay } from 'node:timers/promises';
import { normalizeUpdate, telegramMessageId, threadForSend } from './normalize.js';
import { renderMarkdown, splitMarkdown } from './markdown.js';
import { createHttpTransport } from './transport.js';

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
 * @param {{appId:string,secret:string,options?:{proxy?:string,markdown?:boolean},
 *   emit:(message:any)=>Promise<unknown>,status:(state:'online'|'offline')=>void}} config
 * @param {{transport?:ReturnType<typeof createHttpTransport>,sleep?:(ms:number, signal:AbortSignal)=>Promise<unknown>}} [io]
 */
export function buildTelegram({ appId, secret, options = {}, emit, status }, io = {}) {
  const token = secret.includes(':') ? secret : appId + ':' + secret;
  if (!/^[1-9]\d*$/u.test(appId) || !secret || !token.startsWith(appId + ':')) {
    throw refused('Telegram App ID 需与 BotFather 令牌的数字前缀一致');
  }
  const createApi = () => io.transport ?? createHttpTransport({token, proxy:options.proxy});
  let api = createApi();
  const sleep = io.sleep ?? ((ms,signal) => delay(ms, undefined, {signal}));
  let controller = new AbortController();
  /** @type {Promise<void>|undefined} */
  let loop;
  /** @param {{id:string,username:string}} self @param {AbortSignal} signal */
  async function poll(self, signal) {
    let offset = 0;
    let backoff = 1000;
    while (!signal.aborted) {
      try {
        const updates = await api.getUpdates({offset,timeoutSeconds:25,signal});
        if (signal.aborted) return;
        for (const update of updates) {
          if (signal.aborted) return;
          const event = normalizeUpdate(update,self);
          if (event) await emit(event);
          offset = Number(update.update_id) + 1;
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

  return {
    async start() {
      if (loop) return;
      if (controller.signal.aborted) {
        controller = new AbortController();
        api = createApi();
      }
      const {signal} = controller;
      const me = await api.getMe({signal});
      if (signal.aborted) return;
      if (String(me?.id) !== appId || !me.is_bot) throw refused('Telegram 机器人身份不符');
      status('online');
      loop = poll({id:appId, username:String(me.username ?? '').toLowerCase()}, signal);
    },
    async stop() {
      controller.abort();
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
    /** @param {{chat:{id:string,type:string},thread?:string|true,referrer?:any}} target
     * @param {{text?:string,quote?:string,file?:{path:string,name?:string,kind:string},signal?:AbortSignal}} input */
    async send(target, {text = '',quote,file,signal}) {
      const chatId = Number(target.chat.id);
      if (!Number.isSafeInteger(chatId) || !chatId) throw refused('Telegram 聊天 ID 无效');
      const replyTo = quote?.startsWith(chatId + ':') ? quote.slice(String(chatId).length + 1) : undefined;
      if (quote !== undefined && (!replyTo || !/^[1-9]\d*$/u.test(replyTo) || !Number.isSafeInteger(Number(replyTo)))) {
        throw refused('Telegram 引用不属于当前聊天或消息 ID 无效');
      }
      // rc.1 im_reply and im_send_file forward the quoted message's
      // referrer even when no explicit thread is set. Keep every chunk there.
      const thread = typeof target.thread === 'string' ? target.thread : target.referrer?.thread;
      const threadId = threadForSend(thread, target.chat.type === 'direct');
      if (thread && !threadId && thread !== '1') throw refused('Telegram 话题 ID 无效');
      /** @type {{id:string}[]} */
      const parts = [];
      const caption = file && text.length <= 1024 ? text : undefined;
      const chunks = text && !caption ? splitMarkdown(text, 4096) : [];
      try {
        for (const chunk of chunks) {
          signal?.throwIfAborted();
          const route = {chatId,threadId,replyTo:parts.length ? undefined : replyTo};
          const formatted = options.markdown === false ? {text:chunk} : renderMarkdown(chunk);
          try {
            parts.push(receipt(chatId, await api.sendMessage({...route,...formatted})));
          } catch (error) {
            const failure = /** @type {any} */ (error);
            if (failure?.published !== 'no' || failure.telegramCode !== 400 ||
                !('entities' in formatted && formatted.entities.length)) throw error;
            parts.push(receipt(chatId, await api.sendMessage({...route,text:chunk})));
          }
        }
        if (file) {
          signal?.throwIfAborted();
          const media = {chatId,threadId,path:file.path,name:file.name,caption,replyTo:parts.length ? undefined : replyTo};
          const kind = file.kind === 'img' ? 'photo' : file.kind === 'audio' || file.kind === 'video' ? file.kind : 'document';
          try {
            parts.push(receipt(chatId, await api.sendMedia(kind,media)));
          } catch (error) {
            const failure = /** @type {any} */ (error);
            if (kind === 'document' || failure?.published !== 'no' || failure.telegramCode !== 400) throw error;
            parts.push(receipt(chatId, await api.sendMedia('document',media)));
          }
        }
      } catch (error) {
        if (parts.length && error instanceof Error) Object.assign(error,{parts});
        throw error;
      }
      if (!parts.length) throw refused('Telegram 不能发送空消息');
      return parts;
    }
  };
}
