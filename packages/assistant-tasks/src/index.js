import { AsyncLocalStorage } from 'node:async_hooks';
import { join } from 'node:path';
import { taskOutcome } from './outcomes.js';
import { createTasks } from './tasks.js';
import { installScheduleNotifications } from './schedule-routes.js';
import { registerTaskTools } from './tools.js';
import { createTaskCommand } from './commands.js';
import { allowed,captureHome } from './origin.js';

export const name='assistant-tasks';
export const inject=['assistantRuntime','assistantRoles','sessionController'];

/** @param {any} ctx */
export function apply(ctx) {
  const runtime=ctx.get('assistantRuntime');
  if(runtime.mode!=='daemon')return;
  const roles=ctx.get('assistantRoles'),dir=join(runtime.dshHome,'assistant');
  /** @param {string} id */
  function webParent(id) {
    const snapshot=roles.workspaces.get(id);
    const sessions=ctx.get('im')?.sessions;
    return !!snapshot && !snapshot.imRoot && !id.startsWith('im-') && !sessions?.of(id) && !sessions?.wasAdopted?.(id);
  }
  const tasks=createTasks({
    ctx,dir,logger:ctx.logger,timeoutMs:()=>roles.settings.read().taskTimeoutMs,
    authorized:task=>roles.routing.enabled && (task.home
      ? task.parentId===task.home.sessionId && allowed(ctx,task.home)
      : webParent(task.parentId)),
    prepareWorkspace:(role,id)=>roles.workspaces.prepare(role,ctx.get('im')?.sessions.get(id)?.composition.cwd ??
      roles.workspaces.get(id)?.cwd ?? join(runtime.dshHome,'workspace'))
  });
  const schedules=installScheduleNotifications(ctx,dir);
  ctx.provide('assistantTasks',{...tasks,
    isScheduleSession:schedules.hasSession,
    recentRuns:()=>tasks.recent().map(task=>({id:task.id,role:task.role.id,cwd:task.role.cwd,route:task.home ? 'DSH IM' : 'DSH Web',
      state:task.state,delivery:task.delivery,dependsOn:task.dependsOn,stopReason:task.stopReason,
      outcome:taskOutcome(task,tasks.activeJobCount(task))}))
  });

  // Host recovery and enabled connectors are independent. A persisted queued
  // task or an unsent notification must not wait for the next unrelated user task.
  ctx.inject(['assistantNativeIm','imConnector'],(/** @type {any} */ child)=>{
    child.effect(()=>{
      const stop=child.get('imConnector').observe(tasks.wake);
      tasks.wake();
      return stop;
    },'assistant-tasks: resume available connectors');
    child.on('im/session/created',tasks.wake,{global:true});
  });
  ctx.effect(()=>roles.settings.onRolesChanged(tasks.wake),'assistant-tasks: resume available roles');

  // im-session-commands retains exclusive command admission, replay and reply.
  // Propagate just its actual waterfall input to commands.execute; there is
  // deliberately no lookup by "most recent sender" when the command ran in Web.
  const commandInput=new AsyncLocalStorage();
  ctx.inject(['im','assistantNativeIm'],(/** @type {any} */ child)=>{
    child.on('im/message',(/** @type {any} */ {message},/** @type {()=>Promise<any>} */ next)=>
      message.command?.name==='task' ? commandInput.run(message,next) : next(),{prepend:true,global:true});
  });
  /** @param {unknown} id @param {any} message @returns {import('./tasks.js').Origin|undefined} */
  function origin(id,message) {
    if(typeof id!=='string' || tasks.findChild(id) || schedules.hasSession(id))return;
    if(message) {
      const home=captureHome(ctx,id,message);
      if(home && allowed(ctx,home))return {sessionId:id,home};
      return;
    }
    if(webParent(id))return {sessionId:id};
  }
  const command=createTaskCommand({tasks,roles,reviewCount:schedules.reviewCount,
    originFor:({agent})=>origin(agent.id,commandInput.getStore())});
  ctx.inject(['commands'],(/** @type {any} */ child)=>child.effect(()=>child.get('commands').register({
    name:'task',description:'委派角色任务、查看状态、补充说明或取消任务',
    handler:async(/** @type {any} */ invocation)=>({kind:'success',text:await command(invocation)})
  }),'assistant-tasks: DSH command'));
  ctx.inject(['tools'],(/** @type {any} */ child)=>registerTaskTools(child,{tasks,roles,
    taskOrigin:id=>origin(id,ctx.get('assistantNativeIm')?.currentTrigger(id))
  }));
  ctx.effect(()=>runtime.daemon.registerParticipant({id:'assistant-tasks',order:50,stop:async()=>{
    await Promise.all([tasks.stop(),schedules.stop()]);
  }}),'assistant-tasks: lifecycle');
  void (async()=>{await ctx.get('loader')?.await?.();tasks.wake();})().catch(()=>ctx.logger.warn('无法恢复待处理的角色任务。'));
}
