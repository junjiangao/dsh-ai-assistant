import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * 一个只实现本项目实际用到的那些面的 DSH 假宿主。
 *
 * 刻意逐条对齐 `docs/notes/dsh-api-contract.md`：`ctx.get/provide/on/effect`、
 * `sessionController.create/prompt/resolveAgent/cancel`、`session/event` 与
 * `agent/assistant-stream` 的 payload 形态、`user-questions/request` 的 waterfall。
 * 真实宿主的行为变化要通过更新本文件反映出来，而不是在测试里写特例。
 */

/**
 * @typedef {object} FakeSession
 * @property {string} id
 * @property {{ id: string, cwd?: string }} header
 * @property {any[]} events
 * @property {number} seq
 * @property {number} updatedAt
 * @property {(from?: number, to?: number) => any[]} snapshotEvents
 * @property {(seq: number) => any} eventAt
 */

/**
 * @param {{ dshHome?: string }} [options]
 */
export function createFakeDsh({ dshHome } = {}) {
  const home = dshHome ?? mkdtempSync(join(tmpdir(), 'assistant-test-'));
  mkdirSync(home, { recursive: true });

  /** @type {Map<string, unknown>} */
  const services = new Map();
  const injections = [];
  const settleInjections = () => {
    for (const row of injections) if (!row.active && row.names.every(name => services.has(name))) {row.active=true;row.callback(ctx);}
  };
  /** @type {Map<string, { callback: Function, global: boolean }[]>} */
  const listeners = new Map();
  /** @type {Array<{ label: string, dispose: () => void | Promise<void> }>} */
  const effects = [];
  /** @type {Map<string, FakeSession>} */
  const sessions = new Map();
  /** @type {Map<string, { id: string, session: FakeSession }>} */
  const agents = new Map();
  /** @type {string[]} */
  const logs = [];
  /** @type {number[]} */
  const exits = [];
  /** @type {Array<Record<string, unknown>>} */
  const prompts = [];
  /** @type {Array<Record<string, unknown>>} */
  const creates = [];
  /** @type {Array<{ id: string, path: string, title: string }>} */
  const workspaces = [];
  /** @type {Array<{ path: string, title?: string }>} */
  const workspaceCreates = [];
  /** @type {{ path: string, sessionId: string }[]} */
  const workspaceAttaches = [];
  /** 已归档会话（与真实注册表的 archivedSessionIds 同义）。 @type {string[]} */
  const archivedSessionIds = [];
  /** 定时任务目录（ScheduleCatalogEntry 的最小子集）。 @type {any[]} */
  const scheduleItems = [];
  /** @type {any[]} */
  const scheduleEdits = [];
  /** @type {Array<Record<string, unknown>>} */
  const cancels = [];
  /** @type {Array<{ sessionId: string, callId: string, batch: any }>} */
  const questionAnswers = [];
  let questionAnswerResult = true;
  /** @type {Array<{ sessionId: string, preset: string }>} */
  const presetSelections = [];
  /** @type {Array<{ sessionId: string, provider: string, model: string, reasoningEffort?: string }>} */
  const modelSelections = [];
  /** @type {Map<string, { provider: string, model: string, reasoningEffort?: string }>} */
  const currentModels = new Map();
  /** @type {'ok'|'locked'|'not-found'} */
  let presetOutcome = 'ok';

  /** @type {Error | null} */
  let nextPromptError = null;
  /** @type {Error | null} */
  let nextCreateError = null;
  /** 模拟挂接失败的会话 id：建会话与后续 attachSession 都会失败，直到显式解除。 @type {Set<string>} */
  const attachFailures = new Set();

  let sessionCounter = 0;

  /** @param {string} message */
  const log = (level, message) => logs.push(`${level}: ${message}`);

  const ctx = {
    /** @param {string} name */
    get(name) {
      return services.get(name);
    },
    /**
     * @param {string} name
     * @param {unknown} value
     */
    provide(name, value) {
      services.set(name, value);
      settleInjections();
      return () => services.delete(name);
    },
    inject(names, callback) {
      const row={names,callback,active:false};injections.push(row);settleInjections();
    },
    /**
     * @param {string} name
     * @param {Function} callback
     * @param {{ global?: boolean, prepend?: boolean } | boolean} [options]
     */
    on(name, callback, options = {}) {
      const global = typeof options === 'object' ? options.global === true : false;
      const prepend = typeof options === 'object' ? options.prepend === true : false;
      const list = listeners.get(name) ?? [];
      if (prepend) list.unshift({ callback, global });
      else list.push({ callback, global });
      listeners.set(name, list);
      return () => {
        const current = listeners.get(name) ?? [];
        const index = current.findIndex((entry) => entry.callback === callback);
        if (index >= 0) current.splice(index, 1);
      };
    },
    /**
     * @param {() => any} factory
     * @param {string} label
     */
    effect(factory, label) {
      const produced = factory();
      const dispose = typeof produced === 'function' ? produced : () => {};
      effects.push({ label: label ?? 'effect', dispose });
      return dispose;
    },
    logger: {
      debug: (/** @type {string} */ message) => log('debug', message),
      info: (/** @type {string} */ message) => log('info', message),
      warn: (/** @type {string} */ message) => log('warn', message),
      error: (/** @type {string} */ message) => log('error', message)
    }
  };

  /** @param {string} sessionId @param {any} event */
  function appendSessionEvent(sessionId, event) {
    const session = sessions.get(sessionId);
    if (session === undefined) throw new Error(`unknown session ${sessionId}`);
    const withSeq = { seq: session.seq, ...event };
    session.events.push(withSeq);
    session.seq += 1;
    session.updatedAt = Date.now();
    dispatch('session/event', session, withSeq);
    return withSeq;
  }

  /**
   * @param {string} name
   * @param {...any} args
   */
  function dispatch(name, ...args) {
    const list = listeners.get(name) ?? [];
    for (const entry of [...list]) {
      try {
        entry.callback(...args);
      } catch (error) {
        log('error', `listener for ${name} threw: ${String(error)}`);
      }
    }
  }

  /**
   * Cordis waterfall：每个监听器拿到 `(payload, next)`，返回数组（下游结果会拼进来）。
   * 没有监听器时的默认值由调用方给（真实宿主都有）。
   * @param {string} name
   * @param {any} payload
   * @param {() => Promise<any>} [fallback]
   */
  async function dispatchWaterfall(name, payload, fallback = async () => []) {
    const list = [...(listeners.get(name) ?? [])];
    let index = 0;
    const next = async () => {
      const entry = list[index];
      index += 1;
      if (entry === undefined) return await fallback();
      return await entry.callback(payload, next);
    };
    return await next();
  }

  /**
   * Cordis parallel：并发通知，异常向上抛（调用方自己决定是否吞）。
   * @param {string} name @param {any} payload
   */
  async function dispatchParallel(name, payload) {
    await Promise.all([...(listeners.get(name) ?? [])].map(async (entry) => await entry.callback(payload)));
  }

  /**
   * @param {string} sessionId
   * @param {string} [cwd]
   * @param {{ agentPreset?: string }} [meta]
   */
  function makeSession(sessionId, cwd = home, meta = {}) {
    /** @type {FakeSession} */
    const session = {
      id: sessionId,
      header: { id: sessionId, cwd, ...(meta.agentPreset === undefined ? {} : { agentPreset: meta.agentPreset }) },
      events: [],
      seq: 0,
      updatedAt: Date.now(),
      snapshotEvents(from = 0, to) {
        return session.events.slice(from, to ?? session.events.length);
      },
      eventAt(seq) {
        return session.events[seq];
      }
    };
    sessions.set(sessionId, session);
    agents.set(sessionId, { id: sessionId, session, model: { current: () => currentModels.get(sessionId),
      select(selection) {
        currentModels.set(sessionId, { ...selection });
        modelSelections.push({ sessionId, ...selection });
      } } });
    return session;
  }

  const sessionController = {
    /** @param {{ agentPreset?: string, cwd?: string, sessionId?: string, workspaceId?: string }} [request] */
    async create(request = {}) {
      if (nextCreateError !== null) {
        creates.push({ ...request });
        const error = nextCreateError;
        nextCreateError = null;
        throw error;
      }
      // 与真实宿主一致：workspaceId 决定 cwd，且会在建会话后把它挂进该工作区。
      const workspace = request.workspaceId === undefined
        ? undefined : workspaces.find((row) => row.id === request.workspaceId);
      if (request.workspaceId !== undefined && workspace === undefined) {
        creates.push({ ...request });
        const error = new Error('workspace "' + request.workspaceId + '" not found');
        /** @type {any} */ (error).code = 'workspace/not-found';
        throw error;
      }
      const cwd = workspace?.path ?? request.cwd ?? home;
      creates.push({ ...request, cwd });
      sessionCounter += 1;
      const sessionId = request.sessionId ?? `session-${sessionCounter}`;
      // 真实宿主把 preset 写进 Session header，归档迁移靠它保留工具面。
      makeSession(sessionId, cwd, { ...(request.agentPreset === undefined ? {} : { agentPreset: request.agentPreset }) });
      if (workspace !== undefined) {
        if (attachFailures.has(sessionId)) {
          // 与真实宿主的非原子失败一致：会话已建好，挂接抛错且不回滚。
          const error = new Error('session "' + sessionId + '" was created but could not attach to workspace "' + workspace.id + '"');
          /** @type {any} */ (error).code = 'session/workspace-attach-failed';
          /** @type {any} */ (error).details = { sessionId, workspaceId: workspace.id };
          throw error;
        }
        workspaceAttaches.push({ path: workspace.path, sessionId });
        workspace.sessionIds = [...(workspace.sessionIds ?? []), sessionId];
      }
      return { sessionId, ...(request.agentPreset === undefined ? {} : { agentPreset: request.agentPreset }) };
    },
    /**
     * @param {{ sessionId: string, content: any[], requestId: string, mode?: string }} request
     * @param {AbortSignal} [signal]
     */
    async prompt(request, signal) {
      signal?.throwIfAborted?.();
      if (nextPromptError !== null) {
        const error = nextPromptError;
        nextPromptError = null;
        throw error;
      }
      const session = sessions.get(request.sessionId);
      if (session === undefined) {
        const error = new Error(`session "${request.sessionId}" not found`);
        /** @type {any} */ (error).code = 'session/not-found';
        throw error;
      }
      prompts.push({ ...request });
      return { accepted: true };
    },
    /** @param {string} sessionId */
    async resolveAgent(sessionId) {
      const agent = agents.get(sessionId);
      if (agent === undefined) return { error: new Error(`session "${sessionId}" not found`) };
      return { agent };
    },
    /** @param {{ sessionId: string }} request */
    cancel(request) {
      cancels.push({ ...request });
      return { accepted: true };
    },
    /** 与真实宿主一致：不 resume 就能列出会话，按活动时间倒序。 */
    async list() {
      const items = [...sessions.values()].map((session) => ({
        sessionId: session.id,
        updatedAt: session.updatedAt,
        running: false,
        blank: session.events.length === 0,
        ...(session.header.cwd === undefined ? {} : { cwd: session.header.cwd })
      }));
      return { items };
    },
    /** @param {{ sessionId: string, provider: string, model: string, reasoningEffort?: string }} request */
    async selectModel(request) {
      if (!sessions.has(request.sessionId)) {
        const error = new Error(`session "${request.sessionId}" not found`);
        /** @type {any} */ (error).code = 'session/not-found';
        throw error;
      }
      if (request.model === 'missing') {
        const error = new Error('model is not advertised by the provider');
        /** @type {any} */ (error).code = 'session/model-unavailable';
        throw error;
      }
      const selected = {
        provider: request.provider,
        model: request.model,
        ...(request.reasoningEffort === undefined ? {} : { reasoningEffort: request.reasoningEffort })
      };
      currentModels.set(request.sessionId, selected);
      modelSelections.push({ sessionId: request.sessionId, ...selected });
      return { selected: { ...selected } };
    }
  };

  const sessionsService = {
    /** @param {string} sessionId */
    get(sessionId) {
      return sessions.get(sessionId);
    },
    async flush() { return true; }
  };

  services.set('agentDefaultModel', { currentSelection: () => ({
    provider: 'provider-a', model: 'model-a', reasoningEffort: 'max'
  }) });
  const efforts = ['off', 'low', 'high', 'max'];
  services.set('llm', {
    resolveModelInfo: async () => ({ reasoning: { efforts: efforts.map((id) => ({ id })) } }),
    async resolveCallConfig(selection) {
      if (selection.reasoningEffort !== undefined && !efforts.includes(selection.reasoningEffort)) {
        throw Object.assign(new Error('unsupported reasoning effort'), { code: 'UNSUPPORTED_REASONING_EFFORT' });
      }
      return { reasoningEffort: 'max', ...selection };
    }
  });
  services.set('sessionController', sessionController);
  // 宿主把模型目录挂在独立的 `modelController` 服务上（`catalog()`），不再走 sessionController。
  /** @type {{ catalog: () => Promise<any> }} */
  const modelController = {
    async catalog() {
      return {
        default: { provider: 'provider-a', model: 'model-a', reasoningEffort: 'max' },
        routableProviders: ['provider-a'],
        groups: [{ id: 'provider-a', name: 'Provider A', models: [{ id: 'model-a', name: 'Model A' }, { id: 'model-b', name: 'Model B' }, { id: 'vendor/model-b', name: 'Vendor B' }] }],
        failures: []
      };
    }
  };
  services.set('modelController', modelController);
  services.set('sessions', sessionsService);
  services.set('agents', {
    /** @param {string} sessionId */
    get(sessionId) {
      return agents.get(sessionId);
    },
    /** @param {any} session */
    turnBoundaryOf(session) {
      const open = session.events.at(-1);
      return { turn: 0, step: 0, openTurnStartSeq: open?.type === 'turn/start' ? open.seq : null, lastTurn: 0 };
    }
  });
  // 工作区注册表：list/create 两个面足够覆盖"幂等登记默认工作区"。
  // create 对同一路径复用已有条目，与真实宿主一致（plugin 侧仍会先 list 再决定是否 create）。
  services.set('workspaceRegistry', {
    list() {
      return workspaces.map((workspace) => ({ ...workspace }));
    },
    /** @param {string} id */
    get(id) {
      return workspaces.find((workspace) => workspace.id === id) ?? undefined;
    },
    /** 已归档会话 id（真实注册表同名字段）。 */
    get archivedSessionIds() {
      return archivedSessionIds;
    },
    /**
     * 与真实宿主一致：按路径找条目并带上 attachSession。
     * 找不到（或目录根本没登记）时返回 undefined，调用方据此决定是否挂接。
     * @param {string} path
     */
    async resolveByPath(path) {
      const existing = workspaces.find((workspace) => workspace.path === path);
      if (existing === undefined) return undefined;
      return {
        ...existing,
        /** @param {string} sessionId */
        async attachSession(sessionId) {
          if (attachFailures.has(sessionId)) throw new Error('session "' + sessionId + '" could not attach to workspace "' + existing.id + '"');
          workspaceAttaches.push({ path, sessionId });
          existing.sessionIds = [...(existing.sessionIds ?? []), sessionId];
        }
      };
    },
    /**
     * @param {string} path
     * @param {string} [title]
     */
    async create(path, title) {
      workspaceCreates.push({ path, ...(title === undefined ? {} : { title }) });
      const existing = workspaces.find((workspace) => workspace.path === path);
      if (existing !== undefined) return { ...existing };
      const workspace = {
        id: `workspace-${workspaces.length + 1}`,
        path,
        title: title ?? path
      };
      workspaces.push(workspace);
      return { ...workspace };
    }
  });
  // 定时任务服务（契约 §7 / §13 的最小子集）：list/edit 两面 + 目录供测试预置。
  const scheduleService = {
    /** 与真实宿主一致：分页返回（默认每页 100 条）并给出 total。 @param {{ active?: boolean, limit?: number, offset?: number }} [request] */
    async list(request = {}) {
      const matching = scheduleItems.filter((item) => request.active === undefined || (item.status === 'active') === request.active);
      const limit = typeof request.limit === 'number' && request.limit > 0 ? request.limit : 100;
      const offset = typeof request.offset === 'number' && request.offset > 0 ? request.offset : 0;
      const items = matching.slice(offset, offset + limit).map((item) => structuredClone(item));
      return { items, shown: items.length, total: matching.length, limit, offset };
    },
    /** @param {any} request */
    async edit(request) {
      scheduleEdits.push(structuredClone(request));
      const item = scheduleItems.find((row) => row.id === request.id);
      if (item === undefined) return { id: request.id, code: 'schedule_not_found' };
      if (request.expectedUpdatedAt !== undefined && request.expectedUpdatedAt !== (item.updatedAt ?? null)) {
        return { id: request.id, code: 'schedule_conflict' };
      }
      if (request.action === 'delete') {
        scheduleItems.splice(scheduleItems.indexOf(item), 1);
        dispatch('schedule/changed');
        return { id: request.id, deleted: true };
      }
      const patch = request.patch ?? {};
      if (patch.target !== undefined) {
        const target = patch.target;
        if (target.kind === 'session') {
          item.target = { kind: 'session', sessionId: target.sessionId };
        } else if (target.kind === 'new_once') {
          sessionCounter += 1;
          item.target = { kind: 'new_once', sessionId: `schedule-session-${sessionCounter}`, create: { ...(target.create ?? {}) } };
        } else {
          item.target = { kind: 'new', create: { ...(target.create ?? {}) } };
        }
      }
      if (patch.active !== undefined) item.status = patch.active ? 'active' : 'paused';
      item.updatedAt = new Date(Date.now() + scheduleEdits.length).toISOString();
      dispatch('schedule/changed');
      return structuredClone(item);
    }
  };
  // 与 dsh-schedule 一致的两个归档钩子：
  // - session-activity waterfall：仍指向该会话的活跃任务会被报成 activity，归档据此拒绝；
  // - session-stop：stopActivity 归档时删掉这些任务。
  ctx.on('workspace/session-activity', async (/** @type {any} */ request, /** @type {any} */ next) => {
    const active = scheduleItems.filter((item) => item.status === 'active' && item.target?.kind === 'session' &&
      item.target.sessionId === request?.sessionId);
    const rest = await next();
    if (active.length === 0) return rest;
    return [{ kind: 'schedule', items: active.map((item) => ({ id: item.id, label: item.title })) }, ...rest];
  });
  ctx.on('workspace/session-stop', async (/** @type {any} */ request) => {
    for (const item of [...scheduleItems]) {
      if (item.target?.kind === 'session' && item.target.sessionId === request?.sessionId) {
        scheduleItems.splice(scheduleItems.indexOf(item), 1);
      }
    }
  });
  services.set('schedule', scheduleService);
  services.set('appExit', (/** @type {number} */ code) => exits.push(code));
  services.set('agentPresets', {
    /** @returns {Promise<Array<{ id: string, name?: string, isDefault?: boolean }>>} */
    async list() {
      return [{ id: 'standard', name: '标准', isDefault: true }, { id: 'minimal', name: '极简' }];
    },
    /**
     * @param {{ id: string }} agent
     * @param {string} preset
     */
    async select(agent, preset) {
      presetSelections.push({ sessionId: agent.id, preset });
      if (presetOutcome === 'locked') {
        const error = new Error('This session has already started');
        /** @type {any} */ (error).code = 'agent-preset/locked';
        throw error;
      }
      if (presetOutcome === 'not-found') {
        const error = new Error('Unknown agent preset');
        /** @type {any} */ (error).code = 'agent-preset/not-found';
        throw error;
      }
      return preset;
    }
  });
  services.set('userQuestions', {
    /**
     * @param {{ id: string }} agent
     * @param {string} callId
     * @param {{ answers: any[] }} batch
     */
    answer(agent, callId, batch) {
      questionAnswers.push({ sessionId: agent.id, callId, batch });
      return questionAnswerResult;
    }
  });

  return {
    home,
    ctx,
    scheduleItems,
    scheduleEdits,
    archivedSessionIds,
    /**
     * 与真实 `workspaceRegistry.archiveSession` 同一套顺序：
     * 1) 未开 `stopActivity` 时先跑 `workspace/session-activity` waterfall，有 activity 直接拒绝归档；
     * 2) 写入归档集合；
     * 3) `stopActivity: true` 时再跑 `workspace/session-stop` 删掉该会话的任务；
     * 4) 最后派发 `workspace/session-archived`。
     * @param {string} sessionId
     * @param {{ stopActivity?: boolean }} [options]
     * @returns {Promise<void>}
     */
    async archiveSession(sessionId, options = {}) {
      if (archivedSessionIds.includes(sessionId)) return;
      if (options.stopActivity !== true) {
        const activity = await dispatchWaterfall('workspace/session-activity', { sessionId });
        if (activity.length > 0) {
          const error = new Error('session "' + sessionId + '" still has active work');
          /** @type {any} */ (error).code = 'workspace/active-session';
          /** @type {any} */ (error).details = { sessionId, activity };
          throw error;
        }
      }
      archivedSessionIds.push(sessionId);
      if (options.stopActivity === true) await dispatchParallel('workspace/session-stop', { sessionId });
      await dispatchParallel('workspace/session-archived', { sessionId });
    },
    /**
     * 让该会话的挂接持续失败（建会话时的自动挂接与后续 attachSession 都会抛错），
     * 直到 healWorkspaceAttach。
     * @param {string} sessionId
     */
    failWorkspaceAttach(sessionId) {
      attachFailures.add(sessionId);
    },
    /** @param {string} sessionId 解除挂接失败。 */
    healWorkspaceAttach(sessionId) {
      attachFailures.delete(sessionId);
    },
    /** @param {any} item 预置一个定时任务目录项。 */
    seedSchedule(item) {
      scheduleItems.push(structuredClone(item));
    },
    logs,
    exits,
    prompts,
    creates,
    workspaces,
    workspaceCreates,
    workspaceAttaches,
    cancels,
    questionAnswers,
    presetSelections,
    modelSelections,
    sessions,
    agents,
    services,
    sessionController,
    modelController,
    /** @param {Error} error */
    failNextPrompt(error) {
      nextPromptError = error;
    },
    /** @param {Error} error */
    failNextCreate(error) {
      nextCreateError = error;
    },
    /** @param {boolean} value */
    setQuestionAnswerResult(value) {
      questionAnswerResult = value;
    },
    /** @param {'ok'|'locked'|'not-found'} value */
    setPresetOutcome(value) {
      presetOutcome = value;
    },
    /** @param {string} sessionId @param {string} [cwd] */
    makeSession,
    /** @param {string} path @param {string} [title] 预置已有工作区（验证"不覆盖"用） */
    seedWorkspace(path, title) {
      workspaces.push({ id: `workspace-${workspaces.length + 1}`, path, title: title ?? path });
    },
    appendSessionEvent,
    dispatch,
    dispatchWaterfall,
    /** @param {string} name @param {any} payload */
    dispatchAgentEvent(name, payload) {
      dispatch(name, payload);
    },
    /** 与 Cordis 一样并发执行 effect disposer，用于验证显式停服协调。 */
    async dispose() {
      await Promise.all([...effects].reverse().map(effect=>Promise.resolve().then(()=>effect.dispose())));
      effects.length = 0;
    },
    /** @param {string} path */
    readJson(path) {
      return JSON.parse(readFileSync(path, 'utf8'));
    }
  };
}

/**
 * 记录型适配器：所有出站都被记下来，可以注入失败。
 * @param {{ id?: string }} [options]
 */
export function createFakeAdapter({ id = 'telegram' } = {}) {
  /** @type {Array<{ kind: 'send'|'edit', chatId: string, threadId?: string, text: string, messageId?: string, buttons?: any }>} */
  const outbox = [];
  /** @type {string[]} */
  const acks = [];
  /** @type {Array<{ chatId: string, threadId?: string }>} */
  const typings = [];
  /** @type {Array<{ chatId: string, messageId: string, emoji: string | null }>} */
  const reactions = [];
  /** @type {any} */
  let host;
  let counter = 0;
  /** @type {Error | null} */
  let nextSendError = null;
  /** @type {Error | null} */
  let nextEditError = null;

  /** @type {import('../../src/protocol.js').ChannelAdapter} */
  const adapter = {
    id,
    /** @param {any} registeredHost */
    async start(registeredHost) {
      host = registeredHost;
    },
    async stop() {},
    /**
     * @param {{ chatId: string, threadId?: string }} chat
     * @param {string} text
     * @param {{ buttons?: any }} [options]
     */
    async send(chat, text, options = {}) {
      if (nextSendError !== null) {
        const error = nextSendError;
        nextSendError = null;
        throw error;
      }
      counter += 1;
      const messageId = `m${counter}`;
      outbox.push({ kind: 'send', chatId: chat.chatId, ...(chat.threadId === undefined ? {} : { threadId: chat.threadId }), text, messageId, ...(options.buttons === undefined ? {} : { buttons: options.buttons }) });
      return { messageId };
    },
    /**
     * @param {{ chatId: string, threadId?: string }} chat
     * @param {string} messageId
     * @param {string} text
     * @param {{ buttons?: any }} [options]
     */
    async edit(chat, messageId, text, options = {}) {
      if (nextEditError !== null) {
        const error = nextEditError;
        nextEditError = null;
        throw error;
      }
      if (outbox.some((entry) => entry.kind === 'edit' && entry.messageId === messageId && entry.text === text)) return 'unchanged';
      outbox.push({ kind: 'edit', chatId: chat.chatId, ...(chat.threadId === undefined ? {} : { threadId: chat.threadId }), text, messageId, ...(options.buttons === undefined ? {} : { buttons: options.buttons }) });
      return 'ok';
    },
    /** @param {{ chatId: string, threadId?: string }} chat */
    async typing(chat) {
      typings.push({ chatId: chat.chatId, ...(chat.threadId === undefined ? {} : { threadId: chat.threadId }) });
    },
    /** @param {string} callbackId @param {string} [text] */
    async ackCallback(callbackId, text) {
      acks.push(`${callbackId}:${text ?? ''}`);
    },
    /** @param {{ chatId: string, threadId?: string }} chat @param {string} messageId @param {string | null} emoji */
    async react(chat, messageId, emoji) {
      reactions.push({ chatId: chat.chatId, messageId, emoji });
    },
    async probe() {
      return { ok: true, detail: 'fake' };
    }
  };

  return {
    adapter,
    outbox,
    acks,
    typings,
    reactions,
    get host() {
      return host;
    },
    /** @param {Error} error */
    failNextSend(error) {
      nextSendError = error;
    },
    /** @param {Error} error */
    failNextEdit(error) {
      nextEditError = error;
    },
    /** @returns {string} */
    lastText() {
      return outbox.at(-1)?.text ?? '';
    }
  };
}