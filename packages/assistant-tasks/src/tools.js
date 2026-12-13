import { describeRole } from '@junjiangao/assistant-runtime/role-types';
import { routeKey as routeKeyOf } from '@junjiangao/assistant-runtime/util';
/** @param {any} ctx @param {{tasks:ReturnType<import('./tasks.js').createTasks>,roles:any,taskOrigin:(id:unknown)=>{sessionId:string,owner:string,route:import('./tasks.js').TaskRoute}|undefined}} options */
export function registerTaskTools(ctx,{tasks,roles,taskOrigin}) {
  const agentRouting=roles.routing,agentSettings=roles.settings;
  const tools=ctx.get('tools');
  if(tools?.register)ctx.effect(()=>{
    /** @param {unknown} value @param {string} field @param {(item:string)=>boolean} valid */
    function taskList(value, field, valid) {
      if (value === undefined) return undefined;
      if (!Array.isArray(value) || value.length > 5 ||
          !value.every((item) => typeof item === 'string' && valid(item.trim()))) {
        throw new TypeError(field + '须包含不超过 5 项有效内容');
      }
      return [...new Set(value.map((item) => item.trim()))];
    }
    const registerDelegate = () => tools.register({
      name: 'assistant_delegate',
      description: '向已配置的角色分派后台任务，返回任务 ID。用 assistant_task_results 回读结果。\n可选角色：\n' +
        [...agentRouting.roles.values()].map(describeRole).join('\n'),
      parameters: { type: 'object', additionalProperties: false, required: ['role', 'prompt'],
        properties: {
          role: { type: 'string' }, prompt: { type: 'string', description: '可独立执行的任务目标' },
          artifact: { type:'object', additionalProperties:false, required:['kind'],
            description:'仅当任务明确要求验收产物时指定。file 只检查角色工作区下相对路径的可读性。',
            properties:{kind:{type:'string',enum:['text','file']},path:{type:'string'}} },
          constraints: { type: 'array', maxItems: 5, items: { type: 'string' }, description: '工作范围、输入或交付约束' },
          acceptance: { type: 'array', maxItems: 5, items: { type: 'string' }, description: '逐项可核对的验收要求' },
          dependsOn: { type: 'array', maxItems: 5, items: { type: 'string' }, description: '本会话前置任务 ID，全部完成后开始' }
        } },
      output: { schema: { type: 'object', additionalProperties: false, required: ['task'],
        properties: { task: { type: 'string' } } },
        render: (/** @type {unknown} */ _args, /** @type {{task:string}} */ result) => [{ type: 'text', text: '已接受后台任务 ' + result.task }] },
      execute(/** @type {{role:string,prompt:string,artifact?:import('./outcomes.js').Artifact,constraints?:string[],acceptance?:string[],dependsOn?:string[]}} */ args, /** @type {any} */ exec) {
        const origin = taskOrigin(exec.agent?.id);
        const role = agentRouting.roles.get(args.role);
        if (origin === undefined || typeof exec.callId !== 'string' || !exec.callId ||
            role === undefined || typeof args.prompt !== 'string' || !args.prompt.trim() || args.prompt.length > 12000) {
          throw new Error('后台委派需要已绑定且受授权的聊天、已配置角色和有效任务描述');
        }
        const textItem = (/** @type {string} */ item) => item.length > 0 && item.length <= 500;
        const constraints = taskList(args.constraints, '约束', textItem);
        const acceptance = taskList(args.acceptance, '验收项', textItem);
        const dependsOn = taskList(args.dependsOn, '前置任务', (id) => /^[a-f0-9]{12}$/u.test(id));
        return { task: tasks.enqueue({ constraints, acceptance, artifact:args.artifact, dependsOn, parentId: origin.sessionId, owner: origin.owner, route: origin.route, role,
          prompt: args.prompt.trim(), requestId: JSON.stringify(['tool', origin.sessionId, exec.callId]) }) };
      }
    });
    const registerResults = () => tools.register({
      name: 'assistant_task_results',
      description: '按任务 ID 回读本会话委派的后台任务状态与结果，每次最多 5 项。按已完成、未完成和失败情况汇总。读取不会启动任务。',
      parameters: { type: 'object', additionalProperties: false, required: ['tasks'],
        properties: { tasks: { type: 'array', items: { type: 'string' }, description: 'assistant_delegate 返回的任务 ID' } } },
      output: {
        schema: { type: 'object', additionalProperties: false, required: ['results'], properties: {
          results: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['id', 'state'],
            properties: { id: { type: 'string' }, state: { type: 'string' }, activeJobs: { type: 'integer' }, evidence:{type:'string'}, stopReason:{type:'string'}, role: { type: 'string' }, cwd: { type: 'string' }, delivery: { type: 'string' }, result: { type: 'string' } } } }
        } },
        render: (/** @type {unknown} */ _args, /** @type {{results:Array<{id:string,state:string,activeJobs?:number,evidence?:string,stopReason?:string,role?:string,delivery?:string,result?:string}>}} */ { results }) =>
          results.map((item) => ({ type: 'text', text: [item.id, item.role, item.state, item.activeJobs ? item.activeJobs + ' 个后台作业未结束' : undefined, item.stopReason, item.evidence, item.delivery].filter(Boolean).join(' · ') +
            (item.result === undefined ? '' : '\n' + item.result) }))
      },
      execute(/** @type {{tasks:string[]}} */ args, /** @type {any} */ exec) {
        const origin = taskOrigin(exec.agent?.id);
        if (origin === undefined) throw new Error('任务回读需要已绑定且受授权的原会话');
        if (!Array.isArray(args.tasks) || args.tasks.length < 1 || args.tasks.length > 5 ||
            args.tasks.some((id) => typeof id !== 'string' || !/^[a-f0-9]{12}$/u.test(id))) {
          throw new Error('请提供 1 至 5 个有效任务 ID');
        }
        const ids = [...new Set(args.tasks)];
        return { results: ids.map((id) => {
          const task = tasks.get(id);
          if (task === undefined || task.parentId !== origin.sessionId || task.owner !== origin.owner ||
              routeKeyOf(task.route) !== routeKeyOf(origin.route)) return { id, state: 'unavailable' };
          const result = task.result, activeJobs = tasks.activeJobCount(task);
          return { id, role: task.role.id, state: task.state,
            ...(activeJobs ? {activeJobs} : {}),
            ...(task.artifact ? {evidence:task.evidence ?? 'review'} : {}),
            ...(task.stopReason && task.stopReason !== 'completed' ? {stopReason:task.stopReason} : {}),
            ...(task.role.cwd === undefined ? {} : { cwd: task.role.cwd }),
            ...(task.delivery === undefined ? {} : { delivery: task.delivery }),
            ...(result === undefined ? {} : {
            result: ids.length > 1 && result.length > 4000 ? result.slice(0, 4000) + '\n（可单独读取此任务。）' : result
          }) };
        }) };
      }
    });
    /** @type {Array<()=>void>} */
    let registered = [];
    function refresh() {
      for (const dispose of registered) dispose();
      registered = [];
      if (agentRouting.enabled) {
        registered.push(registerDelegate());
        registered.push(registerResults());
      }
    }
    refresh();
    const unsubscribe=agentSettings.onRolesChanged(refresh);
    return ()=>{unsubscribe();for(const dispose of registered)dispose();};
  }, 'assistant-tasks: tools');
}
