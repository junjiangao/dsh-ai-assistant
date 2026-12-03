import { join } from 'node:path';
import { legacyPluginConfig } from '@junjiangao/assistant-runtime/legacy-config';
import { canonicalWorkspacePath,ensureWorkspace } from '@junjiangao/assistant-runtime/workspace';
import { validateTaskTimeout } from '@junjiangao/assistant-runtime/util';
import { createAgentRouting,createRoleSession,describeRole } from './agent-routing.js';
import { createAgentSettings } from './agent-settings.js';
import { registerAgentSettings,createRoleSessionHandler } from './agent-settings-web.js';
import { createRoleWorkspaces } from './workspace.js';
import { createRoleScopeResolver } from './scope.js';

export const name='assistant-roles';
export const inject=['assistantRuntime','sessionController'];

/** @param {any} ctx @param {Record<string,any>} [rawConfig] */
export function apply(ctx,rawConfig={}) {
  const runtime=ctx.get('assistantRuntime');
  const legacy=ctx.get('channelCore')?.legacyConfig ?? legacyPluginConfig(ctx,'channel-core','@junjiangao/channel-core');
  const config={...legacy,...rawConfig};
  const dshHome=runtime.dshHome,dir=join(dshHome,'channels'),workspaceDir=join(dshHome,'workspace');
  const profileDir=ctx.get('profileContext')?.dir ?? dir;
  const warn=(/** @type {string} */ text)=>ctx.logger.warn('[assistant-roles] '+text);
  const settings=createAgentSettings({path:join(profileDir,'assistant-agent-settings.json'),rawAgents:config.agents,rawBindings:config.roleBindings,
    taskTimeoutMs:validateTaskTimeout(config.taskTimeoutMs ?? 1800000),workspaceDir});
  const owners=new Proxy(/** @type {Record<string,readonly string[]>} */({}),{get:(_target,key)=>ctx.get('channelCore')?.config.owners[key] ?? []});
  const routing=createAgentRouting({policy:settings.routing,dir,workspaceDir,owners,logger:{warn}});
  const workspaces=createRoleWorkspaces({dshHome,dir,workspaceDir,registry:()=>ctx.get('workspaceRegistry'),roles:()=>routing.roles,warn});

  /** @param {any} request @param {import('./agent-routing.js').AgentRole} [role] */
  async function createSession(request,role) {
    const snapshot=role ?? {id:'default'};
    const fallback=request.cwd ?? workspaceDir;
    const cwd=role?.cwd===undefined ? canonicalWorkspacePath(fallback) : workspaces.prepare(role,fallback);
    const created=await createRoleSession(ctx,{...request,cwd},role===undefined ? undefined : {...role,cwd},{defaultWorkspaceDir:workspaceDir,warn});
    await workspaces.record(created.sessionId,snapshot,cwd,{linked:created.linked===true,...(created.agentPreset===undefined ? {} : {preset:created.agentPreset})});
    return created;
  }
  /** @param {string} id @param {string} cwd */
  async function attachSession(id,cwd) {
    const roleId=workspaces.get(id)?.roleId ?? 'default';
    await workspaces.record(id,routing.roles.get(roleId) ?? {id:roleId},canonicalWorkspacePath(cwd));
  }
  /** @param {string} id @param {import('./agent-routing.js').AgentRole} role @param {string} [actualCwd] */
  async function sessionMatches(id,role,actualCwd) {
    const cwd=workspaces.prepare(role,workspaceDir),saved=workspaces.get(id);
    if(saved)return saved.cwd===cwd && saved.roleId===role.id;
    if(actualCwd===undefined)actualCwd=(await ctx.get('sessionController').list({},new AbortController().signal)).items?.find((/** @type {any} */ item)=>item.sessionId===id)?.cwd;
    if(typeof actualCwd!=='string' || canonicalWorkspacePath(actualCwd)!==cwd)return false;
    const {persona:_persona,...historical}=role;
    await workspaces.record(id,historical,cwd);return true;
  }
  const scope=createRoleScopeResolver({dshHome,enabled:()=>routing.enabled,role:id=>routing.roles.get(id),snapshot:id=>workspaces.get(id),
    task:id=>ctx.get('assistantTasks')?.findChild?.(id) ?? ctx.get('channelCore')?.taskMetadata?.(id),
    schedule:id=>ctx.get('assistantTasks')?.forSession?.(id) ?? ctx.get('channelCore')?.scheduleBinding?.(id)});
  const service={routing,settings,workspaces,createSession,attachSession,sessionMatches,resolveSessionScope:scope,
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
      const role=workspaces.get(id) ?? ctx.get('assistantTasks')?.roleOfSession?.(id) ?? ctx.get('channelCore')?.taskRole?.(id) ??
        routing.roles.get((ctx.get('assistantTasks')?.forSession?.(id) ?? ctx.get('channelCore')?.scheduleBinding?.(id))?.roleId);
      return role?.persona ? '## 当前角色人格\n\n'+role.persona : '';
    }}),'assistant-roles: persona');
  if(typeof ctx.inject==='function')ctx.inject(['systemPrompt'],persona);else if(ctx.get('systemPrompt'))persona(ctx);

  registerAgentSettings(ctx,settings,()=>({workspaceStatus:workspaces.status(settings.read().workspaces),
    taskRuns:ctx.get('assistantTasks')?.recentRuns?.() ?? ctx.get('channelCore')?.taskRuns?.() ?? []}));
  ctx.inject?.(['webServer'], (/** @type {any} */ child) => {
    child.effect(()=>child.webServer.register({kind:'exact',path:'/assistant-settings/agent/session',auth:'required',
      handler:createRoleSessionHandler(child.webServer,service.createSessionForRole)}),'assistant-roles: create Web session');
  });
  if(runtime.mode==='daemon') {
    const retry=setInterval(()=>{void workspaces.retry().catch(()=>warn('工作区补挂失败'));},15000).unref();
    ctx.effect(()=>()=>clearInterval(retry),'assistant-roles: workspace retry');
    void (async()=>{await ctx.get('loader')?.await?.();await ensureWorkspace({registry:ctx.get('workspaceRegistry'),workspaceDir});await workspaces.retry();})().catch(()=>warn('默认工作区登记失败'));
    /** @param {any} child */
    const commands=child=>child.effect(()=>{
      const core=child.get('channelCore');
      return core.registerCommand({name:'agent',input:'list | use <角色> | reset',description:'查看或切换对话角色',handler:async(/** @type {any} */ command)=>{
        const event=command.event,args=command.command.args.trim();
        const stores={routes:{get:(/** @type {string} */ key)=>core.messageBindingForKey(key)?.entry}};
        const selected=routing.current(event,stores);
        if(!routing.enabled && selected.binding===undefined)return '当前未配置多 Agent 模式。';
        if(args==='' || args==='list') {
          const status=selected.invalid ? '当前入口绑定的角色无效。' : selected.binding ? '入口绑定 · '+selected.binding.roleId+' · '+(selected.binding.mode==='fixed' ? '固定':'默认') : '';
          return [status,...[...routing.roles.values()].map(role=>(role.id===selected.role.id ? '当前 · ':'')+describeRole(role))].filter(Boolean).join('\n');
        }
        if(routing.fixed(event))return '当前入口固定到配置的角色。';
        if(args==='reset')return await routing.reset(event) ? '已恢复入口默认角色。' : '当前入口未启用手动角色选择。';
        const id=/^use\s+(\S+)$/u.exec(args)?.[1];
        return id!==undefined && await routing.select(event,id) ? '已切换到角色 '+id : '用法：/agent list、/agent use <角色> 或 /agent reset。';
      }});
    },'assistant-roles: IM command');
    if(typeof ctx.inject==='function')ctx.inject(['channelCore'],commands);else if(ctx.get('channelCore'))commands(ctx);
  }
}
