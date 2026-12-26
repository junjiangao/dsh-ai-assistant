import { join } from 'node:path';
import { readJsonIfExists, writeJsonAtomicSync } from '@junjiangao/assistant-runtime/state-files';
import { OWNER } from './routing.js';

/** @typedef {{key:string,scope:string,id:string,revision:number}} Origin */

/** DSH's goal driver and goal journal stay authoritative. Persist only a
 * authorized IM command's origin for the exact active goal revision. Web
 * mutations, stale revisions and uncommitted inbox claims cannot create it.
 * @param {any} ctx @param {(id:string)=>any} commandTrigger
 * @param {(id:string,trigger:any)=>boolean} canNotify */
export function installGoalOrigin(ctx,commandTrigger,canNotify) {
  const home=ctx.assistantStartup?.config?.dshHome;
  const file=typeof home==='string' ? join(home,'run','native-im-goal-origins.json') : undefined;
  /** @type {Map<string,Origin>} */ const origins=new Map();
  try {
    const loaded=file ? readJsonIfExists(file) : [];
    if(Array.isArray(loaded)) {
      for(const [id,row] of loaded.slice(-200)) {
        if(typeof id==='string' && typeof row?.key==='string' && typeof row.scope==='string' &&
          typeof row.id==='string' && Number.isSafeInteger(row.revision)) origins.set(id,row);
      }
    }
  } catch { ctx.logger.warn('无法读取 IM 目标来源；不会推断历史通知位置。'); }
  function save() {
    if(!file) return;
    try { writeJsonAtomicSync(file,[...origins].slice(-200)); }
    catch { ctx.logger.warn('无法落盘 IM 目标来源；此来源不能跨重启认领。'); }
  }
  ctx.on('goal/changed',(/** @type {any} */ {agent,change})=>{
    const sessionId=agent.session.id;
    const record=ctx.im.sessions.get(sessionId);
    if(record?.owner!==OWNER) return;
    const previously=origins.delete(sessionId);
    const trigger=commandTrigger(sessionId);
    if(trigger?.command?.name==='goal' && trigger.sender.self===false && canNotify(sessionId,trigger) &&
      typeof record.meta?.scopeKey==='string' && ['create','edit','resume'].includes(change.operation) &&
      change.goal?.activation==='armed' && change.goal.phase==='active' &&
      typeof change.ref?.id==='string' && Number.isSafeInteger(change.ref.revision)) {
      origins.set(sessionId,{key:trigger.key,scope:record.meta.scopeKey,id:change.ref.id,revision:change.ref.revision});
      if(origins.size>200) {
        const first=origins.keys().next().value;
        if(first) origins.delete(first);
      }
      save();
    } else if(previously) save();
  },{global:true});
  const onDeleted=()=>ctx.on('workspace/session-deleted',(/** @type {{sessionIds?:readonly string[]}} */ {sessionIds}={})=>{
    if(!Array.isArray(sessionIds) || !sessionIds.length) return;
    let changed=false;
    for(const id of sessionIds) {
      if(typeof id==='string' && origins.delete(id)) changed=true;
    }
    if(changed) save();
  },{global:true});
  if(typeof ctx.effect==='function') ctx.effect(onDeleted,'assistant-native-im: goal origin session deleted');
  else onDeleted();

  /** @param {any} agent @param {any} source */
  return function find(agent,source) {
    if(source?.kind!=='goal' || source.principal!=null || !Number.isSafeInteger(source.round) || source.round<1) return;
    const sessionId=agent.session.id;
    const row=origins.get(sessionId);
    if(!row || source.goalId!==row.id || source.revision!==row.revision) return;
    const record=ctx.im.sessions.get(sessionId);
    if(record?.owner!==OWNER || record.sessionId!==sessionId || record.meta?.scopeKey!==row.scope) return;
    const goal=(agent.ctx?.get?.('goals') ?? ctx.get?.('goals'))?.get(agent);
    if(goal?.id!==row.id || goal.revision!==row.revision || goal.activation!=='armed' || goal.phase!=='active' ||
      source.round!==goal.roundsStarted+1) return;
    const trigger=ctx.im.history.get(row.key);
    if(trigger?.via==='platform' && trigger.sender.self===false && trigger.command?.name==='goal' &&
      canNotify(sessionId,trigger)) return trigger;
  };
}
