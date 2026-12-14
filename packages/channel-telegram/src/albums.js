import { normalizeUpdate } from './normalize.js';

/** @typedef {NonNullable<ReturnType<typeof normalizeUpdate>> & {aliases?:string[]}} Event */
/** DSH stores the combined message and every receipt alias. Do not introduce
 * an adapter spool: until intake succeeds, ask Telegram for the SAME offset.
 * @param {any[]} page @param {()=>Promise<any[]>} refresh @param {()=>Promise<unknown>} pause */
export async function settleAlbums(page,refresh,pause) {
  /** @param {any[]} rows */
  const count = rows => rows.filter(row=>row.message?.media_group_id).length;
  let size = count(page);
  if (!size) return page;
  const rows = new Map(page.map(row=>[row.update_id,row]));
  // A busy chat must not starve this batch. A later sibling remains a
  // separate, identifiable attachment, never appended to a submitted turn.
  for (let i=0; i<3 && rows.size<100; i++) {
    await pause();
    for (const row of await refresh()) rows.set(row.update_id,row);
    const next = count([...rows.values()]);
    if (size === next) break;
    size = next;
  }
  return [...rows.values()].sort((a,b)=>a.update_id-b.update_id);
}

/** @param {(id:string)=>boolean} known */
export function albumIntake(known) {
  /** @type {Set<string>} */
  const recent = new Set();
  /** @param {string} key */
  function remember(key) {
    recent.add(key);
    if (recent.size>1024) recent.delete(recent.values().next().value ?? '');
  }
  /** @param {any[]} page @param {{id:string,username:string}} self */
  return (page,self) => {
    /** @type {Map<string,Event>} */
    const groups = new Map();
    /** @type {Map<any,{event:Event,accepted?:()=>void}>} */
    const batch = new Map();
    for (const update of page) {
      const event = normalizeUpdate(update,self);
      if (!event) continue;
      const id = update.message.media_group_id;
      if (!id || !event.attachments.length) {
        batch.set(update,{event});
        continue;
      }
      const key = JSON.stringify([event.chat.id,event.thread?.id,event.sender.id,id]);
      if (known(event.id)) {remember(key);continue;}
      const first = groups.get(key);
      if (first) {
        (first.aliases ??= []).push(event.id);
        first.attachments.push(...event.attachments);
        if (event.text) first.text = [first.text,event.text].filter(Boolean).join('\n');
        first.mentionsSelf ||= event.mentionsSelf;
        first.quote ??= event.quote;
      } else {
        groups.set(key,event);
        if (recent.has(key)) event.text = ['追加附件',event.text].filter(Boolean).join('\n');
        batch.set(update,{event,accepted:()=>remember(key)});
      }
    }
    return batch;
  };
}
