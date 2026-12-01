import { mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { writeJsonAtomicSync } from './json-store.js';

/** 默认工作区的显示名（Web 控制台按工作区归组时看到的标题）。 */
export const ASSISTANT_WORKSPACE_TITLE = 'Assistant';

/**
 * 规范化工作区路径：目录存在时用 realpath（与宿主 create() 的口径一致），
 * 不存在（例如刚建目录、或 dry-run）时退回 resolve，比较仍然稳定。
 * @param {string} path
 * @returns {string}
 */
export function canonicalWorkspacePath(path) {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

/** @typedef {import('./agent-routing.js').AgentRole} AgentRole */
/** @typedef {{roleId:string,title:string,cwd:string,persona?:string,pending:boolean}} RoleSession */

/** @param {{dshHome:string,dir:string,registry:()=>any,roles:()=>ReadonlyMap<string,AgentRole>,warn:(text:string)=>void}} options */
export function createRoleWorkspaces({ dshHome, dir, registry, roles, warn }) {
  const file = join(dir, 'role-sessions.json');
  const managedRoot = join(dshHome, 'role-workspaces');
  /** @type {Record<string, RoleSession>} */
  let records = {};
  try { records = JSON.parse(readFileSync(file, 'utf8')); }
  catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') throw new Error('无法读取角色会话记录', { cause: error });
  }
  if (!records || typeof records !== 'object' || Array.isArray(records)) throw new Error('角色会话记录无效');
  const attaching = new Set();

  /** @param {AgentRole} role @param {string} fallback */
  function prepare(role, fallback) {
    const requested = role.cwd ?? fallback;
    try {
      if (requested === join(managedRoot, role.id)) {
        mkdirSync(requested, { recursive: true, mode: 0o700 });
      }
      const cwd = realpathSync.native(requested);
      if (!statSync(cwd).isDirectory()) throw new Error('路径不是目录');
      for (const other of roles().values()) {
        if (other.id !== role.id && canonicalWorkspacePath(other.cwd ?? join(dshHome, 'workspace')) === cwd) {
          throw new Error('目录已被角色 ' + other.id + ' 使用');
        }
      }
      return cwd;
    } catch (error) {
      throw Object.assign(new Error('角色 ' + role.id + ' 的工作区不可用：' +
        (error instanceof Error ? error.message : String(error)), { cause: error }), { code: 'role/workspace' });
    }
  }

  /** @param {string} sessionId @param {RoleSession} snapshot */
  function save(sessionId, snapshot) {
    const next = { ...records, [sessionId]: snapshot };
    writeJsonAtomicSync(file, next);
    records = next;
  }

  /** @param {string} sessionId */
  async function attach(sessionId) {
    const snapshot = records[sessionId];
    const currentRegistry = registry();
    if (snapshot?.pending !== true || !currentRegistry || attaching.has(sessionId)) return;
    attaching.add(sessionId);
    try {
      await ensureWorkspace({ registry: currentRegistry, workspaceDir: snapshot.cwd, title: snapshot.title });
      if (await attachSessionWorkspace({ registry: currentRegistry, sessionId, cwd: snapshot.cwd, warn })) {
        save(sessionId, { ...snapshot, pending: false });
      }
    } catch (error) {
      warn('会话工作区待关联：' + (error instanceof Error ? error.message : String(error)));
    } finally {
      attaching.delete(sessionId);
    }
  }

  return {
    prepare,
    /** @param {string} sessionId */
    get(sessionId) { return Object.hasOwn(records, sessionId) ? records[sessionId] : undefined; },
    /** @param {string} sessionId @param {AgentRole} role @param {string} cwd */
    async record(sessionId, role, cwd) {
      if (!Object.hasOwn(records, sessionId)) {
        save(sessionId, { roleId: role.id, title: role.name ?? (role.id === 'default' ? ASSISTANT_WORKSPACE_TITLE : role.id),
          cwd, ...(role.persona === undefined ? {} : { persona: role.persona }), pending: true });
      }
      await attach(sessionId);
    },
    /** @param {Record<string,string>} workspaces */
    status(workspaces) {
      const paths = new Map(Object.entries(workspaces).map(([id, cwd]) => [id, canonicalWorkspacePath(cwd)]));
      const status = Object.fromEntries([...paths.keys()].map((id) => [id, { linked: 0, pending: 0 }]));
      for (const row of Object.values(records)) {
        if (paths.get(row.roleId) === row.cwd) status[row.roleId][row.pending ? 'pending' : 'linked'] += 1;
      }
      return status;
    },
    async retry() {
      for (const [id, snapshot] of Object.entries(records)) {
        if (snapshot.pending) await attach(id);
      }
    }
  };
}

/**
 * 把会话挂到它 cwd 对应的工作区上。
 *
 * 宿主的 `workspaceRegistry` 不会因为"有会话用过这个目录"就自动建条目或挂接，
 * 所以只登记目录还不够：新建的 IM 会话在 Web 侧始终看不到归组（只有 `schedule`
 * 走 `joinWorkspace` 时会挂）。这里在建会话成功后补上这一步。
 *
 * 失败只记日志、不影响会话本身——工作区归组是展示层的事。
 *
 * @param {object} options
 * @param {any} options.registry `ctx.workspaceRegistry`
 * @param {string} options.sessionId
 * @param {string} options.cwd 会话的实际工作目录
 * @param {(message: string) => void} [options.warn]
 * @returns {Promise<boolean>} 是否真的挂上（没有注册表、没找到条目、已挂过都返回 false）
 */
export async function attachSessionWorkspace({ registry, sessionId, cwd, warn }) {
  if (registry?.resolveByPath === undefined || typeof sessionId !== 'string' || sessionId === '') return false;
  try {
    const workspace = await registry.resolveByPath(cwd);
    if (workspace?.attachSession === undefined) return false;
    await workspace.attachSession(sessionId);
    return true;
  } catch (error) {
    warn?.('会话 ' + sessionId + ' 未能挂到工作区 ' + cwd + '：' + (error instanceof Error ? error.message : String(error)));
    return false;
  }
}

/**
 * 幂等登记默认工作区（设计文档 §10）。
 *
 * 为什么由 channel-core 做：新建会话的默认 cwd 是 `$DSH_HOME/workspace`，但宿主的
 * `workspaceRegistry` 不会因为"有会话用过这个目录"就自动建条目，Web 侧因此看不到
 * 这些会话属于哪个工作区。登记一次之后，`list()` 里的条目就是归组依据。
 *
 * 三条边界：
 * - 只在服务存在时登记（无 Web 控制台的组合里 workspaceRegistry 可能整行没装）；
 * - 已有同路径条目时**原样保留**：标题可能是用户在 Web 里改过的，不能被"Assistant"覆盖；
 * - 返回 `{ created }` 而不是抛错，调用方据此决定是否写日志。
 *
 * @param {object} options
 * @param {any} options.registry `ctx.workspaceRegistry`
 * @param {string} options.workspaceDir
 * @param {string} [options.title]
 * @returns {Promise<{ created: boolean, workspace?: any }>}
 */
export async function ensureWorkspace({ registry, workspaceDir, title = ASSISTANT_WORKSPACE_TITLE }) {
  if (registry?.list === undefined || registry?.create === undefined) return { created: false };
  const wanted = canonicalWorkspacePath(workspaceDir);
  const existing = registry
    .list()
    .find((/** @type {any} */ workspace) => typeof workspace?.path === 'string' && canonicalWorkspacePath(workspace.path) === wanted);
  if (existing !== undefined) return { created: false, workspace: existing };
  const workspace = await registry.create(workspaceDir, title);
  return { created: true, workspace };
}
