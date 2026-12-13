import { describeTask } from './outcomes.js';
/** @param {{tasks:ReturnType<import('./tasks.js').createTasks>,roles:any,originFor:(command:any)=>import('./tasks.js').Origin|undefined}} options */
export function createTaskCommand({tasks,roles,originFor}) {
  const agentRouting=roles.routing;
  /** @param {any} command */
  return async function taskCommand(command) {
    const origin=originFor(command);
    if(!origin)return '请从原 DSH 会话或唯一绑定的聊天中操作。';
    const [, action, reference, text] = /^(\S+)(?:\s+(\S+))?(?:\s+([\s\S]*))?$/u.exec(command.rawInput.trim()) ?? [];
    const enabled=agentRouting.enabled;
    const owned = enabled ? tasks.list(origin) : [];
    if (action === 'list' || action === undefined) {
      const rows=owned.slice(-10).reverse().map(task => describeTask(task, tasks.activeJobCount(task)));
      return rows.join('\n') || (enabled ? '当前话题没有后台任务。' : '当前未配置后台委派。');
    }
    if (!enabled) return '当前未配置后台委派。';
    if (action === 'start') {
      const role = reference === undefined ? undefined : agentRouting.roles.get(reference);
      if (role === undefined || !text?.trim() || text.length > 12000) return '用法：/task start <角色> <任务说明>。';
      const id = tasks.enqueue({ parentId:origin.sessionId, home:origin.home, role, prompt: text.trim(),
        requestId: JSON.stringify(['command',origin.sessionId,command.commandId]) });
      return '已接受任务 ' + id + '。可用 /task status ' + id + ' 查看状态。';
    }
    const task = owned.find((item) => item.id === reference);
    if (task === undefined) return '当前话题未找到该任务。';
    if (action === 'status') {
      return describeTask(task, tasks.activeJobCount(task)) +
        (task.delivery === 'rejected' ? '\n明确未达时可重发：/task retry '+task.id : '') +
        (task.result ? '\n' + task.result : '');
    }
    if (action === 'retry') {
      return await tasks.retryDelivery(task) ? '任务终稿已送达。' : '未确认送达，请查询任务状态。部分送达或回执未知时不会重发。';
    }
    if (action === 'cancel') return await tasks.cancel(task) ? '已请求取消 ' + task.id : '任务已经结束。';
    if (action === 'reply' && text?.trim() && text.length <= 12000) {
      await tasks.reply(task, text.trim());
      return '已提交给任务 ' + task.id;
    }
    return '用法：/task list、/task status <任务>、/task retry <任务>、/task reply <任务> <内容> 或 /task cancel <任务>。';
  }

}
