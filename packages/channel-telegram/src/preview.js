import { createProgress } from '@junjiangao/assistant-native-im/progress';
import { randomInt, randomUUID } from 'node:crypto';
import { createTelegramBudget } from './budget.js';
import { threadForAction, threadForSend } from './normalize.js';

/** @typedef {ReturnType<typeof import('./transport.js').createHttpTransport>} Api */
/** @typedef {{transport?:'auto'|'mtproto'|'bot-api',streaming?:'auto'|'edit'|'off',reaction?:boolean,showThinking?:boolean,groupTrigger?:'mention'|'all'|'off'|'legacy',proxy?:string,markdown?:boolean,commandMenuCleanup?:string}} TelegramOptions */
/** @typedef {{key:string,chat:{bot:string,key:string,ref:{type:string,id:string,parent?:{id:string,type:string},rootMessageId?:string}},referrer?:{message?:string}}} Trigger */
/** @typedef {{sessionId:string,turn:number,trigger:Trigger,activity:{segments:readonly import('@junjiangao/assistant-native-im/progress').Segment[],startedAt?:number},change:string,canPublish:()=>boolean}} PreviewUpdate */
/** @typedef {{reply:string,progress?:string,replies?:string,typing?:string,steps?:string,anchor?:string}} Display */
/** @typedef {{api:Api,options:TelegramOptions,budget:ReturnType<typeof createTelegramBudget>,reactions:Set<()=>Promise<void>>}} Connection */
/** @typedef {{bot:Connection, chatId:number,thread?:string,trigger:Trigger, display:Display, draft?:number, messageId?:number,
 * clearReaction?:()=>Promise<void>, progress?:ReturnType<typeof createProgress>, previous?:string, closed?:boolean, muted?:boolean, typing?:boolean, timer?:NodeJS.Timeout, canPublish:()=>boolean}} Preview */

/** @param {Trigger} trigger */
function originalId(trigger) {
  const id = trigger.referrer?.message;
  const parent=trigger.chat.ref.type==='thread' ? trigger.chat.ref.parent : trigger.chat.ref;
  if (!parent) return;
  const prefix=parent.id+':';
  if (!id?.startsWith(prefix)) return;
  const n = id.slice(prefix.length);
  if (/^[1-9]\d*$/u.test(n) && Number.isSafeInteger(Number(n))) return n;
}

/** These are adapter-private, non-replayable Telegram previews. A preview
 * does not write IM history: the native IM send records the *final* content
 * and its real platform id, even when Telegram edited an existing message.
 * @param {(trigger:Trigger, defaults:Display)=>Display} [settings] */
export function createPreviews(settings = (_, defaults) => defaults) {
  /** @type {Map<string,Connection>} */
  const connections = new Map();
  /** @type {Map<string,Preview>} */
  const turns = new Map();
  /** @type {Map<string,{bot:Connection,key:string,trigger:Trigger,chatId:number,thread?:string,messageId:number}>} */
  const edits = new Map();
  /** @param {Trigger} trigger @param {number} turn @param {string} sessionId */
  const keyOf = (trigger, turn, sessionId) => JSON.stringify([trigger.chat.bot, trigger.key, turn, sessionId]);
  /** @param {Preview} state */
  const allowed = state => !state.closed && connections.get(state.trigger.chat.bot) === state.bot && state.canPublish();

  /** The transient reaction is independent of the body queue. Only the
   * connection that put it there may remove it, after the add settles.
   * @param {Preview} state @param {number} messageId */
  function react(state,messageId) {
    const {bot,chatId} = state;
    let added = false;
    const opening = Promise.resolve().then(async()=>{
      if (!allowed(state)) return;
      added = true;
      await bot.api.setMessageReaction({chatId,messageId,emoji:'👀'});
    }).catch(()=>{});
    /** @type {Promise<void>|undefined} */
    let closing;
    const clear = () => closing ??= opening.then(async()=>{
      const live = connections.get(state.trigger.chat.bot);
      if (added && (!live || live === bot)) await bot.api.setMessageReaction({chatId,messageId,emoji:null});
    }).catch(()=>{}).finally(()=>{bot.reactions.delete(clear);});
    bot.reactions.add(clear);
    state.clearReaction = clear;
  }

  /** @param {Preview} state */
  function typing(state) {
    if (!allowed(state)) { clearInterval(state.timer); return; }
    if (state.typing) return;
    state.typing = true;
    void state.bot.budget.run(String(state.chatId),'typing',async()=>{
      if (allowed(state)) await state.bot.api.sendChatAction({chatId:state.chatId,threadId:threadForAction(state.thread)});
    }).catch(()=>{}).finally(()=>{state.typing=false;});
  }

  /** @param {Preview} state @param {string} text */
  async function update(state, text) {
    const {bot:{api}, trigger, chatId, thread, display} = state;
    const isDirect = trigger.chat.ref.type === 'direct' || (trigger.chat.ref.type === 'thread' && trigger.chat.ref.parent?.type === 'direct');
    const threadId = threadForSend(thread, isDirect);
    if (state.draft) {
      try {
        const result = await api.sendMessageDraft({chatId, threadId, draftId:state.draft, text});
        if (result === true) return;
        if (result !== false) { state.muted = true; return; }
        state.draft = undefined;
      } catch (error) {
        const failure = /** @type {any} */ (error);
        if (failure?.published !== 'no' || ![400,404].includes(failure.telegramCode)) throw error;
        state.draft = undefined;
      }
    }
    if (!allowed(state)) return;
    if (state.messageId) {
      await api.editMessageText({chatId, messageId:state.messageId, text});
      return;
    }
    const sent = await api.sendMessage({chatId, threadId, text, replyTo:display.anchor === 'off' ? undefined : originalId(trigger)});
    if (!Number.isSafeInteger(sent?.message_id) || sent.message_id <= 0) state.muted = true;
    else state.messageId = sent.message_id;
  }

  /** @param {PreviewUpdate} input */
  function preview({sessionId, turn, trigger, activity, change, canPublish}) {
    const bot = connections.get(trigger.chat.bot);
    if (!bot || !canPublish()) return;
    const key = keyOf(trigger, turn, sessionId);
    let state = turns.get(key);
    if (!state) {
      const parent=trigger.chat.ref.type==='thread' ? trigger.chat.ref.parent : trigger.chat.ref;
      if (!parent) return;
      const chatId=Number(parent.id);
      const thread=trigger.chat.ref.type==='thread' ? trigger.chat.ref.rootMessageId : undefined;
      if (!Number.isSafeInteger(chatId) || !chatId || (thread && !(Number(threadForAction(thread)) > 0))) return;
      const display = settings(trigger, {reply:bot.options.streaming === 'off' ? 'final' : 'stream',
        progress:bot.options.showThinking === false ? 'off' : 'on'});
      const draft = parent.type === 'direct' && bot.options.streaming !== 'edit' ? randomInt(1, 0x7fffffff) : undefined;
      state = {bot, chatId, thread, trigger, display, draft, canPublish};
      turns.set(key,state);
      if (display.typing !== 'off') {
        typing(state);
        state.timer = setInterval(typing, 4000, state);
        state.timer.unref();
      }
      const messageId = Number(originalId(trigger));
      if (bot.options.reaction !== false && messageId) react(state,messageId);
    }
    // 入站只贴回执并启动 typing，正文草稿由真实活动驱动。
    if (change === 'inbox' || change === 'queued' || change === 'claimed') return;
    const current=state;
    current.progress ??= createProgress(current.display,()=>!current.muted && allowed(current),async (text,body)=>{
      const value=(body ? '⏳ ' : '')+text.slice(0,4090).replace(/[\uD800-\uDBFF]$/u,'');
      // 截断后相同的正文不能重复编辑，避免 Telegram 拒绝后停掉后续进度。
      if (current.previous===value) return;
      await current.bot.budget.run(String(current.chatId),'preview',async()=>{
        if (!allowed(current)) return;
        await update(current,value);
        current.previous=value;
      });
    });
    return current.progress.update(activity,change);
  }

  /** @param {Trigger} trigger @param {number} turn @param {string} sessionId @param {boolean} final */
  async function close(trigger,turn,sessionId,final) {
    const key = keyOf(trigger,turn,sessionId);
    const state = turns.get(key);
    if (!state) {
      if (!final) for (const [token,pending] of edits) {
        if (pending.trigger === trigger && pending.key === key) {
          edits.delete(token);
          await pending.bot.api.deleteMessage({chatId:pending.chatId,messageId:pending.messageId}).catch(()=>{});
        }
      }
      return;
    }
    turns.delete(key);
    state.closed = true;
    clearInterval(state.timer);
    void state.clearReaction?.();
    await state.progress?.stop();
    if (!state.messageId || connections.get(trigger.chat.bot) !== state.bot) return;
    if (!final) {
      await state.bot.api.deleteMessage({chatId:state.chatId,messageId:state.messageId}).catch(()=>{});
      return;
    }
    // The opaque capability belongs to one connection, trigger and topic. It
    // must not be possible to edit an arbitrary id supplied in a referrer.
    const telegramEdit = randomUUID();
    edits.set(telegramEdit,{key,bot:state.bot,trigger,chatId:state.chatId,thread:state.thread,messageId:state.messageId});
    if (edits.size > 1024) edits.delete(edits.keys().next().value ?? '');
    return {...trigger.referrer,telegramEdit};
  }

  return {
    preview,
    /** @param {Trigger} trigger @param {number} turn @param {string} sessionId */
    finish:(trigger,turn,sessionId)=>close(trigger,turn,sessionId,true),
    /** @param {Trigger} trigger @param {number} turn @param {string} sessionId */
    cancel:(trigger,turn,sessionId)=>close(trigger,turn,sessionId,false),
    /** @param {string} appId @param {Api} api @param {TelegramOptions} options */
    attach(appId,api,options,budget=createTelegramBudget()) {
      const id = 'telegram:' + appId;
      /** @type {Connection} */
      const bot = {api,options,budget,reactions:new Set()};
      connections.set(id,bot);
      return () => {
        if (connections.get(id) === bot) connections.delete(id);
        for (const [key,state] of turns) if (state.bot === bot) {
          clearInterval(state.timer);
          void state.progress?.stop();
          state.closed = true;
          turns.delete(key);
        }
        for (const [key,state] of edits) if (state.bot === bot) edits.delete(key);
        return Promise.allSettled([...bot.reactions].map(clear=>clear()));
      };
    },
    /** @param {Api} api @param {string} token @param {number} chatId @param {string|undefined} thread */
    consume(api,token,chatId,thread) {
      const state = edits.get(token);
      if (state?.bot.api !== api || state.chatId !== chatId || state.thread !== thread) return;
      edits.delete(token);
      return {messageId:state.messageId, restoreOnRateLimit() {
        if (connections.get(state.trigger.chat.bot) === state.bot) edits.set(token,state);
      }};
    }
  };
}
