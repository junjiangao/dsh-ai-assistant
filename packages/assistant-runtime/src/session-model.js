/** @typedef {{provider:string,model:string,reasoningEffort?:string}} Selection */

/**
 * 角色建会话和 IM 都只改目标会话。不要调用 sessionController.selectModel：
 * 它还会修改部署默认模型。validate 在建会话前运行，以免无效模型产生空会话。
 * @param {any} ctx
 */
export function createSessionModel(ctx) {
  return {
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
    }
  };
}
