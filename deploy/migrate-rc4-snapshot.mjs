/**
 * 独立手动一次性迁移工具：将完整 0.3.0-rc.4 停机快照迁移到 0.4.x 格式。
 * 已从默认升级热路径退场；仅在需要保留旧历史会话时停服手动执行。
 */
import {createHash} from 'node:crypto';
import {existsSync,lstatSync,mkdirSync,readFileSync,realpathSync,writeFileSync} from 'node:fs';
import {basename,dirname,join,resolve,sep} from 'node:path';
import {pathToFileURL} from 'node:url';
import {imChatOrigin,imChatScope,imDeliveryScope,legacyDeliveryScope} from '../packages/assistant-runtime/src/im-origin.js';
import {readDomain} from './migrate-im-sessions.mjs';

/** @param {string} value */
const hash=value=>createHash('sha256').update(value).digest('hex');
/** @param {any} value */
const text=value=>typeof value==='string' && value.length>0;
/** @param {any} record @param {string} key */
const get=(record,key)=>Object.hasOwn(record,key) ? record[key] : undefined;

/** RC4 的 Telegram 话题只有在消息表和单一可写绑定均能证明入口时才能转换。
 * 直接聊天保留原键。父群本身不代表 General。
 * @param {any} history
 */
function convertHistory({chats,messages,events}) {
  const topics=new Map(),entrances=new Set(),previous=new Map();
  for (const [key,c] of Object.entries(/** @type {Record<string,any>} */ (chats))) {
    if (c.key!==key || !text(c.source) || !text(c.bot) || !text(c.ref.id) || key!==c.bot+'|'+c.ref.id ||
        c.parent || c.rootMessage || c.ref.parent || c.ref.rootMessageId ||
        !(c.ref.type==='direct' || c.ref.type==='group' && c.bot.startsWith('telegram:')))
      throw Error('无法确认旧聊天身份');
  }
  for (const item of Object.values(/** @type {Record<string,any>} */ (events)))
    if (item.message!==undefined && !get(messages,item.message)) throw Error('缺少已登记的历史消息');
  for (const [key,item] of Object.entries(/** @type {Record<string,any>} */ (messages))) {
    const m=item.message,old=get(chats,m.chat.key),thread=m.thread?.id;
    if (!['done','none'].includes(item.dispatch) || !old || m.key!==key || m.chat.bot!==old.bot ||
        m.chat.source!==old.source || m.chat.ref.id!==old.ref.id || m.chat.ref.type!==old.ref.type ||
        !Number.isSafeInteger(m.seq) || m.seq<0 || m.seq>old.seq || !Number.isFinite(item.storedAt) ||
        !text(m.sender?.id) || (m.via==='platform')!==(m.sender.self===false))
      throw Error('存在未决或来源不一致的历史消息');
    previous.set(key,{chat:old,thread});
    if (old.ref.type==='group') {
      if (!text(thread) || !/^[1-9]\d*$/u.test(thread)) throw Error('Telegram 群消息没有明确话题');
      const id=old.ref.id+'#'+thread,child=old.bot+'|'+id;
      if (get(chats,child)) throw Error('话题键已占用');
      const chat={key:child,source:old.source,bot:old.bot,parent:old.key,rootMessage:old.bot+'|'+thread,
        ref:{id,type:'thread',parent:old.ref,rootMessageId:thread}};
      const row=topics.get(child) ?? {...chat,seq:0,updatedAt:0};
      if (row.parent!==old.key || row.source!==old.source) throw Error('话题来源不唯一');
      row.seq=Math.max(row.seq,m.seq);
      row.updatedAt=Math.max(row.updatedAt,item.storedAt);
      topics.set(child,row);
      m.chat=chat;
      delete m.thread;
    } else if (m.thread!==undefined) throw Error('私聊含未识别的话题');
    if (m.via==='platform') entrances.add(JSON.stringify([m.chat.key,m.sender.id]));
  }
  for (const [key,topic] of topics) chats[key]=topic;
  return {topics,entrances,previous};
}

/** 仅生成需要覆盖到另一份演练副本的文件，不启动宿主、不修改输入、不重放投递。
 * @param {string} snapshot 停机快照根目录
 * @param {string} [output] 不存在的输出目录，省略时只核对
 */
export function migrateRc4Snapshot(snapshot,output) {
  const root=realpathSync(snapshot);
  /** @param {string} file */
  const read=file=>JSON.parse(readFileSync(join(root,file+'.json'),'utf8'));
  /** @param {string} name @param {number | number[]} [version] */
  function domain(name,version=1) {
    const data=readDomain(join(root,'storages'),name,Array.isArray(version) ? version : [version]);
    if (!data) throw Error('缺少存储域 '+name);
    return data;
  }
  const state=domain('im_sessions'),history=domain('im_messages');
  const {chats,messages}=history.tables,{sessions,deliveries,resets}=state.tables;
  const {receipts}=domain('im_receipts').tables;
  const {tasks}=domain('schedule',[2,3]).tables;
  domain('workspace',[2,3]);
  if ([resets,domain('im_session_commands').tables.commands,domain('session_auto_resume').tables.running]
    .some(table=>Object.keys(table).length)) throw Error('存在重置、命令或待恢复会话');
  const roles=read('assistant/role-sessions'),finals=read('run/native-im-final-receipts');
  const origins=read('assistant/schedule-origins'),settings=read('assistant/im-command-settings');
  const {topics,entrances,previous}=convertHistory(history.tables);
  const rows=new Map(),focus=new Set(),scopes=new Map(),bound=new Set();
  for (const key of Object.keys(sessions)) {
    const row=sessions[key],{meta:m,composition,sessionId:id,bindings}=row,role=get(roles,id);
    if (row.key!==key || id!=='im-'+hash(key+'#0').slice(0,32) || rows.has(id) || row.owner!=='assistant-native-im' || row.parent ||
        row.chat!==undefined || row.generation!==0 || !Number.isFinite(row.createdAt) || !Number.isFinite(row.lastActiveAt) ||
        !Array.isArray(bindings) || bindings.length!==1 || bindings[0].home!==true || bindings[0].writable!==true ||
        !m || m.preparing || !text(m.roleId) || !text(m.senderId) || !Number.isFinite(m.focus) ||
        !['agentPreset','cwd','provider','model'].every(field=>text(composition?.[field])) ||
        !role || role.pending || role.roleId!==m.roleId || role.cwd!==composition.cwd)
      throw Error('无法确认会话、角色或单一可写绑定');
    const {chat:keyBefore,thread}=bindings[0],old=get(chats,keyBefore);
    const chat=thread===undefined ? old : topics.get(keyBefore+'#'+thread);
    const sender={id:m.senderId},cwd=composition.cwd;
    if (!old || old.bot!==m.bot || old.source!==m.source || old.ref.id!==m.chatId || old.ref.type!==m.chatType ||
        !chat || !['direct','thread'].includes(chat.ref.type) || chat.ref.rootMessageId!==thread ||
        chat.ref.type==='thread' && chat.parent!==keyBefore ||
        !entrances.has(JSON.stringify([chat.key,sender.id])) ||
        m.scopeKey!==legacyDeliveryScope({chat:old,sender,thread:{id:thread}},m.roleId,cwd))
      throw Error('会话与原聊天、发送者或作用域不一致');
    const selection=JSON.stringify([chat.key,sender.id,m.focus]);
    if (focus.has(selection)) throw Error('同一入口的会话选择顺序不唯一');
    focus.add(selection);
    bound.add(chat.key);
    rows.set(id,{row,old,thread,prior:m.scopeKey,chat});
    const src=hash(JSON.stringify(['im',m.source,m.bot,keyBefore,thread,sender.id,m.roleId,cwd,m.chatType]));
    const dest=hash(imChatScope(imChatOrigin({chat,senderId:sender.id,roleId:m.roleId,cwd})));
    if (scopes.has(dest) && scopes.get(dest)!==src) throw Error('记忆作用域不能合并');
    scopes.set(dest,src);
    row.chat=chat.key;
    delete row.bindings;
    Object.assign(m,{chatId:chat.ref.id,chatType:chat.ref.type,parentChatId:chat.ref.parent?.id,
      rootMessageId:chat.ref.rootMessageId,scopeKey:imDeliveryScope({chat,sender},m.roleId,cwd),scopeVersion:2});
    role.imRoot=true;
  }
  if ([...topics.keys()].some(key=>!bound.has(key))) throw Error('存在没有会话绑定的话题');
  state.unit.version=2;

  /** @param {any} message @param {string} id */
  function rebind(message,id) {
    const info=rows.get(id),old=previous.get(message.key),input=get(messages,message.key)?.message;
    if (!info || !old || old.chat!==info.old || old.thread!==info.thread || input?.via!=='platform' ||
        message.sender?.id!==info.row.meta.senderId || input.sender.id!==message.sender.id ||
        message.chat.key!==info.old.key || message.chat.source!==info.old.source || message.chat.bot!==info.old.bot ||
        message.chat.ref.id!==info.old.ref.id || message.thread?.id!==info.thread || input.chat.key!==info.chat.key)
      throw Error('投递或通知与历史入口不一致');
    message.chat=input.chat;
    delete message.thread;
    return info;
  }
  for (const key of Object.keys(deliveries)) {
    const {session,delivery:d,admitted}=deliveries[key];
    if (admitted!==true || key!==session+'|'+d.id || d.content.length!==1 || d.content[0].key!==d.id || d.trigger)
      throw Error('存在未受理或需单独核对的投递');
    rebind(d.content[0],session);
  }

  // 原生回执的 digest 与原发送请求绑定，只核对、不修改，也不把 uncertain 当作失败。
  let uncertain=0;
  for (const key of Object.keys(receipts)) {
    const r=receipts[key],input=previous.get(r.message),info=rows.get(r.session);
    if (!['confirmed','uncertain'].includes(r.status) || !text(r.digest) || !get(chats,r.chat) ||
        r.session!==undefined && info?.old.key!==r.chat || r.status==='confirmed' && r.message===undefined ||
        r.message!==undefined && (input?.chat.key!==r.chat || !get(messages,r.message)?.message.sender.self ||
          info && info.thread!==input.thread))
      throw Error('原生回执未决或无法确认原聊天');
    if (r.status==='uncertain') uncertain++;
  }
  const verified=new Set();
  for (const f of finals) {
    const info=rebind(f.origin,f.sessionId),part=f.parts[0],key='assistant-final:'+f.id+':0';
    const receipt=get(receipts,key);
    if (!/^[a-f0-9]{64}$/u.test(f.id) || f.lane!==info.row.key || f.scopeKey!==info.prior || f.quote!==f.origin.key ||
        f.parts.length!==1 || part.attempt!==0 || part.artifact || part.attachment || !receipt || verified.has(key) ||
        part.status==='uncertain' && f.discarded!==true && !text(part.body) ||
        receipt.status!==part.status || receipt.session!==f.sessionId)
      throw Error('终稿回执与原生回执不一致或包含需另行核对的附件');
    verified.add(key);
    f.scopeKey=info.row.meta.scopeKey;
  }
  const schedules=new Map();
  for (const [id,owner] of origins) {
    const task=get(tasks,id),home=owner.home,info=rebind(home.trigger,home.sessionId);
    if (schedules.has(id) || owner.originVersion!==undefined || !owner.targetId ||
        task?.target?.sessionId!==owner.targetId || !task.involvedSessionIds.includes(home.sessionId) ||
        home.lane!==info.row.key || home.scope!==info.prior)
      throw Error('定时任务的创建入口或目标无法核对');
    schedules.set(id,owner);
    home.scope=info.row.meta.scopeKey;
    owner.originVersion=2;
  }
  for (const [key,result] of read('assistant/schedule-results')) {
    const receipt=get(receipts,key);
    if (!receipt || verified.has(key) || result.status!=='review' || receipt.status!=='uncertain' ||
        !result.claims.length || key!=='assistant:schedule:'+result.id+':'+result.claims.map((/** @type {any} */ c)=>c.messageId).join(':'))
      throw Error('存在未核对的定时结果');
    for (const claim of result.claims) {
      if (!claim.scheduleIds.length || claim.scheduleIds.some((/** @type {string} */ id)=>{
        const owner=schedules.get(id);
        return owner?.home.sessionId!==receipt.session || owner?.targetId!==result.id;
      })) throw Error('定时结果与创建入口不符');
    }
    verified.add(key);
  }
  for (const key of Object.keys(receipts)) {
    const receipt=receipts[key];
    if (!verified.has(key) && (key.startsWith('assistant-final:') || key.startsWith('assistant:schedule:') ||
        receipt.status==='uncertain' && (receipt.session || chats[receipt.chat].ref.type!=='direct')))
      throw Error('存在未核对的助手或话题回执');
  }

  if (settings.version!==1 || settings.notify!==undefined) throw Error('入口设置需单独核对');
  const entries=Object.create(null);
  for (const [key,prefs] of Object.entries(settings.entries)) {
    const parts=JSON.parse(key),[source,bot,chatKey,thread]=parts;
    const chat=thread===null ? get(chats,chatKey) : topics.get(chatKey+'#'+thread);
    if (parts.length!==4 || !chat || !bound.has(chat.key) || chat.source!==source || chat.bot!==bot ||
        (thread===null ? chat.ref.type!=='direct' : chat.parent!==chatKey || chat.ref.rootMessageId!==thread))
      throw Error('命令设置没有唯一入口');
    const next=JSON.stringify([source,bot,chat.key]);
    if (Object.hasOwn(entries,next)) throw Error('命令设置冲突');
    entries[next]=prefs;
  }
  settings.entries=entries;

  const files=new Map();
  for (const [dest,src] of scopes) {
    const target=join('memory/agents',dest);
    if (existsSync(join(root,target))) throw Error('目标记忆目录已存在');
    for (const name of ['MEMORY.md','USER.md']) {
      const path=join(root,'memory/agents',src,name);
      if (!existsSync(path)) continue;
      if (!lstatSync(path).isFile() || realpathSync(path)!==path) throw Error('记忆文件必须在快照内');
      files.set(join(target,name),readFileSync(path));
    }
  }
  const summary={sessions:rows.size,topics:topics.size,messages:previous.size,admitted:Object.keys(deliveries).length,
    receipts:Object.keys(receipts).length,uncertain,finals:finals.length,schedules:schedules.size,
    memoryFiles:files.size,written:false};
  if (!output) return summary;
  const out=join(realpathSync(dirname(output)),basename(resolve(output)));
  if (out===root || out.startsWith(root+sep)) throw Error('输出目录必须在快照之外');
  for (const [file,data] of Object.entries({'storages/im_messages':history,'storages/im_sessions':state,
    'assistant/role-sessions':roles,'assistant/im-command-settings':settings,'assistant/schedule-origins':origins,
    'run/native-im-final-receipts':finals})) files.set(file+'.json',JSON.stringify(data)+'\n');
  mkdirSync(out,{mode:0o700});
  for (const [file,data] of files) {
    const path=join(out,file);
    mkdirSync(dirname(path),{recursive:true,mode:0o700});
    writeFileSync(path,data,{flag:'wx',mode:0o600});
  }
  summary.written=true;
  return summary;
}

if (process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  const [snapshot,flag,output,...extra]=process.argv.slice(2);
  if (!snapshot || (flag!==undefined && (flag!=='--output-dir' || !output || extra.length)))
    throw Error('用法 node deploy/migrate-rc4-snapshot.mjs <停机快照> [--output-dir <新目录>]');
  try { console.log(JSON.stringify(migrateRc4Snapshot(snapshot,output))); }
  catch (error) {
    console.error(error instanceof SyntaxError ? '存储 JSON 无法解析' : String(error));
    process.exitCode=1;
  }
}
