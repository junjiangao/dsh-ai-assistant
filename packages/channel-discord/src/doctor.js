import {configuration} from './config.js';
import {createRest} from './rest.js';
export const name='channel-discord-doctor',inject=['assistantRuntime'];
/** @param {any} ctx */
export function apply(ctx){
  const runtime=ctx.get('assistantRuntime');if(runtime.mode!=='doctor')return;
  ctx.effect(()=>runtime.registerDoctorCheck({id:'channel.discord',label:'通道 discord',network:true,timeoutMs:5000,
    async run(/** @type {AbortSignal} */ signal){
      const c=configuration();if(!c)return {ok:true,skipped:true,detail:'未配置 DISCORD_BOT_TOKEN'};
      const me=await createRest(c.token)('GET','/users/@me',undefined,true,signal);
      return {ok:me?.id===c.applicationId,detail:me?.id===c.applicationId?'Discord Bot 身份匹配':'Bot 身份与 Application ID 不匹配'};
    }}),'discord doctor');
}
