import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * assistant-startup 需要的最小假宿主：只实现它真正读写的面。
 * @param {{ dshHome?: string }} [options]
 */
export function createStartupHost({ dshHome } = {}) {
  const home = dshHome ?? mkdtempSync(join(tmpdir(), 'assistant-startup-'));
  mkdirSync(home, { recursive: true });
  /** @type {Map<string, any>} */
  const services = new Map();
  /** @type {Map<string, Function[]>} */
  const listeners = new Map();
  /** @type {number[]} */
  const exits = [];
  /** @type {string[]} */
  const logs = [];
  /** @type {Map<string, any>} */
  const sessions = new Map();
  /** @type {Array<any>} */
  const prompts = [];
  /** @type {Array<any>} */
  const creates = [];
  /** @type {Array<any>} */
  const cancels = [];
  let counter = 0;

  /** @param {string} sessionId @param {string} [cwd] */
  function makeSession(sessionId, cwd = home) {
    /** @type {any} */
    const session = {
      id: sessionId,
      header: { id: sessionId, cwd },
      events: [],
      seq: 0,
      snapshotEvents: (from = 0, to) => session.events.slice(from, to ?? session.events.length)
    };
    sessions.set(sessionId, session);
    return session;
  }

  /** @param {string} sessionId @param {any} event */
  function append(sessionId, event) {
    const session = sessions.get(sessionId);
    if (session === undefined) throw new Error(`unknown session ${sessionId}`);
    const withSeq = { seq: session.seq, ...event };
    session.events.push(withSeq);
    session.seq += 1;
    dispatch('session/event', session, withSeq);
    return withSeq;
  }

  /** @param {string} name @param {...any} args */
  function dispatch(name, ...args) {
    for (const callback of [...(listeners.get(name) ?? [])]) callback(...args);
  }

  /** @type {any} */
  const ctx = {
    /** @param {string} name */
    get: (name) => services.get(name),
    /** @param {string[]} keys @param {Function} callback */
    inject(keys, callback) {
      if (keys.every(key => services.has(key))) callback(Object.fromEntries(services));
    },
    /** @param {string} name @param {any} value */
    provide(name, value) {
      services.set(name, value);
      return () => services.delete(name);
    },
    /** @param {string} name @param {Function} callback */
    on(name, callback) {
      const list = listeners.get(name) ?? [];
      list.push(callback);
      listeners.set(name, list);
      return () => {
        const index = list.indexOf(callback);
        if (index >= 0) list.splice(index, 1);
      };
    },
    /** @param {Function} factory @param {string} label */
    effect(factory, label) {
      const dispose = factory();
      return typeof dispose === 'function' ? dispose : () => {};
    },
    logger: {
      debug: (/** @type {string} */ message) => logs.push(`debug: ${message}`),
      info: (/** @type {string} */ message) => logs.push(`info: ${message}`),
      warn: (/** @type {string} */ message) => logs.push(`warn: ${message}`),
      error: (/** @type {string} */ message) => logs.push(`error: ${message}`)
    }
  };

  /** @type {Array<{ id: string, path: string, title?: string }>} */
  const workspaces = [];
  /** @type {Array<{ path: string, title?: string }>} */
  const workspaceCreates = [];

  const sessionController = {
    /** @param {{ agentPreset?: string, cwd?: string, workspaceId?: string }} [request] */
    async create(request = {}) {
      // 与真实宿主一致：workspaceId 决定 cwd（两者互斥）。
      const workspace = request.workspaceId === undefined
        ? undefined : workspaces.find((row) => row.id === request.workspaceId);
      if (request.workspaceId !== undefined && workspace === undefined) {
        const error = new Error('workspace "' + request.workspaceId + '" not found');
        /** @type {any} */ (error).code = 'workspace/not-found';
        throw error;
      }
      creates.push({ ...request, ...(workspace === undefined ? {} : { cwd: workspace.path }) });
      counter += 1;
      const sessionId = `session-${counter}`;
      makeSession(sessionId, workspace?.path);
      return { sessionId };
    },
    /** @param {{ sessionId: string }} request */
    async prompt(request) {
      prompts.push({ ...request });
      return { accepted: true };
    },
    /** @param {string} sessionId */
    async resolveAgent(sessionId) {
      const session = sessions.get(sessionId);
      if (session === undefined) return { error: new Error('not found') };
      return {
        agent: {
          id: sessionId,
          session,
          status: 'idle',
          whenIdle: async () => {},
          followup: () => {}
        }
      };
    },
    /** @param {{ sessionId: string }} request */
    cancel(request) {
      cancels.push({ ...request });
      return { accepted: true };
    }
  };

  services.set('sessionController', sessionController);
  // 工作区注册表：只实现 ensureWorkspace 用到的 list/create 两面。
  services.set('workspaceRegistry', {
    list: () => workspaces.map((row) => ({ ...row })),
    /** @param {string} id */
    get: (id) => workspaces.find((row) => row.id === id),
    /** @param {string} path @param {string} [title] */
    async create(path, title) {
      workspaceCreates.push({ path, ...(title === undefined ? {} : { title }) });
      const existing = workspaces.find((row) => row.path === path);
      if (existing !== undefined) return { ...existing };
      const workspace = { id: `workspace-${workspaces.length + 1}`, path, ...(title === undefined ? {} : { title }) };
      workspaces.push(workspace);
      return { ...workspace };
    }
  });
  services.set('sessions', { get: (/** @type {string} */ id) => sessions.get(id) });
  services.set('subagents', { waitForTreeWork: async () => false });
  services.set('appExit', (/** @type {number} */ code) => exits.push(code));

  return {
    home,
    ctx,
    services,
    sessions,
    workspaces,
    workspaceCreates,
    prompts,
    creates,
    cancels,
    exits,
    logs,
    makeSession,
    append,
    dispatch
  };
}

/**
 * 收集写入的假 stdout/stderr。
 * @returns {{ write: (chunk: string) => void, text: () => string }}
 */
export function capture() {
  let buffer = '';
  return {
    write(chunk) {
      buffer += chunk;
    },
    text() {
      return buffer;
    }
  };
}

/**
 * @param {string} path
 * @param {string} content
 */
export function writeFileAt(path, content) {
  mkdirSync(dirnameOf(path), { recursive: true });
  writeFileSync(path, content, 'utf8');
}

/** @param {string} path */
function dirnameOf(path) {
  return path.slice(0, path.lastIndexOf('/'));
}
