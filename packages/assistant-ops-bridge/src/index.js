import { randomBytes } from 'node:crypto';
import { createUpgradeManager } from './manager.js';

export const name = 'assistant-ops-bridge';
export const inject = ['assistantRuntime', 'channelCore'];

/** @param {any} ctx @param {Record<string,unknown>} [rawConfig] */
export function apply(ctx, rawConfig = {}) {
  const runtime = ctx.get('assistantRuntime');
  if (runtime.mode !== 'daemon') return;
  const core = ctx.get('channelCore');
  // 保留旧 Profile 中 channel-core.config.upgrade 的配置，独立 row 显式配置优先。
  const options = { ...(core.legacyConfig?.upgrade ?? {}), ...rawConfig };
  const logger = {info:(/** @type {string} */ text)=>ctx.logger.info(text),warn:(/** @type {string} */ text)=>ctx.logger.warn(text),error:(/** @type {string} */ text)=>ctx.logger.error(text)};
  const manager = createUpgradeManager({ ...options, dshHome:core.config.dshHome,runDir:core.config.runDir,
    clock:options.clock ?? {now:()=>Date.now()},logger,audit:{record:core.recordAudit},sendDirect:core.sendMessage });
  ctx.effect(() => {
    /** @type {Array<()=>unknown>} */
    const disposers=[];
    try {
      disposers.push(core.registerCallback('im-upgrade:',async (/** @type {import('@junjiangao/channel-core').CallbackContext} */ context)=>{
        if (!core.canManageOperation(context.event)) return '无权执行升级操作。';
        const action = /** @type {{action?:string}} */ (context.payload)?.action;
        if (action === 'cancel') return '已取消升级。';
        if (action !== 'run') return '升级确认已失效，请重新查询。';
        const chat={channel:context.route.channel,account:context.route.account,chatId:context.route.chatId,...(context.route.threadId === undefined ? {} : {threadId:context.route.threadId})};
        const result=await manager.run({chat,requestedBy:context.actor,onStarted:context.reply});
        if (!result.started && result.text !== undefined) return result.text;
      }));
      disposers.push(core.registerCommand({name:'upgrade',input:'[check|run|status]',description:'检查 DSH 版本并执行服务升级',permission:'owner',
        async handler(/** @type {import('@junjiangao/channel-core').ChannelCommandContext} */ context) {
          const action=context.command.args.trim().toLowerCase() || 'check';
          const allowed=core.canManageOperation(context.event);
          core.recordAudit('command-upgrade',{channel:context.route.channel,chatId:context.route.chatId,userId:context.event.userId,action,allowed});
          if (!allowed) return '无权执行 /upgrade。';
          if (action === 'check') {
            const checked=await manager.check({channel:context.route.channel});
            const group=randomBytes(12).toString('base64url');
            const buttons=checked.canRun && context.event.channel === 'telegram' ? [[
              {label:'确认升级',data:context.createCallback('im-upgrade:',{action:'run'},{group})},
              {label:'取消',data:context.createCallback('im-upgrade:',{action:'cancel'},{group})}
            ]] : undefined;
            await context.reply(checked.text,buttons);
          } else if (action === 'run') {
            const chat={channel:context.route.channel,account:context.route.account,chatId:context.route.chatId,...(context.route.threadId === undefined ? {} : {threadId:context.route.threadId})};
            const result=await manager.run({chat,requestedBy:context.event.userId,onStarted:context.reply});
            if (!result.started && result.text !== undefined) return result.text;
          } else if (action === 'status') return await manager.status();
          else return '用法：/upgrade [check|run|status]';
        }
      }));
      disposers.push(core.onAdapterReady((/** @type {string} */ id)=>manager.reportPostRestart(id)));
    } catch (error) {
      for(const dispose of disposers.reverse())dispose();manager.dispose();throw error;
    }
    return ()=>{for(const dispose of disposers.reverse())dispose();manager.dispose();};
  }, 'assistant-ops-bridge: registrations');
  ctx.provide('assistantOpsBridge',manager);
}
