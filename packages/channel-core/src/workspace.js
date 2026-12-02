import { mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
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

/**
 * 工作区标题：只有默认工作区目录才叫 `Assistant`；其他目录有角色名用角色名，否则用目录名。
 *
 * 为什么按**目录**而不是按角色判断：具名角色默认与 `default` 共享默认工作区（策略 A），
 * 若按角色命名，共享同一目录的多个角色会在 Web 侧写出多个同名条目指着同一个目录。
 *
 * @param {{ role?: { name?: string }, cwd: string, defaultWorkspaceDir?: string }} input
 * @returns {string}
 */
export function defaultWorkspaceTitle({ role, cwd, defaultWorkspaceDir }) {
  if (defaultWorkspaceDir !== undefined && canonicalWorkspacePath(cwd) === canonicalWorkspacePath(defaultWorkspaceDir)) {
    return ASSISTANT_WORKSPACE_TITLE;
  }
  if (typeof role?.name === 'string' && role.name.trim() !== '') return role.name.trim();
  return basename(cwd) === '' ? cwd : basename(cwd);
}

/** @typedef {import('./agent-routing.js').AgentRole} AgentRole */
/** @typedef {{roleId:string,title:string,cwd:string,persona?:string,preset?:string,pending:boolean}} RoleSession */

/** @param {{dshHome:string,dir:string,registry:()=>any,roles:()=>ReadonlyMap<string,AgentRole>,warn:(text:string)=>void,workspaceDir?:string}} options */
export function createRoleWorkspaces({ dshHome, dir, registry, roles, warn, workspaceDir = join(dshHome, 'workspace') }) {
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

  /**
   * 规范化角色工作目录。
   *
   * 多角色共享同一目录是正常配置（策略 A：具名角色默认与 default 共用默认工作区），
   * 所以这里**不做**目录唯一性校验；只保证显式配置的托管目录可按需创建、路径存在且是目录。
   * @param {AgentRole} role @param {string} fallback
   */
  function prepare(role, fallback) {
    const requested = role.cwd ?? fallback;
    try {
      if (requested === join(managedRoot, role.id)) {
        mkdirSync(requested, { recursive: true, mode: 0o700 });
      }
      const cwd = realpathSync.native(requested);
      if (!statSync(cwd).isDirectory()) throw new Error('路径不是目录');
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
    /**
     * 幂等登记会话所属角色与目录。
     *
     * `linked: true` 表示宿主已按 `workspaceId` 建会话并完成挂接（挂接失败时**不是** linked），
     * 此时不再重复调 `attachSessionWorkspace`。
     * @param {string} sessionId @param {AgentRole} role @param {string} cwd
     * @param {{ linked?: boolean, preset?: string }} [options] `preset` 记会话实际使用的 agent preset
     *   （归档迁移要继承它，不能回退到角色配置里的默认值）
     */
    async record(sessionId, role, cwd, options = {}) {
      if (!Object.hasOwn(records, sessionId)) {
        const preset = options.preset ?? role.preset;
        save(sessionId, { roleId: role.id, title: defaultWorkspaceTitle({ role, cwd, defaultWorkspaceDir: workspaceDir }),
          cwd, ...(role.persona === undefined ? {} : { persona: role.persona }),
          ...(preset === undefined ? {} : { preset }), pending: options.linked !== true });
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
 * 取 `cwd` 对应的宿主工作区 id（缺条目时顺手登记）。
 *
 * 返回 `undefined` 表示宿主没有工作区注册表、或登记失败（目录不存在、注册表报错）——
 * 调用方据此回退到 `create({ cwd })`，只丢展示层的归组，不影响会话本身。
 *
 * @param {object} options
 * @param {any} options.registry `ctx.workspaceRegistry`
 * @param {string} options.workspaceDir
 * @param {string} [options.title]
 * @param {(message: string) => void} [options.warn]
 * @returns {Promise<string | undefined>}
 */
export async function workspaceIdFor({ registry, workspaceDir, title, warn }) {
  if (registry?.list === undefined || registry?.create === undefined) return undefined;
  try {
    const result = await ensureWorkspace({ registry, workspaceDir, ...(title === undefined ? {} : { title }) });
    const id = result.workspace?.id;
    return typeof id === 'string' && id !== '' ? id : undefined;
  } catch (error) {
    warn?.('工作区 ' + workspaceDir + ' 未能登记：' + (error instanceof Error ? error.message : String(error)));
    return undefined;
  }
}

/**
 * 宿主 `sessionController.create({ workspaceId })` 不是原子事务：先建会话，再 `attachSession`。
 * 挂接失败时抛 `code === 'session/workspace-attach-failed'`，`details`（跨进程叫 `data`）带 `{ sessionId, workspaceId }`，
 * **且不回滚已建会话**。所以必须把 sessionId 认下来，不能回退重建成第二个会话。
 *
 * @param {unknown} error
 * @returns {string | undefined}
 */
export function attachFailedSessionId(error) {
  const code = /** @type {any} */ (error)?.code;
  if (code !== 'session/workspace-attach-failed') return undefined;
  const details = /** @type {any} */ (error)?.details ?? /** @type {any} */ (error)?.data;
  const sessionId = details?.sessionId;
  return typeof sessionId === 'string' && sessionId !== '' ? sessionId : undefined;
}

/**
 * 优先按宿主的原生 `workspaceId` 建会话（宿主负责把会话挂进工作区）。
 *
 * 三条路径：
 * 1. 有工作区注册表且拿到 id → `create({ workspaceId })`，成功后 `linked: true`；
 * 2. 挂接失败（`session/workspace-attach-failed`）→ **保留已建会话**、`linked: false`，
 *    交给 `roleWorkspaces.retry()` 补挂；
 * 3. 没有注册表或登记失败 → 回退 `create({ cwd })`、`linked: false`。
 *
 * `workspaceId` 与 `cwd` 在 DSH 0.2.3-alpha.3 中互斥，回退路径必须先把 `workspaceId` 去掉。
 *
 * @param {object} options
 * @param {any} options.controller `ctx.sessionController`
 * @param {any} options.registry `ctx.workspaceRegistry`
 * @param {string | undefined} options.cwd 目标工作目录（`undefined` 时用宿主默认）
 * @param {string} [options.title] 需要新建工作区条目时的标题
 * @param {Record<string, unknown>} [options.request] 其余 `create` 参数（`agentPreset` 等）
 * @param {(message: string) => void} [options.warn]
 * @returns {Promise<{ created: { sessionId: string, agentPreset?: string }, cwd?: string, linked: boolean }>}
 */
export async function createSessionInWorkspace({ controller, registry, cwd, title, request = {}, warn }) {
  const workspaceId = cwd === undefined ? undefined : await workspaceIdFor({ registry, workspaceDir: cwd, title, warn });
  const { workspaceId: _ignored, cwd: _ignoredCwd, ...rest } = /** @type {any} */ (request);
  if (workspaceId !== undefined) {
    try {
      const created = await controller.create({ ...rest, workspaceId });
      return { created, ...(cwd === undefined ? {} : { cwd }), linked: true };
    } catch (error) {
      const sessionId = attachFailedSessionId(error);
      if (sessionId === undefined) throw error;
      warn?.('会话 ' + sessionId + ' 已创建但未能挂到工作区 ' + String(cwd) + '，稍后重试');
      return { created: { sessionId }, ...(cwd === undefined ? {} : { cwd }), linked: false };
    }
  }
  const created = await controller.create({ ...rest, ...(cwd === undefined ? {} : { cwd }) });
  return { created, ...(cwd === undefined ? {} : { cwd }), linked: false };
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
