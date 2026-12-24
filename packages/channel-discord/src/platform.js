import { openAsBlob } from 'node:fs';
import { basename } from 'node:path';
import { createButtons } from './buttons.js';
import { createGateway } from './gateway.js';
import { createRest, isId } from './rest.js';

const refused = (/** @type {string} */ message) => Object.assign(Error(message), {published:'no'});

/** Discord thread ids are channel ids. Keep them as their own targets; do
 * not redirect a thread to its parent or an arbitrary caller-provided id.
 * @param {any} msg @param {string} self */
export function normalizeMessage(msg,self) {
  if (![0,19].includes(msg?.type) || msg.webhook_id || msg.author?.bot || msg.author?.system ||
      !isId(msg.author?.id) || !isId(msg.id) || !isId(msg.channel_id)) return;
  const direct = !msg.guild_id;
  const mention = new RegExp('<@!?' + self + '>','gu');
  const content = String(msg.content ?? '');
  // A reply may implicitly mention the bot. Guild messages require the
  // explicit textual mention as well as Discord's structured mention.
  if (!direct && (!msg.mentions?.some((/** @type {any} */ u)=>u.id === self) || !mention.test(content))) return;
  const text = content.replace(mention, '').trim();
  const attachments = [];
  for (const item of msg.attachments ?? []) {
    if (!isId(item.id)) continue;
    const mime = item.content_type;
    const kind = mime?.startsWith('image/') ? 'img' : mime?.startsWith('video/') ? 'video' :
      mime?.startsWith('audio/') ? 'audio' : 'file';
    // Do not store a signed CDN link in session history. Refresh it on read.
    attachments.push({id:[msg.channel_id,msg.id,item.id].join('.'),kind,name:item.filename,mime});
  }
  if (!text && !attachments.length) return;
  const time = Date.parse(msg.timestamp);
  const threaded=!direct && (msg.thread_metadata || msg.thread_id);
  const parent={id:msg.parent_id || msg.guild_id || msg.channel_id,type:direct ? 'direct' : 'group'};
  const chat=threaded ? {id:msg.channel_id,type:'thread',parent,rootMessageId:msg.thread_metadata?.root_message_id || msg.channel_id}
    : {id:msg.channel_id,type:direct ? 'direct' : 'group'};
  return {
    id:msg.id, chat,
    sender:{id:msg.author.id,name:msg.member?.nick ?? msg.author.global_name ?? msg.author.username},
    text, attachments, mentionsSelf:true,
    ...(Number.isFinite(time) ? {time} : {}),
    ...(msg.message_reference?.message_id ? {quote:{id:msg.message_reference.message_id}} : {}),
    referrer:{chat:msg.channel_id,message:msg.id}
  };
}

/** @param {string} text */
function splitText(text) {
  const parts = [];
  while (text.length > 2000) {
    let end = text.lastIndexOf('\n',1999) + 1;
    if (end < 1000) end = 2000;
    if (/[\uD800-\uDBFF]/u.test(text[end-1])) end--;
    parts.push(text.slice(0,end));
    text = text.slice(end);
  }
  if (text) parts.push(text);
  return parts;
}

/**
 * @param {{appId:string,secret:string,emit:(message:any)=>Promise<unknown>,
 *   canInteract?:(chat:string,message:string)=>boolean,
 *   typing?:ReturnType<typeof import('./typing.js').createTyping>,
 *   status:(state:'online'|'offline')=>void}} config
 * @param {{rest?:ReturnType<typeof createRest>,gateway?:ReturnType<typeof createGateway>,
 *   fetch?:typeof fetch}} [io]
 */
export function buildDiscord({appId,secret,emit,status,typing,canInteract}, io = {}) {
  if (!isId(appId) || !secret) throw refused('Discord 需要 Application ID 和 Bot token');
  const rest = io.rest ?? createRest(secret);
  const cards = createButtons(appId, rest, emit, canInteract);
  /** @type {(()=>void)|undefined} */
  let disconnect;
  const gateway = io.gateway ?? createGateway({token:secret, applicationId:appId, rest});
  /** @type {AbortController|undefined} */
  let controller;
  /** @type {Promise<void>|undefined} */
  let loop;
  return {
    async start() {
      if (controller) return;
      controller = new AbortController();
      const signal = controller.signal;
      if ((await rest('GET','/users/@me',undefined,true,signal))?.id !== appId) throw refused('Discord 机器人身份不符');
      if (signal.aborted) return;
      loop = gateway(signal, (name,msg) => {
        if (signal.aborted) return;
        if (name === 'INTERACTION_CREATE') return cards.receive(msg,signal);
        if (name !== 'MESSAGE_CREATE') return;
        const event = normalizeMessage(msg,appId);
        if (event) return emit(event);
      }, ready => {
        disconnect?.();
        if (signal.aborted) return;
        if (ready) disconnect = typing?.connect(appId, channel => rest('POST','/channels/'+channel+'/typing',undefined,true,signal));
        status(ready ? 'online' : 'offline');
      }).catch(()=>{ disconnect?.(); if (!signal.aborted) status('offline'); });
    },
    async stop() {
      disconnect?.();
      cards.clear();
      controller?.abort();
      await loop;
      controller = undefined;
      loop = undefined;
      status('offline');
    },
    /** @param {string} key */
    async readResource(key) {
      const ids = key.split('.');
      if (ids.length !== 3 || !ids.every(isId)) return;
      const [channel,message,id] = ids;
      const current = await rest('GET','/channels/'+channel+'/messages/'+message);
      const resource = current?.attachments?.find((/** @type {any} */ f) => f.id === id);
      if (!resource?.url) return;
      const url = new URL(resource.url);
      if (url.origin !== 'https://cdn.discordapp.com' || !url.pathname.startsWith('/attachments/'+channel+'/'+id+'/')) return;
      const result = await (io.fetch ?? fetch)(url,{redirect:'error',signal:AbortSignal.timeout(20000)});
      if (!result.ok) throw Error('Discord 附件读取失败');
      return result;
    },
    /** @param {{chat:{id:string,type?:string,parent?:{id:string,type:string},rootMessageId?:string}}} target
     * @param {{text?:string,quote?:string,buttons?:import('./buttons.js').Action[],file?:{path:string,name?:string},signal?:AbortSignal}} input */
    async send(target, {text = '',quote,buttons,file,signal}) {
      const thread=target.chat.type==='thread';
      const channel=target.chat.id;
      if (!isId(channel) || (thread && (!isId(target.chat.parent?.id) || !isId(target.chat.rootMessageId)))) throw refused('Discord 线程聊天 ID 无效');
      const chunks = splitText(text);
      if (!chunks.length && file) chunks.push('');
      if (!chunks.length) throw refused('Discord 不接受空消息');
      const parts = [];
      try {
        for (const [index,content] of chunks.entries()) {
          signal?.throwIfAborted();
          const card=buttons && index===chunks.length-1 ? cards.prepare(target.chat,buttons) : undefined;
          const payload = {
            ...(card?.components.length ? {components:card.components} : {}),
            content,allowed_mentions:{parse:[],replied_user:false},flags:4,
            ...(index === 0 && isId(quote) ? {message_reference:{message_id:quote,fail_if_not_exists:false}} : {})
          };
          /** @type {FormData|typeof payload} */
          let body = payload;
          if (file && index === chunks.length - 1) {
            body = new FormData();
            body.append('payload_json',JSON.stringify(payload));
            body.append('files[0]',await openAsBlob(file.path),basename(file.name || file.path));
          }
          const sent = await rest('POST','/channels/'+channel+'/messages',body,true,signal);
          if (!isId(sent?.id)) throw Object.assign(Error('Discord 消息回执未确认'),{published:'unknown'});
          card?.confirm(sent.id);
          parts.push({id:sent.id});
        }
      } catch (error) {
        if (parts.length && error instanceof Error) Object.assign(error,{parts});
        throw error;
      }
      return parts;
    }
  };
}
