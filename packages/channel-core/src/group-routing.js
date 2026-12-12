import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeJsonAtomicSync } from './json-store.js';
import { validPart } from '@junjiangao/assistant-runtime/util';

/** @typedef {{channel:string, account:string, alias:string}} GroupMember */
/** @typedef {{chatId:string, primary:string, mode:'primary'|'round-robin', maxResponders:number, members:GroupMember[], botUsers:Set<string>}} GroupPolicy */

/** @param {unknown} value @returns {GroupPolicy[]} */
export function configuredGroupRouting(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 100) throw new TypeError('groupRouting 须为数组，最多 100 个群');
  const seen = new Set();
  return value.map((row) => {
    if (row === null || typeof row !== 'object' || Array.isArray(row) ||
        Object.keys(row).some((key) => !['chatId', 'primary', 'mode', 'maxResponders', 'members', 'botUsers'].includes(key))) {
      throw new TypeError('群协作配置无效');
    }
    const { chatId, primary, mode = 'primary', maxResponders = 1, members, botUsers = [] } = row;
    if (!validPart(chatId) || seen.has(chatId) || !['primary', 'round-robin'].includes(mode) ||
        !Number.isInteger(maxResponders) || maxResponders < 1 || maxResponders > 3 ||
        !Array.isArray(members) || members.length < 1 || members.length > 16 ||
        !Array.isArray(botUsers) || !botUsers.every(validPart)) throw new TypeError('群协作配置无效');
    const aliases = new Set();
    const endpoints = new Set();
    for (const entry of members) {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry) ||
          Object.keys(entry).some((key) => !['channel', 'account', 'alias'].includes(key))) throw new TypeError('群成员配置无效');
      const { channel, account, alias } = entry;
      if (!validPart(channel) || channel === 'telegram' || !validPart(account) ||
          typeof alias !== 'string' || !/^[\p{L}\p{N}_-]{1,32}$/u.test(alias) || aliases.has(alias) ||
          endpoints.has(channel + ':' + account)) throw new TypeError('群成员须有唯一的企微实例、账号与点名别名');
      aliases.add(alias);
      endpoints.add(channel + ':' + account);
    }
    if (!aliases.has(primary)) throw new TypeError('群协作首响机器人须为成员之一');
    seen.add(chatId);
    return { chatId, primary, mode, maxResponders, members, botUsers: new Set(botUsers) };
  });
}

/**
 * 每个群的新消息轮流选择一个实例。按上游消息 ID 复用持久化选择，
 * 让同一 Profile 下各实例以及进程重启后的重投都看到同一认领结果。
 * @param {{policies:GroupPolicy[],dir:string,warn:(text:string)=>void}} options
 */
export function createGroupClaims({ policies, dir, warn }) {
  if (policies.length === 0) return () => undefined;
  const file = join(dir, 'group-claims.json');
  /** @type {{entries:Array<[string,string]>, next:Record<string,number>}} */
  let claims = { entries: [], next: {} };
  let readable = true;
  if (policies.some((row) => row.mode === 'round-robin')) {
    try {
      const fromDisk = /** @type {typeof claims} */ (JSON.parse(readFileSync(file, 'utf8')));
      if (!Array.isArray(fromDisk?.entries) || !fromDisk.entries.every((row) => Array.isArray(row) && row.length === 2 && row.every((item) => typeof item === 'string')) ||
          typeof fromDisk?.next !== 'object' || fromDisk.next === null ||
          !Object.values(fromDisk.next).every((n) => Number.isInteger(n) && n >= 0)) throw new Error();
      claims = fromDisk;
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') {
        readable = false;
        warn('群认领记录无法读取，已暂停轮询群认领');
      }
    }
  }

  /** @param {GroupPolicy} policy @param {string} messageId */
  function pick(policy, messageId) {
    const key = JSON.stringify([policy.chatId, messageId]);
    const previous = claims.entries.find(([id]) => id === key)?.[1];
    if (previous !== undefined) return previous;
    const aliases = [policy.primary, ...policy.members.map(({ alias }) => alias).filter((alias) => alias !== policy.primary)];
    const groupKey = JSON.stringify(policy.chatId);
    const position = (claims.next[groupKey] ?? 0) % aliases.length;
    const selected = aliases[position];
    /** @type {typeof claims} */
    const next = {
      entries: [...claims.entries.slice(-2047), [key, selected]],
      next: { ...claims.next, [groupKey]: (position + 1) % aliases.length }
    };
    writeJsonAtomicSync(file, next);
    claims = next;
    return selected;
  }

  return (/** @type {import('./protocol.js').InboundEvent} */ event, control = false) => decide(event, policies, pick, readable, control);
}

/** @param {import('./protocol.js').InboundEvent} event @param {GroupPolicy[]} policies @param {(policy:GroupPolicy,id:string)=>string} pick @param {boolean} readable @param {boolean} control */
function decide(event, policies, pick, readable, control) {
  if (event.chatType !== 'group' || event.channel === 'telegram') return undefined;
  const policy = policies.find((row) => row.chatId === (event.policyChatId ?? event.chatId));
  if (policy === undefined) return undefined;
  const member = policy.members.find(({ channel, account }) => channel === event.channel && account === event.account);
  if (member === undefined) return { accepted: false, selected: [], reason: 'not-a-member' };
  const aliases = policy.members.map(({ alias }) => alias);
  const mentioned = [...new Set(event.groupMentions ?? [])];
  let selected = [policy.primary];
  let reason = 'primary';
  if (policy.botUsers.has(event.userId)) {
    selected = [];
    reason = 'bot-sender';
  } else if (control) {
    const matches = mentioned.filter((alias) => aliases.includes(alias));
    selected = matches.length === 1 ? matches : mentioned.length === 0 ? [policy.primary] : [];
    reason = 'command-target';
  } else if (mentioned.length > 0) {
    selected = mentioned.filter((alias) => aliases.includes(alias)).slice(0, policy.maxResponders);
    reason = 'mention';
  } else if (policy.mode === 'round-robin' && !readable) {
    selected = [];
    reason = 'claim-state-unavailable';
  } else if (policy.mode === 'round-robin' && event.groupMessageId !== undefined) {
    selected = [pick(policy, event.groupMessageId)];
    reason = 'round-robin';
  }
  return { accepted: selected.includes(member.alias), selected, reason };
}
