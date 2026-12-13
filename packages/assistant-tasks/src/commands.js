import { describeTask } from './outcomes.js';
import { routeKey } from '@junjiangao/assistant-runtime/util';
/** @param {{tasks:ReturnType<import('./tasks.js').createTasks>,roles:any,core:any,reviewCount:import('./schedule-routes.js').ScheduleRoutes['reviewCount']}} options */
export function createTaskCommand({tasks,roles,core,reviewCount}) {
  const agentRouting=roles.routing;
  /** @param {any} command */
  return async function taskCommand(command) {
    const {event,route}=command;
    const context={route};
    const [, action, reference, text] = /^(\S+)(?:\s+(\S+))?(?:\s+([\s\S]*))?$/u.exec(event.command?.args.trim() ?? '') ?? [];
    const enabled=tasks !== undefined && agentRouting?.enabled;
    const owned = enabled ? tasks.list(context.route, event.userId) : [];
    if (action === 'list' || action === undefined) {
      const rows=owned.slice(-10).reverse().map(task => describeTask(task, tasks.activeJobCount(task)));
      const count=reviewCount(route,event.userId,command.sessionId ? roles.workspaces.get(command.sessionId)?.roleId : undefined);
      if(count)rows.unshift('本入口有 '+count+' 个定时任务的投递待核对，请检查调度目标和入口归属。');
      return rows.join('\n') || (enabled ? '当前话题没有后台任务。' : '当前未配置后台委派。');
    }
    if (!enabled) return '当前未配置后台委派。';
    if (action === 'start') {
      const role = reference === undefined ? undefined : agentRouting.roles.get(reference);
      if (role === undefined || !text?.trim() || text.length > 12000) return '用法：/task start <角色> <任务说明>。';
      const parentId=await core.ensureMessageSession(event);
      const id = tasks.enqueue({ parentId, owner: event.userId, route: context.route, role, prompt: text.trim(),
        requestId: JSON.stringify([event.channel, event.account, event.rawId]) });
      return '已接受任务 ' + id + '。可用 /task status ' + id + ' 查看状态。';
    }
    const task = owned.find((item) => item.id === reference);
    if (task === undefined) return '当前话题未找到该任务。';
    if (action === 'status') {
      return describeTask(task, tasks.activeJobCount(task)) +
        (task.delivery === 'partial' || task.delivery === 'rejected' ? '\n只续发明确未达的分段：/task retry '+task.id : '') +
        (task.role.cwd ? '\n工作区 ' + task.role.cwd : '') + (task.result ? '\n' + task.result : '');
    }
    if (action === 'retry') {
      if (command.sessionId !== task.parentId) return '只能从原会话续发。';
      return await tasks.retryDelivery(task) ? '任务终稿已送达。' : '未确认送达，请查询任务状态。回执未知的分段不会重发。';
    }
    if (action === 'cancel') return await tasks.cancel(task) ? '已请求取消 ' + task.id : '任务已经结束。';
    if (action === 'reply' && text?.trim() && text.length <= 12000) {
      const answer=await core.answerScopedQuestion({...event,text:text.trim()},routeKey(task.route)+':task:'+task.id);
      if (answer?.handled) return '已回答任务 ' + task.id;
      await tasks.reply(task, text.trim());
      return '已提交给任务 ' + task.id;
    }
    return '用法：/task list、/task status <任务>、/task retry <任务>、/task reply <任务> <内容> 或 /task cancel <任务>。';
  }

}
