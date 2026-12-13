import { resolve } from 'node:path';
import { createSessionModel } from '@junjiangao/assistant-runtime/session-model';
import { createSessionInWorkspace, defaultWorkspaceTitle } from '@junjiangao/assistant-runtime/workspace';

/** @typedef {import('@junjiangao/assistant-runtime/role-types').AssistantRole} AgentRole */

export { describeRole } from '@junjiangao/assistant-runtime/role-types';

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
    const { name, description, persona, preset, presetLocked, cwd, model } = value;
    if (!optionalLabel(name, 60) || !optionalLabel(description, 240)) {
      throw new Error('角色 ' + id + ' 的显示名或职责无效');
    }
    if (persona !== undefined && (typeof persona !== 'string' || persona.length > 12000 || persona.includes('\0'))) {
      throw new Error('角色 ' + id + ' 的人格无效，最多 12000 字符');
    }
    if ((preset !== undefined && (typeof preset !== 'string' || !preset.trim())) ||
      (presetLocked !== undefined && (typeof presetLocked !== 'boolean' || (presetLocked && !preset))) ||
      (cwd !== undefined && (typeof cwd !== 'string' || !cwd.trim() || /[\x00\r\n]/u.test(cwd))) ||
      (model !== undefined && (!model || typeof model.provider !== 'string' || !model.provider ||
        typeof model.model !== 'string' || !model.model ||
        (model.reasoningEffort !== undefined && typeof model.reasoningEffort !== 'string')))) {
      throw new Error('角色 ' + id + ' 的预设、目录或模型无效');
    }
    // 策略 A：具名角色没写 cwd 时**与 default 共享默认工作区**（不再自动分配 role-workspaces/<id>）。
    // 需要独立目录的角色显式配置 cwd——这也是唯一会建独立工作区的情形。
    const directory = workspaceDir === undefined ? cwd : cwd === undefined ? undefined : resolve(workspaceDir, cwd);
    roles.set(id, {
      id,
      ...(name === undefined ? {} : { name: name.trim() }),
      ...(description === undefined ? {} : { description: description.trim() }),
      ...(persona?.trim() ? { persona: persona.trim() } : {}),
      ...(preset === undefined ? {} : { preset: preset.trim() }),
      ...(presetLocked === true ? { presetLocked } : {}),
      ...(directory === undefined ? {} : { cwd: directory }),
      ...(model === undefined ? {} : { model: {
        provider: model.provider, model: model.model,
        ...(model.reasoningEffort === undefined ? {} : { reasoningEffort: model.reasoningEffort })
      } })
    });
  }
  // 多个角色共享同一工作区是受支持的配置（策略 A），这里不做目录唯一性校验。
  return roles;
}

/**
 * 角色只在创建时给新会话建立起始选型，手动 /model 仍走宿主的原有入口。
 *
 * 工作区优先走宿主的原生 `workspaceId`（挂接与建会话由宿主一步完成，失败时保留已建会话），
 * 没有 `workspaceId` 才回退 `cwd`。
 *
 * @param {any} ctx
 * @param {any} request
 * @param {AgentRole | undefined} role
 * @param {{ defaultWorkspaceDir?: string, warn?: (message: string) => void }} [options]
 * @returns {Promise<{ sessionId: string, agentPreset?: string, cwd?: string, linked?: boolean }>}
 */
export async function createRoleSession(ctx, request, role, options = {}) {
  const controller = ctx.get('sessionController');
  if (role?.presetLocked && request.agentPreset !== undefined && request.agentPreset !== role.preset) {
    throw Object.assign(new Error('角色 ' + role.id + ' 已固定预设 ' + role.preset + '，不能使用 ' + request.agentPreset), { code: 'role/preset' });
  }
  const selection = role?.model;
  const model = createSessionModel(ctx);
  if (selection !== undefined) await model.validate(selection);
  // cwd 的优先级：角色配置 > 请求（入站/命令已把"话题显式 cwd 或默认工作区"写进 request）。
  const cwd = role?.cwd ?? request.cwd;
  const { cwd: _ignored, workspaceId: _ignoredWorkspace, ...rest } = request ?? {};
  const bound = await createSessionInWorkspace({
    controller,
    registry: ctx.get('workspaceRegistry'),
    cwd,
    title: cwd === undefined ? undefined : defaultWorkspaceTitle({ role, cwd,
      ...(options.defaultWorkspaceDir === undefined ? {} : { defaultWorkspaceDir: options.defaultWorkspaceDir }) }),
    request: { ...(role?.preset === undefined ? {} : { agentPreset: role.preset }), ...rest },
    ...(options.warn === undefined ? {} : { warn: options.warn })
  });
  const created = bound.created;
  if (selection !== undefined) {
    const resolved = await controller.resolveAgent(created.sessionId);
    if (resolved.agent === undefined) throw new Error('无法为新会话设置角色模型');
    await model.select(resolved.agent, selection);
  }
  return { ...created, ...(bound.cwd === undefined ? {} : { cwd: bound.cwd }), ...(bound.linked ? { linked: true } : {}) };
}
