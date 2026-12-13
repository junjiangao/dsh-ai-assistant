import { setTimeout as delay } from 'node:timers/promises';

/** Physical-chat budget shared by all topics, previews and typing ticks.
 * @param {{now?:()=>number,sleep?:(ms:number)=>Promise<unknown>}} [options] */
export function createTelegramBudget({ now = Date.now, sleep = delay } = {}) {
  /** @type {Map<string,{ticks:number[],blocked:number,pending:number,tail:Promise<unknown>}>} */
  const chats = new Map();
  return {
    /** @template T @param {string} chat @param {'preview'|'typing'|'send'} kind @param {()=>Promise<T>} action */
    async run(chat, kind, action) {
      let entry = chats.get(chat);
      if (!entry) {
        entry = { ticks: [], blocked: 0, pending: 0, tail: Promise.resolve() };
        chats.set(chat, entry);
      }
      const state = entry;
      state.pending += 1;
      const work = state.tail.catch(() => undefined).then(async () => {
        const current = now();
        state.ticks = state.ticks.filter((tick) => tick > current - 30000);
        const recent = state.ticks.filter((tick) => tick > current - 5000);
        let until = state.blocked;
        if (kind !== 'send') {
          if (state.ticks.length >= 40) until = Math.max(until, state.ticks[0] + 30000);
          if (recent.length >= 20) until = Math.max(until, recent[0] + 5000);
        }
        if (until > current && kind !== 'send') return undefined;
        if (until > current) await sleep(until - current);
        if (kind !== 'send') state.ticks.push(now());
        try { return await action(); }
        catch (error) {
          const wait = /** @type {any} */ (error)?.retryAfterMs;
          if (Number.isFinite(wait)) state.blocked = now() + Math.max(0, wait);
          throw error;
        }
      });
      state.tail = work;
      try { return await work; }
      finally {
        state.pending -= 1;
        if (chats.size > 512) {
          for (const [key, value] of chats) {
            if (value !== state && value.pending === 0 && (value.ticks.at(-1) ?? 0) < now() - 30000 && value.blocked < now()) chats.delete(key);
          }
        }
      }
    }
  };
}
