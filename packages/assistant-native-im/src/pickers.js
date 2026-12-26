import { randomBytes } from 'node:crypto';
import { allowsImPassthrough } from '@junjiangao/assistant-runtime/im-admin';
import { registryCommandName } from './command-names.js';

const size = 8;
/** @typedef {'model'|'think'|'resume'} Name */
/** @typedef {{id:string,message:any,name:Name,items:string[],expires:number,valid:()=>boolean,expected?:(agent:any)=>boolean}} Offer */
/** @typedef {(id:string,name:Name,items:string[],expected?:(agent:any)=>boolean)=>Promise<void>} OfferPicker */
/** @param {any} message @param {any} origin */
function ownCard(message,origin) {
  return message?.key && message.via === 'self' && message.sender?.self &&
    message.chat?.bot === origin.chat.bot && message.chat.source === origin.chat.source &&
    message.chat.key === origin.chat.key && message.chat.ref?.id === origin.chat.ref.id &&
    message.chat.parent === origin.chat.parent;
}

/** rc.1 session-commands replies are text, without an attribution for im/button.
 * Keep that receipt intact; only a confirmed second send can own controls.
 * @param {any} ctx @param {(id:string)=>any} commandTrigger
 * @param {(message:any)=>any} current
 * @param {(offer:Offer,agent:any,value:string,signal:AbortSignal)=>Promise<string>} execute
 * @returns {OfferPicker} */
export function installPickers(ctx,commandTrigger,current,execute) {
  const lifetime = new AbortController();
  const {signal} = lifetime;
  /** @type {Map<string,{offer:Offer,key:string,page:number}>} */
  const cards = new Map();
  ctx.effect(() => () => {lifetime.abort();cards.clear();},'assistant-native-im: pickers');

  /** @param {Offer} offer @param {any} content @param {string} operationId */
  async function publish({id,message,name},content,operationId) {
    if (signal.aborted || !ctx.get('assistantNativeIm')?.canNotify(id,message) ||
        !allowsImPassthrough(ctx,message,registryCommandName(name))) return;
    return await ctx.im.send(message.chat.key,content,{session:id,
      quote:message.key,operationId:'assistant-picker:'+operationId,signal});
  }

  /** @param {Offer} offer @param {number} page @param {string} operation */
  async function show(offer,page,operation) {
    const {items,message,name} = offer;
    if (!offer.valid() || page < 0 || page*size >= items.length) return;
    const token = randomBytes(12).toString('hex');
    const prefix = 'assistant-pick:'+token+':';
    const actions = items.slice(page*size,(page+1)*size).map((item,i) =>
      ({id:prefix+i,label:Array.from(item).slice(0,60).join('')}));
    if (page>0) actions.push({id:prefix+'prev',label:'上一页'});
    if ((page+1)*size<items.length) actions.push({id:prefix+'next',label:'下一页'});
    const text = '/'+name+' · '+(page+1)+'/'+Math.ceil(items.length/size)+' · 仅本人可选，5 分钟内有效。';
    const card = ctx.get('assistantNativeIm').actionCard(text,actions);
    const result = await publish(offer,card,operation);
    if (result?.status !== 'confirmed' || !ownCard(result.message,message) || !offer.valid()) return;
    const key = result.message.key;
    if (!ownCard(ctx.im.history.get(key),message)) return;
    for (const [id,row] of cards) if (row.offer.expires <= Date.now()) cards.delete(id);
    if (cards.size>=256) cards.delete(cards.keys().next().value ?? '');
    cards.set(token,{offer,key,page});
  }

  /** @param {any} event */
  async function click(event) {
    const match = /^assistant-pick:([a-f0-9]{24}):(prev|next|[0-7])$/u.exec(event.id ?? '');
    if (!match) return;
    const [,token,action] = match;
    const row = cards.get(token);
    if (!row) return;
    const {offer,key,page} = row;
    const {id,message,name,items} = offer;
    if (event.session !== id || event.user?.id !== message.sender.id || event.bot?.id !== message.chat.bot ||
        event.chat?.key !== message.chat.key || event.chat.source !== message.chat.source ||
        event.message?.key !== key || !ownCard(event.message,message) ||
        !ownCard(ctx.im.history.get(key),message) || !cards.delete(token)) return;
    const stale = '选择已失效，请重新发送 /'+message.command.name+'。';
    if (!offer.valid()) return await publish(offer,stale,token);
    if (action==='prev' || action==='next') return await show(offer,page+(action==='prev'?-1:1),token);
    const value = items[page*size+Number(action)];
    if (!value) return;
    let text = stale;
    try {
      const agent = await ctx.im.sessions.agent(id);
      if (offer.valid() && agent.session.id === id && (!offer.expected || offer.expected(agent))) {
        text = await execute(offer,agent,value,signal);
      }
    } catch { text = '/'+name+' 未获确认，请先核对当前状态。'; }
    await publish(offer,text,token);
  }
  ctx.on('im/button',(/** @type {any} */ event) =>
    click(event).catch(()=>ctx.logger.warn('选择结果未确认，请核对原会话。')),{global:true});

  return async (id,name,values,expected) => {
    try {
      const input = commandTrigger(id);
      if (!['resume','model','think'].includes(name) || !input?.chat.bot.startsWith('telegram:') ||
          input.command?.name !== (name==='resume'?'sessions':name) ||
          !values.length || !ctx.get('assistantNativeIm')?.actionCard) return;
      const {key,chat,sender,command} = input;
      const message = {key,chat,sender,command};
      const row = current(message);
      if (row?.sessionId !== id) return;
      const {key:lane,generation,meta:{scopeKey,focus}} = row;
      const expires = Date.now()+300000;
      const valid = () => {
        const live = current(message);
        return !signal.aborted && expires > Date.now() && live?.sessionId === id && live.key === lane &&
          live.generation === generation && live.meta.scopeKey === scopeKey && live.meta.focus === focus &&
          ctx.get('assistantNativeIm')?.canNotify(id,message) && allowsImPassthrough(ctx,message,registryCommandName(name));
      };
      const items = values.filter(item=>typeof item==='string' && item && !/\s/u.test(item));
      await show({id,message,name,items,expires,valid,expected},0,'start:'+key);
    } catch { ctx.logger.warn('选择卡片未确认，请使用文字命令。'); }
  };
}
