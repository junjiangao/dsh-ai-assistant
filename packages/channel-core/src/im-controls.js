import { describeEntry, ENTRY_FIELDS, isEntryField } from './entry-settings.js';
import { selectionLabel } from './session-controls.js';

/** @typedef {import('./protocol.js').InboundEvent & {command:{name:string,args:string,expectedModel?:string}}} Event */
/** @typedef {import('./session-controls.js').CommandContext} Binding */
/** @typedef {import('./entry-settings.js').EntryField} Field */
/** @typedef {import('./entry-settings.js').EntryRoute} Route */
/** @typedef {import('./session-controls.js').Selection} Selection */

/**
 * @param {object} options
 * @param {ReturnType<import('./session-controls.js').createSessionControls>} options.sessionControls
 * @param {ReturnType<import('./entry-settings.js').createEntrySettings>} options.entrySettings
 * @param {(route:Route)=>import('./entry-settings.js').EntryView} options.entryPolicy
 * @param {(event:Event)=>boolean} options.canManageEntry
 * @param {import('./runtime.js').RuntimeState} options.state
 * @param {any} options.sessionController
 * @param {()=>any} [options.modelController] 宿主模型目录服务（惰性取值）；缺失时 /model <名称> 报不可用
 * @param {string} options.workspaceDir
 * @param {(request:any,role?:import('@junjiangao/assistant-runtime/role-types').AssistantRole)=>Promise<{sessionId:string,cwd?:string,agentPreset?:string}>} [options.createRoleSession]
 * @param {(id:string,role:import('@junjiangao/assistant-runtime/role-types').AssistantRole)=>Promise<boolean>} [options.roleSessionMatches]
 */
export function createImControls({ sessionControls, entrySettings, entryPolicy, canManageEntry, state,
  sessionController, modelController, workspaceDir, createRoleSession, roleSessionMatches }) {
  /** @param {Binding} context @param {string} id */
  async function busy(context, id) {
    return state.inFlight.has(context.routeKey) || await sessionControls.running(id) || state.inFlight.has(context.routeKey);
  }

  /** @param {Event} event @param {Binding} context @param {boolean} create */
  async function session(event, context, create) {
    const bound = context.stores.routes.get(context.routeKey);
    if (bound) {
      if (bound.userId !== undefined && bound.userId !== event.userId) throw new Error('当前会话属于该入口的其他用户。');
      if (context.role?.cwd && roleSessionMatches && !(await roleSessionMatches(bound.sessionId, context.role))) {
        throw new Error('会话工作区与当前角色不符，请先发 /new。');
      }
      const { agent } = await sessionController.resolveAgent(bound.sessionId);
      return agent ? { id: bound.sessionId, agent } : undefined;
    }
    if (!create) return undefined;
    const cwd = event.topic?.cwd ?? workspaceDir;
    const request = { cwd, ...(event.topic?.preset === undefined ? {} : { agentPreset: event.topic.preset }) };
    const next = createRoleSession ? await createRoleSession(request, context.role) : await sessionController.create(request);
    const { agent } = await sessionController.resolveAgent(next.sessionId);
    return agent ? {
      id: next.sessionId, agent,
      bind: () => context.stores.routes.bind(context.routeKey, { sessionId: next.sessionId, userId: event.userId,
        cwd: next.cwd ?? cwd, ...(next.agentPreset === undefined ? {} : { agentPreset: next.agentPreset }) })
    } : undefined;
  }

  /** @param {Selection} selection */
  async function verify(selection) {
    try { await sessionControls.validate(selection); }
    catch (error) {
      return /** @type {any} */ (error)?.code === 'UNSUPPORTED_REASONING_EFFORT'
        ? '当前模型不支持该推理档，发送 /think 查看允许值。'
        : '无法验证模型路由，发送 /model 查看目录。';
    }
    return undefined;
  }

  return {
    busy,
    /** @param {Event} event @param {Binding} context */
    async model(event, context) {
      const [target, effort, extra] = event.command.args.split(/\s+/u).filter(Boolean);
      if (!target || extra !== undefined) return '用法：/model <模型> [档位]。单独调档用 /think。';
      /** @type {Selection[]} */
      const options = ((await modelController?.()?.catalog?.())?.groups ?? []).flatMap(
        (/** @type {any} */ group) => (group.models ?? []).map((/** @type {any} */ model) => ({ provider: group.id, model: model.id })));
      const exact = options.find((item) => item.provider + '/' + item.model === target);
      const matches = options.filter((item) => item.model === target);
      const selected = exact ?? (matches.length === 1 ? matches[0] : undefined);
      if (!selected) return matches.length > 1 ? '模型名有歧义：' + matches.map(selectionLabel).join('、') : '模型不可用，发送 /model 查看列表。';
      const next = { ...selected, ...(effort === undefined ? {} : { reasoningEffort: effort }) };
      const invalid = await verify(next);
      if (invalid) return invalid;
      const live = await session(event, context, true);
      if (!live) return '会话不可用，请先发 /new。';
      if (await busy(context, live.id)) return '请在会话空闲后切换模型。';
      await sessionControls.select(live.agent, next);
      await live.bind?.();
      return '已切换当前会话模型 · ' + selectionLabel(next);
    },
    /** @param {Event} event @param {Binding} context @param {(options:string[],model:string)=>void} [offer] */
    async think(event, context, offer) {
      const arg = event.command.args;
      if (/\s/u.test(arg)) return '用法：/think [档位|reset]。';
      const live = await session(event, context, false);
      if (!live && context.stores.routes.get(context.routeKey)) return '原会话不可用，请先发 /new。';
      const current = await sessionControls.describe(live?.agent.model.current() ?? context.role?.model);
      if (!current) return '当前没有可用模型，请在 Harness 中先选择模型。';
      const choices = current.efforts.map(({ id }) => id);
      const model = current.selection.provider + '/' + current.selection.model;
      if (event.command.expectedModel !== undefined && event.command.expectedModel !== model) {
        return '当前模型已更换，请重新发送 /think。';
      }
      if (arg === '') {
        offer?.(choices, model);
        return [selectionLabel(current.effective), '推理档来源 · ' +
          (current.selection.reasoningEffort !== undefined ? (live ? '会话选择或继承值' : '新会话默认') : '模型默认'),
          choices.length ? '可选 · ' + choices.join(' / ') + '。用 /think <档位> 或 /think reset。' : '该模型没有推理档。'].join('\n');
      }
      if (arg !== 'reset' && !choices.includes(arg)) return '当前模型支持：' + (choices.join(' / ') || '无推理档') + '。';
      if (arg === 'reset' && !live) return '下一次会话将按角色和 Profile 配置选择推理档。';
      const next = { provider: current.selection.provider, model: current.selection.model,
        ...(arg === 'reset' ? {} : { reasoningEffort: arg }) };
      const invalid = await verify(next);
      if (invalid) return invalid;
      const target = live ?? await session(event, context, true);
      if (!target) return '会话不可用，请先发 /new。';
      if (await busy(context, target.id)) return '请在会话空闲后调整推理档。';
      const before = target.agent.model.current();
      if (before && (before.provider !== next.provider || before.model !== next.model ||
          (live && before.reasoningEffort !== current.selection.reasoningEffort))) return '当前模型选择已变化，请重试 /think。';
      await sessionControls.select(target.agent, next);
      await target.bind?.();
      return '已设置当前会话推理档 · ' + (arg === 'reset' ? '跟随模型默认' : arg);
    },
    /** @param {Event} event @param {Binding} context */
    async team(event, context) {
      const mode = event.command.args || 'status';
      if (!['on', 'off', 'status'].includes(mode)) return '用法：/team_mode [on|off|status]。';
      const teams = sessionControls.teams();
      if (!teams) return '当前 Harness 未启用智能体团队服务。';
      const live = await session(event, context, mode !== 'status');
      if (!live) return '这个入口还没有可用会话。';
      if (mode !== 'status') {
        await teams.setEnabled(live.agent, mode === 'on');
        await live.bind?.();
      }
      return '当前会话智能体团队 · ' + (teams.isEnabled(live.agent) ? '开启' : '关闭');
    },
    /** @param {Event} event @param {Route} route */
    entry(event, route) {
      const input = event.command.name === 'input';
      const [first = 'status', second, third] = event.command.args.split(/\s+/u).filter(Boolean);
      const fields = /** @type {Field[]} */ (input ? ['input'] : ['reply', 'progress', ...(event.channel === 'telegram' ? ['typing', 'trigger', 'anchor'] : []), 'steps', 'replies', 'usage']);
      const before = entryPolicy(route);
      if (first === 'status' && second === undefined) return describeEntry(before, fields);
      if (!canManageEntry(event)) return '当前用户无权调整此入口设置。';
      const reset = first === 'reset';
      const field = input ? 'input' : (reset ? second : first);
      const value = input ? first : second;
      /** @type {Partial<Record<Field,string|null>>} */
      const changes = {};
      const valid = third === undefined && (!input || second === undefined);
      if (valid && reset && field === undefined) {
        for (const name of fields) changes[name] = null;
      } else if (valid && field !== undefined && isEntryField(field) && fields.includes(field) &&
          (reset || (value !== undefined && ENTRY_FIELDS[field].includes(value)))) {
        if (!reset && field === 'reply' && !before.supported.includes(/** @type {any} */ (value))) {
          return '此入口支持：' + before.supported.join(' / ') + '。';
        }
        changes[field] = reset ? null : value ?? null;
      } else {
        return input ? '用法：/input [queue|steer|status|reset]。'
          : '用法：/display <字段> <值> 或 /display reset [字段]。\n' +
            fields.map((name) => name + ' · ' + ENTRY_FIELDS[name].join(' / ')).join('\n');
      }
      if (!entrySettings.save(route, before.revision, changes)) return '入口设置已更新，请重试。';
      return '已保存，从下一条消息起生效。\n' + describeEntry(entryPolicy(route), fields);
    }
  };
}
