/**
 * 只读宿主的工作目录与已提交预设，不恢复 Agent 或复制事件日志。
 * @param {any} ctx @param {string} sessionId
 * @returns {Promise<{cwd?:string,agentPreset?:string}>}
 */
export async function readSessionMetadata(ctx, sessionId) {
  const session = ctx.get('sessions')?.get?.(sessionId);
  if (session) {
    const presets = ctx.get('agentPresets');
    const preset = presets?.presetForSession
      ? presets.presetForSession(session) : session.header?.agentPreset;
    return { cwd: session.header?.cwd, agentPreset: preset ?? undefined };
  }
  const query = ctx.get('sessionQuery');
  if (!query?.observeSession) return {};
  let observation;
  try { observation = await query.observeSession(sessionId); }
  catch (error) {
    if (/** @type {any} */ (error)?.code === 'SESSION_QUERY_SESSION_NOT_FOUND') return {};
    throw error;
  }
  try {
    const values = observation.projections?.values;
    const preset = values && 'agentPreset' in values ? values.agentPreset : observation.header?.agentPreset;
    return { cwd: observation.header?.cwd, agentPreset: preset ?? undefined };
  } finally { observation[Symbol.dispose](); }
}
