import { admitted, installRouting, matches, OWNER } from './routing.js';
import { installImCommands,inputMode,effectiveDisplay,notifyDefault,renderTurn } from './commands.js';
import { installLateQuestionDelivery } from './late-question-delivery.js';
import { installImInteractions } from './interactions.js';
import { installImDeliveryStatus } from './delivery-status.js';
import { installGroupRouting } from './group-routing.js';
import { registerEntrySettings } from './settings-web.js';
import { observePublications } from './output-publications.js';
import { collectPresented } from './presented-files.js';
import { installGoalOrigin } from './goal-origin.js';
import { installImSessionTitle } from './session-title.js';
import { connectorSnapshot } from './connector-health.js';
import { createHash } from 'node:crypto';
import { scheduleReceipt } from '@junjiangao/assistant-runtime/schedule-source';
import { h, Status } from '@deepseek-ai/cordis-plugin-im-core';
import { defaultWorkspaceTitle, ensureWorkspace } from '@junjiangao/assistant-runtime/workspace';
import { visibleText, stopNotice } from '@junjiangao/assistant-runtime/turn';

export const name = 'assistant-native-im';
export const inject = ['assistantStartup', 'im', 'imConnector', 'assistantRoles'];

const OUTPUT = 'assistant-final';

/** The connector provisions all bots. DSH owns admission, commands, sessions,
 * approvals and publication. Web-created dispatchers keep the stock IM tools.
 * @param {any} ctx @param {{sessionIdleTimeoutMs?:number,groupRouting?:unknown}} [config] */
export function apply(ctx,config = {}) {
  installImSessionTitle(ctx);
  const heartbeat = ctx.get('assistantRuntime')?.daemon?.heartbeat;
  if (heartbeat?.observe) ctx.effect(()=>heartbeat.observe('im',()=>connectorSnapshot(ctx.imConnector)));
  ctx.on('agent/created', async (/** @type {any} */ {agent}) => {
    const sessionId = agent.session.id;
    const record = ctx.im.sessions.get(sessionId);
    if (record?.owner === OWNER) {
      const {roleId,persona,name} = record.meta;
      await ctx.get('assistantRoles').workspaces.record(sessionId,{id:roleId,persona,name},record.composition.cwd,
        {preset:record.composition.agentPreset});
      return;
    }
    if (record?.owner !== 'dispatcher') return;
    const registry = ctx.get('workspaceRegistry');
    if (!registry) return;
    const cwd = record.composition.cwd;
    try {
      const title = defaultWorkspaceTitle({cwd});
      const {workspace} = await ensureWorkspace({registry, workspaceDir:cwd, title});
      await workspace?.attachSession(sessionId);
    } catch {
      ctx.logger.warn('原生 IM 会话 %s 未能关联 Web 工作区，不重建会话。', sessionId);
    }
  }, {global:true});
  /** Delayed tasks carry their original destination; never infer it from the current turn.
   * @param {string} sessionId @param {any} trigger */
  const canNotify = (sessionId, trigger) => !!trigger && currentSource(ctx, sessionId, trigger, 'notify');
  const groupDecision=installGroupRouting(ctx,config.groupRouting);
  const acceptCommand=(/** @type {any} */ event)=> !event.message?.sender?.self &&
    !!admitted(ctx,event.message)?.writable && groupDecision(event)!==false;
  /** @type {ReturnType<typeof installImDeliveryStatus>} */
  let publish=Object.assign(async()=>undefined,{pendingCount:()=>0});
  /** @type {ReturnType<typeof installGoalOrigin>} */
  let findGoal=()=>undefined;
  let hasQuestions=(/** @type {string} */ _id)=>false;
  const {currentTrigger,hasPending}=observeTurns(ctx,input=>publish(input),(agent,source)=>findGoal(agent,source));
  installImCommands(ctx);
  registerEntrySettings(ctx);
  const routing=installRouting(ctx,{sessionIdleTimeoutMs:config.sessionIdleTimeoutMs,hasPending,
    hasUnsettled:id=>publish.pendingCount(id)>0 || hasQuestions(id),inputMode,groupDecision});
  findGoal=installGoalOrigin(ctx,routing.commandTrigger,canNotify);
  // Prepend after routing so /delivery inspects the recorded receipt without creating a new session.
  publish=installImDeliveryStatus(ctx,canNotify,acceptCommand);
  ctx.provide('assistantNativeIm', {
    connectorReady(/** @type {any} */ trigger) {
      const source=trigger.chat.source;
      if (!source.startsWith('im-connector:')) return true;
      const state=ctx.imConnector.state(source.slice('im-connector:'.length));
      return state.kind==='running' && state.status===Status.ONLINE;
    },
    output:OUTPUT,currentTrigger,canNotify,inboxId,...routing,pendingDeliveryCount:publish.pendingCount,
    actionCard:(/** @type {string} */ text, /** @type {{id:string,label:string}[]} */ actions)=>
      h('message',h('p',text),h('button-group',...actions.map(({id,label})=>h('button',{type:'action',id},label)))),
    effectiveDisplay:(/** @type {any} */ message,/** @type {any} */ defaults)=>effectiveDisplay(ctx,message,defaults),
    notifyDefault:(/** @type {string} */ text,/** @type {string} */ operationId)=>notifyDefault(ctx,text,operationId)
  });
  const answerLate=installLateQuestionDelivery(ctx,canNotify,publish);
  hasQuestions=installImInteractions(ctx,currentTrigger,canNotify,answerLate,acceptCommand);
}

/** rc.1 dispatcher uses message.key as delivery id. Match the actual inbox claim
 * (dsh-im/src/sessions.ts: deliveryMessageId), not just the cached trigger: a
 * follow-up from another chat may already have replaced it. No inbox writes.
 * @param {string} sessionId @param {string} messageKey */
function inboxId(sessionId, messageKey) {
  return 'im-' + createHash('sha256').update(sessionId + '|' + messageKey).digest('hex').slice(0, 32);
}

/** Require the current connector source, not an old generation or the home chat.
 * DSH send additionally enforces the current chat, binding and thread grants.
 * @param {any} ctx @param {string} sessionId @param {any} trigger @param {'read'|'notify'|'final'} mode */
function currentSource(ctx, sessionId, trigger, mode) {
  const {source, key} = trigger.chat;
  const live = ctx.im.sessions.get(sessionId);
  if (live?.sessionId !== sessionId) return false;
  // A delayed result keeps its recorded topic. A newer open binding for the
  // same chat may still publish into that topic: DSH accepts the explicit
  // thread on an open binding, and we never fall back to another topic.
  const openBinding = mode === 'notify' && live?.owner === OWNER &&
    live.bindings.some((/** @type {any} */ binding) =>
      binding.chat === key && binding.writable && binding.thread === undefined);
  if (!matches(live,trigger) && !openBinding &&
      (live?.owner !== 'dispatcher' || live.key !== 'im:dispatcher:' + source)) return false;
  const current = admitted(ctx,trigger);
  if (!current) return false;
  if (mode !== 'read' && !current.writable) return false;
  if (mode === 'final' && (live.output !== OUTPUT || current.dispatch.output !== OUTPUT)) return false;
  return live.bindings.some((/** @type {any} */ binding) => binding.chat === key &&
      (binding.thread === undefined || binding.thread === trigger.thread?.id) && (mode === 'read' || binding.writable));
}

/**
 * RC1 sessions.ts:125–128,539–569 sets trigger before entering the agent;
 * deliveredTo is committed after that call. The trigger is therefore valid
 * for an exact live claim, never as a guess for another queued input. After
 * restart (or another followup), require both the canonical retained message
 * and the native receipt for this precise session generation. No second inbox.
 * @param {any} ctx @param {string} id @param {any} message
 */
function claimedMessage(ctx,id,message) {
  if (message.source?.kind !== 'im' || message.source.form !== 'relay' || message.source.principal != null ||
      typeof message.id !== 'string') return;
  const {sessions,history} = ctx.im;
  const trigger = sessions.trigger(id);
  if (trigger && inboxId(id,trigger.key) === message.id)
    return trigger.via === 'platform' && trigger.sender.self === false ? trigger : undefined;
  const record = sessions.get(id);
  if (record?.owner !== OWNER || record.sessionId !== id || record.bindings.length !== 1 ||
      !history?.before || !sessions.deliveredTo) return;
  const [stored] = history.before(record.bindings[0].chat,Number.MAX_SAFE_INTEGER,1,
    (/** @type {any} */ row) => row.via === 'platform' && row.sender.self === false &&
      matches(record,row) && inboxId(id,row.key) === message.id);
  if (stored && sessions.deliveredTo(record.key,stored.key) === id) return stored;
}

/** @param {any} first @param {any} next */
function sameOrigin(first,next) {
  return first.chat.source === next.chat.source && first.chat.bot === next.chat.bot &&
    first.chat.key === next.chat.key && first.thread?.id === next.thread?.id && first.sender.id === next.sender.id;
}

/** A live claim is valid for tools only until turn/end. A selected renderer
 * may settle later on DSH's output queue; only retain its committed text.
 * @param {any} ctx
 * @param {(input:Parameters<ReturnType<typeof installImDeliveryStatus>>[0])=>ReturnType<ReturnType<typeof installImDeliveryStatus>>} publish
 * @param {ReturnType<typeof installGoalOrigin>} findGoal */
function observeTurns(ctx,publish,findGoal) {
  /** @typedef {{turn:number, preview?:{turn:number,cancel:()=>void}, origin?:any, current?:any, events:any[], incomplete?:boolean, mixed?:boolean, goalClaim?:{id:string,source:any,origin:any}, publications:ReturnType<typeof observePublications>, files:Set<string>, text?:string, reason?:string}} Turn */
  /** @type {Map<string,Turn>} */
  const active = new Map();
  /** @type {Map<string,Turn>} */
  const turns = new Map();
  // 入队时还没有宿主回合号。负数只用于本地预览，认领后沿用同一条平台回执。
  let sequence = 0;
  /** @type {Map<string,{id:string,claim:(state:Turn)=>void,cancel:()=>void}>} */
  const pending = new Map();
  /** @param {any} trigger */
  const external = trigger => ctx.imConnector.list().some((/** @type {any} */ row)=>
    row.externalTransport===true && row.satoriId===trigger.chat.bot && 'im-connector:'+row.id===trigger.chat.source);
  /** @param {string} id @param {any} message @param {boolean} queued */
  function acknowledge(id,message,queued) {
    const messageId = message.id;
    const trigger = ctx.im.sessions.trigger(id);
    if (!trigger || trigger.via!=='platform' || trigger.sender.self!==false ||
        message.source?.kind!=='im' || message.source.form!=='relay' || message.source.principal!=null ||
        inboxId(id,trigger.key)!==messageId || pending.has(messageId)) return;
    const platform = trigger.chat.bot.split(':',1)[0];
    const client = platform==='telegram' ? ctx.get('assistantTelegram') :
      platform==='wecom' ? ctx.get('assistantWecom') : undefined;
    if (!client?.preview || external(trigger) || !currentSource(ctx,id,trigger,'final')) return;
    const turn = --sequence;
    /** @type {Turn|undefined} */
    let owner;
    const canPublish = () => !external(trigger) && currentSource(ctx,id,trigger,'final') &&
      (!owner || (!owner.mixed && !owner.publications.attempted()));
    /** @param {string} change */
    const show = change => {
      try {
        void Promise.resolve(client.preview({sessionId:id,turn,trigger,change,activity:{segments:[]},canPublish})).catch(()=>{});
      } catch { /* 临时提示不可阻断宿主入队。 */ }
    };
    const cancel = () => {
      if (!owner) pending.delete(messageId);
      void Promise.resolve(client.cancel?.(trigger,turn,id)).catch(()=>{});
    };
    pending.set(messageId,{id,cancel,claim(state) {
      pending.delete(messageId);
      owner = state;
      state.preview = {turn,cancel};
      if (queued) show('claimed');
    }});
    show(queued ? 'queued' : 'inbox');
  }
  ctx.on('agent/inbox/discarded', (/** @type {any} */ {agent,message}) => {
    const entry = pending.get(message.id);
    if (entry && entry.id === agent.session.id) entry.cancel();
  }, {global:true});
  ctx.effect(()=>()=>{ for (const entry of pending.values()) entry.cancel(); });
  ctx.on('session/event', (/** @type {any} */ session, /** @type {any} */ {type,data}) => {
    if (type==='agent/inbox/spliced') {
      const running = active.has(session.id);
      if (running && data.target==='next-step') return;
      for (const message of data.inserted) {
        if (message.source?.kind==='im') {
          try { acknowledge(session.id,message,running || data.start>0); }
          catch { ctx.logger.warn('IM 入站提示不可用，继续处理消息'); }
        }
      }
      return;
    }
    if(type==='user/message') {
      const state=active.get(session.id);
      const claim=state?.goalClaim;
      if(state && claim && data?.id===claim.id && data.source?.kind==='goal' &&
          data.source.goalId===claim.source.goalId && data.source.revision===claim.source.revision &&
          data.source.round===claim.source.round && currentSource(ctx,session.id,claim.origin,'read')) {
        state.goalClaim=undefined;
        state.mixed=false;
        state.origin ??= claim.origin;
        state.current=claim.origin;
      }
    }
    if (data?.turn === undefined) return;
    const key = session.id + ':' + data.turn;
    if (type === 'turn/start') {
      const record = ctx.im.sessions.get(session.id);
      if (record?.owner !== 'dispatcher' && record?.owner !== OWNER) return;
      const trigger = ctx.im.sessions.trigger(session.id);
      // RC1 opens the renderer before inbox.claim. Its targetOf falls back
      // to a writable home when restarting with no in-memory trigger.
      const state = {turn:data.turn,publications:observePublications(),files:new Set(),events:[{type,data:{turn:data.turn}}]};
      active.set(session.id, state);
      if (record.output === OUTPUT && record.bindings.some((/** @type {any} */ binding) =>
        binding.writable && (trigger ? binding.chat === trigger.chat.key : binding.home))) turns.set(key,state);
      return;
    }
    if (type === 'turn/end') active.delete(session.id);
    const state = turns.get(key);
    if (!state) return;
    state.publications.observe(type,data);
    if(type==='deliverables/presented') collectPresented(data,state.files);
    if (type === 'assistant/message') state.text = data.interrupted ? '' : visibleText(data.message.content);
    if (type === 'turn/end') {
      state.reason = data.reason.kind;
      state.events.push({type,data:{turn:data.turn,reason:{kind:state.reason}}});
    } else if (['step/start','assistant/message','assistant/attempt','llm/retry-started'].includes(type)) {
      // A bounded display cache is not the final artifact. If it exceeds the
      // budget, use the full committed terminal text with no misleading usage footer.
      if (state.events.length>=512 || (type==='assistant/message' && (state.text?.length??0)>30000)) {
        state.incomplete=true;
        return;
      }
      const usage=data.usage ?? data.stream?.findLast?.((/** @type {any} */ row)=>row.type==='chunk' && row.chunk?.type==='usage')?.chunk?.usage;
      state.events.push({type,data:{turn:data.turn,step:data.step,usage,interrupted:data.interrupted,
        ...(type==='assistant/message' ? {message:{content:[{type:'text',text:state.text??''}]}} : {})}});
    }
  }, {global:true});
  ctx.on('agent/inbox/claimed', (/** @type {any} */ {agent, turn, message}) => {
    const id = agent.session.id;
    const state = active.get(id);
    const entry = pending.get(message.id);
    if (entry && entry.id===id && (!state || state.origin || state.mixed || state.turn!==turn ||
        turns.get(id+':'+turn)!==state)) entry.cancel();
    if (!state || state.turn !== turn || state.mixed) return;
    // Only RC1's committed setting notices and CHANGE are context, not
    // tasks. None of these can establish or replace a human claim.
    const source = message.source;
    if (source?.principal == null && (source?.kind === 'user-approval' ||
        (source?.kind === 'plan-mode' && source.form === 'notice') ||
        (source?.kind === 'schedule' && !scheduleReceipt(message)))) return;
    // If a host lookup fails, do not keep an earlier claim valid by accident.
    state.mixed = true;
    if(source?.kind==='goal') {
      const origin=findGoal(agent,source);
      if(origin && typeof message.id==='string' && (!state.origin || sameOrigin(state.origin,origin))) {
        state.goalClaim={id:message.id,source,origin};
      }
      return;
    }
    const input = claimedMessage(ctx,id,message);
    if (!input || !currentSource(ctx,id,input,'read') || (state.origin && !sameOrigin(state.origin,input))) {
      if (entry && entry.id===id && pending.has(message.id)) entry.cancel();
      return;
    }
    state.mixed = false;
    // Keep a single stable preview/receipt anchor across /steer. Tools and
    // questions see the latest *claimed* message, not another queued one.
    state.origin ??= input;
    state.current = input;
    if (entry && entry.id===id && pending.has(message.id)) {
      if (currentSource(ctx,id,input,'final') && !external(input)) entry.claim(state);
      else entry.cancel();
    }
  }, {global:true});
  ctx.on('agent/disposed', (/** @type {any} */ {agent}) => {
    active.delete(agent.session.id);
    for (const entry of pending.values()) if (entry.id===agent.session.id) entry.cancel();
  }, {global:true});

  ctx.effect(() => ctx.im.outputs.register({
    id: OUTPUT,
    begin(/** @type {any} */ {session, trigger:hint, turn}, /** @type {any} */ io) {
      const id = session.sessionId;
      const key = id + ':' + turn;
      const platform = (session.meta?.bot ?? hint?.chat.bot)?.split(':',1)[0];
      const service = platform === 'telegram' ? 'assistantTelegram' : platform === 'wecom' ? 'assistantWecom'
        : platform === 'discord' ? 'assistantDiscord' : undefined;
      // An external connector has no process-local preview handle. Never
      // borrow one from a direct account with the same platform/app id.
      const client=service && ctx.get(service);
      const localRenderer=()=> {
        const trigger=turns.get(key)?.origin;
        if (!client || !trigger || external(trigger)) return;
        return client;
      };
      const canPublish = () => {
        const state = turns.get(key);
        return !!state?.origin && !state.mixed && state.origin.chat.key === io.chat &&
          currentSource(ctx,id,state.origin,'final');
      };
      return {
        update(/** @type {any} */ activity, /** @type {any} */ change) {
          const trigger = turns.get(key)?.origin;
          const canPreview=()=>!!localRenderer() && canPublish() && !turns.get(key)?.publications.attempted();
          if (canPreview()) client?.preview?.({sessionId:id,turn:turns.get(key)?.preview?.turn ?? turn,trigger,activity,change,canPublish:canPreview});
        },
        async end() {
          const state = turns.get(key);
          if (!state) return;
          const previewTurn = state.preview?.turn ?? turn;
          try {
            const trigger = state.origin;
            if (!trigger) return;
            const renderer=localRenderer();
            if (!renderer) state.preview?.cancel();
            if (!canPublish()) return await renderer?.cancel?.(trigger,previewTurn,id);
            let policy;
            try { policy=effectiveDisplay(ctx,trigger,{}); }
            catch { policy={replies:'final',usage:'off'}; }
            const outcomePolicy=state.publications.outcome();
            const terminal = state.reason === 'completed' ? ((!state.incomplete && renderTurn(state.events,policy)) || state.text) : state.reason && stopNotice(state.reason);
            const text=outcomePolicy.send==='suppress' ? '' : outcomePolicy.send==='notice' ? outcomePolicy.notice ?? '' :
              [terminal,outcomePolicy.notice].filter(Boolean).join('\n\n');
            const files=state.reason==='completed' && outcomePolicy.send!=='notice' && !state.publications.attemptedFile() ? [...state.files] : [];
            if (!text?.trim() && !files.length) return await renderer?.cancel?.(trigger,previewTurn,id);
            const preview=outcomePolicy.send==='notice' || !text?.trim() ? (await renderer?.cancel?.(trigger,previewTurn,id), undefined)
              : await renderer?.finish?.(trigger,previewTurn,id);
            if (!canPublish()) return await renderer?.cancel?.(trigger,previewTurn,id);
            // ImOutputIO.send has no operationId in rc.1. Use the same bound
            // destination and the native receipt-aware sender, never a retry path.
            const anchor = ctx.get('assistantNativeIm')?.effectiveDisplay?.(trigger,{})?.anchor;
            const quote = anchor !== 'off' && ctx.im.history.get(trigger.key)?.chat.key === io.chat ? trigger.key : undefined;
            // An unquoted, unthreaded native send inherits the last trigger's
            // thread (send.ts:587–591), not its message key.
            if (!quote && !trigger.thread?.id && ctx.im.sessions.trigger(id)?.thread)
              return await renderer?.cancel?.(trigger,previewTurn,id);
            const outcome=await publish({sessionId:id,turn,trigger,text,files,quote,referrer:preview});
            if(outcome!=='confirmed')ctx.logger.warn('原生 IM 终稿未确认：%s (%s)，请核对原会话，不自动重发。',key,outcome);
          } finally { turns.delete(key); }
        }
      };
    }
  }), 'assistant-native-im: output');

  /** @param {string} sessionId */
  function currentTrigger(sessionId) {
    const state = active.get(sessionId);
    if (state?.current && !state.mixed && currentSource(ctx,sessionId,state.current,'read')) return state.current;
  };
  return {currentTrigger, hasPending:(/** @type {string} */ id) =>
    active.has(id) || [...turns.keys()].some(key => key.startsWith(id + ':'))};
}
