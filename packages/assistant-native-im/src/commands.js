import { h } from '@deepseek-ai/cordis-plugin-im-core';
import { createSessionModel } from '@junjiangao/assistant-runtime/session-model';
import { isImAdmin } from '@junjiangao/assistant-runtime/im-admin';
import { connector, effectiveDisplay, entryCommand, inputMode, isDirectChat, notifyCommand } from './commands-settings.js';
import { connectorSnapshot } from './connector-health.js';
import { connectorLabel } from '@junjiangao/assistant-runtime/state-files';
import { usageText } from './commands-usage.js';
import { publicCommandName, registryCommandName } from './command-names.js';
import { presetOptions } from './preset-options.js';

export { effectiveDisplay, inputMode, notifyDefault } from './commands-settings.js';
export { renderTurn, usageFooter } from './commands-usage.js';

// /status, /plan, /goal, /compact, /permission and approval handling already belong to DSH.
const descriptions = {
  think:'查看推理档，或 /think <档位|reset> 调整当前会话',
  model:'在 IM 中用 /model 查看模型，或 /model <模型> [档位] 切换当前会话',
  team_mode:'当前会话智能体团队 [on|off|status]',
  preset:'查看预设或在首轮前切换 [id]',
  whoami:'当前入口、角色、模型和会话 [full]',
  usage:'用量 [turn|session]',
  display:'当前聊天或话题展示 [字段 值|reset [字段]|status]',
  input:'繁忙时的输入方式 [queue|steer|reset|status]',
  queue:'将指定消息排到下一回合',
  steer:'将指定消息交给最近的步骤',
  retry:'重放当前会话上一条本人输入',
  notify:'部署默认通知 [here|off|auto|status]',
  'assistant-plan-input':'在原生 IM 会话中开启 DSH 计划并提交需求与附件'
};

/** @param {string} title @param {string[]} items */
function section(title,items) {
  return items.length ? ['【' + title + '】',...items.map(item => '• ' + item)].join('\n') : '';
}

/** @param {string[]} blocks */
function blocks(blocks) {
  return blocks.filter(Boolean).join('\n\n');
}

const HELP_GROUPS = [
  {title:'会话与任务', commands:['status','whoami','new','clear','sessions','resume','topic','stop','compact','plan','goal']},
  {title:'模型与权限', commands:['model','think','preset','permission','team_mode','usage']},
  {title:'输入与交互', commands:['queue','steer','retry','answer','skip']},
  {title:'展示与投递', commands:['display','input','delivery','notify']}
];

const HELP_FALLBACK_DESC = {
  answer:'回应原会话中待处理的提问或审批',
  skip:'跳过或拒绝原入口的待答项',
  delivery:'查看或核对助手终稿的送达状态',
  permission:'查看或切换当前会话权限预设'
};

/** Parse host `/help` lines, hide internal aliases, merge missing interaction
 * commands, deduplicate and render in readable category sections.
 * @param {string} original */
function formatHelp(original) {
  /** @type {Map<string,string>} */
  const entries = new Map();
  for (const rawLine of original.split('\n')) {
    const line = rawLine.trim();
    const match = /^\/([A-Za-z0-9_-]+)(?:\s*(?:[—–\-:]\s*)?(.*))?$/u.exec(line);
    if (!match) continue;
    const cmd = publicCommandName(match[1]);
    if (!cmd) continue;
    const desc = (match[2] ?? '').trim();
    if (!entries.has(cmd) || (!entries.get(cmd) && desc)) entries.set(cmd,desc);
  }
  for (const cmd of ['answer','skip','delivery']) {
    if (!entries.has(cmd)) entries.set(cmd,HELP_FALLBACK_DESC[/** @type {keyof typeof HELP_FALLBACK_DESC} */ (cmd)]);
  }
  const used = new Set();
  /** @type {string[]} */
  const parts = [];
  for (const group of HELP_GROUPS) {
    /** @type {string[]} */
    const rows = [];
    for (const cmd of group.commands) {
      if (!entries.has(cmd)) continue;
      used.add(cmd);
      const desc = entries.get(cmd) ||
        (Object.hasOwn(descriptions,cmd) ? descriptions[/** @type {keyof typeof descriptions} */ (cmd)] : '') ||
        (Object.hasOwn(HELP_FALLBACK_DESC,cmd) ? HELP_FALLBACK_DESC[/** @type {keyof typeof HELP_FALLBACK_DESC} */ (cmd)] : '');
      rows.push(desc ? '/' + cmd + ' — ' + desc : '/' + cmd);
    }
    if (rows.length) parts.push(section(group.title,rows));
  }
  /** @type {string[]} */
  const others = [];
  for (const [cmd,desc] of entries) {
    if (used.has(cmd)) continue;
    others.push(desc ? '/' + cmd + ' — ' + desc : '/' + cmd);
  }
  if (others.length) parts.push(section('其他命令',others));
  parts.push('提示：发送 /help <命令> 查看具体用法（例如 /help display）。');
  return blocks(parts);
}

/** @typedef {{provider:string,model:string,reasoningEffort?:string}} Selection */
/** @param {Selection|undefined} selection */
function label(selection) {
  if (!selection) return '未选择';
  return [selection.provider + '/' + selection.model,selection.reasoningEffort].filter(Boolean).join(' · ');
}

/** @param {any} ctx @param {any} agent @returns {Selection|undefined} */
function current(ctx,agent) {
  return agent.model.current() ?? ctx.get('agentDefaultModel')?.currentSelection();
}

/** The configured order is not evidence of a fallback. Only the middleware
 * observing a real backup result for this session and primary can assert it.
 * @param {any} ctx @param {any} agent @param {Selection|undefined} primary */
function fallback(ctx,agent,primary) {
  const routes = ctx.get('assistantModelFallback');
  if (!routes) return [];
  const providers = routes.providers();
  const recent = primary && routes.observed(agent.session.id,primary);
  return [
    ...(providers.length ? ['备用顺序 · ' + providers.map(label).join(' → ')] : []),
    ...(recent ? ['最近记录的回退 · ' + label(recent)] : [])
  ];
}

/** @param {Selection|undefined} left @param {Selection|undefined} right */
function same(left,right) {
  return left?.provider === right?.provider && left?.model === right?.model && left?.reasoningEffort === right?.reasoningEffort;
}

/** @param {any} agent */
function busy(agent) {
  return agent.status !== 'idle' || agent.inbox.nextTurn.length > 0 || agent.inbox.nextStep.length > 0;
}

/** Validate against live provider capabilities. Never update the default via
 * sessionController.selectModel: that would affect unrelated chats and Web.
 * @param {any} ctx @param {any} agent @param {string} name @param {string} raw @param {AbortSignal} signal */
async function selectModel(ctx,agent,name,raw,signal) {
  const service = ctx.get('assistantNativeIm');
  const trigger = service.commandTrigger(agent.session.id);
  const before = current(ctx,agent);
  const expected = (/** @type {any} */ live) => same(before,current(ctx,live));
  /** @type {Selection} */
  let next;
  if (name === 'think') {
    if (!before) return '当前没有可用模型，请先在 Harness 中选择模型。';
    if (/\s/u.test(raw)) return '用法：/think [档位|reset]。';
    const llm = ctx.get('llm');
    const info = await llm.resolveModelInfo(before.provider,before.model);
    const levels = (info.reasoning?.efforts ?? []).map((/** @type {any} */ effort) => effort.id);
    if (!raw) {
      const effective = await llm.resolveCallConfig(before);
      await service.offer?.(agent.session.id,name,levels,expected);
      return blocks([
        section('推理档位',[
          '当前选择 · ' + label(before),
          '生效推理档 · ' + (effective.reasoningEffort ?? '无') + (before.reasoningEffort ? '（会话选择或继承值）' : '（模型默认）'),
          levels.length ? '可选档位 · ' + levels.join(' / ') : '可选档位 · 该模型不支持推理档'
        ]),
        levels.length ? '用法：/think <档位> 或 /think reset' : ''
      ]);
    }
    if (raw !== 'reset' && !levels.includes(raw)) return '当前模型支持：' + (levels.join(' / ') || '无推理档') + '。';
    next = {provider:before.provider,model:before.model,...(raw === 'reset' ? {} : {reasoningEffort:raw})};
  } else {
    const [target,effort,extra] = raw.split(/\s+/u);
    if (extra) return '用法：/model <模型> [档位]。单独调档用 /think。';
    const catalog = await ctx.get('modelController')?.catalog();
    if (!catalog) return '当前组合未提供模型目录。当前模型 · ' + label(before);
    /** @type {Selection[]} */
    const models = catalog.groups.flatMap((/** @type {any} */ group) =>
      group.models.map((/** @type {any} */ entry) => ({provider:group.id,model:entry.id})));
    if (!target) {
      await service.offer?.(agent.session.id,name,models.map(label),expected);
      return blocks([
        section('模型配置',[
          '当前会话 · ' + label(before),
          '部署默认 · ' + label(catalog.default),
          ...fallback(ctx,agent,before)
        ]),
        section('可用模型',models.length ? models.map(label) : ['无']),
        '用法：/model <模型> [档位] · 单独调档：/think [档位|reset]'
      ]);
    }
    const exact = models.find(item => item.provider + '/' + item.model === target);
    if (!exact && trigger.command.picker) return '模型目录已变化，请重新发送 /model。';
    const matches = models.filter(item => item.model === target);
    const choice = exact ?? (matches.length === 1 ? matches[0] : undefined);
    if (!choice) return matches.length ? '模型名有歧义：' + matches.map(label).join('、') : '模型不可用，请发 /model 查看列表。';
    next = {...choice,...(effort ? {reasoningEffort:effort} : {})};
  }
  const controls = createSessionModel(ctx);
  try { await controls.validate(next); }
  catch { return '宿主未接受该模型或推理档，请核对 /model 和 /think。'; }
  if (busy(agent)) return '会话有运行中或待处理的消息，请在空闲后调整。';
  return await agent.runMaintenance(async (/** @type {AbortSignal} */ cancel) => {
    signal.throwIfAborted();
    cancel.throwIfAborted();
    if (trigger.command.picker && service.commandTrigger(agent.session.id)?.key !== trigger.key)
      return '入口已变化，请重新查询。';
    if (!same(before,current(ctx,agent))) return '当前模型选择已变化，请重新查询后再试。';
    await controls.select(agent,next);
    if (!same(next,agent.model.current())) return '当前模型已变化，请用 /model 核对。';
    return name === 'think' ? '已设置当前会话推理档 · ' + (raw === 'reset' ? '跟随模型默认' : raw) :
      '已切换当前会话模型 · ' + label(next);
  });
}

/** @param {string|undefined} preset */
function presetWarning(preset) {
  return preset === 'chat' || preset === 'minimal' ? '\n此预设可能跳过 SOUL/SYSTEM、角色人格和自动记忆。' : '';
}

/** @param {{reason?:string|null,options?:Array<{id:string}>}} info */
function presetUnavailable(info) {
  switch (info.reason) {
    case 'no-service': return '当前组合没有预设服务。';
    case 'unexported': return '无法确认宿主可选的预设，当前仅查询，不切换。';
    case 'unavailable': return '无法读取宿主预设清单，当前仅查询，不切换。';
    case 'legacy-off': return '传统模式未开启，无法切换预设。';
    case 'single': return '当前只有一个可用预设，无法切换。';
    default: return '当前不能切换预设。';
  }
}

/** @param {any} ctx @param {any} agent @param {any} record @param {any} message @param {string} raw */
async function presetCommand(ctx,agent,record,message,raw) {
  const presets = ctx.get('agentPresets');
  if (!presets) return '当前组合没有预设服务。';
  const before = typeof presets.presetForSession === 'function' ? presets.presetForSession(agent.session) : null;
  const currentLine = '当前会话预设 · ' + (before ?? '未选择');
  const info = await presetOptions(ctx);
  if (!raw) {
    if (!info.available) {
      return blocks([
        section('会话预设',[currentLine]),
        presetUnavailable(info),
        info.options?.length ? section('可选预设',info.options.map(/** @type {any} */ option =>
          option.id + (option.isDefault ? '（默认）' : '') + (option.name && option.name !== option.id ? ' · ' + option.name : ''))) : ''
      ].filter(Boolean));
    }
    return blocks([
      section('会话预设',[currentLine, ...(presetWarning(before).trim() ? [presetWarning(before).trim()] : [])]),
      section('可选预设',info.options.map(/** @type {any} */ option =>
        option.id + (option.isDefault ? '（默认）' : '') + (option.name && option.name !== option.id ? ' · ' + option.name : ''))),
      '用法：首轮前发送 /preset <id> 切换'
    ]);
  }
  if (/\s/u.test(raw)) return blocks([section('会话预设',[currentLine]),'用法：/preset [id]。']);
  if (!info.available) return blocks([section('会话预设',[currentLine]),presetUnavailable(info)]);
  if (!info.options.some(option => option.id === raw))
    return blocks([section('会话预设',[currentLine]),'预设当前不可用或未开启，不能切换。请用 /preset 查看可选模式。']);
  if (raw === before) return blocks([section('会话预设',[currentLine]),'当前已是该预设，未重复切换。']);
  if (busy(agent)) return blocks([section('会话预设',[currentLine]),'请先等待会话空闲。']);
  try {
    const selected = await presets.select(agent,raw);
    await createSessionModel(ctx).flush(agent);
    const actual = presets.presetForSession(agent.session);
    if (!actual || actual !== selected) return blocks([section('会话预设',[currentLine]),'预设切换未获宿主确认，请用 /whoami 核对。']);
    // 原生 hosting.openNow 冷恢复时挂载 composition.agentPreset；仅同步当前会话记录。
    const id = agent.session.id;
    const live = ctx.im.sessions.get(id);
    const service = ctx.get('assistantNativeIm');
    if (!live || live.key !== record.key || live.generation !== record.generation ||
        service.commandTrigger(id)?.key !== message.key || !service.matches(live,message)) {
      return blocks([section('会话预设',[currentLine]),'预设已写入原会话，但入口已变化，未更新恢复配置。']);
    }
    if (live.composition.agentPreset !== actual) {
      const updated = await ctx.im.sessions.ensure({...live,composition:{...live.composition,agentPreset:actual}});
      if (updated.sessionId !== id || updated.composition.agentPreset !== actual ||
          presets.presetForSession(agent.session) !== actual)
        return blocks([section('会话预设',[currentLine]),'预设恢复配置未获确认，请用 /whoami 核对。']);
    }
    return '当前会话预设 · ' + actual + presetWarning(actual);
  } catch (error) {
    switch (/** @type {any} */ (error)?.code) {
      case 'agent-preset/locked': return blocks([section('会话预设',[currentLine]),'此会话已开始过回合，请先 /new，再在首轮前切换预设。']);
      case 'agent-preset/not-found': return blocks([section('会话预设',[currentLine]),'预设当前不可用，请用 /preset 查看可选模式。']);
      case 'agent-preset/invalid': return blocks([section('会话预设',[currentLine]),'宿主拒绝了无效的预设组合。']);
      default: throw error;
    }
  }
}

/** @param {any} ctx @param {any} agent @param {any} record @param {any} message @param {string} raw */
function identity(ctx,agent,record,message,raw) {
  if (raw && raw !== 'full') return '用法：/whoami [full]。';
  const preset = ctx.get('agentPresets')?.presetForSession(agent.session);
  const teams = ctx.get('agentTeams');
  const memory = ctx.get('assistantMemory')?.scopeLabel(agent.session.id);
  const input = inputMode(ctx,message) ?? ctx.im.sources.get(message.chat.source)?.dispatch?.delivery ?? 'steer';
  const display = effectiveDisplay(ctx,message);
  const idItems = [
    '入口 · ' + [message.chat.bot,message.chat.ref.id].filter(Boolean).join(' / '),
    '操作者 · ' + message.sender.id,
    '角色 · ' + (record.meta?.roleId ?? '未记录')
  ];
  const sessionItems = [
    '会话 · ' + agent.session.id + '（' + agent.status + '）',
    '预设 · ' + (preset ?? '未记录'),
    '模型 · ' + label(current(ctx,agent)),
    ...fallback(ctx,agent,current(ctx,agent)),
    '智能体团队 · ' + (!teams ? '未提供' : teams.isEnabled(agent) ? '开启' : '关闭')
  ];
  const ioItems = [
    '输入 · ' + (input === 'followup' ? 'queue' : input) + '，回复 · ' + display.reply + ' / ' + display.replies,
    '待处理 · 下回合 ' + agent.inbox.nextTurn.length + '，下步骤 ' + agent.inbox.nextStep.length,
    ...(memory ? ['记忆 · ' + memory] : [])
  ];
  const envItems = [];
  if (raw === 'full') {
    if (isDirectChat(ctx,message.chat) && isImAdmin(ctx,message)) {
      envItems.push('工作区 · ' + record.composition.cwd, '进程运行 · ' + Math.floor(process.uptime()) + ' 秒');
    } else envItems.push('完整路径和进程信息仅在 DSH 管理员私聊显示。');
  }
  return blocks([
    section('当前身份',idItems),
    section('会话与模型',sessionItems),
    presetWarning(preset).trim(),
    section('输入与展示',ioItems),
    section('运行环境',envItems)
  ]);
}

/** DSH formats the original IM element tree (including attachment references)
 * rather than the convenience text field. Remove only a leading input
 * command from a copy. Never mutate the stored message or its receipt key.
 * @param {any} message @param {string} text */
function ordinaryInput(message,text) {
  if (!message.command) return message;
  const children = message.content.children;
  const prefix=/^\s*\/(queue|steer|plan)(?:@[A-Za-z0-9_]+)?(?=\s|$)\s*/u;
  const index = children.findIndex((/** @type {any} */ child) =>
    child.type === 'text' && prefix.test(child.attrs.content));
  if (index < 0) throw new Error('input command not found');
  const head = children[index];
  const content = head.attrs.content.replace(prefix,'');
  const {command,...input} = message;
  return {...input,text,content:{...message.content,children:[
    ...(content ? [{...head,attrs:{...head.attrs,content}}] : []),...children.slice(index+1)
  ]}};
}

/** Only replay the sender's admitted native delivery, not a web prompt,
 * scheduled reminder, another role, or an unadmitted chat history item.
 * @param {any} ctx @param {any} agent @param {any} record @param {any} message @param {string} name @param {string} raw */
async function submit(ctx,agent,record,message,name,raw) {
  const service = ctx.get('assistantNativeIm');
  const retry = name === 'retry';
  let previous;
  if (retry) {
    if (raw) return '用法：/retry。';
    if (busy(agent)) return '会话有运行中或待处理的消息，请在空闲后重试。';
    [previous] = ctx.im.history.before(message.chat.key,message.seq,1,(/** @type {any} */ candidate) =>
      candidate.via === 'platform' && candidate.addressed && !candidate.sender.self &&
      candidate.sender.id === message.sender.id &&
      candidate.chat.source === message.chat.source && candidate.chat.bot === message.chat.bot &&
      candidate.chat.key === message.chat.key &&
      (!candidate.command || ['queue','steer'].includes(candidate.command.name)) &&
      ctx.im.sessions.deliveredTo(record.key,candidate.key) === agent.session.id);
    if (!previous) return '未找到当前会话中本人已受理的历史输入，无法重试。';
    raw = previous.command?.rawInput.trim() ?? previous.text;
  } else if (!raw && !message.content.children.some((/** @type {any} */ node) =>
    ['img','image','audio','video','file'].includes(node.type))) return '用法：/' + name + ' <消息>。';
  const running = agent.status === 'running';
  const mode = retry ? 'queue' : name;
  const notice=await service.submit(agent.session.id,message,raw,mode,ordinaryInput(previous ?? message,raw));
  if (retry) return '已重新提交上一条本人输入。';
  const result=running ? mode === 'queue' ? '已提交到下一回合。' : '已提交插话，等待可用步骤。' : '已提交（会话原为空闲）。';
  return typeof notice==='string' ? result+'\n'+notice : result;
}

/** The rc.1 /plan handler creates a Web/user-source prompt when passed
 * raw text. Keep its mode change intact, then submit the original authorized
 * document/text as one DSH IM delivery with its original identity.
 * @param {any} ctx @param {any} agent @param {any} message @param {string} raw @param {AbortSignal} signal */
async function planInput(ctx,agent,message,raw,signal) {
  const attachments=message.content?.children?.some((/** @type {any} */ node)=>
    ['img','image','audio','video','file'].includes(node.type));
  if (raw==='off' && attachments) return '关闭计划时不能附加文件。';
  const commands=ctx.get('commands');
  const result=await commands.execute(agent,raw==='off' ? '/plan off' : '/plan',[],signal);
  const output=result?.result;
  if (!output) return '当前组合没有提供 DSH 计划命令。';
  if (output.kind!=='success' || raw==='off' || (!raw && !attachments)) return output.text ?? '计划模式未变更。';
  signal.throwIfAborted();
  const service=ctx.get('assistantNativeIm');
  const notice=await service.submit(agent.session.id,message,raw,'steer',ordinaryInput(message,raw));
  return '已开启 DSH 计划模式，并提交此消息；终稿和提问仍按原入口回传。'+(typeof notice==='string' ? '\n'+notice : '');
}

/** DSH im-session-commands owns admission, command receipts and publication.
 * No lookup by last speaker: routing supplies the actual command waterfall.
 * @param {any} ctx @param {string} name @param {any} invocation */
async function run(ctx,name,{agent,rawInput,signal}) {
  const service = ctx.get('assistantNativeIm');
  const message = service.commandTrigger(agent.session.id);
  const record = ctx.im.sessions.get(agent.session.id);
  const publicName=name==='assistant-plan-input' ? 'plan' : name;
  if (!message || message.command?.name !== publicName || message.command.rawInput !== rawInput ||
      !record || !service.matches(record,message)) return '请在当前会话已授权的消息入口使用此命令。';
  signal.throwIfAborted();
  const raw = rawInput.trim();
  switch (name) {
    case 'model': case 'think': return await selectModel(ctx,agent,name,raw,signal);
    case 'team_mode': {
      if (!['','status','on','off'].includes(raw)) return '用法：/team_mode [on|off|status]。';
      const teams = ctx.get('agentTeams');
      if (!teams) return '当前组合没有启用智能体团队服务。';
      if (raw === 'on' || raw === 'off') await teams.setEnabled(agent,raw === 'on',signal);
      return '当前会话智能体团队 · ' + (teams.isEnabled(agent) ? '开启' : '关闭');
    }
    case 'preset': return await presetCommand(ctx,agent,record,message,raw);
    case 'whoami': return identity(ctx,agent,record,message,raw);
    case 'usage': return await usageText(agent,raw,label(current(ctx,agent)));
    case 'queue': case 'steer': case 'retry': return await submit(ctx,agent,record,message,name,raw);
    case 'assistant-plan-input': return await planInput(ctx,agent,message,raw,signal);
    case 'display': case 'input': return entryCommand(ctx,message,name,raw);
    case 'notify': return notifyCommand(ctx,message,raw,agent.session.id);
    default: throw new Error('unknown command');
  }
}

/** @param {any} content */
function contentText(content) {
  if (typeof content === 'string') return content;
  if (!content || typeof content !== 'object') return '';
  if (content.type === 'text') return typeof content.attrs?.content === 'string' ? content.attrs.content : '';
  return Array.isArray(content.children) ? content.children.map(contentText).join('') : '';
}

/** rc.1's built-in /status reports composition.model, not a later session
 * selection and /help does not handle an item. Extend only DSH's own
 * accepted command receipt. Never
 * rewrite a denial, a replay, or another publication to the same chat.
 * @param {any} ctx @param {any} outgoing */
function extendStatus(ctx,outgoing) {
  if (!outgoing.options.operationId?.startsWith('session-commands:reply:')) return;
  const service = ctx.get('assistantNativeIm');
  for (const record of ctx.im.sessions.forChat(outgoing.chat)) {
    const id = record.sessionId;
    const message = service.commandTrigger(id);
    if (!message || !service.matches(record,message) ||
        outgoing.options.operationId !== 'session-commands:reply:' + message.key) continue;
    if (['start','help'].includes(message.command?.name)) {
      const key=message.command.rawInput.trim().replace(/^\//u,'');
      const extra={
        permission:'/permission 查看当前会话权限和可用预设，或 /permission <预设> 切换当前会话权限。',
        answer:'/answer <编号> <答案>：回应原会话中仍待处理的提问或审批。',
        skip:'/skip <编号|all>：只跳过或拒绝原入口的待答项。',
        delivery:'/delivery [status|retry] [核对码]；/delivery resolve <核对码> <段号> received|discard。',
        display:'/display status；/display reply final|stream|status；/display progress on|off；/display usage off|compact|detailed。支持范围随平台而变。',
        start:'/start：查看 Telegram 助手的帮助。'
      };
      const detail=Object.hasOwn(extra,key) ? '【/' + key + ' 用法】\n' + extra[/** @type {keyof typeof extra} */ (key)] :
        Object.hasOwn(descriptions,key) && !key.startsWith('assistant-') ? '【/' + key + ' 用法】\n/' + key + '：' + descriptions[/** @type {keyof typeof descriptions} */ (key)] : undefined;
      outgoing.content=h('message',h('p',detail ?? formatHelp(contentText(outgoing.content))));
      return;
    }
    if (message.command?.name !== 'status' || !contentText(outgoing.content).includes(id)) continue;
    const agent = ctx.get('agents')?.get(id);
    if (!agent) return;
    const live = agent.model.current();
    const parts = [contentText(outgoing.content).trimEnd()];
    if (live && live.model !== record.composition.model) {
      parts.push('提示：上方模型为初始配置，当前会话模型 · ' + live.model);
    }
    const full=message.command.rawInput.trim()==='full' && isDirectChat(ctx,message.chat) && isImAdmin(ctx,message);
    parts.push(identity(ctx,agent,record,message,full ? 'full' : ''));
    const bot=connector(ctx,message);
    if (bot) {
      const [snapshot]=connectorSnapshot(ctx.get('imConnector'),[bot]);
      parts.push(section('当前入口',['连接 · '+connectorLabel(snapshot?.state)+'（不代表消息已送达）']));
    }
    const pending=service.pendingDeliveryCount?.(id);
    if (pending) parts.push(section('待处理投递',['未结算终稿 · ' + pending + '（发送 /delivery status 查看）']));
    outgoing.content = h('message',h('p',blocks(parts)));
    return;
  }
}

/** @param {any} ctx */
export function installImCommands(ctx) {
  ctx.on('im/publish',(/** @type {any} */ outgoing,/** @type {()=>Promise<any>} */ next) => {
    extendStatus(ctx,outgoing);
    return next();
  },{global:true});
  ctx.inject?.(['commands'],(/** @type {any} */ child) => {
    for (const [name,description] of Object.entries(descriptions)) {
      child.effect(() => child.get('commands').register({
        name:registryCommandName(name), description, recordInput:!['queue','steer','assistant-plan-input'].includes(name),
        async handler(/** @type {any} */ invocation) {
          try { return {kind:'success',text:await run(ctx,name,invocation)}; }
          catch {
            return {kind:'error',text:'/' + name + ' 未获确认。请先核对当前状态，避免重复提交。'};
          }
        }
      }), 'assistant-native-im: /' + name);
    }
  });
}
