import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { configuredRoles } from './agent-routing.js';
import { validateTaskTimeout } from '@junjiangao/assistant-runtime/util';
import { writeJsonAtomicSync } from '@junjiangao/assistant-runtime/json-store';
import { configuredRoleBindings } from './role-bindings.js';
import { canonicalWorkspacePath } from '@junjiangao/assistant-runtime/workspace';

/** @typedef {import('./agent-routing.js').AgentRole} AgentRole */
/** @typedef {Record<string, Omit<AgentRole, 'id'>>} RoleConfig */
/** @typedef {import('./role-bindings.js').RoleBinding} RoleBinding */
/** @typedef {{ agents?: RoleConfig, taskTimeoutMs?: number, roleBindings?: RoleBinding[] }} Overrides */
/** @typedef {{ section: 'roles', revision: string, roles: AgentRole[] } | { section: 'tasks', revision: string, taskTimeoutMs: number } | { section: 'bindings', revision: string, bindings: RoleBinding[] | null }} Update */

/** @param {unknown} value */
function revisionOf(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('base64url');
}

/** @param {string} path @returns {Overrides} */
function readOverrides(path) {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8'));
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return { agents:value.agents, taskTimeoutMs:value.taskTimeoutMs, roleBindings:value.roleBindings };
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') return {};
    throw new Error('无法读取个人助手设置文件 ' + path, { cause: error });
  }
}

/** @param {{path:string, rawAgents:unknown, rawBindings?:unknown, taskTimeoutMs:number, workspaceDir:string}} options */
export function createAgentSettings({ path, rawAgents, rawBindings, taskTimeoutMs, workspaceDir }) {
  let overrides = readOverrides(path);
  const listeners = new Set(/** @type {Array<()=>void>} */ ([]));
  let current = compose(overrides);

  /** @param {Overrides} settings */
  function compose(settings) {
    const source = settings.agents === undefined ? rawAgents : settings.agents;
    const enabled = source !== undefined;
    const roles = [...configuredRoles(source).values()];
    const effectiveRoles = configuredRoles(source, workspaceDir);
    const bindings = configuredRoleBindings(settings.roleBindings ?? rawBindings);
    const bindingOverrides = settings.roleBindings !== undefined;
    const timeout = settings.taskTimeoutMs === undefined ? taskTimeoutMs : validateTaskTimeout(settings.taskTimeoutMs);
    return {
      routing: { enabled, roles: effectiveRoles, bindings },
      view: { enabled, roles, bindings, bindingOverrides,
        workspaces: Object.fromEntries([...effectiveRoles].map(([id, role]) => [id, canonicalWorkspacePath(role.cwd ?? workspaceDir)])),
        taskTimeoutMs: timeout, roleRevision: revisionOf([enabled, roles]), taskRevision: revisionOf(timeout),
        bindingRevision: revisionOf([bindingOverrides, bindings]) }
    };
  }

  return {
    read: () => current.view,
    routing: () => current.routing,
    /** @param {() => void} listener */
    onRolesChanged(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** @param {Update} update */
    save(update) {
      const expected = update.section === 'roles' ? current.view.roleRevision
        : update.section === 'bindings' ? current.view.bindingRevision : current.view.taskRevision;
      if (update.revision !== expected) return undefined;
      const next = { ...overrides };
      if (update.section === 'roles') next.agents = Object.fromEntries(update.roles.map(({ id, ...role }) => [id, role]));
      else if (update.section === 'tasks') next.taskTimeoutMs = update.taskTimeoutMs;
      else if (update.bindings === null) delete next.roleBindings;
      else next.roleBindings = update.bindings;
      const composed = compose(next);
      if (update.section !== 'tasks') {
        const missing = composed.routing.bindings.find(({ roleId }) => !composed.routing.roles.has(roleId));
        if (missing !== undefined) throw new TypeError('角色绑定引用不存在的角色 ' + missing.roleId);
      }
      writeJsonAtomicSync(path, next);
      overrides = next;
      const rolesChanged = current.view.roleRevision !== composed.view.roleRevision;
      current = composed;
      if (rolesChanged) for (const listener of listeners) listener();
      return current.view;
    }
  };
}
