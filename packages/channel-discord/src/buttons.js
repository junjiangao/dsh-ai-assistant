import { randomUUID } from 'node:crypto';
import { isId } from './rest.js';

/** @typedef {{id:string,label:string,data?:string}} Action */

/** Only the adapter's random opaque id is exposed to Discord. The IM host
 * authorizes the sender and the pending question checks session + origin.
 * @param {string} appId @param {ReturnType<typeof import('./rest.js').createRest>} rest
 * @param {(event:any)=>Promise<unknown>} emit
 * @param {(chat:string,message:string)=>boolean} [canInteract] */
export function createButtons(appId, rest, emit, canInteract) {
  /** @type {Map<string,{actions:Map<string,Action>,chat:any,expires:number}>} */
  const cards = new Map();
  /** Gateway Resume can replay one interaction. Deduplicate the event ID,
   * not a whole card: the IM host still decides which user's choice counts.
   * @type {Set<string>} */
  const received = new Set();
  return {
    clear() { cards.clear(); received.clear(); },
    /** @param {any} chat @param {Action[]} buttons */
    prepare(chat,buttons) {
      /** @type {Map<string,Action>} */
      const actions = new Map();
      const components = [];
      // Discord allows five rows of five buttons. If the UI cannot
      // represent all choices, preserve the complete textual prompt.
      if (buttons.length && buttons.length <= 25 && buttons.every(b => b.label && b.label.length <= 80)) {
        for (let i=0; i<buttons.length; i+=5) {
          components.push({type:1, components:buttons.slice(i,i+5).map(button => {
            const id = 'dsh:' + randomUUID();
            actions.set(id,button);
            return {type:2,style:2,label:button.label,custom_id:id};
          })});
        }
      }
      return {
        components,
        /** @param {string} id */
        confirm(id) {
          if (!actions.size) return;
          cards.set(id,{actions,chat,expires:Date.now()+3600000});
          if (cards.size > 1024) cards.delete(cards.keys().next().value ?? '');
        }
      };
    },
    /** @param {any} input @param {AbortSignal} signal */
    async receive(input, signal) {
      const user = input?.member?.user ?? input?.user;
      const messageId = input?.message?.id;
      if (input?.type !== 3 || input.application_id !== appId || input.data?.component_type !== 2 ||
          !isId(input.id) || !isId(user?.id) || user.bot || user.system || !isId(messageId) ||
          typeof input.token !== 'string' || !input.token || typeof input.data.custom_id !== 'string' ||
          !input.data.custom_id.startsWith('dsh:') || received.has(input.id)) return;
      const card = cards.get(messageId);
      const action = card?.actions.get(input.data.custom_id);
      const callback = '/interactions/'+input.id+'/'+encodeURIComponent(input.token)+'/callback';
      if (!card || card.expires <= Date.now() || canInteract?.(card.chat.id,messageId)===false) {
        cards.delete(messageId);
        // A stale card cannot be resolved after expiry/restart. Explain that
        // only to the clicker, without publishing anything to the channel.
        await rest('POST',callback,{type:4,data:{flags:64,content:'按钮已失效，请按原提示使用文字命令。'}},false,signal)
          .catch(() => {});
        return;
      }
      if (!action || card.chat.id!==input.channel_id) return;
      // Type 6 acknowledges the interaction, not approval or delivery.
      // Never forward its credential to an event or log.
      await rest('POST',callback,{type:6},false,signal).catch(() => {});
      if (signal.aborted) return;
      const chat = card.chat.type ? card.chat : {...card.chat, type: input.guild_id ? 'group' : 'direct'};
      await emit({
        eventId:'callback:'+input.id,
        button:{id:action.id, data:action.data, user:{id:user.id}, chat, message:{id:messageId, chat}, time:Date.now()}
      });
      received.add(input.id);
      if (received.size>4096) received.delete(received.values().next().value ?? '');
    }
  };
}
