/** Use exact live boundaries if available. Recovery without a known opening
 * marker scans a bounded tail. Capture the end once so appends cannot move it.
 * @param {any} session @param {number} [turn]
 * @param {{fromSeq?:number,toSeqExclusive?:number}} [range]
 * @returns {Promise<{events:any[], complete:boolean}>}
 */
export async function readTurn(session, turn, {fromSeq,toSeqExclusive} = {}) {
  const size = 128, pages = 8;
  const read = session?.readEvents ?? session?.snapshotEvents;
  if (typeof read !== 'function') return {events:[], complete:false};
  const knownSize = Number.isSafeInteger(session.seq) && session.seq >= 0;
  let end = toSeqExclusive ?? (knownSize ? session.seq : 0);
  /** @type {any[]} */
  let events = [];
  // A known live turn may be longer than the recovery cap. Do not visit
  // neighbouring turns, including if another prompt has already started.
  if (turn !== undefined && fromSeq !== undefined && toSeqExclusive !== undefined && session.readEvents) {
    for (let from=fromSeq; from<end; from+=size) {
      const batch = await session.readEvents(from,Math.min(from+size,end));
      for (const row of batch) if (row.data?.turn === turn) events.push(row);
    }
    return {events, complete:events[0]?.type === 'turn/start' && events.at(-1)?.type === 'turn/end'};
  }
  for (let page = 0; page < pages; page++) {
    const from = Math.max(0, end-size);
    // Legacy adapters without a sequence counter cannot page backwards.
    const batch = !knownSize && toSeqExclusive === undefined ? await read.call(session) : await read.call(session, from, end);
    events = [...batch, ...events];
    const start = events.findLastIndex(item => item.type === 'turn/start' &&
      (turn === undefined || item.data?.turn === turn));
    if (start >= 0 || from === 0) {
      const selected = turn ?? events[start]?.data?.turn ?? events.findLast(item => item.type === 'turn/end')?.data?.turn;
      return {events:events.slice(Math.max(start,0)).filter(item => selected === undefined || item.data?.turn === selected), complete:true};
    }
    end = from;
  }
  return {events:events.filter(item => turn !== undefined && item.data?.turn === turn), complete:false};
}

/** Tool preambles, reasoning and diagnostics are never artifact text.
 * @param {any[]} blocks @returns {string} */
export function visibleText(blocks) {
  if (!Array.isArray(blocks) || blocks.some(block => block?.type === 'tool-call')) return '';
  return blocks.filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text).join('');
}

/** @param {readonly any[]} events @param {number} [turn] */
export function visibleSteps(events, turn) {
  /** @type {Map<number,string>} */
  const steps = new Map();
  let lastCommittedStep = -1;
  for (const event of events) {
    if (event.type !== 'assistant/message' || (turn !== undefined && event.data?.turn !== turn)) continue;
    const step = event.data?.step ?? 0;
    lastCommittedStep = Math.max(lastCommittedStep, step);
    const text = visibleText(event.data?.message?.content);
    if (text.trim()) steps.set(step, steps.has(step) ? steps.get(step) + '\n\n' + text : text);
  }
  return { steps, lastCommittedStep };
}

/** @param {string} kind */
export function stopNotice(kind) {
  switch (kind) {
    case 'aborted': return '本回合已取消，输出可能不完整';
    case 'blocked': return '本回合已阻断，输出可能不完整';
    case 'max-tokens': return '达到输出上限，内容可能不完整';
    case 'interrupted': return '本回合被中断';
    case 'forked': return '会话已分叉，原回合未完成';
    default: return '';
  }
}
