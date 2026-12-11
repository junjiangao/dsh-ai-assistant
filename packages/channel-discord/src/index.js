import { skipDirectTransport } from '@junjiangao/channel-core';
import {configuration} from './config.js';
import {createDiscordAdapter} from './adapter.js';
export {createDiscordAdapter} from './adapter.js';
export const name='channel-discord', inject=['channelCore'];
/** @param {any} ctx */
export function apply(ctx){return mount(ctx,process.env);}
/** Injectable I/O for the same plugin entry path used in the daemon.
 * @param {any} ctx @param {NodeJS.ProcessEnv} env @param {Parameters<typeof createDiscordAdapter>[2]} [io] */
export function mount(ctx,env,io){
  if (skipDirectTransport(ctx, env)) return;
  const startup=ctx.get('assistantStartup');
  if(startup&&startup.mode!=='daemon')return;
  const config=configuration(env);if(!config)return;
  const core=ctx.get('channelCore');
  const adapter=createDiscordAdapter(config,()=>core.config.owners.discord??[],io);
  const host=core.registerAdapter(adapter);
  ctx.effect(()=>()=>host.unregister(),'channel-discord: gateway');
  void host.withLease(()=>adapter.start(host)).catch(()=>ctx.logger.warn('Discord Gateway 启动失败'));
}
