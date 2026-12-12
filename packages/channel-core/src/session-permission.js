import { randomBytes } from 'node:crypto';

const FULL = 'danger-full-access';
const INVALID = '权限确认无效或已过期，请在当前会话重新发起。';
const BUSY = '当前会话正在运行或仍有排队输入，请在会话空闲后重新操作。';
const UNAVAILABLE = '当前会话不支持该原生权限预设，请在 Harness 控制台核对。';
const UNCONFIRMED = '未能确认会话权限已保存。请先用 /permission 核对实际值，不要重复提交任务。';

/** @typedef {import('./protocol.js').InboundEvent} InboundEvent */
/** @typedef {import('@junjiangao/assistant-runtime/role-types').AssistantRole} Role */

/**
 * Only the native command owns the setting. Keep an ephemeral confirmation,
 * never an alternate permission grant, and never queue a pending change.
 * @param {any} ctx
 * @param {object} options
 * @param {boolean} options.enabled
 * @param {(id:string)=>void} options.markDeviceSession
 * @param {(event:InboundEvent)=>{id:string,epoch:number|string}|undefined} options.verifiedDeviceFor
 * @param {(event:InboundEvent)=>boolean} options.isAuthorized
 * @param {(event:InboundEvent)=>boolean} options.canManageOwner
 * @param {import('@junjiangao/assistant-runtime/role-types').AssistantRoleRouting} options.agentRouting
 * @param {(id:string,role:Role,cwd?:string)=>Promise<boolean>} options.roleSessionMatches
 * @param {(id:string)=>boolean} options.sessionAllowed
 * @param {(id:string,routeKey:string)=>boolean} options.shared
 * @param {(routeKey:string)=>boolean} options.inFlight
 * @param {ReturnType<import('./session-controls.js').createSessionControls>} options.sessionControls
 * @param {()=>number} options.now
 */
export function createSessionPermission(ctx, { enabled, markDeviceSession, verifiedDeviceFor, isAuthorized, canManageOwner,
  agentRouting, roleSessionMatches, sessionAllowed, shared, inFlight, sessionControls, now }) {
  /** @type {Map<string,{token:string,scope:string,expires:number,from:string}>} */
  const pending = new Map();

  /**
   * @param {InboundEvent & {command:{args:string}}} event
   * @param {import('./session-controls.js').CommandContext} context
   */
  return async function changePermission(event, { routeKey, stores, role }) {
    const { args } = event.command;
    const confirm = /^confirm ([\w-]{16})$/u.exec(args);
    const elevate = !!confirm || ['fullaccess', 'full-access', FULL].includes(args);
    const target = elevate ? FULL : args;
    const pendingChange = pending.get(routeKey);
    pending.delete(routeKey); // consume before the first await, including on failure
    if (confirm && (pendingChange?.token !== confirm[1] || pendingChange.expires <= now())) return INVALID;
    if (elevate && !enabled) return '此实例未启用消息通道的 Full access 切换。';
    if (!elevate && target !== 'workspace-write' && target !== 'read-only') return UNAVAILABLE;
    const binding = stores.routes.get(routeKey);
    if (!binding) return '这个聊天还没有会话；先发一条消息建立会话。';
    const id = binding.sessionId;
    const owner = event.userId;
    const currentRole = role ?? { id:'default' };
    const valid = () => {
      const selected = agentRouting.current(event, stores);
      const active = stores.routes.get(routeKey);
      return isAuthorized(event) && sessionAllowed(id) && !selected.invalid && selected.key === routeKey &&
        selected.role.id === currentRole.id && active?.sessionId === id && active.updatedAt === binding.updatedAt &&
        active.userId === binding.userId && (active.userId === undefined || active.userId === owner);
    };
    const deviceScope = () => {
      if (event.chatType !== 'private' || event.kind !== 'message' || event.callback || event.attachments?.length ||
          event.text.trim() !== '/permission ' + args || binding.userId !== owner || !canManageOwner(event)) return undefined;
      const device = verifiedDeviceFor(event);
      if (!device) return undefined;
      return JSON.stringify([device.id, device.epoch, event.channel, event.account, event.chatId, event.threadId,
        owner, routeKey, currentRole.id, id, binding.updatedAt]);
    };
    if (!valid()) return '当前会话绑定已变化或不属于你，请核对会话。';
    const scope = deviceScope();
    if (elevate && !scope) return '请由已登记的本人在配对设备的当前私聊中发起权限切换。';
    if (confirm && pendingChange?.scope !== scope) return INVALID;
    if (inFlight(routeKey)) return BUSY;
    if (!await roleSessionMatches(id, currentRole, binding.cwd)) return '当前会话不属于该角色工作区。';
    const { agent } = await ctx.get('sessionController').resolveAgent(id);
    if (agent?.session?.id !== id) return '原会话已不可用，请核对当前会话。';
    // An existing task may reuse a paused target later. Do not silently
    // enlarge that task's authority, or migrate/delete it on the user's behalf.
    if (elevate) {
      const schedule = ctx.get('schedule');
      const tasks = schedule ? await schedule.catalog?.() : [];
      if (!Array.isArray(tasks)) return '无法核对定时任务，未切换权限。';
      if (shared(id, routeKey) || tasks.some(task => task.target?.sessionId === id)) {
        return '该会话被其他入口或定时任务复用，请另开独立私聊会话。';
      }
    }
    // Recheck live state after asynchronous lookups. No awaits between the
    // final checks and native dispatch; no raw confirmation text in the log.
    if (!valid() || (scope && deviceScope() !== scope)) return INVALID;
    if (inFlight(routeKey) || agent.status !== 'idle' ||
        agent.inbox?.nextTurn?.length !== 0 || agent.inbox?.nextStep?.length !== 0) return BUSY;
    const policy = ctx.get('permissionPresets');
    const commands = ctx.get('commands');
    if (!policy?.names?.includes(target) || typeof policy.current !== 'function' ||
        commands?.find?.(agent, 'permission')?.definitionId !== '@deepseek-ai/dsh-permission-presets') return UNAVAILABLE;
    const spec = policy.resolve(target);
    if (spec?.sandbox !== target || spec.approval !== (elevate ? 'never' : 'ask')) return UNAVAILABLE;
    const from = policy.current(agent.session);
    if (confirm && (!pendingChange || pendingChange.from !== from || pendingChange.expires <= now())) return INVALID;
    if (target === 'workspace-write' && from !== target && !(from === FULL && scope)) return UNAVAILABLE;
    if (from === target) return '当前会话已是 ' + target + '。';
    if (elevate && !confirm && scope) {
      const token = randomBytes(12).toString('base64url');
      if (pending.size >= 256) pending.delete(pending.keys().next().value ?? '');
      pending.set(routeKey, { token, scope, expires: now() + 60_000, from });
      return 'Full access 将解除当前会话的沙箱限制及常规审批，后续消息也会生效，直到主动切回。'
        + '\n如确认，请在同一设备 60 秒内发送：\n/permission confirm ' + token;
    }
    if (elevate) {
      try { markDeviceSession(id); }
      catch { return '无法记录设备会话来源，未切换权限。请检查实例数据目录。'; }
    }
    try {
      const execution = await commands.execute(agent, '/permission ' + target, [], new AbortController().signal);
      if (execution?.result?.kind !== 'success') return UNCONFIRMED;
      await sessionControls.flush(agent);
      if (policy.current(agent.session) !== target) return UNCONFIRMED;
    } catch { return UNCONFIRMED; }
    return '当前会话权限已保存：' + target + '。' + (elevate ? '可用 /permission workspace-write 切回。' : '');
  };
}
