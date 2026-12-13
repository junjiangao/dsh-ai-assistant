import { isId } from './rest.js';

/** Only publish the typing indicator. No model deltas, tools or reasoning
 * appear on this platform. Stop on turn end, connection change or revocation.
 * @param {(trigger:any)=>boolean} [enabled] */
export function createTyping(enabled = () => true) {
  /** @typedef {(channel:string)=>Promise<unknown>} Send */
  /** @type {Map<string,Send>} */
  const bots = new Map();
  /** @type {Map<string,{send:Send,timer:NodeJS.Timeout}>} */
  const states = new Map();
  /** @param {any} trigger @param {number} turn @param {string} sessionId */
  const keyOf = (trigger, turn, sessionId) => JSON.stringify([trigger.key, turn, sessionId]);
  /** @param {string} key */
  function stop(key) {
    clearInterval(states.get(key)?.timer);
    states.delete(key);
  }
  /** @param {any} trigger @param {number} turn @param {string} sessionId */
  const close = (trigger, turn, sessionId) => stop(keyOf(trigger,turn,sessionId));
  return {
    finish:close, cancel:close,
    /** @param {string} id @param {Send} send */
    connect(id,send) {
      const bot = 'discord:' + id;
      bots.set(bot,send);
      return () => {
        if (bots.get(bot) === send) bots.delete(bot);
        for (const [key,state] of states) if (state.send === send) stop(key);
      };
    },
    /** @param {{trigger:any,turn:number,sessionId:string,canPublish:()=>boolean}} update */
    preview({trigger,turn,sessionId,canPublish}) {
      const key = keyOf(trigger,turn,sessionId);
      const bot = trigger.chat.bot;
      const channel = trigger.chat.ref.id;
      const send = bots.get(bot);
      if (!send || !isId(channel) || states.has(key) || !enabled(trigger)) return;
      let busy = false;
      const tick = () => {
        if (bots.get(bot) !== send || !canPublish()) return stop(key);
        if (busy) return;
        busy = true;
        void send(channel).catch(() => {}).finally(() => {busy = false;});
      };
      states.set(key,{send,timer:setInterval(tick, 8000).unref()});
      tick();
    }
  };
}
