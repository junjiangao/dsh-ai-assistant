import { isDeepStrictEqual } from 'node:util';
import { ensureWorkspace, attachSessionWorkspace } from '@junjiangao/assistant-runtime/workspace';
import { readTurn, visibleSteps, stopNotice } from '@junjiangao/assistant-runtime/turn';
import { assertIndependent, OUTPUT } from './config.js';

export const name = 'assistant-native-im';
export const inject = ['assistantNativeAccess', 'im', 'imConnector', 'workspaceRegistry'];

/** @typedef {ReturnType<typeof import('./config.js').routeFor>} Route */

/** A changed allowlist must not inherit another user's dispatcher history.
 * @param {Route} route @param {any} bot */
function matches(route, bot) {
  return bot.enabled && bot.platform === route.platform && bot.appId === route.appId &&
    bot.satoriId === route.platform + ':' + route.appId &&
    isDeepStrictEqual(bot.options, route.options) && isDeepStrictEqual(bot.access, route.access);
}

/** @param {Route} route @param {any} message */
function admitted(route, message) {
  return message?.chat?.ref?.type === 'direct' && message.chat.ref.id === route.access.chats[0] &&
    message.chat.bot === route.platform + ':' + route.appId &&
    !message.sender.self && message.sender.id === route.access.users[0];
}

/** @param {any} ctx */
export function apply(ctx) {
  const {home, route} = ctx.assistantNativeAccess;
  const connector = ctx.imConnector;
  const bots = connector.list();
  const secret = process.env.DSH_NATIVE_IM_SECRET;
  delete process.env.DSH_NATIVE_IM_SECRET;
  if (bots.length > 1 || (bots.length && !matches(route, bots[0]))) {
    throw Error('原生 IM 已有不同的机器人、准入或会话配置；请停旧实例后使用独立目录');
  }
  if (!bots.length && !secret?.trim()) throw Error('原生 IM 首次启动需要 DSH_NATIVE_IM_SECRET');

  // One official dispatcher owns intake, delivery IDs, /new, /stop and /status.
  // Never forward direct messages into channel-core or create a second Web session.
  ctx.on('im/message', (/** @type {any} */ event, /** @type {Function} */ next) => {
    assertIndependent(home);
    return admitted(route, event.message) ? next() : {kind:'ignored'};
  }, {prepend:true, global:true});
  ctx.on('agent/created', async (/** @type {any} */ {agent}) => {
    const sessionId = agent.session.id;
    const record = ctx.im.sessions.get(sessionId);
    if (record?.output !== OUTPUT || record.owner !== 'dispatcher') return;
    const cwd = route.access.dispatch.cwd;
    const registry = ctx.workspaceRegistry;
    await ensureWorkspace({registry, workspaceDir:cwd});
    await attachSessionWorkspace({registry, sessionId, cwd, warn:message => ctx.logger.warn(message)});
  }, {global:true});
  registerFinal(ctx, route);

  // Platform rows wait for this gate. Registration notifies observe(), including for an empty store.
  // Let the connector persist the secret once; never recreate a bot on a normal restart.
  if (!bots.length) {
    ctx.effect(() => {
      const off = connector.observe(() => {
        if (!connector.platforms().includes(route.platform)) return;
        off();
        void connector.create({...route, secret}).catch(() => {
          ctx.logger.error('原生 IM 机器人创建失败；请核对配置和凭据');
          ctx.get('appExit')?.(1);
        });
      });
      return off;
    }, 'assistant-native-im: provision');
  }
  ctx.provide('assistantNativeIm', {output:OUTPUT});
}

/** Use committed DSH turn text, never stream deltas. The upstream trigger can outlive a turn:
 * only publish if this exact turn claimed IM input and no Web or schedule input.
 * @param {any} ctx @param {Route} route */
function registerFinal(ctx, route) {
  /** @type {Map<string,{session:any,fromSeq:number,toSeqExclusive?:number,im?:boolean}>} */
  const turns = new Map();
  ctx.on('session/event', (/** @type {any} */ session, /** @type {any} */ event) => {
    if (event.type !== 'turn/start' && event.type !== 'turn/end') return;
    const key = session.id + ':' + event.data.turn;
    if (event.type === 'turn/start') {
      if (ctx.im.sessions.get(session.id)?.output === OUTPUT) turns.set(key, {session, fromSeq:event.seq});
    } else {
      const state = turns.get(key);
      if (state) state.toSeqExclusive = event.seq + 1;
    }
  }, {global:true});
  ctx.on('agent/inbox/claimed', (/** @type {any} */ {agent, turn, message}) => {
    const state = turns.get(agent.session.id + ':' + turn);
    if (state) state.im = state.im !== false && message.source?.kind === 'im';
  }, {global:true});

  ctx.effect(() => ctx.im.outputs.register({
    id: OUTPUT,
    begin(/** @type {any} */ activity, /** @type {any} */ io) {
      return {
        update() {},
        async end() {
          const {session, trigger, turn} = activity;
          const key = session.sessionId + ':' + turn;
          const state = turns.get(key);
          turns.delete(key);
          if (!state?.im || !state.toSeqExclusive || !admitted(route, trigger) || io.chat !== trigger.chat.key) return;
          const {events, complete} = await readTurn(state.session, turn, state);
          if (!complete) return;
          const reason = events.at(-1)?.data?.reason?.kind;
          const {steps, lastCommittedStep} = visibleSteps(events, turn);
          const text = reason === 'completed' ? steps.get(lastCommittedStep) : stopNotice(reason);
          assertIndependent(ctx.assistantNativeAccess.home);
          // ImOutputIO.send lacks operationId in rc.1. Use the same bound chat and native sender with a receipt.
          const outcome = await ctx.im.send(io.chat, text || '本轮没有可投递的终稿，请在 Web 查看原会话。', {
            session:session.sessionId, operationId:OUTPUT + ':' + key,
            ...(ctx.im.history.get(trigger.key)?.chat.key === io.chat ? {quote:trigger.key} : {}),
            ...(trigger.thread?.id ? {thread:trigger.thread.id} : {})
          });
          if (outcome.status !== 'confirmed') {
            ctx.logger.warn('原生 IM 终稿未确认：%s (%s)，请核对原会话，不自动重发。', key, outcome.status);
          }
        }
      };
    }
  }), 'assistant-native-im: output');
}
