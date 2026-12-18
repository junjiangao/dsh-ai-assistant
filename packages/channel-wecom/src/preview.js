import { createProgress } from '@junjiangao/assistant-native-im/progress';
import { randomUUID } from 'node:crypto';
import { splitTextByBytes } from './render.js';

/** @typedef {ReturnType<typeof import('./bot-transport.js').createWecomBotTransport>} Bot */
/** @typedef {import('./config.js').WecomConfig} Config */
/** @typedef {{key:string,chat:{bot:string,ref:{id:string}},sender:{id:string}}} Trigger */
/** @typedef {{reply:string,progress?:string,replies?:string,steps?:string}} Display */
/** @typedef {{bot:Bot,botId:string,key:string,chat:string,reply:NonNullable<ReturnType<Bot['claim']>>,policy:Display,
 *   progress?:ReturnType<typeof createProgress>,previous?:string,muted?:boolean,canPublish:()=>boolean,
 *   deadline?:NodeJS.Timeout,sealing?:Promise<void>}} State */

/** Mirror DSH activity into an ephemeral WeCom bot reply. No second turn
 * queue, no direct publication of the final answer, and no private reasoning.
 * @param {(trigger:Trigger,defaults:Display)=>Display} [settings] */
export function createPreviews(settings = (_, defaults) => defaults) {
  /** @type {Map<string,{bot:Bot,config:Config}>} */
  const bots = new Map();
  /** @type {Map<string,State>} */
  const turns = new Map(), edits = new Map();
  /** @param {Trigger} trigger @param {number} turn @param {string} sessionId */
  const keyOf = (trigger, turn, sessionId) => JSON.stringify([trigger.key, turn, sessionId]);

  /** @param {string} key @param {State} state @param {string} text */
  async function write(key,state,text) {
    if (state.previous===text) return;
    if (!state.previous) {
      // Leave 15 s of the six-minute stream to close the preview. This is
      // never a final answer; a later DSH publication uses the original chat.
      state.deadline = setTimeout(() => {
        if (turns.get(key) !== state) return;
        state.sealing = Promise.resolve(state.progress?.stop()).then(async () => {
          if (state.previous && !state.muted && state.reply.active() && state.canPublish()) {
            await state.reply.frame(state.policy.progress === 'off' ? state.previous : '处理仍在进行，结果将在完成后发送。',true);
          }
        }).catch(() => {});
      },345000).unref();
    }
    state.previous = text;
    try { await state.reply.frame(text,false); }
    catch { state.muted=true; }
  }

  /** @param {{sessionId:string,turn:number,trigger:Trigger,activity:{segments:readonly import('@junjiangao/assistant-native-im/progress').Segment[],startedAt?:number},change?:string,canPublish:()=>boolean}} input */
  function preview({sessionId, turn, trigger, activity, change, canPublish}) {
    const connection = bots.get(trigger.chat.bot);
    if (!connection || !canPublish()) return;
    const key = keyOf(trigger, turn, sessionId);
    let state = turns.get(key);
    if (!state) {
      const {bot,config} = connection;
      const policy = settings(trigger, {reply:config.streaming === 'off' ? 'final' : config.streaming,
        progress:config.showThinking ? 'on' : 'off'});
      if (policy.reply === 'final') return;
      const reply = bot.claim(trigger);
      if (!reply) return;
      state = {bot,botId:trigger.chat.bot,key,reply,chat:trigger.chat.ref.id,policy,canPublish};
      turns.set(key,state);
    }
    if (state.muted || state.sealing || !state.reply.active()) return;
    const current=state;
    current.progress ??= createProgress(current.policy,
      ()=>turns.get(key)===current && !current.sealing && !current.muted && current.reply.active() && current.canPublish(),
      text=>write(key,current,splitTextByBytes(text,connection.config.maxTextBytes)[0]));
    return current.progress.update(activity,change);
  }

  /** @param {Trigger} trigger @param {number} turn @param {string} sessionId @param {boolean} final */
  async function close(trigger,turn,sessionId,final) {
    const key = keyOf(trigger,turn,sessionId);
    const state = turns.get(key);
    if (!state) {
      // DSH checks the live source again between rendering and publication.
      if (!final) for (const [id,pending] of edits) if (pending.key === key) edits.delete(id);
      return;
    }
    turns.delete(key);
    clearTimeout(state.deadline);
    if (state.sealing) return await state.sealing;
    await state.progress?.stop();
    if (state.muted || !state.reply.active()) return;
    if (!final) {
      if (state.previous && state.canPublish()) await state.reply.frame('此处的流式回复已结束。', true).catch(() => {});
      return;
    }
    const wecomEdit = randomUUID();
    edits.set(wecomEdit,state);
    if (edits.size > 1024) edits.delete(edits.keys().next().value ?? '');
    return {wecomEdit};
  }

  return {
    preview,
    /** @param {Trigger} trigger */
    capable:trigger => bots.has(trigger.chat.bot),
    /** @param {Trigger} trigger @param {number} turn @param {string} sessionId */
    finish:(trigger,turn,sessionId) => close(trigger,turn,sessionId,true),
    /** @param {Trigger} trigger @param {number} turn @param {string} sessionId */
    cancel:(trigger,turn,sessionId) => close(trigger,turn,sessionId,false),
    /** @param {string} appId @param {Bot} bot @param {Config} config */
    connect(appId,bot,config) {
      const id = 'wecom:' + appId;
      bots.set(id,{bot,config});
      return () => {
        if (bots.get(id)?.bot === bot) bots.delete(id);
        for (const table of [turns,edits]) for (const [key,state] of table) if (state.bot === bot) {
          void state.progress?.stop();
          clearTimeout(state.deadline);
          table.delete(key);
        }
      };
    },
    /** @param {string|undefined} id @param {Bot} bot @param {string} chat */
    consume(id,bot,chat) {
      if (!id) return;
      const state = edits.get(id);
      if (!state || state.bot !== bot || state.chat !== chat || !state.reply.current()) return;
      edits.delete(id);
      return {
        /** @param {string} chunk */
        async finish(chunk) {
          if (state.muted || !state.reply.active()) return;
          try { return await state.reply.frame(chunk,true); }
          catch (error) {
            const failure = /** @type {any} */ (error);
            if (failure?.published !== 'no' || Number.isFinite(failure.retryAfterMs) || !state.reply.current()) throw error;
            state.muted = true;
          }
        },
        restoreOnRateLimit() {
          if (state.reply.current() && bots.get(state.botId)?.bot === bot) edits.set(id,state);
        }
      };
    }
  };
}
