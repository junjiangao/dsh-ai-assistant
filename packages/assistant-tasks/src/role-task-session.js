import { randomUUID } from 'node:crypto';

/**
 * DSH 0.3.0-rc.1 的 spawn 会捕获父级 Auto/Full access 和显式沙箱覆盖。
 * 仅已持久化的限制可以进入独立 IM 任务，不把 resolve() 的运行时授权写进子会话。
 * @param {any} parent @param {boolean} im
 */
export function roleTaskPolicy(parent, im) {
  const sandbox = parent.ctx?.get('sandboxPolicy');
  const mode = sandbox?.overrideOf?.(parent.session);
  const permission = parent.ctx?.get('permissionPresets')?.current(parent.session);
  const full = mode === 'danger-full-access' || permission === 'danger-full-access' || permission === 'auto' ||
    (im && sandbox?.resolve?.({ session: parent.session })?.mode === 'danger-full-access');
  if (im && (full || (mode === 'workspace-write' && sandbox?.defaultMode === 'read-only'))) {
    // 对已提权入口，绕开继承式 spawn；宿主缺少可核对的默认策略时只读。
    return { isolated: true, mode: mode === 'read-only' || sandbox?.defaultMode !== 'workspace-write'
      ? 'read-only' : 'workspace-write' };
  }
  return { isolated: false, mode, permission: full ? permission : undefined };
}

/**
 * 跨目录场景需要持久 cwd；同目录的 IM 提权会话也需要独立策略。
 * 原生子代理包的私有安装树不可作为插件依赖，使用同版宿主公开服务。
 * @param {{agents:any,parent:any,task:import('./tasks.js').Task,cwd:string,prompt:string,signal:AbortSignal,
 *   policy:ReturnType<typeof roleTaskPolicy>,maxDepth?:number}} options
 * @returns {Promise<import('./tasks.js').TaskActivation>}
 */
export async function startRoleTaskSession({ agents, parent, task, cwd, prompt, signal, policy, maxDepth }) {
  const role = task.role;
  const presets = parent.ctx.get('agentPresets');
  const preset = role.preset ?? presets?.composedPreset(parent.ctx);
  const depth = Math.max(parent.session.header.delegationDepth ?? 0, parent.options?.subagentDepth ?? 0) + 1;
  if (!Number.isSafeInteger(depth) || (maxDepth !== undefined && depth > maxDepth)) {
    throw Object.assign(new Error('委派深度已达宿主上限'), { code: 'DEPTH_EXCEEDED' });
  }
  const current = parent.model.current();
  const selection = { ...current, ...role.model, subagentDepth: depth,
    ...(parent.options?.maxTokens === undefined ? {} : { maxTokens: parent.options.maxTokens }) };
  if (role.model && role.model.reasoningEffort === undefined &&
      (role.model.provider !== current?.provider || role.model.model !== current?.model)) delete selection.reasoningEffort;
  if (role.model) await parent.ctx.get('llm').resolveCallConfig(role.model);
  signal.throwIfAborted();
  const handle = await agents.create({
    sessionId: task.childId, signal,
    meta: { cwd, parentSession: parent.id, origin: 'subagent', delegationDepth: depth,
      ...(preset === undefined ? {} : { agentPreset: preset }) },
    agentOptions: selection,
    async setup(/** @type {any} */ childCtx, /** @type {any} */ child) {
      const childPresets = childCtx.get('agentPresets');
      if (role.preset !== undefined) {
        if (childPresets === undefined) throw new Error('DSH 预设服务不可用');
        await childPresets.mount(childCtx, role.preset);
      } else {
        childPresets?.composeFrom(childCtx, parent.ctx);
      }
      if (policy.mode !== undefined) child.session.append('sandbox/mode', { mode: policy.mode, source: 'delegation' });
      if (policy.isolated && childCtx.get('sandboxPolicy')?.resolve({ session: child.session }).mode !== policy.mode) {
        throw Object.assign(new Error('无法核对子会话沙箱'), { code: 'TASK_SCOPE_UNAVAILABLE' });
      }
      if (childCtx.get('approval') !== undefined) child.session.append('approval/policy', { policy: 'never', source: 'delegation' });
      if (policy.permission === 'auto' || policy.permission === 'danger-full-access') {
        child.session.append('permission/preset', { preset: policy.permission });
      }
      childCtx.get('systemPrompt')?.context({
        name: 'assistant-role-task', order: 100,
        text: '你正在执行一项委派任务。按目标和验收项交付，遇到权限不足时说明限制。'
      });
    }
  });
  const child = handle.agent;
  /** @type {Promise<void> | undefined} */
  let closing;
  const dispose = () => closing ??= Promise.resolve().then(() => handle.dispose());
  /** @param {string} text */
  const message = (text) => ({ id: randomUUID(), role: 'user',
    source: { kind: 'user' }, content: [{ type: 'text', text }] });
  try {
    signal.throwIfAborted();
    child.followup(message(prompt));
  } catch (error) {
    await dispose();
    throw error;
  }
  const result = (async () => {
    try {
      await child.whenIdle();
      const events = /** @type {Array<{type:string,data:any}>} */ (child.session.snapshotEvents());
      const stopReason = events.findLast((event) => event.type === 'turn/end')?.data.reason.kind ?? 'error';
      const output = events.findLast((event) => event.type === 'assistant/message' &&
        event.data.message.content.some((/** @type {{type:string}} */ block) => block.type === 'text'))?.data.message.content;
      return { stopReason, output };
    } finally {
      await dispose();
    }
  })();
  return {
    result,
    dispose,
    reply(text) {
      signal.throwIfAborted();
      if (closing !== undefined) throw new Error('任务已结算');
      child.steer(message(text));
    }
  };
}
