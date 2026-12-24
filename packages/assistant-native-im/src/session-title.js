import { bindSessionTitleModel } from '@deepseek-ai/dsh-session-title-llm';
import { randomUUID } from 'node:crypto';

export const PROVIDER_ID = 'assistant-im-session-title';
export const FALLBACK_MAX_WORDS = 5;
export const FALLBACK_MAX_BYTES = 40;
export const MAX_TITLE_BYTES = 80;

const DEFAULT_MAX_INPUT_BYTES = 4096;
const DEFAULT_MAX_OUTPUT_TOKENS = 4096;
const DEFAULT_TIMEOUT_MS = 60_000;
const TARGET_WORDS = 5;
const TARGET_CJK_CHARACTERS = 10;

const OSC_SEQUENCE = /(?:\u001B\]|\u009D)(?:(?!\u0007|\u001B\\)[\s\S])*(?:\u0007|\u001B\\|$)/gu;
const CSI_SEQUENCE = /(?:\u001B\[|\u009B)[0-?]*[ -/]*[@-~]/gu;
const ESC_SEQUENCE = /\u001B[@-_]/gu;
const CONTROL_CHARACTER = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/gu;
const DIRECTIONAL_CONTROL = /[\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF]/gu;
const EMPHASIS_WRAPPER = /^(?<marker>\*{1,3})(?<inner>\S(?:.*\S)?)\k<marker>$/u;

const IM_MESSAGE_TAG = /<im-message\b[^>]*>([\s\S]*?)<\/im-message>/giu;
const IM_CHAT_TAG = /<\/?im-chat\b[^>]*\/?>/giu;
const SYSTEM_REMINDER_TAG = /<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder>/giu;

/** @param {string} input */
function stripControls(input) {
  return input
    .replace(OSC_SEQUENCE, '')
    .replace(CSI_SEQUENCE, '')
    .replace(ESC_SEQUENCE, '')
    .replace(CONTROL_CHARACTER, '')
    .replace(DIRECTIONAL_CONTROL, '');
}

/** @param {string} input */
function cleanTitleText(input) {
  return stripControls(input).replace(/\s+/gu, ' ').trim();
}

/**
 * Truncate text to a UTF-8 byte budget without splitting a Unicode code point.
 * @param {string} input
 * @param {number} maxBytes
 */
export function truncateTitleUtf8(input, maxBytes) {
  if (Buffer.byteLength(input, 'utf8') <= maxBytes) return input;
  let used = 0;
  let output = '';
  for (const ch of input) {
    const bytes = Buffer.byteLength(ch, 'utf8');
    if (used + bytes > maxBytes) break;
    output += ch;
    used += bytes;
  }
  return output;
}

/**
 * Normalize one accepted session title and enforce its UTF-8 byte budget.
 * @param {string} input
 * @param {number} [maxBytes]
 */
export function normalizeSessionTitle(input, maxBytes = MAX_TITLE_BYTES) {
  return truncateTitleUtf8(cleanTitleText(input), maxBytes).trimEnd();
}

/**
 * Derive a deterministic first-prompt fallback title within word and byte caps.
 * @param {string} input
 * @param {number} [maxWords]
 * @param {number} [maxBytes]
 */
export function fallbackSessionTitle(input, maxWords = FALLBACK_MAX_WORDS, maxBytes = FALLBACK_MAX_BYTES) {
  const words = cleanTitleText(input).split(' ').filter(Boolean).slice(0, maxWords).join(' ');
  return truncateTitleUtf8(words, maxBytes).trimEnd();
}

/**
 * Extract plain human text from an IM `user/message` content payload.
 * @param {unknown} content
 * @returns {string | undefined}
 */
export function extractImMessageText(content) {
  let raw = '';
  if (typeof content === 'string') {
    raw = content;
  } else if (Array.isArray(content)) {
    const parts = [];
    for (const block of content) {
      if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
        parts.push(block.text);
      }
    }
    raw = parts.join('\n');
  } else {
    return undefined;
  }
  if (!raw) return undefined;

  /** @type {string[]} */
  const bodies = [];
  let hasMessageTag = false;
  for (const match of raw.matchAll(IM_MESSAGE_TAG)) {
    hasMessageTag = true;
    const body = stripControls(match[1] ?? '').trim();
    if (body) bodies.push(body);
  }
  if (hasMessageTag) {
    const joined = bodies.join('\n');
    return cleanTitleText(joined).length > 0 ? joined : undefined;
  }
  const candidate = stripControls(raw.replace(SYSTEM_REMINDER_TAG, '').replace(IM_CHAT_TAG, '')).trim();
  return cleanTitleText(candidate).length > 0 ? candidate : undefined;
}

/** @param {string} text */
function titleFromModelOutput(text) {
  const line = text.split(/\r?\n/u).map((item) => item.trim()).find((item) => item.length > 0) ?? '';
  const groups = EMPHASIS_WRAPPER.exec(line)?.groups;
  const marker = groups?.marker;
  const inner = groups?.inner;
  const unwrapped = marker === undefined || inner === undefined || inner.includes(marker) ? line : inner;
  return normalizeSessionTitle(unwrapped, MAX_TITLE_BYTES);
}

/** @param {any} session */
function sessionEvents(session) {
  if (typeof session?.snapshotEvents === 'function') return session.snapshotEvents();
  if (Array.isArray(session?.events)) return session.events;
  return [];
}

/** @param {any[]} events */
function foldSessionTitle(events) {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (event?.type === 'session/title' && event.data && typeof event.data.title === 'string') {
      return {
        title: event.data.title,
        messageSeqs: Array.isArray(event.data.messageSeqs) ? [...event.data.messageSeqs] : [],
        source: event.data.source,
        eventSeq: event.seq,
        updatedAt: event.time
      };
    }
  }
  return undefined;
}

/** @param {any} ctx @param {any} session */
function currentTitleOf(ctx, session) {
  const service = ctx.get?.('sessionTitle');
  if (typeof service?.get === 'function') return service.get(session);
  return foldSessionTitle(sessionEvents(session));
}

/** @param {any} config */
function extractRoute(config) {
  if (typeof config?.provider === 'string' && config.provider.length > 0 &&
      typeof config?.model === 'string' && config.model.length > 0) {
    return { provider: config.provider, model: config.model };
  }
  return undefined;
}

/** @param {any} session */
function sessionRoute(session) {
  const fromHeader = extractRoute(session?.requestHeader?.()?.config);
  if (fromHeader) return fromHeader;
  const events = sessionEvents(session);
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (event?.type === 'request/header') {
      const route = extractRoute(event.data?.header?.config);
      if (route) return route;
    }
  }
  return undefined;
}

/** @param {any} ctx @param {any} session */
function isImManagedSession(ctx, session) {
  return typeof session?.id === 'string' && session.id.length > 0 && !!ctx.im?.sessions?.get?.(session.id);
}

/** @param {any} ctx @param {any} session */
function isSessionLive(ctx, session) {
  const sessions = ctx.get?.('sessions');
  if (typeof sessions?.get === 'function') return sessions.get(session.id) === session;
  return true;
}

/** @param {any} ctx */
function hasLlm(ctx) {
  const llm = ctx.get?.('llm');
  return !!llm && (typeof llm.prepareCall === 'function' || typeof llm.stream === 'function');
}

/** @param {any[]} events */
function firstImMessage(events) {
  for (const event of events) {
    if (event?.type !== 'user/message' || event.data?.source?.kind !== 'im') continue;
    const text = extractImMessageText(event.data?.content);
    if (text) return { seq: event.seq, text };
  }
  return undefined;
}

function buildSystemPrompt() {
  return [
    'Create a concise title for an AI coding-assistant session from the supplied human messages.',
    'Return only the title on one line, in plain text of natural language, with no quotes, prefix, explanation, Markdown, XML, or terminal control codes. No code is allowed.',
    'Use the language of the messages.',
    `Aim for about ${TARGET_WORDS} words in non-CJK languages or ${TARGET_CJK_CHARACTERS} CJK characters.`,
    'If the messages give little to name, still return a short best-effort title, such as Greeting, instead of explaining.'
  ].join('\n');
}

/**
 * Assemble text blocks and terminal finish reason from a DSH LLM stream.
 * @param {AsyncIterable<any>} stream
 * @param {AbortSignal} signal
 */
async function assembleStream(stream, signal) {
  /** @type {Map<number, {blockType:string, text:string, block?:any}>} */
  const partials = new Map();
  /** @type {number[]} */
  const order = [];
  /** @type {any} */
  let finish;
  /** @param {number} index @param {string} blockType */
  const ensure = (index, blockType) => {
    let partial = partials.get(index);
    if (!partial) {
      partial = { blockType, text: '' };
      partials.set(index, partial);
      order.push(index);
    }
    return partial;
  };

  for await (const chunk of stream) {
    signal.throwIfAborted();
    if (!chunk || typeof chunk !== 'object') continue;
    switch (chunk.type) {
      case 'block-start':
        if (!partials.has(chunk.index)) {
          order.push(chunk.index);
          partials.set(chunk.index, { blockType: chunk.blockType, text: '' });
        }
        break;
      case 'text-delta':
      case 'reasoning-delta': {
        const partial = ensure(chunk.index ?? 0, chunk.type === 'text-delta' ? 'text' : 'reasoning');
        if (!partial.block && typeof chunk.text === 'string') partial.text += chunk.text;
        break;
      }
      case 'tool-call-delta': {
        ensure(chunk.index ?? 0, 'tool-call');
        break;
      }
      case 'block-end': {
        const partial = ensure(chunk.index ?? 0, chunk.block?.type ?? 'text');
        if (!partial.block) partial.block = chunk.block;
        break;
      }
      case 'finish':
        finish = chunk.reason;
        break;
      default:
        break;
    }
  }
  signal.throwIfAborted();

  if (finish?.kind === 'error' || finish?.kind === 'aborted') {
    throw new Error(finish.failure?.message ?? `LLM stream ${finish.kind}`);
  }
  if (finish?.kind === 'tool-calls') {
    throw new Error('IM session title output must contain text only');
  }
  if (finish?.kind === 'max-tokens') {
    throw new Error('IM session title output reached maxOutputTokens');
  }

  const blocks = order.map((index) => {
    const partial = partials.get(index);
    if (!partial) return undefined;
    if (partial.block) return partial.block;
    return { type: partial.blockType, text: partial.text };
  }).filter(Boolean);

  if (blocks.some((block) => block.type === 'tool-call')) {
    throw new Error('IM session title output must contain text only');
  }
  const rawText = blocks
    .filter((block) => block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join(' ');
  const title = titleFromModelOutput(rawText);
  if (!title) throw new Error('IM session title model produced no text');
  return title;
}

/**
 * Generate a concise title for an IM-managed session via `ctx.llm`.
 * @param {any} ctx
 * @param {any} session
 * @param {{seq:any, text:string}} message
 * @param {{provider:string, model:string}} route
 * @param {AbortSignal} signal
 * @param {{maxInputBytes:number, maxOutputTokens:number, timeoutMs:number, slot?:any}} config
 */
async function generateTitleWithLlm(ctx, session, message, route, signal, config) {
  const llm = ctx.get?.('llm');
  if (!llm) return undefined;
  const boundedText = truncateTitleUtf8(message.text, config.maxInputBytes);
  const input = `Generate the session title from this JSON array of human messages:\n${JSON.stringify([
    { seq: message.seq ?? 0, text: boundedText }
  ])}`;
  const messages = [{
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: input }],
    source: { kind: 'dsh-session-title-llm' }
  }];
  const system = buildSystemPrompt();

  const timeoutController = new AbortController();
  const timer = setTimeout(() => {
    timeoutController.abort(new Error('IM session title generation timed out'));
  }, config.timeoutMs);
  timer.unref?.();
  const combinedSignal = AbortSignal.any([signal, timeoutController.signal]);

  try {
    combinedSignal.throwIfAborted();
    const selected = await config.slot?.resolve(route, combinedSignal);
    combinedSignal.throwIfAborted();
    const target = selected?.route ?? route;
    let stream;
    if (typeof llm.prepareCall === 'function') {
      const call = await llm.prepareCall(
        { provider: target.provider, model: target.model, maxTokens: config.maxOutputTokens },
        combinedSignal,
        selected?.configure ?? ((/** @type {any} */ controls, /** @type {any} */ modelInfo) => {
          const effort = modelInfo?.reasoning?.efforts?.[0]?.id;
          return effort === undefined ? controls : { ...controls, reasoningEffort: effort };
        })
      );
      combinedSignal.throwIfAborted();
      session.append('session/title-llm-request', {
        titleProvider: PROVIDER_ID, messageSeqs: [message.seq], route: target, system, messages,
        maxTokens: config.maxOutputTokens,
        ...(call.config.reasoningEffort === undefined ? {} : { reasoningEffort: call.config.reasoningEffort })
      });
      stream = call.stream({
        ...call.config,
        messages,
        system,
        sessionId: session.id,
        purpose: 'session-title',
        signal: combinedSignal
      });
    } else if (!selected && typeof llm.stream === 'function') {
      stream = llm.stream({
        provider: route.provider,
        model: route.model,
        maxTokens: config.maxOutputTokens,
        messages,
        system,
        sessionId: session.id,
        purpose: 'session-title',
        signal: combinedSignal
      });
    } else {
      return undefined;
    }
    return await assembleStream(stream, combinedSignal);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Automatically maintain session titles for IM-managed sessions whose user
 * messages arrive with `source.kind === 'im'` (not covered by DSH's built-in
 * `session-title` service which only observes `source.kind === 'user'`).
 * @param {any} ctx
 * @param {{maxInputBytes?:number, maxOutputTokens?:number, timeoutMs?:number, slot?:any}} [options]
 */
export function installImSessionTitle(ctx, options = {}) {
  const config = {
    slot: options.slot ?? (ctx.fiber ? bindSessionTitleModel(ctx) : undefined),
    maxInputBytes: options.maxInputBytes ?? DEFAULT_MAX_INPUT_BYTES,
    maxOutputTokens: options.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  };

  /** @typedef {{revision:number, throughSeq:number, message:{seq:any, text:string}}} PendingWork */
  /** @typedef {{revision:number, controller:AbortController, signal:AbortSignal}} ActiveWork */
  /** @typedef {{revision:number, awaitingLlm:boolean, fallbackScheduled:boolean, pinned:boolean, pending?:PendingWork, active?:ActiveWork}} SessionWork */
  /** @type {Map<object, SessionWork>} */
  const work = new Map();
  /** Sessions currently executing our own `session.append('session/title', ...)`. */
  const writing = new Set();
  const lifetime = new AbortController();
  let disposed = false;

  /** @param {object} session */
  function stateFor(session) {
    let state = work.get(session);
    if (!state) {
      state = { revision: 0, awaitingLlm: false, fallbackScheduled: false, pinned: false };
      work.set(session, state);
    }
    return state;
  }

  /** @param {SessionWork} state @param {string} reason */
  function supersede(state, reason) {
    state.active?.controller.abort(new Error(reason));
    delete state.pending;
    state.revision += 1;
    return state.revision;
  }

  /** @param {object} session @param {string} reason */
  function cancelSession(session, reason) {
    const state = work.get(session);
    if (!state) return;
    supersede(state, reason);
    work.delete(session);
  }

  /**
   * Append a DSH V4-valid `session/title` event.
   * DSH's V4 session format validator (`dsh-session-format-v3-to-v4`) requires
   * `messageSeqs` on `fallback`/`provider` titles to cite `user/message` events
   * with `source.kind === 'user'`, whereas IM messages carry `source.kind === 'im'`.
   * Writing `source: { kind: 'user' }` with `messageSeqs: []` is the only valid
   * V4 representation for pure-IM sessions and passes reload validation.
   * @param {any} session
   * @param {string} title
   */
  function appendTitle(session, title) {
    if (typeof session?.append !== 'function') return false;
    const normalized = normalizeSessionTitle(title, MAX_TITLE_BYTES);
    if (!normalized) return false;
    writing.add(session);
    try {
      session.append('session/title', {
        title: normalized,
        messageSeqs: [],
        source: { kind: 'user' }
      });
      return true;
    } finally {
      writing.delete(session);
    }
  }

  /** @param {any} session @param {{seq:any, text:string}} message */
  function appendFallback(session, message) {
    const title = fallbackSessionTitle(message.text);
    if (!title) return false;
    return appendTitle(session, title);
  }

  /**
   * Defer fallback title append past the synchronous `session/event`
   * publication boundary because DSH's `SessionStore` rejects reentrant
   * `session.append` calls while another event is being published.
   * @param {any} session
   * @param {SessionWork} state
   * @param {{seq:any, text:string}} message
   */
  function scheduleFallback(session, state, message) {
    if (state.fallbackScheduled) return;
    state.fallbackScheduled = true;
    queueMicrotask(() => {
      state.fallbackScheduled = false;
      if (disposed || state.pinned || work.get(session) !== state) return;
      if (!isSessionLive(ctx, session)) return;
      if (currentTitleOf(ctx, session) !== undefined) return;
      try {
        appendFallback(session, message);
      } catch (error) {
        if (disposed) return;
        ctx.logger?.warn?.('IM 会话 %s 写入兜底标题失败：%s', session.id, String(error));
      }
    });
  }

  /** @param {any} session @param {SessionWork} state @param {PendingWork} pending @param {{provider:string, model:string}} route */
  function startPending(session, state, pending, route) {
    delete state.pending;
    if (disposed || state.pinned || !hasLlm(ctx)) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, lifetime.signal]);
    const active = { revision: pending.revision, controller, signal };
    state.active = active;

    void Promise.resolve().then(async () => {
      try {
        if (disposed || signal.aborted || state.pinned) return;
        if (!isSessionLive(ctx, session)) return;
        if (work.get(session) !== state || state.active !== active || state.revision !== pending.revision) return;
        const title = await generateTitleWithLlm(ctx, session, pending.message, route, signal, config);
        if (!title || disposed || signal.aborted || state.pinned) return;
        if (!isSessionLive(ctx, session)) return;
        if (work.get(session) !== state || state.active !== active || state.revision !== pending.revision) return;
        if (appendTitle(session, title)) state.awaitingLlm = false;
      } catch (error) {
        if (disposed || signal.aborted) return;
        ctx.logger?.warn?.('IM 会话 %s 自动生成标题失败：%s', session.id, String(error));
      } finally {
        if (state.active === active) delete state.active;
      }
    });
  }

  ctx.effect?.(() => () => {
    disposed = true;
    lifetime.abort(new Error('assistant-im-session-title disposed'));
    for (const state of work.values()) {
      delete state.pending;
      state.active?.controller.abort(new Error('assistant-im-session-title disposed'));
    }
    work.clear();
    writing.clear();
  }, 'assistant-native-im: session-title');

  ctx.on('session/event', (/** @type {any} */ session, /** @type {any} */ event) => {
    if (disposed || !event || !isImManagedSession(ctx, session)) return;

    if (event.type === 'session/title') {
      if (writing.has(session)) return;
      if (event.data?.source?.kind === 'user') {
        const state = stateFor(session);
        state.pinned = true;
        state.awaitingLlm = false;
        supersede(state, 'user rename superseded automatic IM title generation');
      }
      return;
    }

    if (event.type === 'user/message') {
      if (event.data?.source?.kind !== 'im') return;
      const text = extractImMessageText(event.data?.content);
      if (!text) return;
      const existing = work.get(session);
      if (existing?.pinned) return;
      const current = currentTitleOf(ctx, session);
      if (current !== undefined && !existing?.awaitingLlm) return;
      const message = { seq: event.seq, text };
      const state = stateFor(session);
      if (current === undefined) {
        state.awaitingLlm = true;
        scheduleFallback(session, state, message);
      }
      if (state.awaitingLlm) {
        const revision = supersede(state, 'newer IM message superseded title generation');
        state.pending = {
          revision,
          throughSeq: typeof event.seq === 'number' ? event.seq : -1,
          message
        };
      }
      return;
    }

    if (event.type === 'request/header') {
      const state = work.get(session);
      const pending = state?.pending;
      if (!state || !pending || state.pinned) return;
      if (typeof event.seq === 'number' && pending.throughSeq >= event.seq) return;
      const route = extractRoute(event.data?.header?.config);
      if (!route) return;
      startPending(session, state, pending, route);
      return;
    }

    if (event.type === 'turn/end') {
      const state = work.get(session);
      const pending = state?.pending;
      if (!state || !pending || state.pinned) return;
      const route = sessionRoute(session);
      if (!route) return;
      startPending(session, state, pending, route);
    }
  }, { global: true });

  ctx.on('agent/created', (/** @type {any} */ { agent }) => {
    const session = agent?.session;
    if (disposed || !isImManagedSession(ctx, session)) return;
    if (work.get(session)?.pinned) return;
    const current = currentTitleOf(ctx, session);
    if (current !== undefined) return;
    const first = firstImMessage(sessionEvents(session));
    if (!first) return;
    const existing = work.get(session);
    if (existing?.active || existing?.pending) return;
    const state = stateFor(session);
    appendFallback(session, first);
    state.awaitingLlm = true;
    const revision = supersede(state, 'backfill IM session title');
    const pending = {
      revision,
      throughSeq: typeof first.seq === 'number' ? first.seq : -1,
      message: first
    };
    const route = sessionRoute(session);
    if (route && hasLlm(ctx)) {
      startPending(session, state, pending, route);
    } else {
      state.pending = pending;
    }
  }, { global: true });

  ctx.on('session/disposed', (/** @type {any} */ session) => {
    if (session) cancelSession(session, 'session disposed during IM title generation');
  }, { global: true });

  ctx.on('agent/disposed', (/** @type {any} */ { agent }) => {
    if (agent?.session) cancelSession(agent.session, 'agent disposed during IM title generation');
  }, { global: true });
}
