import { dirname, join, resolve } from 'node:path';
import { JsonStore } from './json-store.js';
import { routeKey } from './util.js';
import { matchRoleBinding } from './role-bindings.js';
import { canonicalWorkspacePath } from './workspace.js';

/** @typedef {{id: string, name?: string, description?: string, persona?: string, preset?: string, cwd?: string, model?: {provider: string, model: string, reasoningEffort?: string}}} AgentRole */

/** @param {AgentRole} role */
export function describeRole(role) {
  const label = role.name === undefined ? role.id : `${role.id}（${role.name}）`;
  return role.description === undefined ? label : `${label} · ${role.description}`;
}

/** @param {unknown} input @param {number} limit @returns {input is string | undefined} */
function optionalLabel(input, limit) {
  return input === undefined || (typeof input === 'string' && input.trim().length > 0 &&
    input.trim().length <= limit && !/[\r\n]/u.test(input.trim()));
}

/** @param {unknown} raw @param {string} [workspaceDir] @returns {Map<string, AgentRole>} */
export function configuredRoles(raw, workspaceDir) {
  /** @type {Map<string, AgentRole>} */
  const roles = new Map([['default', { id: 'default' }]]);
  if (raw === undefined) return roles;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('agents 必须是角色配置对象');
  for (const [id, value] of Object.entries(raw)) {
    if (!/^[a-z][a-z0-9-]{0,31}$/u.test(id) || !value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('agents 包含无效角色');
    }
    const { name, description, persona, preset, cwd, model } = value;
    if (!optionalLabel(name, 60) || !optionalLabel(description, 240)) {
      throw new Error('角色 ' + id + ' 的显示名或职责无效');
    }
    if (persona !== undefined && (typeof persona !== 'string' || persona.length > 12000 || persona.includes('\0'))) {
      throw new Error('角色 ' + id + ' 的人格无效，最多 12000 字符');
    }
    if ((preset !== undefined && (typeof preset !== 'string' || !preset.trim())) ||
      (cwd !== undefined && (typeof cwd !== 'string' || !cwd.trim() || /[\x00\r\n]/u.test(cwd))) ||
      (model !== undefined && (!model || typeof model.provider !== 'string' || !model.provider ||
        typeof model.model !== 'string' || !model.model ||
        (model.reasoningEffort !== undefined && typeof model.reasoningEffort !== 'string')))) {
      throw new Error('角色 ' + id + ' 的预设、目录或模型无效');
    }
    const directory = workspaceDir === undefined ? cwd
      : cwd === undefined ? (id === 'default' ? undefined : join(dirname(workspaceDir), 'role-workspaces', id))
        : resolve(workspaceDir, cwd);
    roles.set(id, {
      id,
      ...(name === undefined ? {} : { name: name.trim() }),
      ...(description === undefined ? {} : { description: description.trim() }),
      ...(persona?.trim() ? { persona: persona.trim() } : {}),
      ...(preset === undefined ? {} : { preset }),
      ...(directory === undefined ? {} : { cwd: directory }),
      ...(model === undefined ? {} : { model: {
        provider: model.provider, model: model.model,
        ...(model.reasoningEffort === undefined ? {} : { reasoningEffort: model.reasoningEffort })
      } })
    });
  }
  if (workspaceDir !== undefined) {
    const paths = new Map();
    for (const role of roles.values()) {
      const path = canonicalWorkspacePath(role.cwd ?? workspaceDir);
      if (paths.has(path)) throw new TypeError('角色 ' + role.id + ' 与 ' + paths.get(path) + ' 使用了同一工作区');
      paths.set(path, role.id);
    }
  }
  return roles;
}

/** @param {{policy: () => { enabled: boolean, roles: Map<string, AgentRole>, bindings?: import('./role-bindings.js').RoleBinding[] }, dir: string, workspaceDir?: string, owners: Readonly<Record<string, readonly string[]>>, logger: {warn:(message:string)=>void}}} options */
export function createAgentRouting({ policy, dir, workspaceDir, owners, logger }) {
  const store = new JsonStore({ path: join(dir, 'agents.json'), initial: () => ({ selections: {} }), logger });
  let loaded = false;
  function loadSelections() {
    if (loaded) return;
    store.load();
    loaded = true;
  }
  if (policy().enabled) loadSelections();
  /** @param {import('./protocol.js').InboundEvent} event */
  const actor = (event) => routeKey(event) + ':' + Buffer.from(event.userId).toString('base64url');

  /**
   * 保留已有默认会话的键。启用角色后，其他会话按 owner 和角色独立绑定，
   * 发送时仍由 transport 识别原有四段物理路由。
   * @param {import('./protocol.js').InboundEvent} event
   * @param {import('./stores.js').ChannelStores} stores
   */
  function current(event, stores) {
    const { enabled, roles, bindings = [] } = policy();
    const base = routeKey(event);
    const defaultRole = /** @type {AgentRole} */ (roles.get('default'));
    const binding = matchRoleBinding(event, bindings);
    if (!enabled && binding === undefined) return { key: base, role: defaultRole };
    loadSelections();
    const id = /** @type {any} */ (store.data).selections?.[actor(event)];
    const bound = binding === undefined ? undefined : roles.get(binding.roleId);
    const invalid = binding !== undefined && bound === undefined;
    let role = (binding?.mode === 'fixed' ? bound : roles.get(id) ?? bound) ??
      (event.topic?.role === undefined ? undefined : roles.get(event.topic.role)) ?? defaultRole;
    if (binding !== undefined && role.id === 'default' && role.cwd === undefined && workspaceDir !== undefined) {
      role = { ...role, cwd: workspaceDir };
    }
    const existing = stores.routes.get(base);
    const ownerMatches = existing?.userId === event.userId ||
      (existing?.userId === undefined && (owners[event.channel]?.length ?? 0) === 1);
    return { key: role.id === 'default' && ownerMatches ? base : actor(event) + ':' + role.id, role, binding, invalid };
  }

  return {
    get enabled() { return policy().enabled; },
    get roles() { return policy().roles; },
    /** @param {import('./protocol.js').InboundEvent} event */
    fixed(event) { return matchRoleBinding(event, policy().bindings ?? [])?.mode === 'fixed'; },
    current,
    /** @param {import('./protocol.js').InboundEvent} event @param {string} id */
    async select(event, id) {
      const { enabled, roles } = policy();
      if (!enabled || !roles.has(id) || this.fixed(event)) return false;
      loadSelections();
      await store.update((data) => { (data.selections ??= {})[actor(event)] = id; });
      return true;
    },
    /** @param {import('./protocol.js').InboundEvent} event */
    async reset(event) {
      if (!policy().enabled || this.fixed(event)) return false;
      loadSelections();
      await store.update((data) => { delete (data.selections ??= {})[actor(event)]; });
      return true;
    }
  };
}

/**
 * 角色只在创建时给新会话建立起始选型，手动 /model 仍走宿主的原有入口。
 * @param {any} ctx @param {any} request @param {AgentRole | undefined} role
 */
export async function createRoleSession(ctx, request, role) {
  const controller = ctx.get('sessionController');
  const selection = role?.model;
  if (selection !== undefined) await ctx.get('llm').resolveCallConfig(selection);
  // cwd 的优先级：角色配置 > 请求（入站/命令已把"话题显式 cwd 或默认工作区"写进 request）。
  const cwd = role?.cwd ?? request.cwd;
  const created = await controller.create({
    ...request, ...(cwd === undefined ? {} : { cwd }),
    ...(role?.preset === undefined ? {} : { agentPreset: role.preset })
  });
  if (selection !== undefined) {
    const resolved = await controller.resolveAgent(created.sessionId);
    if (resolved.agent === undefined) throw new Error('无法为新会话设置角色模型');
    resolved.agent.model.select(selection);
  }
  return { ...created, ...(cwd === undefined ? {} : { cwd }) };
}
