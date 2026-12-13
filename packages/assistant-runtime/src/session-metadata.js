import { readFileSync,readdirSync,statSync } from 'node:fs';
import { join } from 'node:path';

/**
 * 只读宿主的工作目录与已提交预设，不恢复 Agent 或复制事件日志。
 * 旧入口保存的 preset 只在宿主缺少投影时使用；投影显式为 null 不等于缺失。
 * @param {any} ctx @param {string} sessionId @param {string} [fallbackPreset]
 * @returns {Promise<{cwd?:string,agentPreset?:string}>}
 */
export async function readSessionMetadata(ctx, sessionId, fallbackPreset) {
  const session = ctx.get('sessions')?.get?.(sessionId);
  if (session) {
    const presets = ctx.get('agentPresets');
    const preset = presets?.presetForSession
      ? presets.presetForSession(session) : fallbackPreset ?? session.header?.agentPreset;
    return { cwd: session.header?.cwd, agentPreset: preset ?? undefined };
  }
  const query = ctx.get('sessionQuery');
  if (!query?.observeSession) return { agentPreset: fallbackPreset };
  let observation;
  try { observation = await query.observeSession(sessionId); }
  catch (error) {
    // 旧会话已丢失时 /new 仍可从入口快照重新建会话。
    if (/** @type {any} */ (error)?.code === 'SESSION_QUERY_SESSION_NOT_FOUND') return { agentPreset: fallbackPreset };
    throw error;
  }
  try {
    const values = observation.projections?.values;
    const preset = values && 'agentPreset' in values ? values.agentPreset : fallbackPreset ?? observation.header?.agentPreset;
    return { cwd: observation.header?.cwd, agentPreset: preset ?? undefined };
  } finally { observation[Symbol.dispose](); }
}

/** 只读现有文件，提供绑定事实；作用域解释由 assistant-roles 唯一负责。 @param {string} dshHome */
export function createSessionMetadataIndex(dshHome) {
  /** @type {Map<string,{stamp:string,value:any}>} */
  const cache=new Map();
  /** @param {string} path @returns {any} */
  function read(path) {
    try {
      const stat=statSync(path),stamp=[stat.ino,stat.size,stat.mtimeMs].join(':');
      const cached=cache.get(path);
      if(cached?.stamp===stamp)return cached.value;
      const value=JSON.parse(readFileSync(path,'utf8'));
      cache.set(path,{stamp,value});return value;
    } catch(error) {
      if(/** @type {NodeJS.ErrnoException} */(error).code==='ENOENT'){cache.delete(path);return undefined;}
      throw new Error('会话作用域元数据不可读：'+path,{cause:error});
    }
  }
  /** @param {any} value */
  const object=value=>value!==null && typeof value==='object' && !Array.isArray(value);
  const channelsDir=join(dshHome,'channels');
  return {
    read,
    /** @param {string} sessionId */
    lookup(sessionId) {
      const scopeRecords=read(join(channelsDir,'session-scopes.json'));
      if(scopeRecords!==undefined && (!object(scopeRecords) || scopeRecords.version!==1 || !object(scopeRecords.scopes)))throw new Error('会话作用域快照格式错误');
      const memoryScope=scopeRecords?.scopes?.[sessionId];
      if(memoryScope!==undefined && (typeof memoryScope!=='string' || !memoryScope))throw new Error('会话作用域快照无效');
      const roleRecords=read(join(channelsDir,'role-sessions.json'));
      if(roleRecords!==undefined && !object(roleRecords))throw new Error('角色会话元数据格式错误');
      const role=roleRecords?.[sessionId];
      if(role!==undefined && (!object(role) || typeof role.roleId!=='string' || !role.roleId || typeof role.cwd!=='string' || !role.cwd))throw new Error('已绑定角色的会话元数据格式错误');
      const taskRecords=read(join(channelsDir,'tasks.json'));
      if(taskRecords!==undefined && !Array.isArray(taskRecords))throw new Error('任务作用域元数据格式错误');
      const tasks=(taskRecords ?? []).filter((/** @type {any} */ item)=>item?.childId===sessionId);
      if(tasks.length>1 || tasks.some((/** @type {any} */ item)=>typeof item.id!=='string' || !item.id))throw new Error('任务会话作用域不唯一或损坏');
      const scheduleState=read(join(channelsDir,'schedule-routes.json'));
      if(scheduleState!==undefined && (!object(scheduleState) || !object(scheduleState.routes) || scheduleState.version!==1))throw new Error('调度作用域元数据格式错误');
      const schedules=Object.values(scheduleState?.routes ?? {}).filter((/** @type {any} */ row)=>row?.targetSessionId===sessionId);
      /** @type {Array<{key:string,entry:any}>} */
      const routes=[];
      /** @type {import('node:fs').Dirent[]} */
      let directories;
      try{directories=readdirSync(channelsDir,{withFileTypes:true}).filter(row=>row.isDirectory());}
      catch(error){if(/** @type {NodeJS.ErrnoException} */(error).code!=='ENOENT')throw error;directories=[];}
      for(const directory of directories) {
        const data=read(join(channelsDir,directory.name,'routes.json'));
        if(data===undefined)continue;
        if(!object(data) || !object(data.routes) || data.version!==1 || data.history!==undefined && !object(data.history))throw new Error('消息会话作用域元数据格式错误');
        for(const key of new Set([...Object.keys(data.routes),...Object.keys(data.history ?? {})])) {
          const entry=data.routes[key],history=data.history?.[key] ?? [];
          if(!Array.isArray(history))throw new Error('消息会话历史元数据格式错误');
          if(entry?.sessionId!==sessionId && !history.includes(sessionId))continue;
          const parts=key.split(':');
          if(![4,6].includes(parts.length) || parts[0]!==directory.name || !parts[1])throw new Error('已绑定消息会话的作用域键无效');
          routes.push({key,entry});
        }
      }
      return {memoryScope,role,roleRecordsPresent:roleRecords!==undefined,task:tasks[0],schedules,routes};
    }
  };
}
