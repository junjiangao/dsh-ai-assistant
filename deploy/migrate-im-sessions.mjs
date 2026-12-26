/**
 * 独立手动一次性迁移工具：将 0.3.x v1 `storages/im_sessions.json` 转为 0.4.x v2。
 * 已从默认升级热路径退场；仅在需要保留旧历史会话时停服手动执行。
 */
import {existsSync,readFileSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {imDeliveryScope,legacyDeliveryScope} from '../packages/assistant-runtime/src/im-origin.js';

/** @param {string} directory @param {string} name @param {number[]} versions */
export function readDomain(directory,name,versions) {
  const path=join(directory,name+'.json');
  if (!existsSync(path)) return;
  const data=JSON.parse(readFileSync(path,'utf8'));
  if (data?.unit?.name!==name || !versions.includes(data.unit.version) ||
      !data.tables || typeof data.tables!=='object' || Array.isArray(data.tables))
    throw Error(name+' 存储格式或版本不支持');
  for (const table of Object.values(data.tables))
    if (!table || typeof table!=='object' || Array.isArray(table)) throw Error(name+' 数据表格式不支持');
  return data;
}

/** 只读取停机快照。输出为独立候选文件，不在实例内切换版本。
 * @param {string} directory 快照的 storages 目录
 * @param {string} [output] 不存在的候选文件，省略时只检查
 */
export function migrateImSessions(directory,output) {
  /** @param {string} name @param {number[]} versions */
  const read=(name,versions)=>readDomain(directory,name,versions);
  if (!existsSync(directory)) throw Error('缺少快照的 storages 目录');
  const workspace=read('workspace',[2,3]), schedule=read('schedule',[1,2,3]);
  const state=read('im_sessions',[1,2]), messages=read('im_messages',[1]), receipts=read('im_receipts',[1]);
  if (!workspace && !schedule && !state && !messages && !receipts) throw Error('未找到可识别的存储域');
  const summary={workspace:workspace?.unit.version,schedule:schedule?.unit.version,
    im_sessions:state?.unit.version,active:0,detached:0,written:false};
  for (const item of Object.values(messages?.tables.messages ?? {})) {
    if (!['done','none'].includes(item.dispatch) || item.message?.thread!=null)
      throw Error('IM 历史含未决消息或旧话题，需单独核对');
  }
  for (const item of Object.values(receipts?.tables.receipts ?? {}))
    if (!['failed','confirmed'].includes(item.status)) throw Error('IM 回执结果未确定，请先核对投递');
  if (!state || state.unit.version===2) return summary;
  if (Object.keys(state.tables.deliveries ?? {}).length || Object.keys(state.tables.resets ?? {}).length)
    throw Error('IM 存在投递或重置记录，请单独核对后迁移');
  const active=new Set();
  for (const [key,row] of Object.entries(state.tables.sessions ?? {})) {
    const {bindings,meta,composition}=row;
    if (row.key!==key || !row.sessionId || row.owner!=='assistant-native-im' || row.parent || row.chat!==undefined ||
        !Array.isArray(bindings) || bindings.length!==1 || !meta?.senderId || !meta.scopeKey || meta.preparing ||
        !Number.isInteger(row.generation) || row.generation<0 || !Number.isFinite(row.createdAt) || !Number.isFinite(row.lastActiveAt) ||
        !['agentPreset','cwd','provider','model'].every(field=>typeof composition?.[field]==='string'))
      throw Error('存在未识别的 IM 会话、未完成准备或多重绑定');
    const binding=bindings[0], chat=messages?.tables.chats?.[binding?.chat];
    if (!chat || chat.key!==binding.chat || chat.bot!==meta.bot || chat.source!==meta.source ||
        chat.key!==meta.bot+'|'+meta.chatId || chat.ref?.id!==meta.chatId || chat.ref.type!==meta.chatType ||
        !['direct','group'].includes(meta.chatType) || chat.parent || binding.thread!==undefined ||
        typeof binding.home!=='boolean' || binding.writable!==true)
      throw Error('无法确认 IM 来源、话题或写入授权，停止转换');
    if (meta.roleId) {
      const message={chat,sender:{id:meta.senderId}};
      if (meta.scopeKey!==legacyDeliveryScope(message,meta.roleId,composition.cwd))
        throw Error('无法确认旧会话作用域');
      meta.scopeKey=imDeliveryScope(message,meta.roleId,composition.cwd);
      meta.scopeVersion=2;
    }
    if (binding.home) {
      const lane=JSON.stringify([chat.source,chat.key,meta.senderId]);
      if (active.has(lane)) throw Error('同一发送者有多个活动会话');
      active.add(lane);
      row.chat=chat.key;
      summary.active++;
    } else summary.detached++;
    delete row.bindings;
  }
  state.unit.version=2;
  if (output) {
    writeFileSync(output,JSON.stringify(state)+'\n',{flag:'wx',mode:0o600});
    summary.written=true;
  }
  return summary;
}

if (process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  const [directory,flag,output,...extra]=process.argv.slice(2);
  if (!directory || (flag!==undefined && (flag!=='--output' || !output || extra.length)))
    throw Error('用法 node deploy/migrate-im-sessions.mjs <快照的 storages 目录> [--output <新文件>]');
  try { console.log(JSON.stringify(migrateImSessions(directory,output))); }
  catch (error) {
    console.error(error instanceof SyntaxError ? '存储 JSON 无法解析' : String(error));
    process.exitCode=1;
  }
}
