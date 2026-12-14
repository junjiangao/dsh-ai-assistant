import { randomUUID } from 'node:crypto';
import { Status } from '@deepseek-ai/cordis-plugin-im-core';

/** Isolated proof against 3c8592f vendor/im/adapter-qq. Only ordinary
 * incoming group mentions/C2C and single-part passive text replies.
 * No registering a second QQBot, copying its secret, or issuing active
 * sends. The official adapter owns the gateway, token and PassiveManager.
 * @typedef {{key:string,ref:{chatId:string,chatType:string,msg_id:string,receivedAt:number},
 *   sender:string,seen:number}} Route */

const refuse=()=>Object.assign(Error('QQ passive operation unavailable'),{published:'no'});
const uncertain=()=>Object.assign(Error('QQ receipt unknown'),{published:'unknown'});

/** Reject unsupported content rather than silently stripping a quote,
 * mention, forward, button, attachment or structured card.
 * @param {any} node @returns {string} */
function plain(node) {
  if (node.type==='text' && typeof node.attrs.content==='string') return node.attrs.content;
  if (node.type==='br') return '\n';
  if (node.type!=='message' && node.type!=='p') throw refuse();
  return node.children.map(plain).join(node.type==='p'?'':'\n');
}

/** Requires a dedicated resident Satori context (no direct IM listener).
 * No application profile selects this candidate.
 * @param {import('./resident-buffer.js').Account} account @param {any} bot
 * @param {{emit:(frame:any)=>Promise<unknown>,status:(value:'online'|'offline')=>void}} hooks */
export function qqPassiveClient(account,bot,hooks) {
  if (bot.id!==account.bot || bot.platform!=='qq' || bot.config.transport!=='ws' || bot.isActive ||
      bot.ctx.get('im') || bot.config.stream || bot.config.keyboard || bot.config.markdown) throw refuse();
  const {groupWindowMs,c2cWindowMs}=bot.config.passive;
  const lifetime=Math.max(groupWindowMs,c2cWindowMs,3600000);
  /** @type {Map<string,Route>} */
  const routes=new Map();
  /** @type {Map<string,Route>} */
  const byKey=new Map();

  /** @param {any} session */
  async function receive(session) {
    if (session.bot.id!==account.bot) return;
    const message=session.message;
    const ref=message?.referrer;
    if (session.type!=='message' || !message || session.event.id!==message.id ||
        !ref || ref.msg_id!==message.id || !Number.isSafeInteger(ref.receivedAt) || !Number.isSafeInteger(message.time) ||
        ref.chatId!==message.chat.id || ref.chatType!==message.chat.type ||
        message.sender.isBot || message.quote || message.mentions.all || message.mentions.users.length ||
        (ref.chatType==='group' && !message.mentions.self)) throw refuse();
    const text=plain(message.content);
    const now=Date.now();
    for (const [id,entry] of routes) if (now-entry.seen>=lifetime) {
      routes.delete(id);
      byKey.delete(entry.key);
    }
    const existing=routes.get(message.id);
    if (existing) {
      // The QQ gateway serializes dispatches. The first occurrence has
      // already committed: a redelivery must not renew a reply window.
      if (existing.ref.chatId!==ref.chatId || existing.sender!==message.sender.id) throw refuse();
      return;
    }
    if (routes.size>=4096) throw refuse();
    const key=randomUUID();
    const route={key,sender:message.sender.id,seen:now,
      ref:{chatId:ref.chatId,chatType:ref.chatType,msg_id:message.id,
        receivedAt:Math.min(now,ref.receivedAt,message.time)}};
    routes.set(message.id,route);
    try {
      // ws.ts waits for satori/receive before advancing the resume seq.
      // Only SQLite commit is promised here, not worker admission or reply.
      await hooks.emit({id:message.id,chat:message.chat,sender:message.sender,time:message.time,text,
        aliases:message.aliases,mentionsSelf:message.mentions.self,referrer:{qqPassiveV1:key}});
    } catch {
      routes.delete(message.id);
      throw refuse();
    }
  }
  const offReceive=bot.ctx.on('satori/receive',receive);
  const offStatus=bot.ctx.on('login-updated',(/** @type {any} */ session)=>{
    if (session.bot.id===account.bot) hooks.status(bot.status===Status.ONLINE?'online':'offline');
  });
  return {
    async start() {
      await bot.start();
      if (!bot.isActive || !bot.adapter) throw refuse();
    },
    async stop() {
      await bot.dispose();
      offReceive();
      offStatus();
      routes.clear();
      byKey.clear();
    },
    /** @param {any} frame @param {boolean} admitted */
    confirmPassive(frame,admitted) {
      const route=routes.get(frame.id);
      if (!route || route.key!==frame.referrer?.qqPassiveV1) throw refuse();
      if (admitted) byKey.set(route.key,route);
    },
    /** @param {any} target @param {any} input */
    async send(target,input) {
      const route=byKey.get(target?.referrer?.qqPassiveV1);
      if (!route || Object.keys(target.referrer).length!==1 || bot.status!==Status.ONLINE || target.chat?.id!==route.ref.chatId ||
          target.chat.type!==route.ref.chatType || Object.keys(target).some(k=>!['chat','referrer'].includes(k)) ||
          typeof input?.text!=='string' || !input.text.trim() || Buffer.byteLength(input.text)>1800 ||
          typeof input.operation!=='string' || !input.operation.trim() || input.operation.length>256 ||
          Object.keys(input).some(k=>!['operation','text'].includes(k)) ||
          Date.now()<route.ref.receivedAt) throw refuse();
      // Stock sendMessagePayload falls back to an active send when the
      // budget expires and bumps a fresh 40054005 once. This trial does
      // neither. Book one official ticket and use the typed REST route
      // once, refusing reused operations even after a worker change.
      const ticket=bot.passive.claim(route.ref,{idempotencyKey:input.operation+':0'});
      if (!ticket || ticket.reused || ticket.field!=='msg_id' || ticket.chatId!==route.ref.chatId ||
          ticket.key!==route.ref.msg_id || Date.now()>=ticket.until) throw refuse();
      try {
        const answer=await bot.api.sendMessage(bot.address(target),{
          msg_type:0,content:input.text,msg_id:ticket.key,msg_seq:ticket.seq
        });
        if (typeof answer?.id!=='string' || !answer.id.trim()) throw uncertain();
        const alias=answer.ext_info?.ref_idx;
        return [{id:answer.id,...(typeof alias==='string' && alias ? {aliases:[alias]} : {})}];
      } catch (error) {
        const outcome=bot.classify(error);
        if (outcome.code!==40054005 && outcome.published==='no') throw refuse();
        throw uncertain();
      }
    }
  };
}
