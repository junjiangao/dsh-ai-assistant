import { canonicalWorkspacePath } from './workspace.js';

/** Build the stable identity of one admitted IM message for task and memory scope.
 * @param {{chat:{key:string,source:string,bot:string,ref:{type?:string},parent?:string,rootMessage?:string},senderId:string,roleId:string,cwd:string}} input
 * @returns {{source:string,bot:string,chatKey:string,chatType:string|undefined,parentChatKey?:string,rootMessageKey?:string,senderId:string,roleId:string,cwd:string}}
 */
export function imChatOrigin({ chat, senderId, roleId, cwd }) {
  return { source:String(chat.source), bot:String(chat.bot), chatKey:String(chat.key), chatType:chat.ref.type,
    ...(chat.parent === undefined ? {} : {parentChatKey:String(chat.parent)}),
    ...(chat.rootMessage === undefined ? {} : {rootMessageKey:String(chat.rootMessage)}),
    senderId:String(senderId), roleId:String(roleId), cwd:canonicalWorkspacePath(cwd) };
}

/** Stable memory scope for one IM source, bot, chat, sender, role, and workspace.
 * @param {ReturnType<typeof imChatOrigin>} origin
 * @returns {string}
 */
export function imChatScope(origin) {
  // Keep the released direct-chat key so existing private memory remains available.
  if (origin.chatType === 'direct' && origin.parentChatKey === undefined && origin.rootMessageKey === undefined) {
    return JSON.stringify(['im-v2',origin.source,origin.bot,origin.chatKey,origin.senderId,origin.roleId,origin.cwd]);
  }
  return JSON.stringify(['im-v2',origin.source,origin.bot,origin.chatKey,origin.chatType,origin.parentChatKey,
    origin.rootMessageKey,origin.senderId,origin.roleId,origin.cwd]);
}
