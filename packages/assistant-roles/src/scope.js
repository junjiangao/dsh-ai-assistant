import { join } from 'node:path';
import { writeJsonAtomicSync } from '@junjiangao/assistant-runtime/json-store';
import { createSessionMetadataIndex } from '@junjiangao/assistant-runtime/session-metadata';

/**
 * 只在本包解释角色作用域；共享索引提供持久绑定事实，不拥有哈希或角色策略。
 * @param {{dshHome:string,enabled:()=>boolean,role:(id:string)=>any,snapshot:(id:string)=>any,task:(id:string)=>any,schedule:(id:string)=>any}} options
 */
export function createRoleScopeResolver({dshHome,enabled,role,snapshot,task,schedule}) {
  const index=createSessionMetadataIndex(dshHome);
  /** @param {string} sessionId @param {{preview?:boolean}} [options] */
  return function resolveSessionScope(sessionId, options = {}) {
    const metadata=index.lookup(sessionId);
    const saved=snapshot(sessionId) ?? metadata.role;
    const child=task(sessionId) ?? metadata.task;
    if(child) {
      if(typeof child.id!=='string' || !child.id || typeof child.role?.id!=='string')throw new Error('任务会话作用域元数据不可用');
      return Object.freeze({memoryScope:JSON.stringify(['task',child.id]),roleId:child.role.id,...child.role});
    }
    const scopes=new Set(/** @type {string[]} */([]));
    const scheduled=schedule(sessionId);
    const bindings=scheduled ? [scheduled] : metadata.schedules;
    const configured=enabled() || saved?.roleId && saved.roleId!=='default' || saved?.persona !== undefined;
    for(const {key,entry} of metadata.routes) {
      const parts=key.split(':');
      if(parts.length===6) {
        if(!parts[4] || !parts[5] || entry?.userId && Buffer.from(entry.userId).toString('base64url')!==parts[4])throw new Error('消息会话角色绑定不一致');
        scopes.add(JSON.stringify([parts[0],parts[1],parts[4],parts[5]]));
      } else if(configured) {
        if(typeof entry?.userId!=='string' || !entry.userId)throw new Error('消息会话缺少作用域 owner');
        scopes.add(JSON.stringify([parts[0],parts[1],Buffer.from(entry.userId).toString('base64url'),saved?.roleId ?? 'default']));
      }
    }
    for(const binding of bindings) {
      if(!configured && (!binding.roleId || binding.roleId==='default'))continue;
      if(binding.channel==='web' && binding.roleId)scopes.add(JSON.stringify(['role',binding.roleId]));
      else if(binding.channel && binding.account) {
        if(typeof binding.owner!=='string' || !binding.owner)throw new Error('调度会话缺少作用域 owner');
        scopes.add(JSON.stringify([binding.channel,binding.account,Buffer.from(binding.owner).toString('base64url'),binding.roleId ?? 'default']));
      } else if(binding.roleId)scopes.add(JSON.stringify(['role',binding.roleId]));
    }
    if(scopes.size>1)throw new Error('会话关联多个不同角色作用域，拒绝跨作用域访问');
    const scheduledRole=bindings.find(item=>item.roleId)?.roleId;
    const details=saved ?? (scheduledRole ? role(scheduledRole) : undefined);
    if(scopes.size===0 && !metadata.memoryScope && saved && metadata.routes.length===0 && bindings.length===0)scopes.add(JSON.stringify(['role',saved.roleId]));
    const calculated=scopes.values().next().value;
    if(metadata.memoryScope && calculated && metadata.memoryScope!==calculated)throw new Error('会话作用域快照与当前绑定不一致');
    const memoryScope=metadata.memoryScope ?? calculated;
    if(memoryScope===undefined)return undefined;
    if(!metadata.memoryScope && !options.preview) {
      const file=join(dshHome,'channels','session-scopes.json');
      const previous=index.read(file) ?? {version:1,scopes:{}};
      writeJsonAtomicSync(file,{version:1,scopes:{...previous.scopes,[sessionId]:memoryScope}});
    }
    return Object.freeze({...(details ?? {}),roleId:saved?.roleId ?? scheduledRole ?? 'default',memoryScope});
  };
}
