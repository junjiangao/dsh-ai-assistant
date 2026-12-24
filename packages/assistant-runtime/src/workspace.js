import { realpathSync } from 'node:fs';
import { basename, resolve } from 'node:path';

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
  if ((registry?.resolveByPath === undefined && registry?.findByMainDirectory === undefined) ||
      typeof sessionId !== 'string' || sessionId === '') return false;
  try {
    let workspace;
    if (typeof registry.findByMainDirectory === 'function') {
      const matches = await registry.findByMainDirectory(cwd);
      if (matches.length > 1) {
        warn?.('工作区目录 ' + cwd + ' 对应多个条目，未自动选择');
        return false;
      }
      workspace = matches[0];
    } else workspace = await registry.resolveByPath(cwd);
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
 * `workspaceId` 与 `cwd` 互斥，回退路径必须先把 `workspaceId` 去掉。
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
 * 为什么由中立运行时提供：新建会话的默认 cwd 是 `$DSH_HOME/workspace`，但宿主的
 * `workspaceRegistry` 不会因为"有会话用过这个目录"就自动建条目，Web 侧因此看不到
 * 这些会话属于哪个工作区。优先由宿主解析规范路径并返回已有工作区。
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
  let candidates;
  if (typeof registry?.findByMainDirectory === 'function') {
    candidates = await registry.findByMainDirectory(workspaceDir);
  } else if (typeof registry?.resolveByPath === 'function') {
    const existing = await registry.resolveByPath(workspaceDir);
    candidates = existing === undefined ? [] : [existing];
  } else if (typeof registry?.list === 'function') {
    // 仅兼容未提供原生路径查询的旧注册表；0.4 工作区目录经 environments.mainDirectory 读取。
    const wanted = canonicalWorkspacePath(workspaceDir);
    candidates = registry.list().filter((/** @type {any} */ workspace) => {
      const dir = typeof registry.environments?.mainDirectory === 'function'
        ? registry.environments.mainDirectory(workspace?.defaultEnvironmentId)
        : workspace?.path;
      return typeof dir === 'string' && canonicalWorkspacePath(dir) === wanted;
    });
  } else {
    return { created: false };
  }
  if (candidates.length > 1) throw new Error('同一目录对应多个工作区，需显式指定 workspaceId');
  if (candidates.length === 1) return { created: false, workspace: candidates[0] };
  if (typeof registry.create !== 'function') return { created: false };
  const workspace = await registry.create(workspaceDir, title);
  return { created: true, workspace };
}
