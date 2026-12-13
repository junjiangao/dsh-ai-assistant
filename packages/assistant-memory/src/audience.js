/**
 * DSH may share a dispatcher between several conversations. Resolve the exact
 * admitted turn, never its last cached sender or the dispatcher's home. IM,
 * children and scheduled sessions must not read the local personal library.
 * @param {any} ctx @param {string} id
 */
export function memoryAudience(ctx,id) {
  const tasks=ctx.get('assistantTasks');
  const role=ctx.get('assistantRoles')?.resolveSessionScope(id)?.memoryScope;
  const task=tasks?.findChild(id);
  if(task)return {scope:JSON.stringify(['task',task.id]),label:'独立任务',shared:true};
  if(tasks?.isScheduleSession(id))return {scope:JSON.stringify(['schedule',id]),label:'独立调度',shared:true};
  const im=ctx.get('im');
  const record=im?.sessions.of(id);
  if(record || id.startsWith('im-')) {
    const message=ctx.get('assistantNativeIm')?.currentTrigger(id);
    if(record?.sessionId===id && message && record.bindings.some((/** @type {any} */ binding)=>
      binding.chat===message.chat.key && (!binding.thread || binding.thread===message.thread?.id))) {
      return {scope:JSON.stringify(['im',message.chat.source,message.chat.key,message.thread?.id ?? null,role ?? null]),
        label:role ? '仅当前入口和角色' : '仅当前入口',shared:true,admitted:true};
    }
    return {scope:JSON.stringify(['isolated',id]),label:'当前无已确认的消息入口',shared:true,unavailable:true};
  }
  return {scope:role,label:role ? '当前角色' : '个人库',shared:false};
}
