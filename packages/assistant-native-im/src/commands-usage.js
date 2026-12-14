import { readTurn, visibleSteps } from '@junjiangao/assistant-runtime/turn';

/** @param {unknown} value @returns {number} */
function countOf(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/** @param {number} value @returns {string} */
function formatCount(value) {
  return value.toLocaleString('en-US');
}

/** A retry is a separate attempt. A final message and attempt for the
 * same step must not double-count a reported sample.
 * @param {readonly any[]} events @param {number} [turn] */
export function sessionUsage(events, turn) {
  const turns = new Set();
  let steps = 0;
  let calls = 0;
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let reasoning = 0;
  const samples = new Map();
  let attempt = 0;
  for (const event of events) {
    if (turn !== undefined && event.data?.turn !== turn) continue;
    if (event?.type === 'turn/start') {
      turns.add(event.data?.turn);
      continue;
    }
    if (event?.type === 'step/start') {
      steps += 1;
      continue;
    }
    if (event.type === 'llm/retry-started') { attempt++; continue; }
    if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') continue;
    const usage = event.data?.usage ?? event.data?.stream?.findLast?.((/** @type {any} */ r) =>
      r.type === 'chunk' && r.chunk?.type === 'usage')?.chunk?.usage;
    if (usage && Number.isFinite(usage.inputTokens) && Number.isFinite(usage.outputTokens))
      samples.set(JSON.stringify([event.data.turn,event.data.step,attempt]),usage);
  }
  for (const usage of samples.values()) {
    calls += 1;
    input += countOf(usage.inputTokens);
    output += countOf(usage.outputTokens);
    cacheRead += countOf(usage.cacheReadTokens);
    cacheWrite += countOf(usage.cacheWriteTokens);
    reasoning += countOf(usage.reasoningTokens);
  }
  return { turns: turns.size, steps, calls, input, output, cacheRead, cacheWrite, reasoning };
}

/** @param {readonly any[]} events @param {string} level */
export function usageFooter(events, level) {
  if (!['compact', 'detailed'].includes(level)) return '';
  const usage = sessionUsage(events);
  if (!usage.calls) return '';
  const total = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
  return level === 'compact' ? '本轮用量 · ' + total + ' tokens' :
    '本轮用量 · 输入 ' + usage.input + ' · 输出 ' + usage.output + ' · 缓存读 ' + usage.cacheRead +
    ' · 缓存写 ' + usage.cacheWrite + ' · 共 ' + total + ' tokens';
}

/** Only committed public text, never stream deltas, tool previews, hidden
 * reasoning, or an adjacent turn's answer. Stop notices belong to the caller.
 * @param {readonly any[]} events @param {{replies:string, usage:string}} policy */
export function renderTurn(events, policy) {
  const end = events.findLast(event => event.type === 'turn/end');
  const turn = end?.data?.turn;
  if (turn === undefined || end.data.reason?.kind !== 'completed') return '';
  const rows = events.filter(event => event.data?.turn === turn);
  const {steps} = visibleSteps(rows, turn);
  const texts = [...steps.entries()].sort(([a],[b]) => a - b).map(([,text]) => text);
  const text = policy.replies === 'final' ? texts.at(-1) : texts.join('\n\n');
  if (!text?.trim()) return '';
  return [text,usageFooter(rows, policy.usage)].filter(Boolean).join('\n\n');
}

/** @param {any} agent */
function nativeUsage(agent) {
  const values = agent.ctx.get('sessionProjections')?.getProjections(agent.session,['tokenUsage','sessionStats'])?.values;
  const usage = values?.tokenUsage;
  if (!usage) return;
  return { input:usage.uncachedInputTokens, output:usage.outputTokens, cacheRead:usage.cacheReadTokens,
    cacheWrite:usage.cacheWriteTokens, reasoning:0, calls:undefined,
    turns:values.sessionStats?.turns, steps:values.sessionStats?.steps };
}

/** @param {any} agent @param {string} scope @param {string} model */
export async function usageText(agent, scope, model) {
  if (!['', 'session', 'turn'].includes(scope)) return '用法：/usage [turn|session]。';
  let usage;
  /** @type {number|undefined} */
  let turn;
  if (scope === 'turn') {
    const {events,complete} = await readTurn(agent.session);
    if (!complete) return '用量未知：回合记录不完整。';
    turn = events.findLast(event => event.type === 'turn/end')?.data?.turn;
    if (turn === undefined) return '当前没有已完成的回合。';
    if (!events.some(event => event.type === 'turn/start' && event.data.turn === turn)) return '用量未知：回合记录不完整。';
    usage = sessionUsage(events,turn);
  } else {
    usage = nativeUsage(agent);
    if (!usage) {
      const {session} = agent;
      const end = session.seq;
      if (!Number.isSafeInteger(end) || end < 0 || end > 1024) return '用量未知：当前会话缺少完整用量投影。';
      const events = [];
      for (let from = 0; from < end; from += 128) {
        events.push(...await session.readEvents(from,Math.min(from + 128,end)));
      }
      if (events.length !== end) return '用量未知：会话记录不完整。';
      usage = sessionUsage(events);
    }
  }
  const title = turn !== undefined ? '【回合 ' + turn + ' 用量】' :
    usage.calls === undefined ? '【当前会话用量（宿主投影）】' : '【当前会话用量（事件记录）】';
  const lines = [title, '• 当前模型 · ' + model];
  if (usage.turns !== undefined && usage.steps !== undefined) lines.push('• 回合 · ' + usage.turns + '，步骤 · ' + usage.steps);
  if (usage.calls === 0) return lines.concat('• 未记录模型用量。').join('\n');
  lines.push('• 输入 · ' + formatCount(usage.input) + '（缓存读 ' + formatCount(usage.cacheRead) + '，缓存写 ' + formatCount(usage.cacheWrite) + '）',
    '• 输出 · ' + formatCount(usage.output) + (usage.reasoning > 0 ? '（含推理 ' + formatCount(usage.reasoning) + '）' : ''),
    '• 合计 · ' + formatCount(usage.input + usage.output + usage.cacheRead + usage.cacheWrite) + ' tokens（记录用量，非账单）');
  return lines.join('\n');
}
