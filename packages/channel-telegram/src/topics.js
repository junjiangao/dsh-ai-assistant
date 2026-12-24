import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { writeJsonAtomicSync } from '@junjiangao/assistant-runtime/state-files';

/** @typedef {ReturnType<typeof import('./transport.js').createHttpTransport>} Api */
/** @typedef {{chatId:string,owner:string,name:string,id:string}} Topic */
/** @typedef {{version:1,entries:Record<string,Topic>}} Topics */

/** IM Host runs /topic as an admitted command. Store only Telegram metadata,
 * never sessions, routing decisions, grant lists or a second message journal.
 * @param {any} ctx @param {Map<string,Api>} connections */
export function topicCommand(ctx, connections) {
  /** @param {{agent:{id:string}}} invocation */
  return async ({agent}) => {
    const im = ctx.get('assistantNativeIm');
    const message = im?.commandTrigger(agent.id);
    const api = connections.get(message?.chat?.bot);
    const allowed = () => api && connections.get(message.chat.bot) === api &&
      im.commandTrigger(agent.id)?.key === message.key && im.canNotify(agent.id,message);
    if (!api || message.command?.name !== 'topic' || !allowed()) return {kind:'error',text:'请在已授权的 Telegram 私聊中操作。'};
    const isThread = message.chat.ref.type === 'thread';
    const direct = message.chat.ref.type === 'direct' || (isThread && message.chat.ref.parent?.type === 'direct');
    if (!direct) return {kind:'error',text:'群话题请在 Telegram 群管理界面创建，再绑定角色。'};
    const args = message.command.rawInput.trim();
    const thread = isThread ? message.chat.ref.rootMessageId : undefined;
    const chatId = isThread ? message.chat.ref.parent.id : message.chat.ref.id;
    const owner = message.sender.id;
    if (!args || args === 'status') {
      const me = await api.getMe();
      return {kind:'success', text:'当前话题 · ' + (thread ?? '私聊主入口') + '\n私聊话题能力 · ' +
        (me.has_topics_enabled ? '已启用' : '请在 BotFather 的 Threads Settings 启用') +
        '\n/topic new <名称> · /topic list · /topic restore <完整会话 ID>'};
    }
    const reference = /^restore\s+(\S+)$/u.exec(args)?.[1];
    if (reference && thread) return im.resume(agent.id,reference,{fromTopic:true});
    const name = /^new\s+(.{1,80})$/u.exec(args)?.[1];
    if (!name && args !== 'list') return {kind:'error',text:'用法 · /topic new <名称>、/topic list、/topic status 或在私聊话题内 /topic restore <完整会话 ID>。'};
    const store = privateTopics(ctx,message.chat.bot,chatId,owner);
    if (!name) return {kind:'success',text:store.list().map(row=>
      (row.id==='pending' ? '待核对' : row.id)+' · '+row.name).join('\n') ||
      '尚无已创建的话题。用 /topic new <名称> 创建。'};
    return store.create(api,name,message.key,allowed);
  };
}

const OWNER = 'assistant-native-im';

/** Derive choices from hydrated DSH IM metadata, never from a supplied chat
 * address or a saved topic. Multiple threads in a private chat share a target.
 * @param {any} ctx @param {Map<string,Api>} connections */
export function privateTopicTargets(ctx,connections) {
  /** @type {Map<string,{bot:string,chatId:string,api:Api,store:ReturnType<typeof privateTopics>}>} */
  const choices = new Map();
  const native = ctx.get('assistantNativeIm');
  if (!native || !ctx.get('assistantRuntime')) return choices;
  const im = ctx.get('im');
  for (const record of im.sessions.list({owner:OWNER})) {
    const {meta,chat} = record;
    if (record.owner !== OWNER || record.parent || meta?.preparing || !chat) continue;
    const imChat = im.chat?.(chat);
    const isThread = meta.chatType === 'thread';
    const isDirect = meta.chatType === 'direct' || (isThread &&
      (imChat?.ref?.parent?.type === 'direct' || im.chat?.(imChat?.parent)?.ref?.type === 'direct'));
    if (!isDirect) continue;
    const {bot,source,senderId} = meta;
    const chatId = isThread ? (meta.parentChatId ?? imChat?.ref?.parent?.id) : meta.chatId;
    const api = connections.get(bot);
    if (!api || !/^telegram:[1-9]\d*$/u.test(bot) || !chatId ||
        chatId !== senderId || !/^[1-9]\d*$/u.test(chatId) || !Number.isSafeInteger(Number(chatId))) continue;
    if (!isThread && chat !== bot+'|'+chatId) continue;
    const ref = imChat?.ref ?? (isThread
      ? {id:meta.chatId,type:'thread',parent:{id:chatId,type:'direct'},rootMessageId:meta.rootMessageId}
      : {id:chatId,type:'direct'});
    const trigger={chat:imChat ?? {bot,source,key:chat,ref},sender:{id:senderId}};
    if (!native.canNotify(record.sessionId,trigger)) continue;
    const id = createHash('sha256').update(JSON.stringify([source,bot,chatId,senderId])).digest('hex');
    choices.set(id,{bot,chatId,api,store:privateTopics(ctx,bot,chatId,senderId)});
  }
  return choices;
}

/** Only Telegram service events for an existing admitted direct chat can
 * supply a title. Never send these events to an agent or infer a title from text.
 * @param {any} ctx @param {Map<string,Api>} connections @param {Api} api @param {any} message */
export function observePrivateTopic(ctx,connections,api,message) {
  const name = message.forum_topic_created?.name ?? message.forum_topic_edited?.name;
  const thread = message.message_thread_id;
  if (message.chat?.type !== 'private' || message.from?.is_bot || message.from?.id !== message.chat.id ||
      !Number.isSafeInteger(thread) || thread <= 0 || typeof name !== 'string' || !name.trim()) return;
  for (const target of privateTopicTargets(ctx,connections).values()) {
    if (target.api === api && target.chatId === String(message.chat.id)) {
      target.store.observe(String(thread),name);
      break;
    }
  }
}

/** Shared by admitted IM commands and the owner's Web controls. Both use
 * the already-connected bot and recheck their own live grant after getMe.
 * @param {any} ctx @param {string} bot @param {string} chatId @param {string} owner */
function privateTopics(ctx,bot,chatId,owner) {
  const appId = bot.slice('telegram:'.length);
  const file = join(ctx.get('assistantRuntime').dshHome,'assistant','telegram',appId,'topics.json');
  /** @returns {Topics} */
  function read() {
    if (!existsSync(file)) return {version:1,entries:{}};
    const data = /** @type {Topics} */ (JSON.parse(readFileSync(file,'utf8')));
    if (data.version !== 1 || !data.entries || typeof data.entries !== 'object' || Array.isArray(data.entries)) {
      throw Error('Telegram 话题记录不可读，请先核对。');
    }
    return data;
  }
  function list() {
    return Object.values(read().entries).filter(row=>row.chatId===chatId && row.owner===owner)
      .map(({id,name})=>({id,name}));
  }
  /** @param {string} id */
  const observedKey = id=>JSON.stringify(['observed',chatId,owner,id]);
  /** @param {string} id @param {string} name */
  function observe(id,name) {
    const state = read();
    const existing = Object.values(state.entries).find(row=>row.chatId===chatId && row.owner===owner && row.id===id);
    if (existing?.name === name) return;
    if (existing) existing.name = name;
    else state.entries[observedKey(id)] = {chatId,owner,id,name};
    writeJsonAtomicSync(file,state);
  }
  /** @param {Api} api @param {string} name @param {string} requestId @param {()=>boolean} allowed */
  async function create(api,name,requestId,allowed) {
    const me = await api.getMe();
    if (!me.has_topics_enabled) return {kind:'error',text:'请先在 BotFather 的 Threads Settings 启用私聊话题。'};
    if (!allowed()) return {kind:'error',text:'当前入口已变更，未创建话题。'};
    // Synchronously reserve by request key before the first
    // publication. Re-read after each await so other chats' writes survive.
    const state = read();
    const key = JSON.stringify([chatId,owner,requestId]);
    const old = state.entries[key];
    const pending = {kind:'error',text:'话题创建结果待核对，请先检查 Telegram 话题列表。'};
    if (old) return old.id === 'pending' ? pending : {kind:'success',text:'已创建话题 · '+old.name+' · '+old.id};
    state.entries[key] = {chatId,owner,name,id:'pending'};
    writeJsonAtomicSync(file,state);
    let topic;
    try { topic = await api.createForumTopic({chatId:Number(chatId),name}); }
    catch (error) {
      if (/** @type {any} */ (error)?.published !== 'no') return pending;
      const current = read();
      delete current.entries[key];
      writeJsonAtomicSync(file,current);
      return {kind:'error',text:'Telegram 已拒绝创建话题，请检查私聊话题设置。'};
    }
    if (!Number.isSafeInteger(topic?.message_thread_id) || topic.message_thread_id <= 0) return pending;
    const current = read();
    // A service event may already have described this exact returned ID.
    // Do not infer the outcome of any other pending request from its title.
    const id = String(topic.message_thread_id);
    const observed = observedKey(id);
    current.entries[key] = current.entries[observed] ?? {chatId,owner,name,id};
    delete current.entries[observed];
    writeJsonAtomicSync(file,current);
    return {kind:'success',text:'已创建话题 · '+name+' · '+topic.message_thread_id+'\n进入话题后用 /agent 选择角色。'};
  }
  return {list,create,observe};
}
