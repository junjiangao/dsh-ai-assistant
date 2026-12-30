import { existsSync,readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeJsonAtomicSync } from '@junjiangao/assistant-runtime/json-store';
import { scheduleReceipt } from '@junjiangao/assistant-runtime/schedule-source';
import { visibleText,stopNotice } from '@junjiangao/assistant-runtime/turn';
import { readSessionMetadata } from '@junjiangao/assistant-runtime/session-metadata';
import { IM_PUBLICATION_TOOLS,structuredToolResult } from '@junjiangao/assistant-runtime/tool-observation';
import { captureHome,currentDestination,notify,sameEntrance,sameHome,upgradeScheduleHome } from './origin.js';

/** @typedef {import('./origin.js').Home} Home */
/** @typedef {NonNullable<ReturnType<typeof scheduleReceipt>>} Receipt */
/** @typedef {{home:Home,originVersion?:number,targetId?:string,previousTargets?:string[],detachedIds?:string[]}} Creator */
/** @typedef {{id:string,claims:Receipt[],text?:string,reason?:string,status:'waiting'|'review'|'confirmed'}} Result */
/** @typedef {{sessionId:string,claims:Receipt[],mixed?:boolean,sent?:boolean,text?:string}} Turn */
/** @typedef {{sessionId:string,turn:number,name:string,home?:Home}} Attempt */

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
  /** @type {Map<string,Attempt>} */
  const attempts=new Map();
  /** @type {Map<string,number>} */
  const activeTurn=new Map();
  const isolated=new Set([...creators.values()].flatMap(({home,targetId,detachedIds=[]})=>
    targetId && targetId!==home.sessionId ? [targetId,...detachedIds] : detachedIds));
  // The host persists the inbox, not our terminal notification. Keep only
  // never-sent text, and mark review before invoking the receipt-aware sender.
  const resultsPath=join(dir,'schedule-results.json');
  /** @type {Map<string,Result>} */
  const results=new Map(existsSync(resultsPath) ? JSON.parse(readFileSync(resultsPath,'utf8')) : []);
  const pending=new Set();
  let closed=false,dirty=false,draining=false;
  /** @type {Map<string,string>} */
  const targetIssues=new Map();

  // 旧来源没有版本号。仅保存唯一且当前可写的转换结果，原创建会话仍用于核验历史。
  function restoreOrigins() {
    let changed=false;
    for(const owner of creators.values()) {
      if(owner.originVersion!==undefined)continue;
      try {
        const next=upgradeScheduleHome(ctx,owner.home);
        if(!next)continue;
        owner.home=next;
        owner.originVersion=2;
        changed=true;
      } catch {ctx.logger.warn('定时任务来源暂时无法核实，保留原记录。');}
    }
    if(changed)writeJsonAtomicSync(path,[...creators]);
  }

  // 检查持久化记录，不激活闲置 Agent。已归档或已删除的上下文不能无提示重建。
  async function inspectTargets() {
    const schedule=ctx.get('schedule'),store=ctx.get('sessionPersistence');
    if(!schedule?.view)return;
    for(const [key,owner] of creators) {
      if(closed)return;
      const id=owner.targetId;
      if(!id)continue;
      let issue;
      try {
        const task=await schedule.view({id:key});
        if(task.status==='active' && task.target?.kind==='session' && task.target.sessionId===id &&
            task.involvedSessionIds?.includes(owner.home.sessionId)) {
          if(ctx.get('workspaceRegistry')?.archivedSessionIds?.includes(id))issue='执行会话已归档';
          else if(store?.stat && !ctx.get('agents')?.get(id) && await store.stat(id)===undefined)
            issue='执行会话不存在';
          else if(id===owner.home.sessionId && owner.home.lane && !task.executionActive) {
            // 服务中断可能错过原生 reset。只有同一 lane 已明确换代才补做迁移。
            const sessions=ctx.get('im')?.sessions;
            const replacement=sessions?.get(owner.home.lane);
            if(replacement?.key===owner.home.lane && replacement.generation>0 &&
                replacement.sessionId!==id && !sessions.get(id) &&
                currentDestination(ctx,owner.home)?.sessionId===replacement.sessionId) {
              const moved=await migrateTarget(id,key);
              if(!moved.length)issue='执行会话已重置，迁移待核对';
            }
          }
        }
      } catch {issue='执行目标暂时无法核实';}
      if(closed || owner.targetId!==id)continue;
      if(issue) {
        targetIssues.set(key,issue);
        ctx.logger.warn('定时任务 %s：%s，请核对执行目标。',key,issue);
      } else targetIssues.delete(key);
    }
  }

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
   * @param {string} id @param {string} [only]
   * @returns {Promise<Array<{key:string,owner:Creator}>>} */
  async function migrateTarget(id,only) {
    const schedule=ctx.get('schedule');
    /** @type {Array<{key:string,owner:Creator}>} */
    const migrated=[];
    if(!schedule?.edit)return migrated;
    for(const [key,owner] of creators) {
      if(owner.targetId!==id || closed || (only && only!==key))continue;
      const task=await schedule.view({id:key});
      if(task.status!=='active' || task.executionActive || task.target?.kind!=='session' ||
        task.target.sessionId!==id || !task.involvedSessionIds?.includes(owner.home.sessionId))continue;
      const meta=await readSessionMetadata(ctx,id);
      const plan=ctx.get('im')?.sessions.get(id)?.composition;
      const cwd=meta.cwd ?? plan?.cwd,agentPreset=meta.agentPreset ?? plan?.agentPreset;
      if(!agentPreset || closed || owner.targetId!==id)continue;
      const registry=ctx.get('workspaceRegistry');
      const workspaceId=registry?.resolveBySession?.(id)?.id;
      if(!workspaceId && !cwd)continue;
      const create=workspaceId ? {workspaceId,agentPreset} : {cwd,agentPreset};
      const next=await schedule.edit({id:key,action:'update',expectedUpdatedAt:task.updatedAt ?? null,
        patch:{target:{kind:'new_once',create}}});
      if(next?.target?.kind!=='new_once' || !next.target.sessionId)continue;
      // 在原目标上已完成、尚未开始发送的回合仍须核对其原始历史回执。
      (owner.previousTargets ??= []).push(id);
      if(owner.targetId!==owner.home.sessionId) (owner.detachedIds ??= []).push(id);
      owner.targetId=next.target.sessionId;
      targetIssues.delete(key);
      isolated.add(next.target.sessionId);
      writeJsonAtomicSync(path,[...creators]);
      migrated.push({key,owner});
    }
    return migrated;
  }

  /** @param {string} id @param {number} turn @param {unknown} callId @param {unknown} name */
  function recordAttempt(id,turn,callId,name) {
    if(typeof callId!=='string' || !callId)return;
    if(typeof name==='string' && IM_PUBLICATION_TOOLS.has(name)) {
      const state=turns.get(id+':'+turn);
      if(state)state.sent=true;
      return;
    }
    if(name!=='schedule_create')return;
    const key=id+':'+callId;
    if(attempts.has(key))return;
    const home=captureHome(ctx,id,ctx.get('assistantNativeIm')?.currentTrigger(id));
    if(!home)return;
    if(attempts.size>=256) { const oldest=attempts.keys().next().value; if(oldest!==undefined) attempts.delete(oldest); }
    attempts.set(key,{sessionId:id,turn,name,home});
  }

  /** @param {string} id @param {any} task @param {Home|undefined} home */
  function registerCreated(id,task,home) {
    if(!task || typeof task!=='object' || task.status==='error' || task.error)return;
    // 失败结构（如 schedule_not_found）或只有 id 的片段不能作为成功证据；
    // 成功结构至少要有 id 和可核对的 target，其余字段由宿主 schema 保证。
    if(typeof task.id!=='string' || !task.id || creators.has(task.id))return;
    const current=captureHome(ctx,id,ctx.get('assistantNativeIm')?.currentTrigger(id));
    if(!home || !current || !sameHome(home,current))return;
    const target=task?.target;
    if(!['session','new','new_once'].includes(target?.kind) ||
      target.kind==='session' && target.sessionId!==id ||
      target.kind==='new_once' && !target.sessionId)return;
    const originVersion=ctx.get('im')?.sessions.get(id)?.meta?.scopeVersion;
    creators.set(task.id,{home,targetId:target.sessionId,originVersion});
    if(target.kind==='new_once')isolated.add(target.sessionId);
    writeJsonAtomicSync(path,[...creators]);
  }

  /** @param {string} id @param {any} message @param {Home|undefined} home */
  function created(id,message,home) {
    if(message.isError || message.content?.length!==1 || message.content[0].type!=='text')return;
    let task;
    try {task=JSON.parse(message.content[0].text);} catch{return;}
    registerCreated(id,task,home);
  }

  /** @param {string} id @param {any} result @param {Home|undefined} home */
  function createdFromResult(id,result,home) {
    if(result?.isError)return;
    const task=structuredToolResult(result);
    if(!task || task.status==='error')return;
    registerCreated(id,task,home);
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
      return row && (owner===row || sameHome(owner.home,row.home)) && (row.targetId ? row.targetId===id : ids.length===1);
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
    const review=(reason='调度记录不一致')=>{
      result.status='review';result.reason=reason;delete result.text;saveResults();
    };
    result.reason='等待调度记录';
    let home;
    for(const receipt of claims) {
      if(!receipt.messageId || !receipt.occurrences.length)return;
      for(const {scheduleId,occurrenceAt} of receipt.occurrences) {
        const owner=creators.get(scheduleId);
        if(!owner || (home && home!==owner.home && !sameHome(home,owner.home)))return;
        home=owner.home;
        const [task,history]=await Promise.all([
          schedule.view({id:scheduleId}),schedule.history({id:scheduleId,limit:100})
        ]);
        // 批量停止可以在等待宿主历史时到达。已转待核对的结果不得重新发送。
        if(closed || results.get(key)!==result || result.status!=='waiting')return;
        if(task.code==='schedule_not_found' || history.code==='schedule_not_found')
          return review('调度已移除，无法核对投递历史');
        if(!task.involvedSessionIds?.includes(home.sessionId) ||
          (owner.targetId ? task.target?.sessionId!==owner.targetId ||
            (owner.targetId!==id && !owner.previousTargets?.includes(id)) : task.target?.kind!=='new'))return review();
        const proof=history.records?.find((/** @type {any} */ row)=>row.messageId===receipt.messageId);
        if(!proof)return;
        if(proof.targetSessionId!==id || proof.scheduledAt!==occurrenceAt)return review();
      }
    }
    if(!home || closed || results.get(key)!==result)return;
    if(!currentDestination(ctx,home)){result.reason='等待原聊天绑定或授权';return;}
    if(ctx.get('assistantNativeIm')?.connectorReady?.(home.trigger)===false){
      result.reason='等待机器人上线';return;
    }
    review('发送回执待核对');
    if(await notify(ctx,home,text,key,{quoteTrigger:false})!=='confirmed') {
      ctx.logger.warn('定时任务回复未确认，请在 DSH 原会话核对；不自动重发。');
      return;
    }
    result.status='confirmed';
    delete result.reason;
    saveResults();
  }

  // 回合可能早于调度历史落盘结束。收到变更后只核对未发结果，不重新执行任务。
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
  function bound() {
    if(closed)return;
    try {restoreOrigins();} catch {ctx.logger.warn('定时任务来源转换未能保存，请核对磁盘。');}
    wake();
  }
  ctx.on('assistant-native-im/bound',bound,{global:true});
  ctx.on('schedule/changed',wake,{global:true});
  ctx.on('im/session/created',(/** @type {any} */ row)=>{
    if(!row?.meta?.preparing)bound();
  },{global:true});
  ctx.inject(['assistantNativeIm','imConnector'],(/** @type {any} */ child)=>child.effect(()=>{
    const stop=child.get('imConnector').observe(bound);
    bound();
    return stop;
  },'assistant-tasks: schedule publication readiness'));
  void (async()=>{
    await ctx.get('loader')?.await?.();
    if(closed)return;
    bound();
    const check=inspectTargets();
    pending.add(check);
    try {await check;} finally {pending.delete(check);}
  })().catch(()=>ctx.logger.warn('调度投递启动检查失败。'));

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
  // 强制归档和永久删除并行通知各提供方。任务由 DSH 移除，这里只终止
  // 对应执行会话的未发通知，保留来源、隔离标记和已提交的发送回执。
  ctx.on('workspace/session-stop',(/** @type {{sessionIds:readonly string[]}} */ {sessionIds})=>{
    if(closed)return;
    const stopped=new Set(sessionIds);
    for(const [key,state] of turns) if(stopped.has(state.sessionId))turns.delete(key);
    for(const key of targetIssues.keys()) {
      const target=creators.get(key)?.targetId;
      if(target && stopped.has(target))targetIssues.delete(key);
    }
    let changed=false;
    for(const result of results.values()) {
      if(result.status!=='waiting' || !stopped.has(result.id))continue;
      result.status='review';
      result.reason='执行会话已停止，未发送';
      delete result.text;
      changed=true;
    }
    if(changed)saveResults();
  },{global:true});
  ctx.effect(()=>ctx.on('workspace/session-deleted',(/** @type {{sessionIds?:readonly string[]}} */ {sessionIds}={})=>{
    if(closed || !Array.isArray(sessionIds) || !sessionIds.length)return;
    const deleted=new Set(sessionIds.filter(id=>typeof id==='string' && id));
    if(!deleted.size)return;
    for(const id of deleted)isolated.delete(id);
    for(const [key,state] of turns) if(deleted.has(state.sessionId))turns.delete(key);
    let creatorsChanged=false;
    for(const [key,owner] of [...creators]) {
      const targetDeleted=Boolean(owner.targetId && deleted.has(owner.targetId));
      const homeDeleted=deleted.has(owner.home.sessionId);
      if(targetDeleted || (!owner.targetId && homeDeleted)) {
        creators.delete(key);
        targetIssues.delete(key);
        creatorsChanged=true;
        continue;
      }
      if(owner.previousTargets?.some(id=>deleted.has(id))) {
        const kept=owner.previousTargets.filter(id=>!deleted.has(id));
        if(kept.length)owner.previousTargets=kept;
        else delete owner.previousTargets;
        creatorsChanged=true;
      }
      if(owner.detachedIds?.some(id=>deleted.has(id))) {
        const kept=owner.detachedIds.filter(id=>!deleted.has(id));
        if(kept.length)owner.detachedIds=kept;
        else delete owner.detachedIds;
        creatorsChanged=true;
      }
    }
    if(creatorsChanged) {
      try {writeJsonAtomicSync(path,[...creators]);}
      catch {ctx.logger.warn('定时任务来源清理未能落盘，请核对磁盘。');}
    }
    let resultsChanged=false;
    for(const [key,row] of [...results]) {
      if(deleted.has(row.id)) {
        results.delete(key);
        resultsChanged=true;
      }
    }
    if(resultsChanged) {
      try {saveResults();}
      catch {ctx.logger.warn('定时任务结果清理未能落盘，请核对磁盘。');}
    }
  },{global:true}),'assistant-tasks: schedule session deleted');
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
    if(closed)return;
    const id=session.id;
    if(type==='tool/ptc-dispatch-start' || type==='tool/ptc-dispatch') {
      const turn=data?.turn ?? activeTurn.get(id);
      if(turn===undefined)return;
      if(type==='tool/ptc-dispatch-start')recordAttempt(id,turn,data.subCallId,data.name);
      else if(IM_PUBLICATION_TOOLS.has(data.name)) {
        const state=turns.get(id+':'+turn);
        if(state)state.sent=true;
      }
      return;
    }
    if(data?.turn===undefined)return;
    const key=id+':'+data.turn;
    if(type==='turn/start') {
      activeTurn.set(id,data.turn);
      turns.set(key,{sessionId:id,claims:[]});
    }
    const state=turns.get(key);
    if(!state)return;
    if(type==='tool/call')recordAttempt(id,data.turn,data.callId,data.name);
    if(type==='tool/result') {
      const callId=data.message?.source?.callId;
      const attempt=typeof callId==='string' ? attempts.get(id+':'+callId) : undefined;
      if(attempt?.name==='schedule_create' && attempt.turn===data.turn)created(id,data.message,attempt.home);
    }
    if(type==='assistant/message')state.text=data.interrupted ? '' : visibleText(data.message.content);
    if(type==='turn/end') {
      turns.delete(key);
      if(activeTurn.get(id)===data.turn)activeTurn.delete(id);
      for(const [attemptKey,attempt] of attempts)
        if(attempt.sessionId===id && attempt.turn===data.turn)attempts.delete(attemptKey);
      if(!state.claims.length)return;
      try {finish(id,state,data.reason?.kind);}
      catch {ctx.logger.warn('定时结果未能记账，请核对原会话。');}
    }
  },{global:true});

  const watchToolResults=()=>ctx.on('tools/result',(/** @type {any} */ exec,/** @type {any} */ result)=>{
    if(closed)return;
    const id=exec?.agent?.session?.id;
    if(typeof id!=='string' || !id)return;
    if(IM_PUBLICATION_TOOLS.has(exec.name)) {
      const turn=activeTurn.get(id);
      const state=turn===undefined ? undefined : turns.get(id+':'+turn);
      if(state)state.sent=true;
      return;
    }
    if(exec.name!=='schedule_create')return;
    let attempt=attempts.get(id+':'+exec.callId);
    if(!attempt) {
      // 嵌套调用缺少尝试事件时无法证明调用发生在本回合的认领期间，保留待核对。
      if(exec.parent) return;
      const turn=activeTurn.get(id);
      if(turn!==undefined) {
        recordAttempt(id,turn,exec.callId,exec.name);
        attempt=attempts.get(id+':'+exec.callId);
      }
    }
    if(!attempt || attempt.name!=='schedule_create' || !turns.get(id+':'+attempt.turn))return;
    createdFromResult(id,result,attempt.home);
  },{global:true});
  if(typeof ctx.effect==='function')ctx.effect(watchToolResults,'assistant-tasks: schedule tools/result');
  else watchToolResults();

  return {
    hasSession:(/** @type {string} */ id)=>isolated.has(id),
    /** @param {Home|undefined} home */
    reviewIssues(home) {
      const issues=new Map();
      if(!home)return issues;
      for(const [key,issue] of targetIssues) {
        const owner=creators.get(key);
        if(owner && (sameHome(owner.home,home) || sameEntrance(owner.home,home)))issues.set(key,issue);
      }
      for(const row of results.values()) if(row.status!=='confirmed') {
        for(const key of row.claims.flatMap(r=>r.scheduleIds)) {
          const owner=creators.get(key);
          if(owner && (sameHome(owner.home,home) || sameEntrance(owner.home,home)) && !issues.has(key))
            issues.set(key,row.reason ?? (row.status==='waiting' ? '等待投递' : '调度或发送记录待核对'));
        }
      }
      return issues;
    },
    /** @param {Home|undefined} home */
    reviewCount(home) {
      return this.reviewIssues(home).size;
    },
    async stop(){closed=true;turns.clear();await Promise.allSettled([...pending]);}
  };
}
