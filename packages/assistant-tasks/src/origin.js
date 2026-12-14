/**
 * Keep only the native identity needed to check a delayed result again.
 * Never save text, attachments, credentials or a parsed address.
 * @param {any} ctx @param {string} sessionId @param {any} message
 */
export function captureHome(ctx,sessionId,message) {
  if (!message || !ctx.get('assistantNativeIm')?.canNotify(sessionId,message)) return;
  const {key,ref,source,bot}=message.chat;
  const trigger={
    key:String(message.key),sender:{id:String(message.sender.id)},
    chat:{key:String(key),source:String(source),bot:String(bot),ref:{id:String(ref.id)}},
    thread:message.thread ? {id:String(message.thread.id)} : undefined
  };
  const record=ctx.get('im')?.sessions.get(sessionId);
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
 * DSH can replace a hosted session ID without changing its owner/natural lane key.
 * Follow that key only for outbound receipts, never for executing a queued job.
 * @param {any} ctx @param {Home} home
 * @returns {Home|undefined}
 */
export function currentDestination(ctx,home) {
  if (allowed(ctx,home)) return home;
  if (home.lane===undefined) return;
  const native=ctx.get('im')?.sessions.get(home.lane);
  if (!native || native.key!==home.lane || native.sessionId===home.sessionId) return;
  const candidate={...home,sessionId:native.sessionId};
  if (allowed(ctx,candidate)) return candidate;
}

/** @param {any} ctx @param {Home} home @param {string} text @param {string} operationId */
export async function notify(ctx,home,text,operationId) {
  const destination=currentDestination(ctx,home);
  if (!destination) return 'failed';
  const im=ctx.get('im'),{sessionId,trigger}=destination;
  const chat=trigger.chat.key,thread=trigger.thread?.id;
  const quote=im.history.get(trigger.key)?.chat.key===chat ? trigger.key : undefined;
  // With neither thread nor quote DSH inherits the last trigger's thread.
  // Never move a delayed main-timeline result into a newer topic.
  if (!quote && !thread && im.sessions.trigger(sessionId)?.thread) return 'failed';
  const outcome=await im.send(chat,text,{session:sessionId,operationId,thread,quote});
  return outcome.status;
}
