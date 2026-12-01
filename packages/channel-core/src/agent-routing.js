import { join, resolve } from 'node:path';
import { JsonStore } from './json-store.js';
import { routeKey } from './util.js';

/** @typedef {{id: string, name?: string, description?: string, preset?: string, cwd?: string, model?: {provider: string, model: string, reasoningEffort?: string}}} AgentRole */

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
    const { name, description, preset, cwd, model } = value;
    if (!optionalLabel(name, 60) || !optionalLabel(description, 240)) {
      throw new Error('角色 ' + id + ' 的显示名或职责无效');
    }
    if ((preset !== undefined && (typeof preset !== 'string' || !preset.trim())) ||
      (cwd !== undefined && (typeof cwd !== 'string' || !cwd.trim())) ||
      (model !== undefined && (!model || typeof model.provider !== 'string' || !model.provider ||
        typeof model.model !== 'string' || !model.model ||
        (model.reasoningEffort !== undefined && typeof model.reasoningEffort !== 'string')))) {
      throw new Error('角色 ' + id + ' 的预设、目录或模型无效');
    }
    roles.set(id, {
      id,
      ...(name === undefined ? {} : { name: name.trim() }),
      ...(description === undefined ? {} : { description: description.trim() }),
      ...(preset === undefined ? {} : { preset }),
      ...(cwd === undefined ? {} : { cwd: workspaceDir === undefined ? cwd : resolve(workspaceDir, cwd) }),
      ...(model === undefined ? {} : { model: {
        provider: model.provider, model: model.model,
        ...(model.reasoningEffort === undefined ? {} : { reasoningEffort: model.reasoningEffort })
      } })
    });
  }
  return roles;
}

/** @param {{policy: () => { enabled: boolean, roles: Map<string, AgentRole> }, dir: string, owners: Readonly<Record<string, readonly string[]>>, logger: {warn:(message:string)=>void}}} options */
export function createAgentRouting({ policy, dir, owners, logger }) {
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
    const { enabled, roles } = policy();
    const base = routeKey(event);
    const defaultRole = /** @type {AgentRole} */ (roles.get('default'));
    if (!enabled) return { key: base, role: defaultRole };
    loadSelections();
    const id = /** @type {any} */ (store.data).selections?.[actor(event)];
    const role = roles.get(id) ?? (event.topic?.role === undefined ? undefined : roles.get(event.topic.role)) ?? defaultRole;
    const existing = stores.routes.get(base);
    const ownerMatches = existing?.userId === event.userId ||
      (existing?.userId === undefined && (owners[event.channel]?.length ?? 0) === 1);
    return { key: role.id === 'default' && ownerMatches ? base : actor(event) + ':' + role.id, role };
  }

  return {
    get enabled() { return policy().enabled; },
    get roles() { return policy().roles; },
    current,
    /** @param {import('./protocol.js').InboundEvent} event @param {string} id */
    async select(event, id) {
      const { enabled, roles } = policy();
      if (!enabled || !roles.has(id)) return false;
      loadSelections();
      await store.update((data) => { (data.selections ??= {})[actor(event)] = id; });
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
  const created = await controller.create({
    ...request, ...(role?.cwd === undefined ? {} : { cwd: role.cwd }),
    ...(role?.preset === undefined ? {} : { agentPreset: role.preset })
  });
  if (selection !== undefined) {
    const resolved = await controller.resolveAgent(created.sessionId);
    if (resolved.agent === undefined) throw new Error('无法为新会话设置角色模型');
    resolved.agent.model.select(selection);
  }
  return created;
}
