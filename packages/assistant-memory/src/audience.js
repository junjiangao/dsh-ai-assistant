import { imChatOrigin, imChatScope } from '@junjiangao/assistant-runtime/im-origin';

/**
 * DSH can host several chats under one source. Only a live, claimed message
 * on our single-recipient route can open an IM store. The scope survives a
 * new session, not a different bot, conversation, sender, topic, project or role.
 * @param {any} ctx @param {string} id @param {{preview?:boolean}} [options]
 */
export function memoryAudience(ctx,id,{preview=false}={}) {
  const tasks=ctx.get('assistantTasks');
  const task=tasks?.findChild(id);
  if(task)return {scope:JSON.stringify(['task',task.id]),label:'独立任务',shared:true};
  if(tasks?.isScheduleSession(id))return {scope:JSON.stringify(['schedule',id]),label:'独立调度',shared:true};
  const record=ctx.get('im')?.sessions.of(id);
  const role=ctx.get('assistantRoles')?.resolveSessionScope(id);
  if(record || id.startsWith('im-') || ctx.get('im')?.sessions.wasAdopted?.(id) ||
      ctx.get('assistantRoles')?.workspaces?.get?.(id)?.imRoot) {
    const native=ctx.get('assistantNativeIm');
    // /whoami can preview its own scope label. Reads, writes, prompt sections
    // and remote tools require a real inbox claim, never a command preview.
    const message=(preview && native?.commandTrigger?.(id)) || native?.currentTrigger?.(id);
    const meta=record?.meta;
    const cwd=record?.composition?.cwd;
    if(record?.sessionId===id && record.owner==='assistant-native-im' && record.chat &&
       message?.via==='platform' && message.sender?.self===false && message.sender.id && meta?.roleId &&
       typeof cwd==='string' && cwd && typeof native?.inboxId==='function' &&
       (!role?.roleId || role.roleId===meta.roleId) && native.matches?.(record,message)) {
      const {chat,sender}=message;
      const direct=meta.chatType==='direct' && chat.ref.type==='direct';
      const scope=imChatScope(imChatOrigin({chat,senderId:sender.id,roleId:meta.roleId,cwd}));
      return {scope,label:direct ? '仅当前私聊、发送者和角色' : '仅当前入口、发送者和角色',
        shared:!direct,admitted:true,claim:{record,message,id:native.inboxId(id,message.key)}};
    }
    return {scope:JSON.stringify(['isolated',id]),label:'当前无已确认的消息入口',shared:true,unavailable:true};
  }
  const scope=role?.memoryScope;
  return {scope,label:scope ? '当前角色' : '个人库',shared:false};
}
