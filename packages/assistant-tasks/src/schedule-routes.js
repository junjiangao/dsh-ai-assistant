import { existsSync,readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeJsonAtomicSync } from '@junjiangao/assistant-runtime/json-store';
import { scheduleReceipt } from '@junjiangao/assistant-runtime/schedule-source';
import { visibleText,stopNotice } from '@junjiangao/assistant-runtime/turn';
import { captureHome,notify,sameHome } from './origin.js';

/** @typedef {import('./origin.js').Home} Home */
/** @typedef {NonNullable<ReturnType<typeof scheduleReceipt>>} Receipt */
/** @typedef {{home:Home,targetId?:string,detachedIds?:string[]}} Creator */
/** @typedef {{claims:Receipt[],mixed?:boolean,sent?:boolean,text?:string,create:Set<string>}} Turn */

/**
 * DSH creates, schedules and delivers into the inbox. Remember only the creator
 * of a successful IM schedule_create. A later Web edit or an involved session
 * alone is not authority to publish into that chat.
 * @param {any} ctx @param {string} dir
 */
export function installScheduleNotifications(ctx,dir) {
  const path=join(dir,'schedule-origins.json');
  /** @type {Map<string,Creator>} */
  const creators=new Map(existsSync(path) ? JSON.parse(readFileSync(path,'utf8')) : []);
  /** @type {Map<string,Turn>} */
  const turns=new Map();
  const isolated=new Set([...creators.values()].flatMap(({home,targetId,detachedIds=[]})=>
    targetId && targetId!==home.sessionId ? [targetId,...detachedIds] : detachedIds));
  const pending=new Set();
  let closed=false;

  /** @param {string} id @param {any} message */
  function created(id,message) {
    if(message.isError || message.content?.length!==1 || message.content[0].type!=='text')return;
    const home=captureHome(ctx,id,ctx.get('assistantNativeIm')?.currentTrigger(id));
    if(!home)return;
    let task;
    try {task=JSON.parse(message.content[0].text);} catch{return;}
    const target=task?.target;
    if(typeof task?.id!=='string' || !task.id || creators.has(task.id) ||
      !['session','new','new_once'].includes(target?.kind) ||
      target.kind==='session' && target.sessionId!==id ||
      target.kind==='new_once' && !target.sessionId)return;
    creators.set(task.id,{home,targetId:target.sessionId});
    if(target.kind==='new_once')isolated.add(target.sessionId);
    writeJsonAtomicSync(path,[...creators]);
  }

  /** @param {string} id @param {Turn} state @param {string} reason */
  async function finish(id,state,reason) {
    const text=reason==='completed' ? state.text : stopNotice(reason);
    if(!text?.trim() || !state.claims.length || state.mixed || state.sent)return;
    const schedule=ctx.get('schedule');
    let home;
    for(const receipt of state.claims) {
      if(!receipt.messageId || !receipt.occurrences.length)return;
      for(const {scheduleId,occurrenceAt} of receipt.occurrences) {
        const owner=creators.get(scheduleId);
        if(!owner || (home && !sameHome(home,owner.home)))return;
        home=owner.home;
        const [task,history]=await Promise.all([
          schedule.view({id:scheduleId}),schedule.history({id:scheduleId,limit:100})
        ]);
        // new_once becomes session after its first successful inbox delivery.
        if(!task.involvedSessionIds?.includes(home.sessionId) ||
          (owner.targetId ? owner.targetId!==id || task.target?.sessionId!==id : task.target?.kind!=='new') ||
          !history.records?.some((/** @type {any} */ row)=>row.messageId===receipt.messageId &&
            row.targetSessionId===id && row.scheduledAt===occurrenceAt))return;
      }
    }
    if(!home || closed)return;
    const operationId='assistant:schedule:'+id+':'+state.claims.map(r=>r.messageId).join(':');
    if(await notify(ctx,home,text,operationId)!=='confirmed')
      ctx.logger.warn('定时任务回复未确认，请在 DSH 原会话核对；不自动重发。');
  }

  ctx.on('agent/inbox/claimed',(/** @type {any} */ {agent,turn,message})=>{
    const id=agent.session.id,state=turns.get(id+':'+turn);
    if(!state)return;
    const receipt=scheduleReceipt(message);
    if(receipt) {
      state.claims.push(receipt);
      // DSH allocates a fresh session for each 'new' occurrence, so no id
      // was available when the schedule was created. Preserve its scope for
      // later Web continuations, even after restarting the host.
      if(!isolated.has(id) && !ctx.get('im')?.sessions.get(id)) {
        const owner=receipt.scheduleIds.map(taskId=>creators.get(taskId)).find(row=>row && row.home.sessionId!==id);
        if(owner) {
          isolated.add(id);
          (owner.detachedIds ??= []).push(id);
          writeJsonAtomicSync(path,[...creators]);
        }
      }
    } else if(message.source?.kind!=='schedule')state.mixed=true;
  },{global:true});

  ctx.on('session/event',(/** @type {any} */ session,/** @type {any} */ {type,data})=>{
    if(closed || data?.turn===undefined)return;
    const id=session.id,key=id+':'+data.turn;
    if(type==='turn/start')turns.set(key,{claims:[],create:new Set()});
    const state=turns.get(key);
    if(!state)return;
    if(type==='tool/call') {
      if(data.name==='schedule_create')state.create.add(data.callId);
      if(['im_send','im_reply','im_send_file'].includes(data.name))state.sent=true;
    }
    if(type==='tool/result' && state.create.delete(data.message?.source?.callId))created(id,data.message);
    if(type==='assistant/message')state.text=data.interrupted ? '' : visibleText(data.message.content);
    if(type==='turn/end') {
      turns.delete(key);
      if(!state.claims.length)return;
      const sending=finish(id,state,data.reason?.kind).catch(()=>ctx.logger.warn('定时结果留在 DSH 原会话，请核对投递记录。'));
      pending.add(sending);
      void sending.finally(()=>pending.delete(sending));
    }
  },{global:true});

  return {
    hasSession:(/** @type {string} */ id)=>isolated.has(id),
    async stop(){closed=true;turns.clear();await Promise.allSettled([...pending]);}
  };
}
