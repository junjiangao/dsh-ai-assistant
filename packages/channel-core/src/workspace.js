import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';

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
