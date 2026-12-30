import { join } from 'node:path';
import { readJsonIfExists, writeJsonAtomicSync } from '@junjiangao/assistant-runtime/state-files';
import { visibleText } from '@junjiangao/assistant-runtime/turn';
import { IM_PUBLICATION_TOOLS } from '@junjiangao/assistant-runtime/tool-observation';

/** @typedef {{sessionId:string,callId:string,origin:any,expires:number}} Route */
/** @typedef {Route & {messageId:string}} Proof */
/** @typedef {{turn:number, mixed?:boolean, messageId?:string, callId?:string, committed?:boolean, text?:string}} Turn */

/** A timed DSH answer is a new user-question-reply, not an IM delivery.
 * Observe only insertions made synchronously by our own accepted answer.
 * No grant for an answer seen only in the log, projection or Web UI.
 * @param {any} ctx
 * @param {(sessionId:string,origin:any)=>boolean} canNotify
 * @param {ReturnType<typeof import('./delivery-status.js').installImDeliveryStatus>} publish
 * @returns {(agent:any,route:Route,submit:()=>boolean)=>boolean}
 */
export function installLateQuestionDelivery(ctx,canNotify,publish) {
  const home=ctx.assistantStartup?.config?.dshHome;
  // Timed IM prompts require a durable route; no tracking in hosts without one.
  if(typeof home!=='string' || !home)return (_agent,_route,submit)=>submit();
  const path=join(home,'run','native-im-late-answers.json');
  const stored=readJsonIfExists(path);
  /** @type {Map<string,Proof>} */
  const proofs=new Map();
  if(Array.isArray(stored)) for(const row of stored.slice(-200)) {
    if(row?.expires>Date.now() && row.messageId && row.callId && row.sessionId &&
       row.origin?.chat?.source && row.origin.chat.ref?.id && row.origin.sender?.id) proofs.set(row.messageId,row);
  }
  function save() {
    try { writeJsonAtomicSync(path,[...proofs.values()]); }
    catch { ctx.logger.warn('迟到答复的回传凭据未保存；重启后请在原会话核对。'); }
  }
  /** @type {WeakMap<object,(message:any)=>void>} */
  const submitting=new WeakMap();
  /** @type {WeakMap<object,Turn>} */
  const turns=new WeakMap();
  /** @type {Map<string,Turn>} */
  const turnsById=new Map();
  /** @param {any} message */
  const answered=message=>!!message?.id && message.source?.kind==='user-question-reply' &&
    message.source.outcome==='answered' && !!message.source.callId;

  // rc.1 agent.steer may synchronously open a turn and claim the new input
  // before userQuestions.answer returns. Otherwise the durable inbox holds it.
  ctx.on('agent/inbox/claimed',(/** @type {any} */ {agent,turn,message})=>{
    const session=agent.session;
    submitting.get(session)?.(message);
    const state=turns.get(session) ?? turnsById.get(session?.id);
    if(!state || state.turn!==turn)return;
    if(state.messageId || !answered(message)) { state.mixed=true;return; }
    state.messageId=message.id;
    state.callId=message.source.callId;
  },{global:true});

  ctx.on('agent/inbox/discarded',(/** @type {any} */ {agent,message})=>{
    if(proofs.get(message.id)?.sessionId===agent.session.id && proofs.delete(message.id))save();
  },{global:true});

  const onDeleted=()=>ctx.on('workspace/session-deleted',(/** @type {{sessionIds?:readonly string[]}} */ {sessionIds}={})=>{
    if(!Array.isArray(sessionIds) || !sessionIds.length)return;
    const deleted=new Set(sessionIds.filter(id=>typeof id==='string' && id));
    if(!deleted.size)return;
    let changed=false;
    for(const [id,row] of proofs) {
      if(deleted.has(row.sessionId)) {
        proofs.delete(id);
        changed=true;
      }
    }
    if(changed)save();
  },{global:true});
  if(typeof ctx.effect==='function')ctx.effect(onDeleted,'assistant-native-im: late answer session deleted');
  else onDeleted();

  ctx.on('session/event',(/** @type {any} */ session,/** @type {any} */ {type,data})=>{
    if(type==='turn/start') {
      const next={turn:data.turn};
      turns.set(session,next);
      if(typeof session.id==='string')turnsById.set(session.id,next);
      return;
    }
    const state=turns.get(session) ?? turnsById.get(session?.id);
    if(!state || data.turn!==undefined && data.turn!==state.turn)return;
    if(type==='user/message' && data.source?.kind!=='runtime-context') {
      if(state.committed || !answered(data) || data.id!==state.messageId || data.source.callId!==state.callId) state.mixed=true;
      else state.committed=true;
    }
    if((type==='tool/call' || type==='tool/ptc-dispatch-start' || type==='tool/ptc-dispatch') &&
       IM_PUBLICATION_TOOLS.has(data.name))state.mixed=true;
    if(type==='assistant/message' && state.messageId && proofs.has(state.messageId) && !state.mixed)
      state.text=data.interrupted ? '' : visibleText(data.message.content);
    if(type!=='turn/end')return;
    turns.delete(session);
    if(typeof session.id==='string')turnsById.delete(session.id);
    const proof=state.messageId && proofs.get(state.messageId);
    if(!proof || proof.sessionId!==session.id || proof.callId!==state.callId)return;
    proofs.delete(proof.messageId);
    save();
    if(state.mixed || !state.committed || !state.text?.trim() || data.reason.kind!=='completed' ||
       proof.expires<=Date.now())return;
    const {origin,sessionId}=proof;
    const record=ctx.im.sessions.get(sessionId);
    if(record?.sessionId!==sessionId || record.owner!=='assistant-native-im' || record.output!=='assistant-final' ||
       ctx.im.sources.get(origin.chat.source)?.dispatch?.output!=='assistant-final' ||
       !canNotify(sessionId,origin))return;
    const quote=ctx.im.history.get(origin.key)?.chat.key===origin.chat.key ? origin.key : undefined;
        void publish({sessionId,turn:state.turn,trigger:origin,text:state.text,quote})
      .catch(()=>ctx.logger.warn('迟到答复的终稿未确认；请在原会话核对，未自动重发。'));
  },{global:true});

  const watchTools=()=>ctx.on('tools/result',(/** @type {any} */ exec)=>{
    if(!IM_PUBLICATION_TOOLS.has(exec?.name))return;
    const session=exec?.agent?.session;
    const state=session && (turns.get(session) ?? turnsById.get(session.id));
    if(state)state.mixed=true;
  },{global:true});
  if(typeof ctx.effect==='function')ctx.effect(watchTools,'assistant-native-im: late answer publication');
  else watchTools();

  /** @param {any} agent @param {Route} route @param {()=>boolean} submit */
  return function answerLate(agent,route,submit) {
    const {sessionId,callId,origin,expires}=route;
    const session=agent.session;
    if(session?.id!==sessionId || expires<=Date.now() || !canNotify(sessionId,origin) || submitting.has(session))return false;
    const queued=()=>{
      try { return [...(agent.inbox?.nextStep ?? []),...(agent.inbox?.nextTurn ?? [])]; }
      catch { return []; }
    };
    const before=new Set(queued().map(message=>message.id));
    /** @type {Set<string>} */
    const ids=new Set();
    /** @param {any} message */
    const capture=message=>{
      if(answered(message) && message.source.callId===callId && !before.has(message.id))ids.add(message.id);
    };
    submitting.set(session,capture);
    try {
      if(!submit())return false;
    } finally { submitting.delete(session); }
    queued().forEach(capture);
    // Accepted by the host is not proof of which message it accepted.
    if(ids.size!==1)return true;
    const [messageId]=ids;
    if(proofs.has(messageId))return true;
    for(const [id,item] of proofs)if(item.expires<=Date.now() || proofs.size>=200)proofs.delete(id);
    const {chat,sender,key}=origin;
    proofs.set(messageId,{sessionId,callId,messageId,expires,origin:{
      key,chat:{key:chat.key,source:chat.source,bot:chat.bot,ref:{id:chat.ref.id,type:chat.ref.type,
        ...(chat.ref.parent ? {parent:chat.ref.parent} : {}),...(chat.ref.rootMessageId ? {rootMessageId:chat.ref.rootMessageId} : {})},
        ...(chat.parent ? {parent:chat.parent} : {}),...(chat.rootMessage ? {rootMessage:chat.rootMessage} : {})},sender:{id:sender.id}
    }});
    save();
    return true;
  };
}
