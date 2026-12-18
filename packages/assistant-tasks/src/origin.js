/**
 * Keep only the native identity needed to check a delayed result again.
 * Never save text, attachments, credentials or a parsed address.
 * @param {any} ctx @param {string} sessionId @param {any} message
 */
export function captureHome(ctx,sessionId,message) {
  // Only the live IM trigger of this turn is authority to create a delayed
  // entry. Never infer one from a chat default or a stored binding: a Web
  // creation inside the same hosted session has no such trigger.
  if (!message || !ctx.get('assistantNativeIm')?.canNotify(sessionId,message)) return;
  const {key,ref,source,bot}=message.chat;
  const record=ctx.get('im')?.sessions.get(sessionId);
  const trigger={
    key:String(message.key),sender:{id:String(message.sender.id)},
    chat:{key:String(key),source:String(source),bot:String(bot),ref:{id:String(ref.id)}},
    thread:message.thread ? {id:String(message.thread.id)} : undefined
  };
  const lane=record?.key,scope=record?.meta?.scopeKey;
  return {sessionId,trigger,...(typeof lane==='string' ? {lane} : {}),...(typeof scope==='string' ? {scope} : {})};
}

/** @typedef {NonNullable<ReturnType<typeof captureHome>>} Home */
/** @param {Home|undefined} a @param {Home|undefined} b */
export function sameHome(a,b) {
  if (!a || !b) return a===b;
  const x=a.trigger,y=b.trigger;
  return (a.sessionId===b.sessionId || a.lane!==undefined && a.lane===b.lane) &&
    x.chat.key===y.chat.key && x.chat.source===y.chat.source && x.chat.bot===y.chat.bot &&
    x.sender.id===y.sender.id && x.thread?.id===y.thread?.id;
}

/** Same proved user-facing entry, not the same execution session or send grant.
 * @param {Home|undefined} a @param {Home|undefined} b */
export function sameEntrance(a,b) {
  if (!a || !b || a.scope===undefined || a.scope!==b.scope) return false;
  const x=a.trigger,y=b.trigger;
  return x.chat.key===y.chat.key && x.chat.source===y.chat.source && x.chat.bot===y.chat.bot &&
    x.sender.id===y.sender.id && x.thread?.id===y.thread?.id;
}

/** @param {any} ctx @param {Home} home */
export function allowed(ctx,{sessionId,trigger,lane,scope}) {
  const record=ctx.get('im')?.sessions.get(sessionId);
  if (!record || (lane!==undefined && record.key!==lane) ||
      (scope!==undefined && record.meta?.scopeKey!==scope)) return false;
  return ctx.get('assistantNativeIm')?.canNotify(sessionId,trigger)===true &&
    ctx.get('im').sessions.forChat(trigger.chat.key).some((/** @type {any} */ row)=>row.sessionId===sessionId);
}

/**
 * Same chat, sender, topic and home binding without depending on the generation
 * or the /new key that allocated the session ID.
 * @param {any} row @param {any} trigger */
function sameEntranceBinding(row,trigger) {
  const meta=row?.meta,binding=row?.bindings?.[0];
  return !!meta && !!binding && row.bindings.length===1 && binding.home===true && binding.writable===true &&
    meta.source===trigger.chat.source && meta.bot===trigger.chat.bot &&
    meta.chatId===trigger.chat.ref.id && meta.senderId===trigger.sender.id &&
    binding.chat===trigger.chat.key &&
    (binding.thread===undefined || binding.thread===trigger.thread?.id);
}

/**
 * DSH can replace a hosted session ID without changing its owner/natural lane key,
 * and /new allocates a new key for the same IM entrance. Follow that identity
 * only for outbound receipts, never for executing a queued job.
 * @param {any} ctx @param {Home} home
 * @returns {Home|undefined}
 */
export function currentDestination(ctx,home) {
  if (allowed(ctx,home)) return home;
  const sessions=ctx.get('im')?.sessions;
  if (!sessions) return;
  if (home.lane!==undefined) {
    const native=sessions.get?.(home.lane);
    if (native && native.key===home.lane && native.sessionId!==home.sessionId) {
      const candidate={...home,sessionId:native.sessionId};
      if (allowed(ctx,candidate)) return candidate;
    }
  }
  /** @type {Array<{row:any,candidate:Home}>} */
  const matches=[];
  for (const row of sessions.forChat?.(home.trigger.chat.key) ?? []) {
    if (row.sessionId===home.sessionId || !sameEntranceBinding(row,home.trigger)) continue;
    const candidate={...home,sessionId:row.sessionId,...(typeof row.key==='string' ? {lane:row.key} : {})};
    if (allowed(ctx,candidate)) matches.push({row,candidate});
  }
  matches.sort((a,b)=>(b.row.meta.focus ?? 0)-(a.row.meta.focus ?? 0));
  return matches[0]?.candidate;
}

/** @param {any} ctx @param {Home} home @param {string} text @param {string} operationId
 * @param {{quoteTrigger?:boolean}} [options] */
export async function notify(ctx,home,text,operationId,{quoteTrigger=true}={}) {
  const destination=currentDestination(ctx,home);
  if (!destination) {
    ctx.logger?.warn?.('延迟结果未发送：原入口 %s 已无可用会话或授权。', home.trigger.chat.key);
    return 'failed';
  }
  const im=ctx.get('im'),{sessionId,trigger}=destination;
  const chat=trigger.chat.key,thread=trigger.thread?.id;
  const quote=quoteTrigger && trigger.key && im.history.get(trigger.key)?.chat.key===chat ? trigger.key : undefined;
  // With neither thread nor quote DSH inherits the last trigger's thread.
  // Never move a delayed main-timeline result into a newer topic.
  if (!quote && !thread && im.sessions.trigger(sessionId)?.thread) {
    ctx.logger?.warn?.('延迟结果未发送：原入口 %s 缺少话题锚点，不转入新话题。', chat);
    return 'failed';
  }
  const outcome=await im.send(chat,text,{session:sessionId,operationId,thread,quote});
  if (outcome.status!=='confirmed')
    ctx.logger?.warn?.('延迟结果发送未确认（%s）：%s', outcome.status, chat);
  return outcome.status;
}
