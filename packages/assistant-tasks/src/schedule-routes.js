import { existsSync,readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeJsonAtomicSync } from '@junjiangao/assistant-runtime/json-store';
import { scheduleReceipt } from '@junjiangao/assistant-runtime/schedule-source';
import { visibleText,stopNotice } from '@junjiangao/assistant-runtime/turn';
import { readSessionMetadata } from '@junjiangao/assistant-runtime/session-metadata';
import { captureHome,currentDestination,notify,sameEntrance,sameHome } from './origin.js';

/** @typedef {import('./origin.js').Home} Home */
/** @typedef {NonNullable<ReturnType<typeof scheduleReceipt>>} Receipt */
/** @typedef {{home:Home,targetId?:string,detachedIds?:string[]}} Creator */
/** @typedef {{id:string,claims:Receipt[],text?:string,status:'waiting'|'review'|'confirmed'}} Result */
/** @typedef {{claims:Receipt[],mixed?:boolean,sent?:boolean,text?:string,create:Set<string>}} Turn */

/**
 * DSH creates, schedules and delivers into the inbox. Record the creator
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
  // The host persists the inbox, not our terminal notification. Keep only
  // never-sent text, and mark review before invoking the receipt-aware sender.
  const resultsPath=join(dir,'schedule-results.json');
  /** @type {Map<string,Result>} */
  const results=new Map(existsSync(resultsPath) ? JSON.parse(readFileSync(resultsPath,'utf8')) : []);
  const pending=new Set();
  let closed=false,dirty=false,draining=false;
  function saveResults() {
    while(results.size>200) {
      const rows=[...results];
      const oldest=rows.find(([,row])=>row.status==='confirmed') ?? rows.find(([,row])=>row.status==='review') ?? rows[0];
      if(oldest[1].status==='waiting')ctx.logger.warn('未发定时结果超出保留上限，请核对原会话。');
      results.delete(oldest[0]);
    }
    writeJsonAtomicSync(resultsPath,[...results]);
  }

  /** Move active session targets off a session DSH is about to archive or
   * replace, keeping the creator's home trigger (chat, sender, topic) intact.
   * @param {string} id
   * @returns {Promise<Array<{key:string,owner:Creator}>>} */
  async function migrateTarget(id) {
    const schedule=ctx.get('schedule');
    /** @type {Array<{key:string,owner:Creator}>} */
    const migrated=[];
    if(!schedule?.edit)return migrated;
    for(const [key,owner] of creators) {
      if(owner.targetId!==id || closed || !currentDestination(ctx,owner.home))continue;
      const task=await schedule.view({id:key});
      if(task.status!=='active' || task.executionActive || task.target?.kind!=='session' ||
        task.target.sessionId!==id || !task.involvedSessionIds?.includes(owner.home.sessionId))continue;
      const meta=await readSessionMetadata(ctx,id);
      const plan=ctx.get('im')?.sessions.get(id)?.composition;
      const cwd=meta.cwd ?? plan?.cwd,agentPreset=meta.agentPreset ?? plan?.agentPreset;
      if(!cwd || !agentPreset || closed || !currentDestination(ctx,owner.home))continue;
      const registry=ctx.get('workspaceRegistry');
      let workspaceId=registry?.list?.()?.find((/** @type {any} */ ws)=>
        Array.isArray(ws?.sessionIds) && ws.sessionIds.some((/** @type {any} */ sid)=>String(sid)===id))?.id;
      if(!workspaceId && typeof registry?.findByMainDirectory==='function') {
        const matches=await registry.findByMainDirectory(cwd);
        if(matches?.length===1 && typeof matches[0]?.id==='string')workspaceId=matches[0].id;
      }
      const create=workspaceId ? {workspaceId,agentPreset} : {cwd,agentPreset};
      const next=await schedule.edit({id:key,action:'update',expectedUpdatedAt:task.updatedAt ?? null,
        patch:{target:{kind:'new_once',create}}});
      if(next?.target?.kind!=='new_once' || !next.target.sessionId)continue;
      if(owner.targetId!==owner.home.sessionId) (owner.detachedIds ??= []).push(id);
      owner.targetId=next.target.sessionId;
      isolated.add(next.target.sessionId);
      writeJsonAtomicSync(path,[...creators]);
      migrated.push({key,owner});
    }
    return migrated;
  }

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
  function finish(id,state,reason) {
    const text=reason==='completed' ? state.text : stopNotice(reason);
    if(!text?.trim() || !state.claims.length || state.sent)return;
    const claims=state.claims;
    const ids=claims.flatMap(r=>r.scheduleIds);
    const owner=ids.map(key=>creators.get(key)).find(Boolean);
    if(!owner)return;
    const key='assistant:schedule:'+id+':'+claims.map(r=>r.messageId).join(':');
    if(results.has(key))return;
    const proven=!state.mixed && claims.every(r=>r.messageId && r.occurrences.length) && ids.every(key=>{
      const row=creators.get(key);
      return row && sameHome(owner.home,row.home) && (row.targetId ? row.targetId===id : ids.length===1);
    });
    results.set(key,proven ? {id,claims,text,status:'waiting'} : {id,claims,status:'review'});
    saveResults();
    if(proven)wake();
  }

  /** @param {string} key @param {Result} result */
  async function confirm(key,result) {
    const {claims,id,text}=result;
    const schedule=ctx.get('schedule');
    if(!schedule || !text)return;
    const review=()=>{result.status='review';delete result.text;saveResults();};
    let home;
    for(const receipt of claims) {
      if(!receipt.messageId || !receipt.occurrences.length)return;
      for(const {scheduleId,occurrenceAt} of receipt.occurrences) {
        const owner=creators.get(scheduleId);
        if(!owner || (home && !sameHome(home,owner.home)))return;
        home=owner.home;
        const [task,history]=await Promise.all([
          schedule.view({id:scheduleId}),schedule.history({id:scheduleId,limit:100})
        ]);
        if(!task.involvedSessionIds?.includes(home.sessionId) ||
          (owner.targetId ? owner.targetId!==id || task.target?.sessionId!==id : task.target?.kind!=='new'))return review();
        const proof=history.records?.find((/** @type {any} */ row)=>row.messageId===receipt.messageId);
        if(!proof)return;
        if(proof.targetSessionId!==id || proof.scheduledAt!==occurrenceAt)return review();
      }
    }
    if(!home || closed || results.get(key)!==result || !currentDestination(ctx,home) ||
      ctx.get('assistantNativeIm')?.connectorReady?.(home.trigger)===false)return;
    review();
    if(await notify(ctx,home,text,key,{quoteTrigger:false})!=='confirmed') {
      ctx.logger.warn('定时任务回复未确认，请在 DSH 原会话核对；不自动重发。');
      return;
    }
    result.status='confirmed';
    saveResults();
  }

  // rc.1 ScheduleRuntime.send calls followup before it flushes or writes
  // history. A fast turn can finish first. Recheck on a real host change,
  // never by rerunning the work or by inferring a route from a chat default.
  function wake() {
    if(closed)return;
    dirty=true;
    if(draining)return;
    draining=true;
    const work=(async()=>{
      while(dirty && !closed) {
        dirty=false;
        for (const [key,result] of results) if (result.status==='waiting' && !closed) {
          try {await confirm(key,result);}
          catch {ctx.logger.warn('定时结果留在 DSH 原会话，请核对投递记录。');}
        }
      }
    })().finally(()=>{draining=false;pending.delete(work);if(dirty && !closed)wake();});
    pending.add(work);
  }
  ctx.on('schedule/changed',wake,{global:true});
  ctx.on('im/session/created',wake,{global:true});
  ctx.inject(['assistantNativeIm','imConnector'],(/** @type {any} */ child)=>child.effect(()=>{
    const stop=child.get('imConnector').observe(wake);
    wake();
    return stop;
  },'assistant-tasks: schedule publication readiness'));
  void (async()=>{await ctx.get('loader')?.await?.();wake();})().catch(()=>ctx.logger.warn('调度投递启动检查失败。'));

  // Normal archive asks the activity waterfall before DSH refuses live
  // schedule targets. Explicit stopActivity skips this event and remains a stop.
  /** @param {string} id */
  async function moveBeforeArchive(id) {
    for(const {key,owner} of await migrateTarget(id)) {
      if(!closed && await notify(ctx,owner.home,'归档前已将定时任务 '+key+' 转到独立调度会话，仍通知本聊天。',
        'assistant:schedule:archive:'+key+':'+id,{quoteTrigger:false})!=='confirmed')ctx.logger.warn('调度迁移通知未确认。');
    }
  }
  ctx.on('workspace/session-activity',async (/** @type {any} */ {sessionId},/** @type {()=>Promise<any>} */ next)=>{
    const work=moveBeforeArchive(sessionId);
    pending.add(work);
    try {await work;} catch {ctx.logger.warn('定时任务未确认迁移，请核对 DSH 归档状态。');}
    finally {pending.delete(work);}
    return next();
  },{global:true,prepend:true});
  // DSH replaces a hosted session generation on reset. Its old session ID can
  // no longer run reminders, so move session targets before resuming delivery.
  ctx.on('im/session/reset',(/** @type {any} */ record)=>{
    const id=record?.sessionId;
    if(typeof id!=='string' || closed)return;
    const work=migrateTarget(id).then(()=>wake(),()=>ctx.logger.warn('定时任务未确认迁移，请核对 DSH 会话重置状态。'));
    pending.add(work);
    void work.finally(()=>pending.delete(work));
  },{global:true});
  ctx.inject(['systemPrompt'],(/** @type {any} */ child)=>child.effect(()=>child.get('systemPrompt').section({
    name:'assistant-schedule-targets',order:200,interpolate:false,
    text:(/** @type {any} */ {session})=>ctx.get('assistantNativeIm')?.currentTrigger(session?.id)
      ? '在 IM 创建独立提醒时优先选 new_once；每次都需要全新上下文时选 new。调度结果由原入口核对后发送，不要重复通知。' : ''
  }),'assistant-tasks: IM schedule targets'));

  // The new/new_once host session has its own memory scope, but should
  // retain the creator's selected role and Web project, not a global default.
  /** @param {any} session @param {Receipt} receipt */
  function recordRole(session,receipt) {
    const {id,header}=session;
    if(!header?.cwd || !isolated.has(id))return;
    const owner=creators.get(receipt.scheduleIds[0]);
    if(!owner || !receipt.scheduleIds.every(key=>{
      const row=creators.get(key);
      return row && sameHome(owner.home,row.home) && (row.targetId ? row.targetId===id : receipt.scheduleIds.length===1);
    }))return;
    const destination=currentDestination(ctx,owner.home);
    const spaces=ctx.get('assistantRoles')?.workspaces;
    const selected=destination && spaces?.get(destination.sessionId);
    if(!selected?.roleId || selected.cwd!==header.cwd || spaces.get(id))return;
    const work=spaces.record(id,{id:selected.roleId,persona:selected.persona},header.cwd,{preset:header.agentPreset})
      .catch(()=>ctx.logger.warn('定时任务角色快照未能保存。'));
    pending.add(work);
    void work.finally(()=>pending.delete(work));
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
      if(!state.mixed && state.claims.length===1)recordRole(agent.session,receipt);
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
      try {finish(id,state,data.reason?.kind);}
      catch {ctx.logger.warn('定时结果未能记账，请核对原会话。');}
    }
  },{global:true});

  return {
    hasSession:(/** @type {string} */ id)=>isolated.has(id),
    /** @param {Home|undefined} home */
    reviewCount(home) {
      if(!home)return 0;
      const ids=new Set();
      for(const row of results.values()) if(row.status!=='confirmed') {
        for(const key of row.claims.flatMap(r=>r.scheduleIds)) {
          const owner=creators.get(key);
          if(owner && (sameHome(owner.home,home) || sameEntrance(owner.home,home)))ids.add(key);
        }
      }
      return ids.size;
    },
    async stop(){closed=true;turns.clear();await Promise.allSettled([...pending]);}
  };
}
