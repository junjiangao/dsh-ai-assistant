import { randomUUID } from 'node:crypto';
import { telegramMessageId, threadIdOf } from './normalize.js';

/** @typedef {{id:string,label:string,data?:string}} Action */
/** @typedef {{action:Action,chatId:number,thread?:string,messageId:number,expires:number,seen:Set<string>}} Entry */

/** Bot API callback_data is untrusted and limited to 64 bytes. Keep action
 * ids/data on the originating connection and resolve only a confirmed Telegram
 * message. DSH re-admits the clicker and resolves the original session.
 * @param {string} appId */
export function createButtons(appId) {
  /** @type {Map<string,Entry>} */
  const entries = new Map();
  return {
    /** @param {Action[]} buttons @param {number} chatId @param {string|undefined} thread */
    prepare(buttons,chatId,thread) {
      const rows = buttons.slice(0,100).map(action=>({action,token:randomUUID()}));
      return {
        keyboard:{inline_keyboard:rows.map(({action,token})=>[{text:action.label,callback_data:token}])},
        /** @param {number} messageId */
        confirm(messageId) {
          for (const {action,token} of rows) {
            entries.set(token,{action,chatId,thread,messageId,expires:Date.now()+3600000,seen:new Set()});
            if (entries.size > 4096) entries.delete(entries.keys().next().value ?? '');
          }
        }
      };
    },
    /** @param {any} query @param {(event:any)=>Promise<unknown>} emit */
    async accept(query,emit) {
      const row = entries.get(query.data);
      const message = query.message;
      if (!row || row.expires <= Date.now() || !query.id || !query.from?.id || query.from.is_bot ||
          String(message?.from?.id) !== appId || message?.chat?.id !== row.chatId ||
          message?.message_id !== row.messageId || threadIdOf(message) !== row.thread) return false;
      const actor = String(query.from.id);
      if (row.seen.has(actor)) return false;
      const parent={id:String(row.chatId),type:message.chat.type==='private'?'direct':'group'};
      const addressed=row.thread ? {id:parent.id+'#'+row.thread,type:'thread',parent,rootMessageId:row.thread} : parent;
      const id = telegramMessageId(row.chatId,row.messageId);
      const referrer={chat:parent.id,message:id};
      const {action} = row;
      const accepted=await emit({eventId:'callback:'+query.id,button:{
        id:action.id,data:action.data,chat:addressed,user:{id:String(query.from.id)},message:{id,chat:addressed},referrer,time:Date.now()
      }});
      if (accepted===false) return false;
      // Satori intake precedes IM user/owner checks. A group member who
      // is ignored upstream must not consume the actual requester's control.
      if (parent.type==='direct') entries.delete(query.data);
      else {
        row.seen.add(actor);
        if (row.seen.size>32) row.seen.delete(row.seen.values().next().value ?? '');
      }
      return true;
    },
    clear(){entries.clear();}
  };
}
