import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { OWNER } from './routing.js';

/** @param {any} value */
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** No import by key, no private storage or legacy fallback on stock hosts.
 * @param {any} ctx */
export function adoptionAvailable(ctx) {
  return typeof ctx.im.sessions.adoptRoot==='function' && typeof ctx.im.sessions.wasAdopted==='function' &&
    ctx.get('assistantNativeIm')?.adoptionGuard?.()===true &&
    typeof ctx.get('assistantRoles')?.workspaces?.markImRoot==='function' &&
    typeof ctx.get('assistantTasks')?.hasUnsettledParent==='function' &&
    typeof ctx.get('sessionController')?.projections==='function' &&
    typeof ctx.get('sessionProjections')?.getProjections==='function' &&
    typeof ctx.get('sandboxPolicy')?.resolve==='function' &&
    Array.isArray(ctx.get('workspaceRegistry')?.archivedSessionIds);
}

/** @param {any} ctx @param {string} id */
function settled(ctx,id) {
  const tasks=ctx.get('assistantTasks');
  if (!tasks || tasks.findChild(id) || tasks.isScheduleSession(id) || tasks.hasUnsettledParent(id)) return false;
  if (ctx.get('jobs')?.list(id).some((/** @type {any} */ job)=>['running','stopping'].includes(job.status))) return false;
  return !ctx.get('workspaceRegistry').archivedSessionIds.includes(id) &&
    !ctx.get('assistantNativeIm').adoptionBusy(id);
}

/** @param {any} ctx @param {any} message @param {any} row */
export function adoptionChoice(ctx,message,row) {
  const native=ctx.get('assistantNativeIm');
  if (native.adoptionLane(message)!==row || !native.connectorReady(message) || !settled(ctx,row.sessionId)) return;
  const {meta}=row;
  const id=digest([row.key,row.sessionId,row.generation,meta.scopeKey,meta.focus,meta.sourcePolicy,row.composition]);
  const direct = meta.chatType === 'direct' || (meta.chatType === 'thread' &&
    (message.chat.ref.parent?.type === 'direct' || ctx.im.chat?.(message.chat.parent)?.ref?.type === 'direct'));
  return {id,sender:meta.senderId,role:meta.roleId,previous:row.sessionId,group:!direct};
}

/** A Web root keeps its existing DSH permission and history. Do not grant any
 * additional access, silently inherit Full access or change the root's preset.
 * @param {any} values @param {any} previous */
function compatible(values,previous) {
  return values?.agentPreset===previous.composition.agentPreset && values.agentPresetSelectable===false &&
    values.inbox?.['next-turn']?.length===0 && values.inbox?.['next-step']?.length===0 &&
    ['read-only','workspace-write'].includes(values.permissions?.currentValue);
}

/** @param {any} ctx @param {{row:any,message:any,choice:any}} lane @param {string} target */
export async function adoptRoot(ctx,lane,target) {
  const {row:previous,message,choice}=lane;
  const sessions=ctx.im.sessions;
  const roles=ctx.get('assistantRoles');
  const {cwd,agentPreset}=previous.composition;
  const id=previous.meta.roleId;
  const role=roles.routing.roles.get(id);
  const current=()=>{
    if (!adoptionAvailable(ctx) || sessions.get(target) || sessions.wasAdopted(target) || !settled(ctx,target) ||
        adoptionChoice(ctx,message,previous)?.id!==choice.id || roles.routing.roles.get(id)!==role) return false;
    const prior=roles.workspaces.get(target);
    return !!role && previous.meta.persona===role.persona && (prior ? prior.roleId===id && prior.cwd===cwd &&
      prior.persona===role.persona && (!prior.preset || prior.preset===agentPreset) : id==='default');
  };
  if (!current()) return false;
  const controller=ctx.get('sessionController');
  const baseline=await controller.projections({sessionId:target},AbortSignal.timeout(8000));
  if (baseline?.kind!=='sequenced' || 'error' in baseline || !Number.isSafeInteger(baseline.asOfSeq) ||
      !compatible(baseline.values,previous) || !current()) return false;
  const key=OWNER+':adopt:'+digest([previous.meta.scopeKey,target]);
  let isolated=false;
  try {
    const record=await sessions.adoptRoot({
      previous,key,sessionId:target,meta:{...previous.meta,focus:previous.meta.focus+1,selectedAt:Date.now()},
      /** Called synchronously inside the host's write queue with the live root idle.
       * @param {any} agent */
      authorize(agent) {
        if (agent.session.id!==target || agent.session.header.cwd!==cwd || !current()) return false;
        const live=ctx.get('sessionProjections').getProjections(agent.session);
        if (!live || 'error' in live || live.asOfSeq!==baseline.asOfSeq || !compatible(live.values,previous)) return false;
        const policy=ctx.get('sandboxPolicy');
        const resolved=policy.resolve({session:agent.session});
        if (!['read-only','workspace-write'].includes(resolved.mode) || resolved.workspaceRoot!==cwd ||
            !isDeepStrictEqual(resolved.additionalWritableRoots,policy.additionalWritableRoots)) return false;
        roles.workspaces.markImRoot(target,role,cwd,agentPreset);
        isolated=true;
        return true;
      }
    });
    const saved=sessions.get(target);
    if (isolated && saved?.sessionId===target && saved.key===key && saved.adoptedRoot?.id===target &&
        record.sessionId===target && sessions.of(target)===saved &&
        ctx.get('assistantNativeIm').adoptionLane(message)===saved) return true;
  } catch {
    // An error after authorize() cannot establish whether the host committed.
  }
  return isolated ? 'uncertain' : false;
}
