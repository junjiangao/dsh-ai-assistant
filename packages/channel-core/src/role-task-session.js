import { randomUUID } from 'node:crypto';

/**
 * DSH 0.2.3-alpha.3 spawn changes the live cwd but persists the parent's cwd in
 * the child header. Cross-workspace tasks create a native Agent with the
 * destination header before driving it, so DSH can validate workspace membership.
 * @param {{agents:any,parent:any,task:import('./tasks.js').Task,cwd:string,prompt:string,signal:AbortSignal}} options
 * @returns {Promise<import('./tasks.js').TaskActivation>}
 */
export async function startRoleTaskSession({ agents, parent, task, cwd, prompt, signal }) {
  const role = task.role;
  const presets = parent.ctx.get('agentPresets');
  const preset = role.preset ?? presets?.composedPreset(parent.ctx);
  const selection = role.model ?? parent.model.current();
  const sandbox = parent.ctx.get('sandboxPolicy')?.resolve({ session: parent.session }).mode;
  const permission = parent.ctx.get('permissionPresets')?.current(parent.session);
  const depth = (parent.session.header.delegationDepth ?? 0) + 1;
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
      if (sandbox !== undefined) child.session.append('sandbox/mode', { mode: sandbox, source: 'delegation' });
      if (childCtx.get('approval') !== undefined) child.session.append('approval/policy', { policy: 'never', source: 'delegation' });
      if (permission === 'auto' || permission === 'danger-full-access') {
        child.session.append('permission/preset', { preset: permission });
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
