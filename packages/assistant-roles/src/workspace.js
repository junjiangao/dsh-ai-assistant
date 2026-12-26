import { mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { writeJsonAtomicSync } from '@junjiangao/assistant-runtime/json-store';
import { ASSISTANT_WORKSPACE_TITLE, canonicalWorkspacePath, defaultWorkspaceTitle, attachSessionWorkspace, workspaceIdFor, attachFailedSessionId, createSessionInWorkspace, ensureWorkspace } from '@junjiangao/assistant-runtime/workspace';
export { ASSISTANT_WORKSPACE_TITLE, canonicalWorkspacePath, defaultWorkspaceTitle, attachSessionWorkspace, workspaceIdFor, attachFailedSessionId, createSessionInWorkspace, ensureWorkspace };

/** @typedef {import('./agent-routing.js').AgentRole} AgentRole */
/** @typedef {{roleId:string,title:string,cwd:string,persona?:string,preset?:string,pending:boolean,imRoot?:true}} RoleSession */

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
      const { workspace } = await ensureWorkspace({ registry: currentRegistry, workspaceDir: snapshot.cwd, title: snapshot.title });
      // RC1 已按持久化页头过滤 sessionIds，宿主完成归组时只清除本地待挂标记。
      if (workspace?.sessionIds?.includes(sessionId) ||
          await attachSessionWorkspace({ registry: currentRegistry, sessionId, cwd: snapshot.cwd, warn })) {
        save(sessionId, { ...records[sessionId], pending: false });
      }
    } catch (error) {
      warn('会话工作区待关联：' + (error instanceof Error ? error.message : String(error)));
    } finally {
      attaching.delete(sessionId);
    }
  }

  return {
    prepare,
    /** Persist only a privacy boundary, never a route or a grant. A failed native
     * commit leaves this root private rather than reopening role-wide memory.
     * @param {string} id @param {AgentRole} role @param {string} cwd @param {string} preset */
    markImRoot(id,role,cwd,preset) {
      const current=Object.hasOwn(records,id) ? records[id] : undefined;
      if (current && (current.roleId!==role.id || current.cwd!==cwd)) throw Error('会话角色已变更。');
      save(id,{...(current ?? {roleId:role.id,cwd,pending:false,preset,
        ...(role.persona===undefined ? {} : {persona:role.persona}),
        title:defaultWorkspaceTitle({role,cwd,defaultWorkspaceDir:workspaceDir})}),imRoot:true});
    },
    /** @param {string} sessionId */
    get(sessionId) { return Object.hasOwn(records, sessionId) ? records[sessionId] : undefined; },
    /**
     * 幂等登记会话所属角色与目录。
     *
     * `linked: true` 表示宿主已按 `workspaceId` 建会话并完成挂接（挂接失败时**不是** linked），
     * 此时不再重复调 `attachSessionWorkspace`。
     * @param {string} sessionId @param {AgentRole} role @param {string} cwd
     * @param {{ linked?: boolean, preset?: string, replace?: boolean }} [options] `preset` 记会话实际使用的 agent preset
     *   （归档迁移要继承它，不能回退到角色配置里的默认值）
     */
    async record(sessionId, role, cwd, options = {}) {
      if (options.replace || !Object.hasOwn(records, sessionId)) {
        const preset = options.preset ?? role.preset;
        save(sessionId, { ...(records[sessionId]?.imRoot ? {imRoot:true} : {}), roleId: role.id, title: defaultWorkspaceTitle({ role, cwd, defaultWorkspaceDir: workspaceDir }),
          cwd, ...(role.persona === undefined ? {} : { persona: role.persona }),
          ...(preset === undefined ? {} : { preset }), pending: options.linked !== true });
      }
      await attach(sessionId);
    },
    /** @param {readonly string[]} sessionIds */
    remove(sessionIds) {
      let changed = false;
      const next = { ...records };
      for (const id of sessionIds) {
        if (typeof id === 'string' && Object.hasOwn(next, id)) {
          delete next[id];
          changed = true;
        }
      }
      if (!changed) return false;
      writeJsonAtomicSync(file, next);
      records = next;
      return true;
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
