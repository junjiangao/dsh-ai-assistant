import { readFileSync } from 'node:fs';
import { writeJsonAtomicSync } from './json-store.js';
import { validPart } from '@junjiangao/assistant-runtime/util';
import { routeKey } from './util.js';

export const ENTRY_FIELDS = Object.freeze({
  reply: ['final', 'stream', 'status'],
  progress: ['on', 'off'],
  typing: ['on', 'off'],
  anchor: ['off', 'first', 'all'],
  trigger: ['legacy', 'mention', 'all', 'off'],
  steps: ['compact', 'standard', 'detailed'],
  replies: ['all', 'final'],
  usage: ['off', 'compact', 'detailed'],
  input: ['queue', 'steer']
});

/** @typedef {keyof typeof ENTRY_FIELDS} EntryField */
/** @typedef {{ channel:string, account:string, chatId:string, threadId?:string }} EntryRoute */
/** @typedef {{ reply:'final'|'stream'|'status', progress:'on'|'off', typing:'on'|'off', anchor:'off'|'first'|'all', trigger:'legacy'|'mention'|'all'|'off', steps:'compact'|'standard'|'detailed', replies:'all'|'final', usage:'off'|'compact'|'detailed', input:'queue'|'steer' }} EntryPolicy */
/** @typedef {{ streaming?:boolean, status?:boolean, selected?:Partial<EntryPolicy>, source?:Partial<Record<EntryField,string>> }} EntryDefaults */
/** @typedef {{ policy:EntryPolicy, source:Record<EntryField,string>, effectiveReply:EntryPolicy['reply'], revision:number, supported:EntryPolicy['reply'][] }} EntryView */

const BASE = Object.freeze(/** @type {EntryPolicy} */ ({
  reply: 'final', progress: 'on', typing: 'on', anchor: 'first', trigger: 'legacy', steps: 'standard', replies: 'all', usage: 'off', input: 'queue'
}));

/** @param {unknown} input @returns {input is EntryRoute} */
export function validEntryRoute(input) {
  const route = /** @type {Partial<EntryRoute>|undefined|null} */ (input);
  return route !== null && route !== undefined && validPart(route.channel) &&
    validPart(route.account) && validPart(route.chatId) && (route.threadId === undefined || validPart(route.threadId));
}

/** @param {string} field @returns {field is EntryField} */
export function isEntryField(field) {
  return Object.hasOwn(ENTRY_FIELDS, field);
}

/** @param {unknown} input @returns {input is Partial<EntryPolicy>} */
function validChanges(input) {
  return input !== null && typeof input === 'object' && !Array.isArray(input) &&
    Object.entries(input).every(([field, value]) => isEntryField(field) && ENTRY_FIELDS[field].includes(value));
}

/** @param {string} path @param {(text:string)=>void} warn */
export function createEntrySettings(path, warn) {
  /** @type {{version:1,entries:Record<string,{revision:number,overrides:Partial<EntryPolicy>}>}} */
  let state = { version: 1, entries: {} };
  let usable = true;
  try {
    const saved = JSON.parse(readFileSync(path, 'utf8'));
    if (saved?.version !== 1 || !saved.entries || typeof saved.entries !== 'object' || Array.isArray(saved.entries) ||
        Object.values(saved.entries).some((entry) => {
          const item = /** @type {any} */ (entry);
          return !Number.isSafeInteger(item?.revision) || item.revision < 0 || !validChanges(item.overrides);
        })) throw new Error('invalid settings');
    state = saved;
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') {
      usable = false;
      warn('消息入口设置无法读取，暂用机器人默认值，原配置已保留');
    }
  }

  return {
    /** @param {EntryRoute} route @param {EntryDefaults} [defaults] @returns {EntryView} */
    read(route, defaults = {}) {
      const saved = state.entries[routeKey(route)];
      const overrides = saved?.overrides ?? {};
      const policy = { ...BASE, ...defaults.selected, ...overrides };
      const source = /** @type {EntryView['source']} */ (Object.fromEntries(Object.keys(BASE).map((key) => {
        const field = /** @type {EntryField} */ (key);
        return [field, Object.hasOwn(overrides, field) ? '入口覆盖' : defaults.source?.[field] ?? '默认'];
      })));
      /** @type {EntryView['supported']} */
      const supported = ['final'];
      if (defaults.streaming) supported.push('stream');
      if (defaults.status) supported.push('status');
      const effectiveReply = !supported.includes(policy.reply) ? 'final'
        : policy.reply === 'stream' && policy.replies === 'final' ? (defaults.status && policy.progress === 'on' ? 'status' : 'final')
          : policy.reply === 'status' && policy.progress === 'off' ? 'final' : policy.reply;
      return { policy, source, effectiveReply, revision: saved?.revision ?? 0, supported };
    },
    keys: () => Object.keys(state.entries).filter((key) => Object.keys(state.entries[key].overrides).length > 0),
    writable: () => usable,
    /**
     * @param {EntryRoute} route @param {number} revision
     * @param {Partial<Record<EntryField, string|null>> | null} changes
     */
    save(route, revision, changes) {
      if (!usable) throw new Error('入口配置无法写入，请先核对原文件。');
      if (!validEntryRoute(route)) throw new TypeError('消息入口无效');
      const key = routeKey(route);
      const before = state.entries[key];
      if ((before?.revision ?? 0) !== revision) return false;
      const overrides = changes === null ? {} : { ...before?.overrides };
      for (const [field, value] of Object.entries(changes ?? {})) {
        if (!isEntryField(field) || (value !== null && !ENTRY_FIELDS[field].includes(value))) throw new TypeError('设置值无效');
        if (value === null) delete overrides[field];
        else Object.assign(overrides, { [field]: value });
      }
      const next = { ...state, entries: { ...state.entries, [key]: { revision: revision + 1, overrides } } };
      writeJsonAtomicSync(path, next);
      state = next;
      return true;
    }
  };
}

/** @param {EntryView} entry @param {EntryField[]} fields */
export function describeEntry(entry, fields) {
  return fields.map((field) => `${field} · ${entry.policy[field]}（${entry.source[field]}）`)
    .concat(fields.includes('reply') && entry.policy.reply !== entry.effectiveReply ? [`实际回复模式 · ${entry.effectiveReply}`] : [])
    .join('\n');
}
