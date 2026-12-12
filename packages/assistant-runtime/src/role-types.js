/** @typedef {{id:string,name?:string,description?:string,persona?:string,preset?:string,presetLocked?:boolean,cwd?:string,model?:{provider:string,model:string,reasoningEffort?:string}}} AssistantRole */
/** @typedef {{channel:string,account:string,chatId:string,userId:string,policyChatId?:string,threadId?:string,isForum?:boolean,topic?:{role?:string}}} RoleRouteEvent */
/** @typedef {{channel:string,account:string,chatId?:string,threadId?:string,roleId:string,mode:'fixed'|'default'}} RoleBinding */
/** @typedef {{enabled:boolean,roles:Map<string,AssistantRole>,fixed:(event:RoleRouteEvent)=>boolean,current:(event:RoleRouteEvent,stores:any)=>{key:string,role:AssistantRole,binding?:RoleBinding,invalid?:boolean},select:(event:RoleRouteEvent,id:string)=>Promise<boolean>,reset:(event:RoleRouteEvent)=>Promise<boolean>}} AssistantRoleRouting */
/** @typedef {{roleId:string,title:string,cwd:string,persona?:string,preset?:string,pending:boolean}} RoleSessionSnapshot */
/** @typedef {{prepare:(role:AssistantRole,fallback:string)=>string,get:(sessionId:string)=>RoleSessionSnapshot|undefined,record:(sessionId:string,role:AssistantRole,cwd:string,options?:{linked?:boolean,preset?:string})=>Promise<void>,status:(workspaces:Record<string,string>)=>Record<string,{linked:number,pending:number}>,retry:()=>Promise<void>}} RoleWorkspaces */
/** @typedef {{read:()=>{taskTimeoutMs:number,workspaces:Record<string,string>},onRolesChanged:(listener:()=>void)=>()=>void}} RoleSettingsView */

/** @param {AssistantRole} role */
export function describeRole(role) {
  const label=role.name === undefined ? role.id : `${role.id}（${role.name}）`;
  return role.description === undefined ? label : `${label} · ${role.description}`;
}

/**
 * 可选服务的只读转接，方法在实际服务上执行，兼容 getter 和私有状态。
 * @template T @param {()=>T|undefined} read @param {T} fallback @returns {T}
 */
export function serviceFacade(read,fallback) {
  return new Proxy(/** @type {T & object} */ ({}),{get(_target,key){
    const service=read() ?? fallback;
    const value=Reflect.get(/** @type {object} */(service),key,service);
    return typeof value === 'function' ? value.bind(service) : value;
  }});
}
