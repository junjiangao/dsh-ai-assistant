export const name = 'assistant-model-fallback';
export const inject = ['llm'];

const RETRYABLE = new Set([
  'RATE_LIMIT', 'QUOTA', 'TIMEOUT', 'TRANSPORT', 'SERVER', 'STREAM_CLOSED',
  'AUTH', 'NO_CREDENTIAL', 'UNKNOWN_MODEL', 'NO_ADAPTER', 'UNSUPPORTED_CONTENT',
  'UNSUPPORTED_OPTION', 'INVALID_MODEL_REASONING', 'UNSUPPORTED_REASONING_EFFORT', 'CONTEXT_WINDOW_EXCEEDED'
]);

/** @typedef {{provider: string, model: string}} Route */
/** @typedef {Route & {reasoningEffort?: string}} Candidate */
/** @typedef {{fallback_providers?: (Route & {reasoning_effort?: string})[], timeout_ms?: number, attempt_timeout_ms?: number}} Config */

/** @param {Route} route */
function keyOf(route) { return JSON.stringify([route.provider, route.model]); }

/** @param {Config} config */
export function readFallbackPolicy(config) {
  const entries = config.fallback_providers ?? [];
  if (!Array.isArray(entries)) throw new Error('fallback_providers 必须是有序列表');
  /** @type {Map<string, Candidate>} */
  const routes = new Map();
  for (const entry of entries) {
    if (!entry || typeof entry.provider !== 'string' || !entry.provider.trim() ||
        typeof entry.model !== 'string' || !entry.model.trim()) {
      throw new Error('fallback_providers 每项必须填写已配置的 provider 和 model');
    }
    if (entry.reasoning_effort !== undefined && (typeof entry.reasoning_effort !== 'string' || !entry.reasoning_effort.trim())) {
      throw new Error('fallback_providers 的 reasoning_effort 必须是非空字符串');
    }
    const route = { provider: entry.provider.trim(), model: entry.model.trim(),
      ...(entry.reasoning_effort === undefined ? {} : { reasoningEffort: entry.reasoning_effort.trim() }) };
    const key = keyOf(route);
    if (!routes.has(key)) routes.set(key, route);
  }
  const timeoutMs = config.timeout_ms ?? 120000;
  const attemptMs = config.attempt_timeout_ms ?? 65000;
  if (![timeoutMs, attemptMs].every((value) => Number.isSafeInteger(value) && value > 0 && value <= 900000)) {
    throw new Error('模型回退超时必须是有效毫秒数');
  }
  return { routes: [...routes.values()], timeoutMs, attemptMs };
}

/** @param {string} code @param {string} message */
function errorFinish(code, message) {
  return { type: 'finish', reason: { kind: 'error', failure: { code, message } } };
}

/** @param {any[]} messages */
function withoutReplay(messages) {
  return messages.map((message) => {
    if (message.role !== 'assistant' || message.source?.replayState === undefined) return message;
    const { replayState: _replay, ...source } = message.source;
    return { ...message, source };
  });
}

/**
 * 主路由使用 DSH 已准备的原始调用。只有备用路由重新准备请求，
 * 以便沿用供应商自己的能力校验、鉴权和协议实现。
 * @param {{llm: any, routes: Candidate[], timeoutMs: number, attemptMs: number, logger: any,
 *   observe?:(sessionId:string, primary:Route, backup?:Candidate)=>void}} deps
 */
export function createFallbackMiddleware({ llm, routes, timeoutMs, attemptMs, logger, observe }) {
  const attempts = new WeakSet();
  // DSH retries the step with the same turn signal. null means an error was
  // returned to agent/request-error: only DSH may retry the primary until a
  // successful finish starts a new step. No provider retry policy is overridden.
  /** @type {WeakMap<AbortSignal, Map<string, Candidate|null>>} */
  const turns = new WeakMap();
  /** @type {Map<string, number>} */
  const cooldowns = new Map();

  /** @param {any} options @param {() => AsyncIterable<any>} next */
  return async function* fallback(options, next) {
    const { signal, provider, model, reasoningEffort: _effort, maxTokens, temperature, stop,
      messages = [], ...request } = options;
    if (request.purpose !== undefined || signal && attempts.has(signal)) { yield* next(); return; }
    const primary = { provider, model };
    const primaryKey = keyOf(primary);
    const backups = routes.filter((route) => keyOf(route) !== primaryKey);
    if (backups.length === 0) { yield* next(); return; }
    const hasImage = messages.some((/** @type {any} */ message) =>
      message.content?.some((/** @type {any} */ block) => block.type === 'image'));
    const turnKey = typeof request.sessionId === 'string' ? JSON.stringify([request.sessionId, primaryKey]) : undefined;
    let turn = turnKey !== undefined && signal ? turns.get(signal) : undefined;
    if (turnKey !== undefined && signal && !turn) { turn = new Map(); turns.set(signal, turn); }
    const preferred = turnKey === undefined ? undefined : turn?.get(turnKey);
    const ordered = preferred === null ? [primary] : preferred === undefined ? [primary, ...backups]
      : [preferred, primary, ...backups.filter((route) => route !== preferred)];
    /** @type {AbortSignal | undefined} */
    let budget;
    let failed = errorFinish('RATE_LIMIT', '模型路由正在冷却');
    let primaryFailure;

    for (const route of ordered) {
      if (signal?.aborted) { yield { type: 'finish', reason: { kind: 'aborted' } }; return; }
      const key = keyOf(route);
      const isPrimary = key === primaryKey;
      if (preferred !== null && (cooldowns.get(key) ?? 0) > Date.now()) continue;
      cooldowns.delete(key);
      let emitted = false;
      let code = 'STREAM_CLOSED';
      /** @type {NodeJS.Timeout | undefined} */
      let timer;
      /** @type {any[]} */
      const prelude = [];
      const firstOutput = new AbortController();
      try {
        let stream;
        if (isPrimary) {
          stream = next();
        } else {
          budget ??= AbortSignal.timeout(timeoutMs);
          if (budget.aborted) break;
          timer = setTimeout(() => firstOutput.abort(), attemptMs);
          timer.unref();
          const attempt = AbortSignal.any(signal ? [signal, budget, firstOutput.signal] : [budget, firstOutput.signal]);
          attempts.add(attempt);
          const call = await llm.prepareCall({ ...route, maxTokens, temperature, stop }, attempt);
          if (hasImage && !call.inputModalities?.includes('image')) {
            failed = errorFinish('UNSUPPORTED_CONTENT', '备用模型不支持图片输入');
            continue;
          }
          stream = call.stream({ ...request, ...call.config, messages: withoutReplay(messages), signal: attempt });
        }
        for await (const chunk of stream) {
          if (chunk.type === 'finish') {
            if (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted') {
              if (signal?.aborted || (isPrimary && chunk.reason.kind === 'aborted')) { yield chunk; return; }
              code = !isPrimary && (firstOutput.signal.aborted || budget?.aborted)
                ? 'TIMEOUT' : chunk.reason.failure?.code ?? 'UNKNOWN';
              failed = isPrimary ? chunk : errorFinish(code, '备用模型请求结束：' + code);
              break;
            }
            yield* prelude;
            if (turnKey !== undefined) {
              if (isPrimary) turn?.delete(turnKey);
              else turn?.set(turnKey, route);
              observe?.(request.sessionId, primary, isPrimary ? undefined : route);
            }
            if (isPrimary) yield chunk;
            else {
              logger.info('回退到 ' + route.provider + '/' + route.model);
              // 会话仍由主路由拥有，备用供应商的私有回放状态不可写入主路由历史。
              yield { type: 'finish', reason: chunk.reason };
            }
            return;
          }
          if (!emitted && (chunk.type === 'block-start' || chunk.type === 'usage') && prelude.length < 16) {
            prelude.push(chunk);
            continue;
          }
          if (!emitted) {
            clearTimeout(timer);
            emitted = true;
            yield* prelude;
            prelude.length = 0;
          }
          yield chunk;
        }
      } catch (error) {
        if (signal?.aborted) { yield { type: 'finish', reason: { kind: 'aborted' } }; return; }
        if (isPrimary) throw error;
        code = firstOutput.signal.aborted || budget?.aborted ? 'TIMEOUT' : /** @type {any} */ (error)?.code ?? 'UNKNOWN';
        failed = errorFinish(code, '备用模型请求结束：' + code);
      } finally {
        clearTimeout(timer);
      }
      if (code === 'STREAM_CLOSED') failed = errorFinish(code, '模型未返回终止帧');
      if (isPrimary) primaryFailure = failed;
      if (emitted) { primaryFailure = undefined; break; }
      if (!RETRYABLE.has(code)) break;
      if (code === 'RATE_LIMIT' || code === 'QUOTA') cooldowns.set(key, Date.now() + (code === 'QUOTA' ? 300000 : 30000));
      logger.warn('模型 ' + route.provider + '/' + route.model + ' 请求失败，原因 ' + code);
    }
    // The host recorded the original preparedCall provider. Its retry decision
    // must see that provider's failure, including Retry-After, not a backup's.
    if (turnKey !== undefined) turn?.set(turnKey, null);
    yield primaryFailure ?? failed;
  };
}

/** @param {any} ctx @param {Config} [config] */
export function apply(ctx, config = {}) {
  const policy = readFallbackPolicy(config);
  if (policy.routes.length === 0) return;
  /** @type {Map<string,{primary:string,backup:Candidate}>} */
  const recent = new Map();
  ctx.on('llm/stream', createFallbackMiddleware({
    ...policy, llm: ctx.get('llm'), logger: ctx.logger,
    observe(sessionId, primary, backup) {
      recent.delete(sessionId);
      if (backup === undefined) return;
      recent.set(sessionId, { primary: keyOf(primary), backup });
      if (recent.size > 256) {
        const oldest = recent.keys().next().value;
        if (oldest !== undefined) recent.delete(oldest);
      }
    }
  }), { global: true });
  ctx.provide('assistantModelFallback', {
    providers: () => policy.routes.map(({ provider, model }) => ({ provider, model })),
    /** @param {string} sessionId @param {Route} primary */
    observed(sessionId, primary) {
      const result = recent.get(sessionId);
      return result?.primary === keyOf(primary) ? result.backup : undefined;
    }
  });
}
