import { assertOperationActive } from '@junjiangao/assistant-runtime/operation-scope';
import { commandMenu } from './render.js';

const MANAGED = ['default', 'all_private_chats', 'all_group_chats'];
const GLOBAL = [...MANAGED, 'all_chat_administrators'];
const CHAT = ['chat', 'chat_administrators', 'chat_member'];

/** @typedef {{scope: {type: string, chat_id?: number, user_id?: number}, languageCode?: string}} MenuTarget */

/** Read only exact scope/language pairs; never guess a chat, member or locale.
 * @param {unknown} value
 * @returns {MenuTarget[]}
 */
export function menuCleanupTargets(value) {
  if (value === undefined || value === '') return [];
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { throw new Error('commandMenuCleanup: 需要 JSON 数组'); }
  }
  if (!Array.isArray(value) || value.length > 32) throw new Error('commandMenuCleanup: 最多 32 个明确的菜单范围');
  return value.map((entry) => {
    if (!entry || ![...GLOBAL, ...CHAT].includes(entry.type)) throw new Error('commandMenuCleanup: 未知菜单范围');
    const {type, language_code: lang} = entry;
    const keys = ['type', 'language_code'];
    /** @type {MenuTarget['scope']} */
    const scope = {type};
    if (CHAT.includes(type)) { keys.push('chat_id'); scope.chat_id = menuId(entry.chat_id, 'chat_id'); }
    if (type === 'chat_member') { keys.push('user_id'); scope.user_id = menuId(entry.user_id, 'user_id'); }
    if (Object.keys(entry).some(key => !keys.includes(key))) throw new Error('commandMenuCleanup: 范围字段不匹配');
    if (lang !== undefined && (typeof lang !== 'string' || !/^[a-z]{2}$/u.test(lang))) throw new Error('commandMenuCleanup: language_code 须为小写双字母语言代码，不分语言时省略');
    // Blank-language global menus are reconciled separately, never delete the live fallback.
    if (MANAGED.includes(type) && lang === undefined) throw new Error('commandMenuCleanup: 此无语言菜单由助手直接维护，无需清理');
    return {scope, ...(lang === undefined ? {} : {languageCode: lang})};
  });
}

/** @param {unknown} value @param {string} key */
function menuId(value, key) {
  if (!['number','string'].includes(typeof value) || !/^-?[1-9]\d*$/u.test(String(value)) || !Number.isSafeInteger(Number(value)) || (key === 'user_id' && Number(value) <= 0)) throw new Error('commandMenuCleanup: 需要有效的 '+key);
  return Number(value);
}

/** Core serializes registry changes. Cache only acknowledged writes for this adapter lifetime.
 * @param {any} transport @param {MenuTarget[]} cleanup
 */
export function createCommandMenuPublisher(transport, cleanup) {
  /** @type {Map<string,string>} */
  const published = new Map();
  const obsolete = new Map([{scope:{type:'all_chat_administrators'}}, ...cleanup].map(target => [JSON.stringify(target),target]));
  /** @param {Array<{name:string,description:string}>} commands */
  return async (commands) => {
    if (typeof transport.setMyCommands !== 'function' || typeof transport.deleteMyCommands !== 'function') throw new Error('channel-telegram: 传输不支持命令菜单同步');
    const menu = commandMenu(commands);
    const groupMenu = menu.filter(item => item.command !== 'topic');
    for (const type of MANAGED) {
      const desired = type === 'all_group_chats' ? groupMenu : menu;
      const signature = JSON.stringify(desired);
      if (published.get(type) === signature) continue;
      assertOperationActive();
      if (desired.length) await transport.setMyCommands({scope:{type}, commands:desired});
      else await transport.deleteMyCommands({scope:{type}});
      published.set(type, signature);
    }
    // Only remove overrides after the current fallback has actually been installed.
    const errors = [];
    for (const [key,target] of obsolete) {
      if (published.has(key)) continue;
      assertOperationActive();
      try {
        await transport.deleteMyCommands(target);
        published.set(key, 'cleared');
      } catch (err) {
        if (Number.isFinite(/** @type {any} */ (err)?.retryAfterMs)) throw err;
        errors.push(String(err));
      }
    }
    if (errors.length) throw new Error('channel-telegram: 旧命令菜单清理失败：' + errors.join('；'));
    return menu.length;
  };
}
