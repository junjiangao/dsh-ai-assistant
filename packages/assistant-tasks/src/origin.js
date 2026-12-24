/**
 * Keep the native identity needed to recheck a delayed result. Do not persist message text,
 * attachments, credentials, or a parsed address.
 * @param {any} ctx @param {string} sessionId @param {any} message
 */
export function captureHome(ctx,sessionId,message) {
  if (!message || !ctx.get('assistantNativeIm')?.canNotify(sessionId,message)) return;
  const {key,ref,source,bot,parent,rootMessage}=message.chat;
  const record=ctx.get('im')?.sessions.get(sessionId);
  const trigger={key:String(message.key),sender:{id:String(message.sender.id)},chat:{key:String(key),source:String(source),bot:String(bot),
    ref:{id:String(ref.id),...(ref.type ? {type:String(ref.type)} : {}),
      ...(ref.parent?.id ? {parent:{id:String(ref.parent.id),type:ref.parent.type}} : {}),
      ...(ref.rootMessageId ? {rootMessageId:String(ref.rootMessageId)} : {})},
    ...(parent ? {parent:String(parent)} : {}),...(rootMessage ? {rootMessage:String(rootMessage)} : {})}};
  const lane=record?.key,scope=record?.meta?.scopeKey;
  return {sessionId,trigger,...(typeof lane==='string' ? {lane} : {}),...(typeof scope==='string' ? {scope} : {})};
}

/** @typedef {NonNullable<ReturnType<typeof captureHome>>} Home */
/** @param {any} trigger */
function hasLegacyThread(trigger) { return trigger?.thread!==undefined; }

/** @param {Home|undefined} a @param {Home|undefined} b */
export function sameHome(a,b) {
  if (!a || !b) return a===b;
  if (hasLegacyThread(a.trigger) || hasLegacyThread(b.trigger)) return false;
  const x=a.trigger,y=b.trigger;
  return (a.sessionId===b.sessionId || a.lane!==undefined && a.lane===b.lane) &&
    x.chat.key===y.chat.key && x.chat.source===y.chat.source && x.chat.bot===y.chat.bot && x.sender.id===y.sender.id;
}

/** Same proved user-facing entry, independent of the execution Session.
 * @param {Home|undefined} a @param {Home|undefined} b */
export function sameEntrance(a,b) {
  if (!a || !b || hasLegacyThread(a.trigger) || hasLegacyThread(b.trigger) || a.scope===undefined || a.scope!==b.scope) return false;
  const x=a.trigger,y=b.trigger;
  return x.chat.key===y.chat.key && x.chat.source===y.chat.source && x.chat.bot===y.chat.bot && x.sender.id===y.sender.id;
}

/** @param {any} ctx @param {Home} home */
export function allowed(ctx,{sessionId,trigger,lane,scope}) {
  if (hasLegacyThread(trigger)) return false;
  const record=ctx.get('im')?.sessions.get(sessionId);
  if (!record || record.chat!==trigger.chat.key || (lane!==undefined && record.key!==lane) ||
      (scope!==undefined && record.meta?.scopeKey!==scope)) return false;
  return ctx.get('assistantNativeIm')?.canNotify(sessionId,trigger)===true &&
    ctx.get('im').sessions.forChat(trigger.chat.key).some((/** @type {any} */ row)=>row.sessionId===sessionId && row.chat===trigger.chat.key);
}

/** Match only a unique current session for the same source, bot, chat and sender.
 * @param {any} row @param {any} trigger */
function sameEntranceBinding(row,trigger) {
  const meta=row?.meta;
  return !!meta && row?.owner==='assistant-native-im' && row.chat===trigger.chat.key &&
    meta.source===trigger.chat.source && meta.bot===trigger.chat.bot && meta.chatId===trigger.chat.ref.id &&
    meta.senderId===trigger.sender.id && (!trigger.chat.ref.type || meta.chatType===trigger.chat.ref.type);
}

/** Follow a DSH session replacement only when one exact admitted destination is proved.
 * @param {any} ctx @param {Home} home
 * @returns {Home|undefined} */
export function currentDestination(ctx,home) {
  if (hasLegacyThread(home.trigger)) return;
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
  const matches=[];
  for (const row of sessions.forChat?.(home.trigger.chat.key) ?? []) {
    if (row.sessionId===home.sessionId || !sameEntranceBinding(row,home.trigger)) continue;
    const candidate={...home,sessionId:row.sessionId,...(typeof row.key==='string' ? {lane:row.key} : {})};
    if (allowed(ctx,candidate)) matches.push(candidate);
  }
  return matches.length===1 ? matches[0] : undefined;
}

/**
 * 只转换已核验的通知身份。保留创建时的 sessionId 和 lane，不能用新会话
 * 替换调度历史中的创建者，也不能将旧话题当成父聊天。
 * @param {any} ctx @param {Home} home
 * @returns {Home|undefined}
 */
export function upgradeScheduleHome(ctx,home) {
  const native=ctx.get('assistantNativeIm');
  if (!home.scope || !native?.scheduleOriginCandidates || currentDestination(ctx,home)) return;
  const candidates=[];
  for (const {sessionId,message} of native.scheduleOriginCandidates(home)) {
    const next=captureHome(ctx,sessionId,message);
    if (next?.scope && allowed(ctx,next)) candidates.push(next);
  }
  if (candidates.length!==1) return;
  const [candidate]=candidates;
  const next={...home,trigger:candidate.trigger,scope:candidate.scope};
  return currentDestination(ctx,next)?.sessionId===candidate.sessionId ? next : undefined;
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
  const chat=trigger.chat.key;
  const quote=quoteTrigger && trigger.key && im.history.get(trigger.key)?.chat.key===chat ? trigger.key : undefined;
  const outcome=await im.send(chat,text,{session:sessionId,operationId,quote});
  if (outcome.status!=='confirmed')
    ctx.logger?.warn?.('延迟结果发送未确认（%s）：%s', outcome.status, chat);
  return outcome.status;
}
