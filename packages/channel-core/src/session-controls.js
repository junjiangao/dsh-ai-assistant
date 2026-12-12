import { createSessionModel } from '@junjiangao/assistant-runtime/session-model';

/** @typedef {{provider:string,model:string,reasoningEffort?:string}} Selection */
/** @typedef {{id:string,label?:string}} Effort */
/** @typedef {import('@junjiangao/assistant-runtime/role-types').AssistantRole} AgentRole */
/** @typedef {{route:import('./entry-settings.js').EntryRoute,routeKey:string,stores:import('./stores.js').ChannelStores,role?:AgentRole}} CommandContext */

/** @param {any} ctx */
export function createSessionControls(ctx) {
  return {
    /** @param {Selection|undefined} selected */
    async describe(selected) {
      const selection = selected ?? ctx.get('agentDefaultModel')?.currentSelection();
      if (!selection?.provider || !selection.model) return undefined;
      const llm = ctx.get('llm');
      const info = await llm.resolveModelInfo(selection.provider, selection.model);
      const effective = await llm.resolveCallConfig(selection);
      return {
        selection: /** @type {Selection} */ (selection),
        effective: /** @type {Selection} */ (effective),
        efforts: /** @type {Effort[]} */ (info.reasoning?.efforts ?? [])
      };
    },
    ...createSessionModel(ctx),
    /** 读取宿主已提交的选择，不为查询恢复 Agent。页头仅代表初始值。
     * @param {string} id @param {string} [fallback] @returns {Promise<string | undefined>} */
    async preset(id, fallback) {
      const live = ctx.get('sessions')?.get?.(id);
      const presets = ctx.get('agentPresets');
      if (live && presets?.presetForSession) return presets.presetForSession(live) ?? undefined;
      const query = ctx.get('sessionQuery');
      if (!live && query?.observeSession) {
        let observation;
        try { observation = await query.observeSession(id); }
        catch (error) {
          // 已丢失的旧会话不能阻止 /new 修复入口。
          if (/** @type {any} */ (error)?.code === 'SESSION_QUERY_SESSION_NOT_FOUND') return fallback;
          throw error;
        }
        try {
          const values = observation.projections?.values;
          if (values && 'agentPreset' in values) return values.agentPreset ?? undefined;
        } finally { observation[Symbol.dispose](); }
      }
      return fallback;
    },
    /** @param {string} id @param {string} preset */
    recordPreset(id, preset) {
      ctx.get('assistantRoles')?.workspaces?.updatePreset?.(id, preset);
    },
    teams: () => ctx.get('agentTeams'),
    /** @param {string} id */
    async running(id) {
      const listing = await ctx.get('sessionController').list?.({}, AbortSignal.timeout(8000));
      return listing?.items?.some((/** @type {any} */ item) => item.sessionId === id && item.running === true) ?? false;
    },
    /** @param {string} name @param {any} agent */
    permissionAllowed(name, agent) {
      // IM 仅接受常用沙箱预设，并沿用部署可见的原始策略。
      const policy = ctx.get('permissionPresets');
      if (!policy?.names?.includes(name)) return false;
      const preset = policy.resolve(name);
      const current = policy.current(agent.session);
      if (name === 'workspace-write' && current !== 'workspace-write') return false;
      return preset !== undefined && ((name === 'read-only' && preset.sandbox === 'read-only' && preset.approval === 'ask') ||
        (name === 'workspace-write' && preset.sandbox === 'workspace-write' && preset.approval === 'ask'));
    }
  };
}

/** @param {Selection|undefined} selection */
export function selectionLabel(selection) {
  return selection === undefined ? '未选择' : [selection.provider + '/' + selection.model, selection.reasoningEffort].filter(Boolean).join(' · ');
}
