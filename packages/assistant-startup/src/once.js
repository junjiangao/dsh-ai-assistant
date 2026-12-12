import { readTurn, visibleSteps, stopNotice } from '@junjiangao/assistant-runtime/turn';
import { ASSISTANT_WORKSPACE_TITLE, createSessionInWorkspace } from '@junjiangao/assistant-runtime/workspace';
import { systemClock } from './clock.js';

/**
 * 跑一个回合、把终稿打印到 stdout 后退出（设计文档 §9.6）。
 *
 * 走 `sessionController` 而不是直连 `ctx.agents.create`：只有前者会挂上 agent preset，
 * 也就是"同一身份、同一套工具"的那份组合（`dsh-headless` 的直连路径会绕过 preset）。
 *
 * @param {object} deps
 * @param {any} deps.ctx
 * @param {string} deps.task
 * @param {number} deps.timeoutMs
 * @param {string} [deps.workspaceDir] 新会话的默认工作目录（`$DSH_HOME/workspace`）
 * @param {{ write: (chunk: string) => void }} deps.stdout
 * @param {{ write: (chunk: string) => void }} deps.stderr
 * @param {{ now: () => number }} [deps.clock]
 * @returns {Promise<{ exitCode: number, text: string, sessionId: string, reason?: any, timedOut?: boolean }>}
 */
export async function runOnce({ ctx, task, timeoutMs, workspaceDir, stdout, stderr, clock = systemClock }) {
  // 插件 apply 是同步的；其余行（session-controller 等）可能还没挂上。等 Loader 收敛再取服务。
  await ctx.get('loader')?.await?.();
  const sessionController = ctx.get('sessionController');
  if (sessionController === undefined) throw new Error('assistant-startup: --once 需要 sessionController 服务；当前组合没有它');
  // 与常驻模式的入站/命令同一条口径：一次性回合也用默认工作区，不落到家目录。
  // 有工作区注册表时走宿主的 workspaceId（建会话与挂接一步完成，Web 侧才有归组）；
  // 没有时回退 cwd。挂接失败会保留已建会话，不回退重建第二个。
  const bound = await createSessionInWorkspace({
    controller: sessionController,
    registry: ctx.get('workspaceRegistry'),
    cwd: workspaceDir,
    title: ASSISTANT_WORKSPACE_TITLE,
    warn: (message) => stderr.write('dsh: ' + message + '\n')
  });
  const sessionId = /** @type {string} */ (bound.created.sessionId);
  stderr.write(`dsh: 一次性回合（session ${sessionId}）\n`);

  /** @type {{ turn?:number, fromSeq?:number, toSeqExclusive?:number, reason?:any }} */
  let active = {};
  /** @type {() => void} */
  let stopListener = () => {};
  const turnEnded = new Promise((resolve) => {
    stopListener = ctx.on('session/event', (/** @type {any} */ session, /** @type {any} */ event) => {
      if (session?.id !== sessionId) return;
      // Child settlement can wake the parent before waitForTreeWork returns.
      // Output and terminal reason must belong to the same final parent turn.
      if (event.type === 'turn/start') {
        active = {turn:event.data?.turn,fromSeq:event.seq};
        return;
      }
      if (event.type !== 'turn/end' || (active.turn !== undefined && active.turn !== event.data?.turn)) return;
      active.turn = event.data?.turn;
      active.toSeqExclusive = event.seq === undefined ? undefined : event.seq + 1;
      active.reason = event.data?.reason;
      resolve(undefined);
    }, { global: true });
  });

  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  const timedOut = new Promise((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs);
  });

  try {
    await sessionController.prompt({
      sessionId,
      content: [{ type: 'text', text: task }],
      requestId: `once-${clock.now().toString(36)}`,
      mode: 'queue'
    }, new AbortController().signal);

    const outcome = await Promise.race([turnEnded.then(() => 'done'), timedOut]);
    if (outcome === 'timeout') {
      try {
        sessionController.cancel({ sessionId });
      } catch {
        /* 超时退出优先，取消失败不改变结论 */
      }
      stderr.write(`dsh: 一次性回合在 ${timeoutMs}ms 内没有结束，已请求中断\n`);
      return { exitCode: 124, text: '', sessionId, timedOut: true };
    }

    const resolved = await sessionController.resolveAgent(sessionId).catch((/** @type {any} */ error) => ({ error }));
    const agent = resolved?.agent;
    if (agent !== undefined) {
      const subagents = ctx.get('subagents');
      while (true) {
        await agent.whenIdle();
        const idleSeq = agent.session.seq;
        const busy = await subagents?.waitForTreeWork?.(agent);
        if (!busy && agent.status === 'idle' && agent.session.seq === idleSeq) break;
      }
    }

    const sessionsService = ctx.get('sessions');
    const session = sessionsService?.get(sessionId) ?? agent?.session;
    const terminal = {...active};
    const {events,complete}=await readTurn(session,terminal.turn,terminal);
    const folded=foldLastTurn(events);
    // 一次性进程说走就走：不 flush 的话这一轮的事件不会落进 JSONL（会话也就查不到）。
    if (sessionsService !== undefined && session !== undefined) {
      await sessionsService.flush?.(session).catch?.(() => undefined);
    }
    if (!complete) stderr.write('dsh: 回合记录不完整，请核对原会话。\n');
    const text = folded.text.trim();
    if (text !== '') stdout.write(`${text}\n`);
    const reason = terminal.reason ?? folded.reason;
    if (reason?.kind === 'error') {
      stderr.write(`dsh: ${reason.error?.code ?? 'ERROR'}: ${reason.error?.message ?? '回合失败'}\n`);
    } else if (stopNotice(reason?.kind)) {
      stderr.write('dsh: ' + stopNotice(reason?.kind) + '\n');
    }
    return {
      exitCode: complete && reason?.kind === 'completed' ? 0 : 1,
      text,
      sessionId,
      ...(reason === undefined ? {} : { reason })
    };
  } finally {
    clearTimeout(timer);
    stopListener();
  }
}

/**
 * 取最后一轮的助手正文（多步之间用空行分隔），以及该轮的结束原因。
 * @param {readonly any[]} events
 * @returns {{ text: string, reason?: any }}
 */
export function foldLastTurn(events) {
  const start=events.findLastIndex(event=>event.type==='turn/start');
  if (start < 0) return {text:''};
  const {steps}=visibleSteps(events.slice(start), events[start].data?.turn);
  const reason=events.slice(start).findLast(event=>event.type==='turn/end')?.data?.reason;
  return {text:[...steps.values()].join('\n\n'), ...(reason ? {reason} : {})};
}
