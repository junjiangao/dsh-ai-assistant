import { readSessionMetadata } from '@junjiangao/assistant-runtime/session-metadata';
import { join } from 'node:path';
import { createSessionModel } from '@junjiangao/assistant-runtime/session-model';
import { canonicalWorkspacePath,ensureWorkspace } from '@junjiangao/assistant-runtime/workspace';
import { validateTaskTimeout } from '@junjiangao/assistant-runtime/util';
import { createRoleSession,describeRole } from './agent-routing.js';
import { matchRoleBinding } from './role-bindings.js';
import { createAgentSettings } from './agent-settings.js';
import { registerAgentSettings,createRoleSessionHandler } from './agent-settings-web.js';
import { createRoleWorkspaces } from './workspace.js';

export const name='assistant-roles';
export const inject=['assistantRuntime','sessionController'];

/** @param {any} ctx @param {Record<string,any>} [rawConfig] */
export function apply(ctx,rawConfig={}) {
  const runtime=ctx.get('assistantRuntime');
  const config=rawConfig;
  const dshHome=runtime.dshHome,dir=join(dshHome,'assistant'),workspaceDir=join(dshHome,'workspace');
  const profileDir=ctx.get('profileContext')?.dir ?? dir;
  const warn=(/** @type {string} */ text)=>ctx.logger.warn('[assistant-roles] '+text);
  const settings=createAgentSettings({path:join(profileDir,'assistant-agent-settings.json'),rawAgents:config.agents,rawBindings:config.roleBindings,
    taskTimeoutMs:validateTaskTimeout(config.taskTimeoutMs ?? 1800000),workspaceDir});
  const routing={
    get enabled(){return settings.routing().enabled;},
    get roles(){return settings.routing().roles;},
    get bindings(){return settings.routing().bindings;},
    /** @param {Parameters<typeof matchRoleBinding>[0]} event */
    match(event){return matchRoleBinding(event,settings.routing().bindings);}
  };
  const workspaces=createRoleWorkspaces({dshHome,dir,workspaceDir,registry:()=>ctx.get('workspaceRegistry'),roles:()=>routing.roles,warn});
  if(typeof ctx.on==='function') {
    ctx.effect(()=>ctx.on('workspace/session-deleted',(/** @type {{sessionIds?:readonly string[]}} */ {sessionIds}={})=>{
      if(!Array.isArray(sessionIds) || !sessionIds.length)return;
      try {workspaces.remove(sessionIds);}
      catch {warn('删除会话角色索引失败');}
    },{global:true}),'assistant-roles: session deleted');
  }

  /** A role switch affects the entire DSH session. Never change a multi-chat
   * dispatcher in response to one room. The native passthrough authorizes the command.
   * @param {string} id */
  function dispatcher(id) {
    const im=ctx.get('im'),record=im?.sessions.get(id);
    if(record?.owner!=='dispatcher' || typeof record.chat!=='string')return;
    if(im.sessions.forChat(record.chat).some((/** @type {any} */ row)=>row.sessionId===id && row.chat===record.chat))return record;
  }

  /** @param {any} request @param {import('./agent-routing.js').AgentRole} [role] */
  async function createSession(request,role) {
    const snapshot=role ?? {id:'default'};
    const fallback=request.cwd ?? workspaceDir;
    const cwd=role?.cwd===undefined ? canonicalWorkspacePath(fallback) : workspaces.prepare(role,fallback);
    const created=await createRoleSession(ctx,{...request,cwd},role===undefined ? undefined : {...role,cwd},{defaultWorkspaceDir:workspaceDir,warn});
    await workspaces.record(created.sessionId,snapshot,cwd,{linked:created.linked===true,...(created.agentPreset===undefined ? {} : {preset:created.agentPreset})});
    return created;
  }
  const service={routing,settings,workspaces,createSession,
    /** @param {string} id */
    resolveSessionScope(id) {
      const task=ctx.get('assistantTasks')?.findChild(id);
      if(task)return {roleId:task.role.id,memoryScope:JSON.stringify(['task',task.id])};
      const record=ctx.get('im')?.sessions.get(id);
      const roleId=workspaces.get(id)?.roleId ?? (record?.owner==='assistant-native-im' ? record.meta?.roleId : undefined);
      if(roleId)return {roleId,memoryScope:JSON.stringify(['role',roleId])};
    },
    /** @param {string} roleId */
    async createSessionForRole(roleId) {
      const role=routing.roles.get(roleId);if(!role)throw new Error('角色不存在');
      const cwd=workspaces.prepare(role,workspaceDir);
      return await createSession({cwd},role);
    }};
  ctx.provide('assistantRoles',service);

  /** @param {any} target */
  const persona=target=>target.effect(()=>target.get('systemPrompt').section({name:'assistant-role-persona',order:100,interpolate:false,
    text:(/** @type {any} */ context)=>{
      const id=context?.session?.id;if(typeof id!=='string')return '';
      const record=ctx.get('im')?.sessions.get(id);
      const role=workspaces.get(id) ?? (record?.owner==='assistant-native-im' ? record.meta : undefined) ?? ctx.get('assistantTasks')?.findChild(id)?.role ??
        (dispatcher(id) ? routing.roles.get('default') : undefined);
      return role?.persona ? '## 当前角色人格\n\n'+role.persona : '';
    }}),'assistant-roles: persona');
  if(typeof ctx.inject==='function')ctx.inject(['systemPrompt'],persona);else if(ctx.get('systemPrompt'))persona(ctx);

  registerAgentSettings(ctx,settings,()=>({capabilities:{tasks:Boolean(ctx.get('assistantTasks')),channels:Boolean(ctx.get('im'))},workspaceStatus:workspaces.status(settings.read().workspaces),
    taskRuns:ctx.get('assistantTasks')?.recentRuns?.() ?? []}));
  ctx.inject?.(['webServer'], (/** @type {any} */ child) => {
    child.effect(()=>child.webServer.register({kind:'exact',path:'/assistant-settings/agent/session',auth:'required',
      handler:createRoleSessionHandler(child.webServer,service.createSessionForRole)}),'assistant-roles: create Web session');
  });
  if(runtime.mode==='daemon') {
    const retry=setInterval(()=>{void workspaces.retry().catch(()=>warn('工作区补挂失败'));},15000).unref();
    ctx.effect(()=>()=>clearInterval(retry),'assistant-roles: workspace retry');
    void (async()=>{await ctx.get('loader')?.await?.();await ensureWorkspace({registry:ctx.get('workspaceRegistry'),workspaceDir});await workspaces.retry();})().catch(()=>warn('默认工作区登记失败'));
    // DSH commands owns parsing, admission, recording and the IM passthrough reply.
    ctx.inject(['commands'], (/** @type {any} */ child)=>child.effect(()=>child.get('commands').register({
      name:'agent', description:'列出角色，或切换当前会话的角色、人格与预设',
      async handler(/** @type {any} */ {agent,rawInput}) {
        const id=agent.id,home=dispatcher(id),current=workspaces.get(id);
        const native=ctx.get('assistantNativeIm');
        if(native?.commandTrigger(id))return await native.switchRole(id,rawInput.trim());
        if(!home && (!current || current.imRoot || id.startsWith('im-') || ctx.get('im')?.sessions.of(id)))
          return {kind:'error',text:'请在已绑定的独立 DSH 会话中切换角色。'};
        const args=rawInput.trim();
        if(!args || args==='list')return {kind:'success',text:[...routing.roles.values()]
          .map(role=>(role.id===(current?.roleId ?? 'default') ? '当前 · ':'')+describeRole(role)).join('\n')};
        const selected=args==='reset' ? 'default' : /^use\s+(\S+)$/u.exec(args)?.[1];
        const role=selected && routing.roles.get(selected);
        if(!role)return {kind:'error',text:'用法：/agent list、/agent use <角色> 或 /agent reset。'};
        const {cwd,agentPreset}=await readSessionMetadata(ctx,id);
        if(!cwd || (role.cwd && canonicalWorkspacePath(role.cwd)!==canonicalWorkspacePath(cwd)))
          return {kind:'error',text:'不能修改已打开的工作区。请在 Web 新建角色会话，或用 /task start 指派任务。'};
        const composition=home?.composition;
        const preset=role.preset ?? composition?.agentPreset ?? agent.session.header.agentPreset;
        const model=createSessionModel(ctx);
        const selection=role.model ?? (args==='reset' && composition
          ? {provider:composition.provider,model:composition.model} : undefined);
        if(selection)await model.validate(selection);
        if(preset && preset!==agentPreset) {
          try {await ctx.get('agentPresets').select(agent,preset);}
          catch(error) {
            if(/** @type {any} */ (error)?.code!=='agent-preset/locked')throw error;
            return {kind:'error',text:'DSH 已锁定当前会话的预设。请在 Web 新建角色会话，或用 /task start 指派任务。'};
          }
        }
        if(selection)await model.select(agent,selection);
        await workspaces.record(id,role,cwd,{replace:true,linked:home!==undefined || current?.pending===false,preset});
        return {kind:'success',text:'当前 DSH 会话角色：'+describeRole(role)};
      }
    }),'assistant-roles: DSH command'));
  }
}
