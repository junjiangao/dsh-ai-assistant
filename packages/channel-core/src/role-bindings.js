/** @typedef {{channel:string,account:string,chatId?:string,threadId?:string,roleId:string,mode:'fixed'|'default'}} RoleBinding */

/** @param {unknown} input @returns {RoleBinding[]} */
export function configuredRoleBindings(input) {
  if (input === undefined) return [];
  if (!Array.isArray(input) || input.length > 256) throw new Error('roleBindings 必须是数组，最多 256 条');
  const seen = new Set();
  return input.map((row) => {
    if (row === null || typeof row !== 'object' || Array.isArray(row) ||
        Object.keys(row).some((key) => !['channel', 'account', 'chatId', 'threadId', 'roleId', 'mode'].includes(key))) {
      throw new Error('角色绑定格式无效');
    }
    const { channel, account, chatId, threadId, roleId, mode } = row;
    if (!validPart(channel) || !validPart(account) || !validPart(roleId) ||
        (chatId !== undefined && !validPart(chatId)) ||
        (channel === 'telegram' ? !/^-\d+$/u.test(chatId ?? '') || !/^[1-9]\d*$/u.test(threadId ?? '') ||
          typeof chatId !== 'string' || typeof threadId !== 'string' : threadId !== undefined) ||
        (mode !== 'fixed' && mode !== 'default')) throw new Error('角色绑定的入口、角色或模式无效');
    const key = JSON.stringify([channel, account, chatId, threadId]);
    if (seen.has(key)) throw new Error('同一入口只能配置一条角色绑定');
    seen.add(key);
    return { channel, account, ...(chatId === undefined ? {} : { chatId }),
      ...(threadId === undefined ? {} : { threadId }), roleId, mode };
  });
}

/** @param {unknown} value @returns {value is string} */
export function validPart(value) {
  return typeof value === 'string' && value.length <= 160 && /^[^:\s\p{Cc}]+$/u.test(value);
}

/** @param {import('./protocol.js').InboundEvent} event @param {RoleBinding[]} bindings */
export function matchRoleBinding(event, bindings) {
  let instance;
  for (const row of bindings) {
    if (row.channel !== event.channel || row.account !== event.account) continue;
    if (row.chatId === undefined) { instance = row; continue; }
    const thread = event.threadId ?? (event.isForum === true ? '1' : undefined);
    if (row.chatId === event.chatId && row.threadId === thread) return row;
  }
  return instance;
}
