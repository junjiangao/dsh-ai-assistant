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
    /** @param {Selection} selection */
    async validate(selection) {
      await ctx.get('llm').resolveCallConfig(selection);
    },
    /** @param {any} agent @param {Selection} selection */
    async select(agent, selection) {
      agent.model.select(selection);
      await this.flush(agent);
    },
    /** @param {any} agent */
    async flush(agent) {
      if (await ctx.get('sessions').flush(agent.session) !== true) {
        throw new Error('会话设置的持久化未获确认。可查询当前值后重试。');
      }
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
