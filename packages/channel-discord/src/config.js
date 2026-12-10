import { isId } from './rest.js';
/** @param {NodeJS.ProcessEnv} [env] */
export function configuration(env=process.env) {
  const token=env.DISCORD_BOT_TOKEN?.trim();
  if(!token)return undefined;
  const applicationId=env.DSH_DISCORD_APPLICATION_ID?.trim();
  if(!isId(applicationId))throw Error('需要 Discord Developer Portal 中的 DSH_DISCORD_APPLICATION_ID');
  const ids=(/** @type {string} */ name)=>{
    const values=[...new Set((env[name]??'').split(',').map(x=>x.trim()).filter(Boolean))];
    if(!values.every(isId))throw Error(name+' 需要逗号分隔的 Discord 数字 ID');return values;
  };
  return {token,applicationId,owners:ids('DSH_DISCORD_OWNER_IDS'),channels:ids('DSH_DISCORD_ALLOWED_CHANNEL_IDS')};
}
