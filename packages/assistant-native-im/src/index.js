import { createHash } from 'node:crypto';
import { defaultWorkspaceTitle, ensureWorkspace } from '@junjiangao/assistant-runtime/workspace';
import { visibleText, stopNotice } from '@junjiangao/assistant-runtime/turn';

export const name = 'assistant-native-im';
export const inject = ['assistantStartup', 'im', 'imConnector'];

const OUTPUT = 'assistant-final';
const publicationTools = new Set(['im_send', 'im_reply', 'im_send_file']);

/** The connector provisions all bots. DSH owns admission, commands, sessions,
 * approvals and publication. Web-created dispatchers keep the stock IM tools.
 * @param {any} ctx */
export function apply(ctx) {
  ctx.on('agent/created', async (/** @type {any} */ {agent}) => {
    const sessionId = agent.session.id;
    const record = ctx.im.sessions.get(sessionId);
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
  const currentTrigger = observeTurns(ctx);
  /** Delayed tasks carry their original destination; never infer it from the current turn.
   * @param {string} sessionId @param {any} trigger */
  const canNotify = (sessionId, trigger) => !!trigger && currentSource(ctx, sessionId, trigger, 'notify');
  ctx.provide('assistantNativeIm', {output:OUTPUT, currentTrigger, canNotify});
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
  const {source, bot, key, ref} = trigger.chat;
  const live = ctx.im.sessions.get(sessionId);
  if (live?.owner !== 'dispatcher' || live.key !== 'im:dispatcher:' + source) return false;
  const current = ctx.im.sources.get(source);
  if (!current?.dispatch || current.bot !== bot) return false;
  if (mode !== 'read' && !current.writable) return false;
  if (mode === 'final' && (live.output !== OUTPUT || current.dispatch.output !== OUTPUT)) return false;
  if (current.users.length && !current.users.includes(trigger.sender.id)) return false;
  if (current.chats.length && !current.chats.includes(ref.id)) return false;
  if (!live.bindings.some((/** @type {any} */ binding) => binding.chat === key &&
      (binding.thread === undefined || binding.thread === trigger.thread?.id) && (mode === 'read' || binding.writable))) return false;
  return ctx.imConnector.list().some((/** @type {any} */ entry) =>
    entry.enabled && entry.satoriId === bot && source === 'im-connector:' + entry.id);
}

/** A live claim is valid for tools only until turn/end. A selected renderer
 * may settle later on DSH's output queue; only retain its committed text.
 * @param {any} ctx */
function observeTurns(ctx) {
  /** @typedef {{turn:number, expected:string, claimed?:boolean, published?:boolean, text?:string, reason?:string}} Turn */
  /** @type {Map<string,Turn>} */
  const active = new Map();
  /** @type {Map<string,Turn>} */
  const turns = new Map();
  ctx.on('session/event', (/** @type {any} */ session, /** @type {any} */ {type,data}) => {
    if (data?.turn === undefined) return;
    const key = session.id + ':' + data.turn;
    if (type === 'turn/start') {
      const record = ctx.im.sessions.get(session.id);
      if (record?.owner !== 'dispatcher') return;
      const trigger = ctx.im.sessions.trigger(session.id);
      if (!trigger) return;
      const state = {turn:data.turn, expected:inboxId(session.id, trigger.key)};
      active.set(session.id, state);
      if (record.output === OUTPUT && record.bindings.some((/** @type {any} */ binding) =>
        binding.writable && binding.chat === trigger.chat.key)) turns.set(key, state);
      return;
    }
    if (type === 'turn/end') active.delete(session.id);
    const state = turns.get(key);
    if (!state) return;
    if (type === 'tool/call' && publicationTools.has(data.name)) state.published = true;
    if (type === 'assistant/message') state.text = data.interrupted ? '' : visibleText(data.message.content);
    if (type === 'turn/end') state.reason = data.reason.kind;
  }, {global:true});
  ctx.on('agent/inbox/claimed', (/** @type {any} */ {agent, turn, message}) => {
    const state = active.get(agent.session.id);
    if (state && state.turn === turn) {
      state.claimed = state.claimed !== false && message.source?.kind === 'im' && message.id === state.expected;
    }
  }, {global:true});
  ctx.on('agent/disposed', (/** @type {any} */ {agent}) => { active.delete(agent.session.id); }, {global:true});

  ctx.effect(() => ctx.im.outputs.register({
    id: OUTPUT,
    begin(/** @type {any} */ {session, trigger, turn}, /** @type {any} */ io) {
      return {
        update() {},
        async end() {
          const key = session.sessionId + ':' + turn;
          const state = turns.get(key);
          turns.delete(key);
          if (!state?.claimed || !state.reason || state.published || !trigger || trigger.chat.key !== io.chat ||
              state.expected !== inboxId(session.sessionId, trigger.key) || !currentSource(ctx, session.sessionId, trigger, 'final')) return;
          const text = state.reason === 'completed' ? state.text : stopNotice(state.reason);
          if (!text?.trim()) return;
          // ImOutputIO.send has no operationId in rc.1. Use the same bound
          // destination and the native receipt-aware sender, never a retry path.
          const quote = ctx.im.history.get(trigger.key)?.chat.key === io.chat ? trigger.key : undefined;
          if (!quote && !trigger.thread?.id && ctx.im.sessions.trigger(session.sessionId)?.key !== trigger.key) return;
          const outcome = await ctx.im.send(io.chat, text, {
            session:session.sessionId, operationId:OUTPUT + ':' + key,
            ...(quote ? {quote} : {}), ...(trigger.thread?.id ? {thread:trigger.thread.id} : {})
          });
          if (outcome.status !== 'confirmed') {
            ctx.logger.warn('原生 IM 终稿未确认：%s (%s)，请核对原会话，不自动重发。', key, outcome.status);
          }
        }
      };
    }
  }), 'assistant-native-im: output');

  /** @param {string} sessionId */
  return function currentTrigger(sessionId) {
    const state = active.get(sessionId);
    if (!state?.claimed) return;
    const message = ctx.im.sessions.trigger(sessionId);
    if (message && inboxId(sessionId, message.key) === state.expected && currentSource(ctx, sessionId, message, 'read')) return message;
  };
}
