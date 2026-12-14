/** Satori app and chat identifiers can contain colons; they are not joined with a delimiter here.
 * @param {unknown} value @returns {value is string} */
function validPart(value) {
  return typeof value === 'string' && value.length <= 256 && /^[^\s\p{Cc}|]+$/u.test(value);
}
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
        (threadId !== undefined && (chatId === undefined || !validPart(threadId))) ||
        (mode !== 'fixed' && mode !== 'default')) throw new Error('角色绑定的入口、角色或模式无效');
    const key = JSON.stringify([channel, account, chatId, threadId]);
    if (seen.has(key)) throw new Error('同一入口只能配置一条角色绑定');
    seen.add(key);
    return { channel, account, ...(chatId === undefined ? {} : { chatId }),
      ...(threadId === undefined ? {} : { threadId }), roleId, mode };
  });
}

/** Match the most specific native connector entry. Never infer an account from the sender.
 * @param {{channel:string,account:string,chatId:string,threadId?:string}} event @param {RoleBinding[]} bindings */
export function matchRoleBinding(event, bindings) {
  let instance, chat;
  for (const row of bindings) {
    if (row.channel !== event.channel || row.account !== event.account) continue;
    if (row.chatId === undefined) { instance = row; continue; }
    if (row.chatId !== event.chatId) continue;
    if (row.threadId === undefined) chat = row;
    else if (row.threadId === event.threadId) return row;
  }
  return chat ?? instance;
}
