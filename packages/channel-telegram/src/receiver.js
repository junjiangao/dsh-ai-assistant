import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { writeJsonAtomicSync } from '@junjiangao/channel-core';

/** @typedef {{event:any,attempts:number,next:number,first:number,members:string[]}} Item */
/** Durable reception with bounded, per-route execution and persisted album aggregation.
 * @param {{path:string, ingest:(event:any)=>Promise<any>, error:(error:unknown)=>void, initialOffset?:number, now?:()=>number}} options */
export function createReceiver({ path, ingest, error, initialOffset = 0, now = Date.now }) {
  /** @type {{version:1,offset:number,lastPoll:number,items:Item[],seen:Record<string,number>,quarantine?:Array<{id?:number,update:any,reason:string}>}} */
  let state = { version: 1, offset: initialOffset, lastPoll: now(), items: [], seen: {} };
  if (existsSync(path)) {
    const saved = JSON.parse(readFileSync(path, 'utf8'));
    if (saved.version !== 1 || !Array.isArray(saved.items) || !Number.isSafeInteger(saved.offset)) throw new Error('Telegram 接收队列格式无效');
    state = { ...saved, seen: saved.seen ?? {} };
  }
  /** @type {Map<string,Promise<unknown>>} */
  const active = new Map();
  let stopped = false;
  const save = () => writeJsonAtomicSync(path, state);
  const routeOf = (/** @type {any} */ event) => JSON.stringify([event.chatId, event.threadId ?? '']);
  return {
    offset: () => state.offset,
    /** @param {any[]} events @param {number} next @param {Array<{id?:number,update:any,reason:string}>} [rejected] */
    accept(events, next, rejected = []) {
      if (state.items.length + events.length > 1000) throw new Error('Telegram 接收队列已满，等待执行后继续轮询');
      const previous = state;
      state = structuredClone(state);
      try {
        for (let event of events) {
          if (state.seen[event.rawId] || state.items.some((row) => row.members.includes(event.rawId))) continue;
          const album = event.telegram?.mediaGroupId;
          let rawId = album ? 'album-' + createHash('sha256').update(JSON.stringify([routeOf(event), event.userId, album])).digest('hex').slice(0, 32) : event.rawId;
          let pending = state.items.find((row) => row.event.rawId === rawId);
          if (album && (state.seen[rawId] || (pending && active.has(routeOf(event))))) {
            rawId = event.rawId;
            pending = undefined;
            event = { ...event, text: '（相册追加附件）\n' + event.text };
          }
          if (pending) {
            pending.members.push(event.rawId);
            pending.event.attachments = [...(pending.event.attachments ?? []), ...(event.attachments ?? [])];
            pending.event.text = [pending.event.text, event.text].filter(Boolean).join('\n');
            pending.event.nextCursor = event.nextCursor;
            pending.next = Math.min(pending.first + 5000, now() + 750);
          } else {
            state.items.push({ event: { ...event, rawId }, members: [event.rawId], attempts: 0, first: now(), next: album ? now() + 750 : 0 });
          }
        }
        if (rejected.length) state.quarantine = [...(state.quarantine ?? []), ...rejected].slice(-100);
        state.offset = next;
        // Only advance this timestamp when a platform update actually arrived.
        if (events.length) state.lastPoll = now();
        state.seen = Object.fromEntries(Object.entries(state.seen).filter(([, stamp]) => stamp > now() - 86400000).slice(-5000));
        save();
      } catch (failure) { state = previous; throw failure; }
    },
    refreshGeneration() {
      if (state.items.length === 0 && state.lastPoll < now() - 7 * 86400000) {
        state = { ...state, offset: 0, lastPoll: now() };
        save();
      }
    },
    pump() {
      if (stopped) return;
      const blocked = new Set();
      for (const item of state.items) {
        const key = routeOf(item.event);
        if (blocked.has(key)) continue;
        blocked.add(key);
        if (active.size >= 8 || active.has(key) || item.next > now()) continue;
        const work = Promise.resolve().then(async () => {
          try {
            const result = await ingest(item.event);
            if (result.status === 'failed') throw result.error ?? new Error('Telegram 输入暂未受理');
            const current = state.items.find((row) => row.event.rawId === item.event.rawId);
            for (const id of current?.members ?? item.members) state.seen[id] = now();
            state.seen[item.event.rawId] = now();
            state.items = state.items.filter((row) => row.event.rawId !== item.event.rawId);
          } catch (failure) {
            const current = state.items.find((row) => row.event.rawId === item.event.rawId);
            if (current) {
              current.attempts += 1;
              current.next = now() + Math.min(60000, 1000 * 2 ** Math.min(6, current.attempts));
            }
            error(failure);
          }
          save();
        }).catch(error).finally(() => active.delete(key));
        active.set(key, work);
      }
    },
    size: () => state.items.length,
    pause() {stopped=true;},
    async stop() { stopped = true; await Promise.allSettled(active.values()); }
  };
}
