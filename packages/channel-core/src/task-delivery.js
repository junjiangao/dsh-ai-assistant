import { deliverSegments, sendSegment } from './final-delivery.js';
import { hashText } from './util.js';

/** @typedef {{childId:string,receiptId?:string}} TaskReference */
/** @typedef {{messageId?:string,receiptId?:string,delivery:'sent'|'unknown'|'partial'|'rejected'}} TaskReceipt */

/**
 * Task bodies reuse the channel ledger, never the parent's active turn or draft.
 * A retry must name the original receipt. It never rebuilds old segments from the
 * task result, since chunking and adapter limits may have changed since then.
 * @param {{reference:TaskReference, routeKey:string, text:string, chunks:()=>Promise<string[]>,
 *   ledger:import('./stores.js').ChannelStores['ledger'], adapter:import('./protocol.js').ChannelAdapter,
 *   chat:import('./protocol.js').ChatRef, pacer:import('./rate-limit.js').ChatPacer, key:string}} options
 * @returns {Promise<TaskReceipt>}
 */
export async function deliverTask({ reference, routeKey, text, chunks, ledger, adapter, chat, pacer, key }) {
  const sessionId = reference.childId;
  let entry = ledger.findByTurn(sessionId, 0);
  if (entry && (entry.kind !== 'task' || entry.routeKey !== routeKey || entry.tombstone)) return { delivery:'unknown' };
  if (reference.receiptId !== undefined && entry?.id !== reference.receiptId) return { delivery:'unknown' };
  if (entry?.state === 'final') return { delivery:'sent', receiptId:entry.id, messageId:entry.messageId ?? undefined };
  if (entry && (!reference.receiptId || !entry.segments?.length ||
      entry.segments.some(part => part.status === 'unknown' || part.status === 'sending'))) return { delivery:'unknown' };
  // A retry must not even invoke a new transport's splitter (possibly an RPC).
  const initial = entry ? [] : await chunks();
  const receipt = entry ?? await ledger.open({routeKey,sessionId,turn:0,kind:'task'});
  const receiptId = receipt.id;
  const body = entry?.text ?? text;
  /** @type {import('./final-delivery.js').Segment[]} */
  const segments = entry?.segments ? structuredClone(entry.segments) :
    initial.map(text => ({kind:'text', text, status:'pending'}));
  const save = () => ledger.draft(receiptId, {segments,text:body});
  try {
    await deliverSegments({segments, save, send:async part => {
      const sent = await sendSegment(adapter,chat,pacer,key,part);
      if (!sent?.messageId) throw new Error('任务分段没有可核对的回执');
      return sent;
    }});
  } catch {
    const unknown = segments.some(part => part.status === 'sending' || part.status === 'unknown');
    const delivery = unknown ? 'unknown' : segments.some(part => part.status === 'sent') ? 'partial' : 'rejected';
    await ledger.abandon(receiptId, 'task-' + delivery);
    return { receiptId, delivery };
  }
  const ids = segments.map(part => part.messageId ?? '');
  await ledger.finalize(receiptId,{messageId:ids[0],messageIds:ids,text:body,finalHash:hashText(body)});
  return { receiptId, delivery:'sent', messageId:ids[0] };
}
