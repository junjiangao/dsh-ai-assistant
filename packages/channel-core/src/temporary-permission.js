import { AsyncLocalStorage } from 'node:async_hooks';

const PREFIX = ':assistant-im-permission:v1:';
const MODES = ['read-only', 'workspace-write'];
const TTL = 5 * 60_000;
const UNAVAILABLE = '临时权限已失效，任务未按其他权限执行。请从原私聊重新发送 /permission temp。';
const LOCAL_ONLY = '消息通道临时权限仅用于本机；请在本机会话中重新发起任务。';
export const TEMP_PERMISSION_USAGE = '用法：/permission temp <read-only|workspace-write> <任务>。只用于当前私聊的一轮，不更改会话默认值。';

/** @param {{name:string,args:string}|undefined} command */
export function parseTemporaryPermission(command) {
  if (command?.name !== 'permission') return undefined;
  const match = /^temp(?:\s+(\S+)(?:\s+([\s\S]+))?)?$/u.exec(command.args);
  return match === null ? undefined : { preset: match[1] ?? '', text: match[2]?.trim() ?? '' };
}

/** @param {string} id */
export const temporaryRequestId = id => PREFIX + id;
/** @param {unknown} id */
export const isTemporaryRequestId = id => typeof id === 'string' && id.startsWith(PREFIX);

/** @typedef {{preset:string,sessionId:string,valid:()=>boolean,expires:number}} Pending */
/** @typedef {Pending & {session:object,turn:number,root:string}} Active */

/**
 * The pinned DSH has no transient mode setter. Keep native resolve() as the source
 * of truth and supply its per-call mode only inside core-owned tool dispatch.
 * Neither the mode nor its authorization is appended to the Session log.
 * The RPC marker persists with the input so interrupted/replayed input fails
 * closed, even after this process has lost its in-memory authorization.
 * @param {any} ctx @param {{presets:unknown,now:()=>number,warn:(s:string)=>void}} options
 */
export function mountTemporaryPermissions(ctx, { presets, now, warn }) {
  if (!Array.isArray(presets) || presets.some(preset => !MODES.includes(preset))) {
    throw new TypeError('temporaryPermissionPresets 只接受 read-only、workspace-write');
  }
  const allowed = new Set(presets);
  /** @type {Map<string,Pending>} */
  const pending = new Map();
  /** @type {WeakMap<object,Active>} */
  const active = new WeakMap();
  /** @type {WeakMap<object,{turn:number,message:string}>} */
  const blocked = new WeakMap();
  /** @param {object} session @param {number} turn @param {string} message */
  function reject(session, turn, message) {
    active.delete(session);
    blocked.set(session, {turn,message});
    return {kind:'reject'};
  }
  /** @type {AsyncLocalStorage<Active>} */
  const scope = new AsyncLocalStorage();
  /** @type {any} */
  let policy;
  /** @type {Function|undefined} */
  let scopedResolve;

  if (allowed.size > 0) ctx.inject(['sandboxPolicy', 'tools'], (/** @type {any} */ scoped) => {
    const service = scoped.get('sandboxPolicy');
    const native = service?.resolve;
    if (typeof native !== 'function') return;
    const previous = Object.getOwnPropertyDescriptor(service, 'resolve');
    /** @this {any} @param {any} [request] */
    function resolve(request) {
      const grant = scope.getStore();
      if (!grant || request?.session !== grant.session || active.get(grant.session) !== grant) {
        return native.call(this, request);
      }
      if (!grant.valid()) throw new Error(UNAVAILABLE);
      // Native explicitly approved per-call modes still go through DSH's
      // own approval. The temporary workspace grants only the current root.
      if (request.mode !== undefined) return native.call(this, request);
      const resolved = native.call(this, { ...request, mode: grant.preset });
      if (resolved.workspaceRoot !== grant.root) throw new Error(UNAVAILABLE);
      return { ...resolved, additionalWritableRoots: undefined };
    }
    try {
      Object.defineProperty(service, 'resolve', { value: resolve, writable: true, configurable: true });
    } catch {
      warn('当前宿主不能安装临时权限解析器，保留原生权限；临时命令不可用。');
      return;
    }
    policy = service;
    scopedResolve = resolve;
    scoped.effect(() => () => {
      policy = undefined;
      scopedResolve = undefined;
      pending.clear();
      scope.disable();
      if (Object.getOwnPropertyDescriptor(service, 'resolve')?.value !== resolve) return;
      if (previous) Object.defineProperty(service, 'resolve', previous);
      else delete service.resolve;
    }, 'channel-core: temporary permission resolver');
  });

  const usable = () => scopedResolve !== undefined && Object.getOwnPropertyDescriptor(policy, 'resolve')?.value === scopedResolve;
  /** @param {string} preset */
  function available(preset) {
    if (!allowed.has(preset) || !usable()) return false;
    const catalog = ctx.get('permissionPresets');
    if (!catalog?.names?.includes(preset)) return false;
    const resolved = catalog.resolve(preset);
    return resolved?.sandbox === preset && resolved?.approval === 'ask';
  }

  // DSH RC represents the local target as undefined; a selected host has an id.
  /** @param {object} session */
  const remoteSelected = session => ctx.get('workingDirectory')?.host?.(session) !== undefined;

  // DSH starts each step with the actual messages it claimed, including
  // restored or steered messages. None of those may piggyback on this grant.
  ctx.on('agent/pre-step', (/** @type {any} */ { agent, turn, messages },
    /** @type {()=>Promise<any>} */ next) => {
    const session = agent?.session;
    if (!session || !Array.isArray(messages)) return next();
    const tagged = messages.filter(message => message?.source?.kind === 'user' &&
      isTemporaryRequestId(message.source.rpcId));
    const previous = active.get(session);
    if (tagged.length === 0) {
      if (!previous || previous.turn !== turn) return next();
      if (messages.some(message => ['user','retry','schedule'].includes(message?.source?.kind)) ||
          !usable() || !previous.valid()) {
        return reject(session, turn, '临时权限回合已结束，未混入其他消息。请单独重发任务。');
      }
      if (remoteSelected(session)) return reject(session, turn, LOCAL_ONLY);
      return scope.run(previous, next);
    }
    const requestId = tagged[0].source.rpcId;
    const grant = pending.get(requestId);
    for (const item of tagged) pending.delete(item.source.rpcId);
    if (previous?.turn === turn || messages.length !== 1 || tagged[0].source.principal != null ||
        !grant || grant.sessionId !== session.id ||
        grant.expires <= now() || !grant.valid() || !available(grant.preset)) return reject(session, turn, UNAVAILABLE);
    if (remoteSelected(session)) return reject(session, turn, LOCAL_ONLY);
    let root;
    try { root = policy.resolve({session}).workspaceRoot; }
    catch { return reject(session, turn, UNAVAILABLE); }
    if (typeof root !== 'string' || root === '') return reject(session, turn, UNAVAILABLE);
    const current = { ...grant, session, turn, root };
    active.set(session, current);
    return scope.run(current, next);
  }, { global: true, prepend: true });
  ctx.on('tools/execute', (/** @type {any} */ exec, /** @type {()=>Promise<any>} */ next) => {
    const session = exec.agent?.session;
    const grant = session && (exec.toolStep || scope.getStore()?.session === session) ? active.get(session) : undefined;
    if (!grant) return next();
    if (!usable() || !grant.valid()) throw new Error(UNAVAILABLE);
    // RC binds non-local calls before dispatch. Explicit host tools (including
    // change-host) select targets themselves, so they do not carry exec.host.
    if (exec.host !== undefined || exec.definition?.host === 'explicit' || remoteSelected(session)) {
      throw new Error(LOCAL_ONLY);
    }
    const shell = exec.name === 'bash' || exec.name === 'pwsh';
    if (exec.name.startsWith('terminal_') || (shell && (exec.definition?.parameters?.sandbox_permissions === undefined ||
        exec.arguments?.run_in_background === true))) {
      throw new Error('临时权限仅支持本轮同步操作，不能启动后台任务或持久终端。');
    }
    return scope.run(grant, next);
  }, { global: true, prepend: true });
  ctx.on('session/event', (/** @type {object} */ session, /** @type {any} */ event) => {
    if (event.type === 'turn/end') active.delete(session);
  }, { global: true });
  ctx.on('agent/inbox/discarded', (/** @type {any} */ { message }) => {
    pending.delete(message?.source?.rpcId);
  }, { global: true });
  ctx.effect(() => () => { pending.clear(); scope.disable(); }, 'channel-core: temporary permission state');
  return {
    available,
    /** @param {object} session @param {number} turn */
    takeBlock(session, turn) {
      const item = blocked.get(session);
      if (item?.turn !== turn) return undefined;
      blocked.delete(session);
      return item.message;
    },
    /** @param {string} requestId @param {Omit<Pending,'expires'>} grant */
    stage(requestId, grant) {
      const time = now();
      for (const [id, entry] of pending) if (entry.expires <= time) pending.delete(id);
      if (!available(grant.preset) || !grant.valid()) return false;
      pending.set(requestId, { ...grant, expires: time + TTL });
      return true;
    },
    /** @param {string} requestId */
    clear: requestId => pending.delete(requestId)
  };
}
