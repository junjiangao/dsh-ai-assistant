import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { writeJsonAtomicSync } from '@junjiangao/assistant-runtime/state-files';

/** @typedef {{appId:string,alias:string}} Member */
/** @typedef {{chatId:string,primary:string,mode:'primary'|'round-robin',maxResponders:number,members:Member[],botUsers:string[]}} Policy */
const part = /^[^\u0000-\u001f\u007f]{1,120}$/u;
const alias = /^[\p{L}\p{N}_-]{1,32}$/u;

/** @param {unknown} value @returns {Policy[]} */
export function groupRoutingConfig(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 100) throw new TypeError('groupRouting 必须为最多 100 个企微群的数组');
  const seen=new Set();
  return value.map(row=>{
    if(!row || typeof row!=='object' || Array.isArray(row) || Object.keys(row).some(k=>
      !['chatId','primary','mode','maxResponders','members','botUsers'].includes(k))) throw new TypeError('群协作规则格式无效');
    const {chatId,primary,mode='primary',maxResponders=1,members,botUsers=[]}=row;
    if(typeof chatId!=='string' || !part.test(chatId) || seen.has(chatId) ||
      !['primary','round-robin'].includes(mode) || !Number.isInteger(maxResponders) ||
      maxResponders<1 || maxResponders>3 || !Array.isArray(members) || members.length<1 || members.length>16 ||
      !Array.isArray(botUsers) || !botUsers.every(v=>typeof v==='string' && part.test(v))) throw new TypeError('群协作规则参数无效');
    const aliases=new Set(),ids=new Set();
    for(const entry of members) {
      if(!entry || typeof entry!=='object' || Array.isArray(entry) || Object.keys(entry).some(k=>!['appId','alias'].includes(k)) ||
          typeof entry.appId!=='string' || !part.test(entry.appId) || ids.has(entry.appId) ||
          typeof entry.alias!=='string' || !alias.test(entry.alias) || aliases.has(entry.alias)) throw new TypeError('群成员的 AppId 与别名必须唯一');
      aliases.add(entry.alias);
      ids.add(entry.appId);
    }
    if(!aliases.has(primary)) throw new TypeError('首响别名必须属于此群已配置的机器人');
    seen.add(chatId);
    return {chatId,primary,mode,maxResponders,members,botUsers};
  });
}

/**
 * Decides which *already admitted* Connector may route an ordinary group event.
 * The journal stores the member choice and cursor, not conversation text or permissions.
 * @param {any} ctx @param {unknown} value */
export function installGroupRouting(ctx,value) {
  const policies=groupRoutingConfig(value);
  if(!policies.length)return (/** @type {any} */ _event)=>undefined;
  const home=ctx.assistantStartup?.config?.dshHome;
  const file=typeof home==='string' ? join(home,'run','native-im-group-claims.json') : undefined;
  /** @type {{entries:[string,string][],next:Record<string,number>}} */
  let state={entries:[],next:{}};
  let healthy=true;
  if(file && policies.some(p=>p.mode==='round-robin')) try {
    const raw=JSON.parse(readFileSync(file,'utf8'));
    if(!Array.isArray(raw?.entries) || !raw.entries.every((/** @type {any} */ item)=>
        Array.isArray(item) && item.length===2 && item.every(x=>typeof x==='string')) ||
        !raw.next || typeof raw.next!=='object' || !Object.values(raw.next).every(v=>Number.isSafeInteger(v) && Number(v)>=0)) throw new Error('invalid state');
    state=raw;
  } catch(error) {
    if (/** @type {{code?:string}} */ (error).code!=='ENOENT') {
      healthy=false;
      ctx.logger.warn('企微群认领状态无法读取，已暂停轮询认领。');
    }
  }

  /** @param {any} event @returns {boolean|undefined} */
  return event=>{
    const {message,source}=event;
    if(message?.chat?.ref?.type!=='group') return;
    const memberBot=ctx.imConnector.list().find((/** @type {any} */ bot)=>
      bot.enabled && bot.satoriId===message.chat.bot);
    if(memberBot?.platform!=='wecom') return;
    const policy=policies.find(row=>row.chatId===message.chat.ref.id);
    if(!policy) return;
    if(source?.id!==message.chat.source || source.bot!==message.chat.bot || message.sender.self ||
       policy.botUsers.includes(message.sender.id)) return false;
    const member=policy.members.find(m=>m.appId===memberBot.appId);
    if(!member) return false;
    const routing=message.referrer?.groupRouting;
    const mentions=Array.isArray(routing?.mentions) ? [...new Set(routing.mentions)] : [];
    const named=mentions.filter(name=>policy.members.some(m=>m.alias===name));
    if(message.command) return mentions.length ? named.length===1 && named[0]===member.alias : member.alias===policy.primary;
    if(mentions.length) return named.slice(0,policy.maxResponders).includes(member.alias);
    if(policy.mode==='primary' || typeof routing?.messageId!=='string' || !part.test(routing.messageId)) return member.alias===policy.primary;
    if(!healthy || !file) return false;
    const group=JSON.stringify(policy.chatId), key=JSON.stringify([group,routing.messageId]);
    const previous=state.entries.find(([id])=>id===key)?.[1];
    if(previous!==undefined) return previous===member.alias;
    const aliases=[policy.primary,...policy.members.map(m=>m.alias).filter(a=>a!==policy.primary)];
    const index=(state.next[group]??0)%aliases.length, selected=aliases[index];
    /** @type {typeof state} */
    const updated={entries:[...state.entries.slice(-2047),[key,selected]],next:{...state.next,[group]:(index+1)%aliases.length}};
    try { writeJsonAtomicSync(file,updated); }
    catch { ctx.logger.warn('企业微信群认领无法持久化，此事件不创建会话。'); return false; }
    state=updated;
    return selected===member.alias;
  };
}
