import { readTurn } from '@junjiangao/assistant-runtime/turn';
import { isTemporaryRequestId, TEMP_RETIRED } from './permission-input.js';
import { deliveryCode } from './stores.js';
import { entryRequestId, roleWorkspaceDir, submitEntry } from './entry-session.js';
import { describePartialAttachments, latestPartialAttachments } from './attachment-receipts.js';
import { readonlyCopy } from './extensions.js';
import { randomBytes } from 'node:crypto';
import { createImControls } from './im-controls.js';
import { describeEntry, ENTRY_FIELDS } from './entry-settings.js';
import { selectionLabel } from './session-controls.js';
import { parseRouteKey, routeKey } from './util.js';

/**
 * 命令面（设计文档 §7.5/§8）。
 *
 * 两类命令，拦截位置相同、执行者不同：
 * - **通道级**：路由、会话、模型、通道连通性——由本模块直接回答，不产生回合；
 * - **agent 级**：/compact、/goal 等由 DSH `commands` 服务注册的命令——解析后转发
 *   `ctx.commands.execute(agent, line, [], signal)`，只把结果回一条消息。
 *
 * 未识别的 /xxx 仍交回模型（设计 §7.5）：只有注册表里的名字才会被拦截，
 * 因此"用户粘贴一段以斜杠开头的文本"不会被误当成命令。
 */

/** 命令注册表：既驱动 /help，也驱动 Telegram 的客户端菜单（单一来源）。 */
export const BUILTIN_COMMANDS = Object.freeze([
  { name: 'help', description: '命令说明' },
  { name: 'status', input: '[full]', description: '进程、通道、会话与心跳状态' },
  { name: 'whoami', input: '[full]', description: '当前聊天、话题与用户标识' },
  { name: 'new', input: '[预设]', description: '开一个新会话（默认沿用当前预设）' },
  { name: 'sessions', input: '[条数]', description: '列出最近会话' },
  { name: 'resume', input: '<序号|session-id>', description: '把当前聊天接回已有会话' },
  { name: 'model', input: '[模型] [档位]', description: '查看或切换当前会话的模型' },
  { name: 'delivery', input: '[status|retry|resolve 核对码 段号 received|discard]', description: '查看、续发或核对当前会话的终稿' },
  { name: 'topic', input: '[new 名称|list|status|restore ID]', description: '管理 Telegram 私聊话题' },
  { name: 'think', input: '[档位|reset]', description: '查看或调整当前模型的推理强度' },
  { name: 'team_mode', input: '[on|off|status]', description: '切换当前会话的智能体团队' },
  { name: 'display', input: '[字段 值|status|reset]', description: '配置当前聊天的回复展示' },
  { name: 'input', input: '[queue|steer|status|reset]', description: '配置聊天繁忙时的发送方式' },
  { name: 'queue', input: '<消息>', description: '将本条消息排队提交' },
  { name: 'steer', input: '<消息>', description: '将本条消息插入当前回合' },
  { name: 'plan', input: '[off|消息]', description: '切换 Harness 计划模式' },
  { name: 'permission', input: '[预设]', description: '查询或切换当前会话权限：read-only、workspace-write、fullaccess' },
  { name: 'preset', input: '[预设 id]', description: '查看或切换预设（仅会话首轮前）' },
  { name: 'compact', description: '压缩当前会话历史' },
  { name: 'goal', input: '[目标|clear|edit 目标|pause|resume]', description: '查看、创建或管理 Harness 目标' },
  { name: 'stop', description: '中断当前回合' },
  { name: 'skip', input: '[编号|all]', description: '跳过当前待答提问或拒绝审批' },
  { name: 'usage', input: '[turn|session]', description: '当前会话的模型、轮次与 token 用量' },
  { name: 'retry', description: '重放上一条消息并重新生成' },
  { name: 'notify', input: '[here|off|status|auto]', description: '设置默认通知目标' }
]);

const KNOWN = new Set(BUILTIN_COMMANDS.map((command) => command.name));

/**
 * 群里的命令会带 bot 用户名：`/new@example_bot standard`。
 * 只接受 Telegram 允许的 bot 用户名字符，避免把 `/a@b.c` 这种文本误判成命令。
 */
const COMMAND = /^\/([a-zA-Z][a-zA-Z0-9_-]*)(?:@[A-Za-z0-9_]+)?(?:\s+([\s\S]*))?$/u;

/**
 * @param {string} text
 * @param {(name:string)=>boolean} [additional]
 * @returns {{ name: string, args: string } | undefined}
 */
export function parseCommand(text, additional = () => false) {
  const match = COMMAND.exec(text.trim());
  if (match === null) return undefined;
  let name = (match[1] ?? '').toLowerCase();
  // Telegram 客户端第一次打开 bot 会自动发 /start：当成 /help，别浪费一次模型回合。
  if (name === 'start') name = 'help';
  if (!KNOWN.has(name) && !additional(name)) return undefined;
  return { name, args: (match[2] ?? '').trim() };
}

/**
 * @param {object} deps
 * @param {ReturnType<import('./extensions.js').createChannelExtensions>} [deps.extensions]
 * @param {(event:import('./protocol.js').InboundEvent)=>boolean} [deps.isAuthorized]
 * @param {{ info: (m: string) => void, warn: (m: string) => void, error: (m: string) => void }} deps.logger
 * @param {import('./audit.js').AuditLog} deps.audit
 * @param {import('./runtime.js').RuntimeState} deps.state
 * @param {string} deps.workspaceDir 新会话的默认工作目录（`$DSH_HOME/workspace`）
 * @param {{
 *   create: (request: any) => Promise<{ sessionId: string, agentPreset?: string, cwd?:string }>,
 *   prompt: (request: any, signal: AbortSignal) => Promise<unknown>,
 *   cancel: (request: { sessionId: string }) => { accepted: boolean },
 *   resolveAgent: (sessionId: string) => Promise<{ agent?: any, error?: any }>,
 *   list?: (request: any, signal: AbortSignal) => Promise<{ items?: any[] }>,
 *   selectModel?: (request: any) => Promise<{ selected?: any }>
 * }} deps.sessionController
 * @param {() => any} [deps.modelController] 宿主的模型目录服务（惰性取值）；缺失时 /model 只报组合不支持
 * @param {() => any} deps.agentPresets
 * @param {import('@junjiangao/assistant-runtime/role-types').AssistantRoleRouting} [deps.agentRouting]
 * @param {(id:string, role:import('@junjiangao/assistant-runtime/role-types').AssistantRole, actualCwd?:string) => Promise<boolean>} [deps.roleSessionMatches]
 * @param {(request: any, role?: import('@junjiangao/assistant-runtime/role-types').AssistantRole) => Promise<{sessionId: string, agentPreset?: string, cwd?:string}>} [deps.createRoleSession]
 * @param {(sessionId: string, cwd: string) => Promise<void>} [deps.attachWorkspace]
 *   把接回/新建的会话幂等登记到它实际 cwd 对应的工作区（Web 侧归组用）；失败只记日志
 * @param {(sessionId:string,routeKey:string,actor?:string)=>Promise<number>} [deps.retryDelivery]
 * @param {() => {provider:string,model:string}[]} [deps.fallbackProviders]
 * @param {(id:string,primary:{provider:string,model:string})=>import('./session-controls.js').Selection|undefined} [deps.observedFallback]
 * @param {ReturnType<import('./session-permission.js').createSessionPermission>} [deps.changePermission]
 * @param {ReturnType<import('./session-controls.js').createSessionControls>} deps.sessionControls
 * @param {ReturnType<import('./entry-settings.js').createEntrySettings>} deps.entrySettings
 * @param {(route:import('./entry-settings.js').EntryRoute)=>import('./entry-settings.js').EntryView} deps.entryPolicy
 * @param {(event:import('./protocol.js').InboundEvent)=>boolean} deps.canManageEntry
 * @param {(event:import('./protocol.js').InboundEvent)=>boolean} deps.canManageNotify
 * @param {(event:import('./protocol.js').InboundEvent)=>boolean} [deps.canManageOwner]
 * @param {import('./util.js').Clock} [deps.clock]
 * @param {() => any} deps.commandsService DSH 的 `commands` 服务（未挂载时返回 undefined）
 * @param {{ skip: (routeKey: string, stores: import('./stores.js').ChannelStores, userId?:string, reference?:string) => Promise<number>, pendingRefs?:(key:string, stores:import('./stores.js').ChannelStores, owner:string)=>string[], tryAnswer?: (event: import('./protocol.js').InboundEvent, route: any) => Promise<{handled: boolean}> }} deps.questions
 * @param {{ skip: (routeKey: string, userId?:string, reference?:string) => number, pendingRefs?:(key:string,owner:string)=>string[] }} deps.approvals
 * @param {(context?: { routeKey?: string }) => Promise<Record<string, unknown>>} deps.report
 * @param {(event:import('./protocol.js').InboundEvent,text:string)=>Promise<void>|undefined} deps.ackChoice
 * @param {(chat: { channel: string, chatId: string, threadId?: string }, text: string, options?:{buttons?:import('./protocol.js').Button[][],owner?:string}) => Promise<{ messageId?: string }>} deps.sendDirect
 * @param {{ effective: () => import('./notify.js').EffectiveNotify, setHere: (route: import('./notify.js').NotifyRoute) => Promise<import('./notify.js').EffectiveNotify>, off: () => Promise<import('./notify.js').EffectiveNotify>, reset: () => Promise<import('./notify.js').EffectiveNotify> }} deps.notify 默认通知路由设置
 */
export function createCommands({ changePermission, extensions, isAuthorized, logger, audit, state, workspaceDir, sessionController, modelController, agentPresets, agentRouting, createRoleSession, attachWorkspace, roleSessionMatches, retryDelivery, fallbackProviders, observedFallback, sessionControls, entrySettings, entryPolicy, canManageEntry, canManageNotify, canManageOwner, clock, ackChoice, commandsService, questions, approvals, report, sendDirect, notify }) {
  const controls = createImControls({ sessionControls, entrySettings, entryPolicy, canManageEntry,
    state, sessionController, modelController, workspaceDir, createRoleSession, roleSessionMatches });
  const now = () => clock?.now() ?? Date.now();
  /**
   * 宿主的模型目录服务。惰性取值：注入顺序不保证 `modelController` 先于本插件就绪；
   * 组合里没有模型目录时返回 undefined，调用方各自降级。
   * @returns {any}
   */
  const modelService = () => modelController?.();
  /** @returns {Promise<any>} */
  async function modelCatalog() {
    const service = modelService();
    if (typeof service?.catalog !== 'function') return undefined;
    return await service.catalog();
  }
  /** @type {Map<string,{shown:string[],expires:number}>} */
  const recentSessionLists = new Map();
  /** @type {Map<string,{key:string,userId:string,expires:number,level:string,model:string}>} */
  const choices = new Map();
  /** @type {Map<string,{key:string,user:string,session?:string,expires:number,command:string,items:Array<{label:string,args:string}>,page:number}>} */
  const pickers = new Map();
  /** @param {import('./protocol.js').InboundEvent} event @param {any} context @param {string} command @param {Array<{label:string,args:string}>} items @param {number} [page] */
  function pickerButtons(event, context, command, items, page = 0) {
    if (event.channel !== 'telegram' || !items.length) return undefined;
    if (pickers.size >= 256) pickers.delete(pickers.keys().next().value ?? '');
    const token = randomBytes(9).toString('base64url');
    pickers.set(token, { key: context.routeKey, user: event.userId, session: context.stores.routes.get(context.routeKey)?.sessionId, expires: now() + 300000, command, items, page });
    const buttons = items.slice(page * 8, page * 8 + 8).map((item, index) => [{ label: item.label.slice(0, 60), data: 'im-select:' + token + ':' + (page * 8 + index) }]);
    const navigation = [];
    if (page > 0) navigation.push({ label: '上一页', data: 'im-select:' + token + ':prev' });
    if ((page + 1) * 8 < items.length) navigation.push({ label: '下一页', data: 'im-select:' + token + ':next' });
    if (navigation.length) buttons.push(navigation);
    return buttons;
  }
  /**
   * @param {import('./protocol.js').InboundEvent} event @param {string} key
   * @param {string[]} levels @param {string} model
   */
  function effortButtons(event, key, levels, model) {
    if (event.channel !== 'telegram') return undefined;
    const buttons = levels.slice(0, 8).map((level) => {
      if (choices.size >= 256) {
        const oldest = choices.keys().next().value;
        if (oldest !== undefined) choices.delete(oldest);
      }
      const token = 'im-think:' + randomBytes(9).toString('base64url');
      choices.set(token, { key, userId: event.userId, expires: Date.now() + 300000, level, model });
      return { label: level, data: token };
    });
    return buttons.length ? [buttons.slice(0, 4), buttons.slice(4)].filter((row) => row.length > 0) : undefined;
  }

  /** @param {import('./protocol.js').InboundEvent} event @param {string} key */
  const sessionListKey = (event, key) => JSON.stringify([key, event.userId]);

  /**
   * @param {import('./protocol.js').InboundEvent & { command: { name: string, args: string, expectedModel?:string } }} event
   * @param {{ route: { channel: string, account: string, chatId: string, threadId?: string }, routeKey: string, stores: import('./stores.js').ChannelStores, role?: import('@junjiangao/assistant-runtime/role-types').AssistantRole }} context
   * @returns {Promise<{ handled: boolean }>}
   */
  async function handle(event, context) {
    const chat = { channel: context.route.channel, account: context.route.account, chatId: context.route.chatId, ...(context.route.threadId === undefined ? {} : { threadId: context.route.threadId }) };
    const reply = async (/** @type {string} */ text,
      /** @type {import('./protocol.js').Button[][]|undefined} */ buttons = undefined) => {
      // 只有 /status、/whoami 默认把家目录缩成 ~；其它命令（以及显式 full）保留原文，
      // 否则用户要绝对路径时会被抹掉。
      await sendDirect(chat, text, { owner: event.userId, ...(buttons === undefined ? {} : { buttons }) });
    };
    if (isAuthorized && !isAuthorized(event)) return { handled: true };
    audit.record('command', {
      channel: context.route.channel,
      chatId: context.route.chatId,
      userId: event.userId,
      name: event.command.name,
      argumentLength: event.command.args.length
    });

    try {
      const spec = extensions?.command(event.command.name);
      if (spec) {
        if (!allowed(spec.permission ?? 'any', event)) {
          audit.record('command-denied', { channel:event.channel, userId:event.userId, name:spec.name });
          await reply('无权执行 /'+event.command.name+'。');
          return { handled:true };
        }
        const sessionId = context.stores.routes.get(context.routeKey)?.sessionId;
        const result = await spec.handler({ event:readonlyCopy(event), command:Object.freeze({...event.command}),
          route:readonlyCopy(context.route), routeKey:context.routeKey, ...(sessionId === undefined ? {} : {sessionId}), reply,
          createCallback:(prefix,payload,options) => /** @type {NonNullable<typeof extensions>} */ (extensions).createCallback({
            prefix, routeKey:context.routeKey, actor:event.userId, payload, ...(typeof options === 'number' ? {ttlMs:options} : options), permission:spec.permission ?? 'any'
          }) });
        if (typeof result === 'string') await reply(result);
        return {handled:true};
      }
      switch (event.command.name) {
        case 'delivery': {
          const binding = context.stores.routes.get(context.routeKey);
          if (!binding || (binding.userId && binding.userId !== event.userId)) { await reply('当前没有可管理的会话投递。'); return { handled: true }; }
          if (context.role && roleWorkspaceDir(context.role, workspaceDir) !== undefined && roleSessionMatches &&
              !(await roleSessionMatches(binding.sessionId, context.role, binding.cwd))) {
            await reply('当前会话不属于该角色工作区。');
            return { handled: true };
          }
          const args = event.command.args;
          const resolve = /^resolve\s+([a-f0-9]{10})\s+([1-9]\d*)\s+(received|discard)$/u.exec(args);
          if (resolve && event.channel === 'telegram') {
            const result = await context.stores.ledger.resolveUnknown({
              routeKey: context.routeKey, sessionId: binding.sessionId, userId: event.userId,
              code: resolve[1], part: Number(resolve[2]), action: resolve[3] === 'received' ? 'received' : 'discard'
            });
            await reply(result === 'aborted' ? '已放弃这份终稿，不再续发。'
              : result === 'final' ? '已确认收到，这份终稿已结算。'
              : result === 'pending' ? '已确认收到该段。用 /delivery retry 续发其余待发段。'
              : '未找到匹配的待核对分段，请在原会话查看 /delivery status。');
            return { handled: true };
          }
          const entries = context.stores.ledger.all();
          const receipt = latestPartialAttachments(entries, binding.sessionId, context.routeKey, event.userId);
          const latest = entries.findLast(entry => entry.kind === 'user' && entry.routeKey === context.routeKey &&
            entry.sessionId === binding.sessionId);
          if (!receipt && latest?.state === 'aborted' && !latest.tombstone && ['', 'status', 'retry'].includes(args) &&
              (latest.abandonReason === 'final-ack-unknown' || latest.abandonReason === 'final-failed')) {
            const sent = latest.segments?.filter(part => part.status === 'sent').length ?? 0;
            const reason = latest.abandonReason === 'final-ack-unknown' ? '回执待核对' : '投递失败';
            await reply('回合 ' + latest.turn + ' · ' + reason + '，已确认 ' + sent + ' 段。请查看原聊天或 Web 会话，未重发正文。');
            return { handled: true };
          }
          if (receipt !== undefined && ['', 'status', 'retry'].includes(event.command.args)) {
            if (event.command.args === 'retry' && retryDelivery) {
              await retryDelivery(binding.sessionId, context.routeKey, event.userId);
              const result = context.stores.ledger.all().find((entry) => entry.id === receipt.id);
              if (result?.state === 'final') {
                await reply('附件已补发，正文未重发。');
              } else {
                await reply(result === undefined ? '该回合的附件记录已不在账本中，无法确认最新状态。' : describePartialAttachments(result));
              }
            } else await reply(describePartialAttachments(receipt));
            return { handled: true };
          }
          if (args === 'retry' && retryDelivery) await retryDelivery(binding.sessionId, context.routeKey, event.userId);
          else if (!['', 'status'].includes(args)) { await reply('用法见 /help delivery'); return { handled: true }; }
          const pending = context.stores.ledger.openFor(context.routeKey).filter(entry => entry.sessionId === binding.sessionId && entry.segments);
          const rows = pending.map(entry => '回合 ' + entry.turn + '\n' + entry.segments?.map((part, index) => {
            const line = (index + 1) + ' · ' + part.kind + ' · ' + (part.confirmedByOwner ? '已人工确认' : part.status) + (part.error ? ' · ' + part.error : '');
            if (part.status !== 'unknown' || event.channel !== 'telegram') return line;
            const command = '/delivery resolve ' + deliveryCode(entry) + ' ' + (index + 1);
            return line + '\n核对本聊天后，已收到该段：' + command + ' received\n放弃整份终稿：' + command + ' discard';
          }).join('\n'));
          await reply(rows.length ? rows.join('\n\n') + '\n/delivery retry 仅续发待发段，unknown 不会重发。' : '当前没有待续发的终稿。');
          return { handled: true };
        }
        case 'topic':
          await reply(await restoreTopic(event, context));
          return { handled: true };
        case 'help':
          await reply(helpText(event.command.args, entryPolicy(context.route).supported, commandList()));
          return { handled: true };
        case 'status':
          await reply(await statusText(event, context));
          return { handled: true };
        case 'whoami':
          await reply(await identityText(event, context, !['group', 'supergroup'].includes(event.chatType ?? '')));
          return { handled: true };
        case 'sessions': {
          const text = await sessionsText(event, context);
          const offered = recentSessionLists.get(sessionListKey(event, context.routeKey))?.shown ?? [];
          await reply(text, pickerButtons(event, context, 'resume', offered.map((id) => ({ label: id, args: id }))));
          return { handled: true };
        }
        case 'resume':
          await reply(await resumeSession(event, context));
          return { handled: true };
        case 'model': {
          // 无参 /model 只取一次目录：同一份快照既生成文本也给按钮，避免两次读取不一致。
          const catalog = event.command.args === '' ? await modelCatalog() : undefined;
          const text = event.command.args === '' ? await modelStatusText(context.stores.routes.get(context.routeKey), catalog) : await controls.model(event, context);
          const offered = (catalog?.groups ?? []).flatMap((/** @type {any} */ group) => (group.models ?? []).map((/** @type {any} */ model) => ({ label: group.id + '/' + model.id, args: group.id + '/' + model.id })));
          await reply(text, pickerButtons(event, context, 'model', offered));
          return { handled: true };
        }
        case 'think': {
          /** @type {import('./protocol.js').Button[][]|undefined} */
          let buttons;
          const text = await controls.think(event, context, (levels, model) => {
            buttons = effortButtons(event, context.routeKey, levels, model);
          });
          await reply(text, buttons);
          return { handled: true };
        }
        case 'team_mode':
          await reply(await controls.team(event, context));
          return { handled: true };
        case 'display':
        case 'input':
          await reply(controls.entry(event, context.route));
          return { handled: true };
        case 'steer':
        case 'queue':
          await reply('用法：/' + event.command.name + ' <消息>，也可以附上媒体。');
          return { handled: true };
        case 'permission': {
          if (/^temp(?:\s|$)/iu.test(event.command.args)) {
            await reply(TEMP_RETIRED);
            return { handled: true };
          }
          if (!event.command.args) {
            await reply(await runAgentCommand(event, context, 'permission'));
          } else if (!canManageEntry(event) || !changePermission) {
            await reply('请在 Harness 控制台选择该权限预设。');
          } else {
            await reply(await changePermission(event, context));
          }
          return { handled: true };
        }
        case 'new':
          await reply(await newSession(event, context, event.command.args));
          return { handled: true };
        case 'preset':
          await reply(await presetCommand(event, context));
          return { handled: true };
        case 'compact':
        case 'plan':
        case 'goal':
          await reply(await runAgentCommand(event, context, event.command.name));
          return { handled: true };
        case 'skip': {
          const reference = event.command.args;
          const ids = [...(questions.pendingRefs?.(context.routeKey, context.stores, event.userId) ?? []),
            ...(approvals.pendingRefs?.(context.routeKey, event.userId) ?? [])];
          if (reference === '' && ids.length > 1) {
            await reply('有多个待答项。发送 /skip <编号> 或 /skip all。\n' + ids.join('、'));
            return { handled: true };
          }
          const target = reference === '' || reference === 'all' ? undefined : reference;
          const skipped = await questions.skip(context.routeKey, context.stores, event.userId, target);
          const rejected = approvals.skip(context.routeKey, event.userId, target);
          const total = skipped + rejected;
          await reply(total === 0 ? '当前没有待回答的提问或审批。' : `已跳过 ${skipped} 个提问，拒绝 ${rejected} 个审批。`);
          return { handled: true };
        }
        case 'usage':
          await reply(await usageText(context, event.command.args));
          return { handled: true };
        case 'retry':
          await reply(await retryCommand(event, context));
          return { handled: true };
        case 'notify':
          await reply(await notifyCommand(event, context));
          return { handled: true };
        case 'stop': {
          const binding = context.stores.routes.get(context.routeKey);
          if (binding === undefined) {
            await reply('这个聊天还没有会话。');
            return { handled: true };
          }
          const result = await sessionController.cancel({ sessionId: binding.sessionId });
          await reply(result?.accepted ? '⏹️ 已请求中断当前回合。' : '当前会话未受理停止请求。');
          return { handled: true };
        }
        default:
          return { handled: false };
      }
    } catch (error) {
      // 命令处理失败不能抛回入站管线：那会被当成"可重试的投递失败"，同一条消息无限重投。
      logger.error(`命令 /${event.command.name} 处理失败：${messageOf(error)}`);
      const detail = ['group', 'supergroup'].includes(event.chatType ?? '') ? '请在控制台查看原因。' : messageOf(error);
      await reply(`命令 /${event.command.name} 执行失败：${detail}`);
      return { handled: true };
    }
  }

  /**
   * @param {import('./protocol.js').InboundEvent} event
   * @param {{ routeKey: string, stores: import('./stores.js').ChannelStores, role?: import('@junjiangao/assistant-runtime/role-types').AssistantRole }} context
   * @param {string} args
   * @returns {Promise<string>}
   */
  async function newSession(event, context, args) {
    if (state.inFlight.has(context.routeKey)) {
      return '当前回合仍在运行；先 /stop 或等它结束再开新会话。';
    }
    const binding = context.stores.routes.get(context.routeKey);
    // 无参时优先用**当前配置**里的话题角色，其次才是路由记录：
    // 改了 settings.json 之后，正是靠这一条让老话题的 /new 采纳新 preset/cwd。
    const preset = args !== '' ? args.split(/\s+/u)[0] : event.topic?.preset ??
      (context.role?.presetLocked ? context.role.preset : binding && await sessionControls.preset(binding.sessionId, binding.agentPreset));
    // 与入站建会话同一条口径：话题/绑定都没指定 cwd 时，落在默认工作区。
    // 具名角色以**当前角色**的有效目录为准：清空显式 cwd 之后不能再被旧 binding.cwd 拉回旧项目目录。
    // `default` 角色没有角色目录语义，保持话题/绑定/默认工作区的顺序。
    const roleCwd = context.role !== undefined && context.role.id !== 'default' ? roleWorkspaceDir(context.role, workspaceDir) : undefined;
    const cwd = roleCwd ?? event.topic?.cwd ?? binding?.cwd ?? workspaceDir;
    const topicName = event.topic?.name ?? binding?.topic;
    try {
      const request = {
        ...(preset === undefined ? {} : { agentPreset: preset }),
        ...(cwd === undefined ? {} : { cwd })
      };
      const created = createRoleSession === undefined ? await sessionController.create(request) : await createRoleSession(request, context.role);
      await context.stores.routes.bind(context.routeKey, {
        sessionId: created.sessionId,
        userId: event.userId,
        ...(event.chatType === undefined ? {} : { chatType: event.chatType }),
        ...(created.agentPreset === undefined ? {} : { agentPreset: created.agentPreset }),
        ...((created.cwd ?? cwd) === undefined ? {} : { cwd: created.cwd ?? cwd }),
        ...(topicName === undefined ? {} : { topic: topicName })
      });
      return `✅ 已开新会话 ${created.sessionId}${created.agentPreset === undefined ? '' : `（预设 ${created.agentPreset}）`}。`;
    } catch (error) {
      const code = /** @type {any} */ (error)?.code;
      if (code === 'agent-preset/not-found') return `没有这个预设：${preset ?? ''}。`;
      return `新建会话失败：${messageOf(error)}`;
    }
  }

  /**
   * @param {import('./protocol.js').InboundEvent} event
   * @param {{ routeKey: string, stores: import('./stores.js').ChannelStores, role?:import('@junjiangao/assistant-runtime/role-types').AssistantRole }} context
   * @returns {Promise<string>}
   */
  async function presetCommand(event, context) {
    const presetId = (event.command?.args ?? '').split(/\s+/u)[0] ?? '';
    if (presetId === '') return await presetListText();
    const binding = context.stores.routes.get(context.routeKey);
    if (binding === undefined) return '这个聊天还没有会话；直接发消息即可开始。';
    if (binding.userId !== undefined && binding.userId !== event.userId) return '仅当前会话的绑定用户可切换预设。';
    if (context.role?.presetLocked && context.role.preset !== presetId) return '当前角色已固定预设 ' + context.role.preset + '。';
    const presets = agentPresets();
    if (presets === undefined) return '当前组合没有挂载预设注册表。';
    /** @type {{ agent?: any, error?: any }} */
    const resolved = await sessionController.resolveAgent(binding.sessionId).catch((/** @type {unknown} */ error) => ({ error }));
    if (resolved.agent === undefined) return '原会话已不可用；发 /new 开个新会话。';
    try {
      const selected = await presets.select(resolved.agent, presetId);
      await sessionControls.flush(resolved.agent);
      const actual = await sessionControls.preset(binding.sessionId, selected);
      if (!actual || actual !== selected) return '预设切换未获宿主确认，请用 /whoami 核对。';
      sessionControls.recordPreset(binding.sessionId, actual);
      const updated = await context.stores.routes.bind(context.routeKey, { ...binding, agentPreset: actual },
        current => current?.sessionId === binding.sessionId && current.userId === binding.userId);
      if (!updated) return '原会话预设已更新，当前入口已切换；请用 /whoami 核对。';
      return `✅ 已切换到预设 ${actual}（仅在该会话首轮之前有效）。`;
    } catch (error) {
      const code = /** @type {any} */ (error)?.code;
      if (code === 'agent-preset/locked') return `这个会话已经开始过回合，不能再换预设。用 /new ${presetId} 开一个带该预设的新会话。`;
      if (code === 'agent-preset/not-found') return `没有这个预设：${presetId}。`;
      if (code === 'agent-preset/invalid') return `预设 ${presetId} 的组合无效，切换被拒绝。`;
      return `切换预设失败：${messageOf(error)}`;
    }
  }

  /** @returns {Promise<string>} */
  async function presetListText() {
    const presets = agentPresets();
    if (presets === undefined) return '当前组合没有挂载预设注册表。';
    if (typeof presets.list !== 'function') return '当前组合不支持预设列表。';
    const rows = await presets.list();
    if (!Array.isArray(rows) || rows.length === 0) return '没有可用预设。';
    return [
      '可用预设：',
      ...rows.map((row) => `- ${row.id}${row.isDefault === true ? '（默认）' : ''}${typeof row.name === 'string' ? `：${row.name}` : ''}`),
      '',
      '切换：/preset <id>（仅会话首轮前）或 /new <id>（新会话）。'
    ].join('\n');
  }

  /**
   * @param {import('./protocol.js').InboundEvent} event
   * @param {{ route: { channel: string, account: string, chatId: string, threadId?: string }, routeKey: string, stores: import('./stores.js').ChannelStores }} context
   * @returns {Promise<string>}
   */
  async function identityText(event, context, /** @type {boolean} */ full) {
    const binding = context.stores.routes.get(context.routeKey);
    const chatType = typeof event.chatType === 'string' ? event.chatType : undefined;
    const cwd = binding?.cwd ?? workspaceDir;
    const preset = binding && await sessionControls.preset(binding.sessionId, binding.agentPreset);
    const memory = binding && sessionControls.memoryLabel(binding.sessionId);
    return [
      '当前聊天：',
      `- 通道：${context.route.channel}/${context.route.account}`,
      `- 聊天：${context.route.chatId}${chatType === undefined ? '' : `（${chatType}${event.isForum === true ? '，forum' : ''}）`}`,
      `- 话题：${context.route.threadId ?? '无（非 topic 消息）'}${binding?.topic === undefined ? '' : `（${binding.topic}）`}`,
      `- 用户：${event.userId}`,
      ...(full ? [`- 目录：${cwd}`] : []),
      `- 会话：${binding?.sessionId ?? '尚未建立'}${preset === undefined ? '' : `（预设 ${preset}）`}`,
      ...(memory ? ['- 记忆：' + memory] : []),
      ...(['chat', 'minimal'].includes(preset ?? '') ? ['- 此预设可能跳过 SOUL/SYSTEM、角色人格和自动记忆。'] : [])
    ].join('\n');
  }

  /**
   * 会话列表按最近活动倒序，/sessions 与 /resume 共用同一份顺序。
   * @returns {Promise<any[]>}
   */
  async function sessionItems() {
    if (typeof sessionController.list !== 'function') return [];
    const result = await sessionController.list({}, new AbortController().signal);
    const items = Array.isArray(result?.items) ? [...result.items] : [];
    return items.sort((/** @type {any} */ left, /** @type {any} */ right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0));
  }

  /**
   * @param {import('./protocol.js').InboundEvent} event
   * @param {{ routeKey: string, stores: import('./stores.js').ChannelStores, role?:import('@junjiangao/assistant-runtime/role-types').AssistantRole }} context
   * @returns {Promise<string>}
   */
  async function sessionsText(event, context) {
    if (typeof sessionController.list !== 'function') return '当前组合不支持会话列表。';
    const limit = clampCount(event.command?.args, 10, 50);
    const bound = context.stores.routes.get(context.routeKey);
    const visible = new Set(bound?.userId !== undefined && bound.userId !== event.userId
      ? [] : context.stores.routes.knownSessions(context.routeKey));
    const items = (await sessionItems()).filter((item) => visible.has(item.sessionId));
    if (items.length === 0) return '还没有会话；直接发一条消息就会新建。';
    const binding = context.stores.routes.get(context.routeKey);
    const shown = items.slice(0, limit);
    if (recentSessionLists.size >= 256) {
      const oldest = recentSessionLists.keys().next().value;
      if (oldest !== undefined) recentSessionLists.delete(oldest);
    }
    recentSessionLists.set(sessionListKey(event, context.routeKey), {
      shown: shown.map(({ sessionId }) => sessionId), expires: Date.now() + 600000
    });
    const lines = [`最近 ${shown.length} 个会话（共 ${items.length} 个）：`];
    shown.forEach((item, index) => {
      const marks = [];
      if (item.sessionId === binding?.sessionId) marks.push('当前');
      if (item.running === true) marks.push('运行中');
      if (item.blank === true) marks.push('空会话');
      const age = typeof item.updatedAt === 'number' ? ` · ${ageText(Date.now() - item.updatedAt)}` : '';
      lines.push(`${index + 1}. ${String(item.sessionId)}${age}${marks.length === 0 ? '' : `（${marks.join('，')}）`}`);
    });
    lines.push('', '接回旧会话：/resume <序号|session-id>；开新的：/new。');
    return lines.join('\n');
  }

  /**
   * @param {import('./protocol.js').InboundEvent} event
   * @param {{ routeKey: string, stores: import('./stores.js').ChannelStores, role?:import('@junjiangao/assistant-runtime/role-types').AssistantRole }} context
   * @returns {Promise<string>}
   */
  async function resumeSession(event, context) {
    const reference = (event.command?.args ?? '').trim();
    if (reference === '') return '用法：/resume <序号|session-id>。';
    if (state.inFlight.has(context.routeKey)) return '当前回合仍在运行；先 /stop 或等它结束再切换会话。';
    if (typeof sessionController.list !== 'function') return '当前组合不支持会话列表，无法按序号接回。';
    const bound = context.stores.routes.get(context.routeKey);
    const visible = new Set(bound?.userId !== undefined && bound.userId !== event.userId
      ? [] : context.stores.routes.knownSessions(context.routeKey));
    const items = (await sessionItems()).filter((item) => visible.has(item.sessionId));
    const list = recentSessionLists.get(sessionListKey(event, context.routeKey));
    const indexed = /^\d+$/u.test(reference);
    if (indexed && (!list || list.expires <= Date.now())) return '列表未读取或已过期，请先发 /sessions。';
    const id = indexed ? list?.shown[Number(reference) - 1] : reference;
    const exact = items.find((item) => item.sessionId === id);
    const possible = indexed ? [] : items.filter((item) => item.sessionId.startsWith(reference));
    const target = exact ?? (possible.length === 1 ? possible[0] : undefined);
    if (!exact && possible.length > 1) return '会话引用有歧义，请用序号或完整 ID。';
    if (target?.running === true) return '目标会话正在执行，请等待结束后再接回。';
    if (target && context.stores.routes.ownerKeyOf(target.sessionId) !== context.routeKey) {
      return '该会话已绑定其他入口，请在控制台管理。';
    }
    if (target === undefined) return `没有找到会话 ${reference}；发 /sessions 看可用列表。`;
    const current = context.stores.routes.get(context.routeKey);
    if (context.role !== undefined && roleWorkspaceDir(context.role, workspaceDir) !== undefined && roleSessionMatches !== undefined &&
        !(await roleSessionMatches(target.sessionId, context.role, target.cwd))) return '该会话不属于当前角色工作区。';
    if (target.userId !== undefined && target.userId !== event.userId) return '目标会话不属于当前用户。';
    const preset = await sessionControls.preset(target.sessionId, target.agentPreset);
    if (context.role?.presetLocked && context.role.preset !== preset) return '当前角色已固定预设 ' + context.role.preset + '，不能接回其他预设的会话。';
    if (preset) sessionControls.recordPreset(target.sessionId, preset);
    const cwd = target.cwd ?? context.role?.cwd ?? event.topic?.cwd ?? current?.cwd;
    const topicName = event.topic?.name ?? current?.topic;
    await context.stores.routes.bind(context.routeKey, {
      sessionId: target.sessionId,
      ...(preset === undefined ? {} : { agentPreset: preset }),
      userId: event.userId,
      ...(event.chatType === undefined ? {} : { chatType: event.chatType }),
      ...(cwd === undefined ? {} : { cwd }),
      ...(topicName === undefined ? {} : { topic: topicName })
    });
    // 按会话**实际** cwd 幂等补挂工作区：历史会话可能是在别的目录里建的，
    // 不能拿当前角色/话题配置去覆盖它。
    if (typeof cwd === 'string' && cwd !== '') {
      await attachWorkspace?.(target.sessionId, cwd).catch((error) => {
        logger.warn('channel-core: 接回会话的工作区未能登记：' + (error instanceof Error ? error.message : String(error)));
      });
    }
    return `✅ 已接回会话 ${target.sessionId}；下一条消息会进入该会话。`;
  }

  /** @param {import('./protocol.js').InboundEvent} event @param {import('./session-controls.js').CommandContext} context */
  async function restoreTopic(event, context) {
    const id = /^restore\s+(\S+)$/u.exec(event.command?.args ?? '')?.[1];
    if (!id || event.channel !== 'telegram' || event.chatType !== 'private' || !event.threadId) return '在 Telegram 私聊话题内用 /topic restore <完整会话 ID> 接回本人的旧会话。';
    const from = context.stores.routes.ownerKeyOf(id);
    if (!from || context.stores.routes.get(from)?.userId !== event.userId) return '该会话没有属于当前用户的 Telegram 入口。';
    if (from === context.routeKey) return await resumeSession({ ...event, command: { name: 'resume', args: id } }, context);
    const source = parseRouteKey(from);
    if (source.channel !== event.channel || source.account !== event.account || source.chatId !== event.chatId) return '请从同一私聊的历史话题选择会话。';
    const target = context.stores.routes.get(context.routeKey);
    if (state.inFlight.has(from) || (target && await controls.busy(context, target.sessionId))) return '请等相关会话空闲后再迁移。';
    const selected = (await sessionItems()).find((item) => item.sessionId === id);
    if (!selected || selected.running || selected.parentSessionId !== undefined) return '需要可用且空闲的根会话。';
    if (roleSessionMatches && !(await roleSessionMatches(id, context.role ?? { id: 'default' }, selected.cwd))) return '当前话题的角色工作区与该会话不符。';
    const moved = await context.stores.routes.transfer({ from, to: context.routeKey, sessionId: id, userId: event.userId,
      allowed: () => !state.inFlight.has(from) && !state.inFlight.has(context.routeKey) });
    return moved ? '已迁移会话 · ' + id + '。下一条输入进入当前话题。' : '会话归属已变化，请重新查询。';
  }

  /**
   * @param {import('./stores.js').RouteEntry | undefined} binding
   * @param {any} catalog 由调用方取一次的模型目录；undefined 表示组合里没有模型目录服务
   * @returns {Promise<string>}
   */
  async function modelStatusText(binding, catalog) {
    const lines = [];
    if (binding !== undefined) {
      const resolved = await sessionController.resolveAgent(binding.sessionId).catch((/** @type {unknown} */ error) => ({ agent: undefined, error }));
      const current = resolved.agent?.model?.current?.();
      if (current !== undefined) {
        lines.push(`当前会话：${current.provider}/${current.model}${current.reasoningEffort === undefined ? '' : `（effort ${current.reasoningEffort}）`}`);
        const backup = observedFallback?.(binding.sessionId, current);
        if (backup) lines.push('最近成功请求回退 · ' + selectionLabel(backup));
      }
    }
    if (catalog === undefined) {
      lines.push('当前组合不支持模型目录。');
      return lines.join('\n');
    }
    if (catalog?.default !== undefined) {
      lines.push(`部署默认：${catalog.default.provider}/${catalog.default.model}${catalog.default.reasoningEffort === undefined ? '' : `（effort ${catalog.default.reasoningEffort}）`}`);
    }
    const fallback = fallbackProviders?.() ?? [];
    if (fallback.length > 0) lines.push('备用顺序：' + fallback.map(({ provider, model }) => provider + '/' + model).join(' → '));
    const groups = Array.isArray(catalog?.groups) ? catalog.groups.slice(0, 8) : [];
    if (groups.length > 0) {
      lines.push('', '可用模型：');
      for (const group of groups) {
        const models = (group.models ?? []).slice(0, 12).map((/** @type {any} */ entry) => entry.id);
        lines.push(`- ${group.id}：${models.join('、')}`);
      }
    }
    if (Array.isArray(catalog?.failures) && catalog.failures.length > 0) {
      lines.push('', `不可用 provider：${catalog.failures.map((/** @type {any} */ failure) => `${failure.id}（${failure.message}）`).join('；')}`);
    }
    lines.push('', '切换当前会话：/model <模型> [档位]。单独调档：/think [档位|reset]。');
    return lines.join('\n');
  }

  /**
   * 转发 DSH 官方命令。它们只写 command/run 与 command/done，不产生回合，
   * 所以结果直接回一条消息，不参与流式编辑。
   * @param {import('./protocol.js').InboundEvent} event
   * @param {{ routeKey: string, stores: import('./stores.js').ChannelStores, role?:import('@junjiangao/assistant-runtime/role-types').AssistantRole }} context
   * @param {string} name
   * @returns {Promise<string>}
   */
  async function runAgentCommand(event, context, name) {
    const binding = context.stores.routes.get(context.routeKey);
    if (binding?.userId !== undefined && binding.userId !== event.userId) return '当前会话属于该入口的其他用户。';
    if (binding === undefined) return '这个聊天还没有会话；先发一条消息建立会话。';
    const commands = commandsService();
    if (commands === undefined || typeof commands.execute !== 'function') return '当前组合没有挂载命令服务。';
    const resolved = await sessionController.resolveAgent(binding.sessionId).catch((/** @type {unknown} */ error) => ({ agent: undefined, error }));
    const agent = resolved.agent;
    if (agent === undefined) return '原会话已不可用；发 /new 开个新会话。';
    if (typeof commands.find === 'function' && commands.find(agent, name) === undefined) {
      return `当前会话没有 /${name} 这个命令（预设里未启用）。`;
    }
    // 重新拼一整行：execute 只认严格的 /name 语法，群里的 /name@Bot 要先剥掉。
    const line = `/${name}${event.command?.args === undefined || event.command.args === '' ? '' : ` ${event.command.args}`}`;
    const execution = await commands.execute(agent, line, [], new AbortController().signal);
    if (execution === undefined) return `/${name} 没有被执行（命令名或语法不被接受）。`;
    const result = execution.result;
    if (result?.kind === 'error' && ['group', 'supergroup'].includes(event.chatType ?? '')) {
      return '⚠️ /' + name + ' 执行失败，详情可在 Harness 会话中查看。';
    }
    if (result?.kind === 'error') return `⚠️ /${name} 失败：${result.text ?? '未知错误'}`;
    return result?.text ?? `✅ /${name} 已完成。`;
  }

  /**
   * @param {import('./protocol.js').InboundEvent & {command:{args:string}}} event
   * @param {import('./session-controls.js').CommandContext} context
   * @returns {Promise<string>}
   */
  async function statusText(event, context) {
    const group = ['group', 'supergroup'].includes(event.chatType ?? '');
    const full = event.command.args === 'full' && !group && canManageEntry(event);
    const safeKeys = new Set(['进程', '本会话', '在途回合', '队列深度', '未投递', '定时任务']);
    const snapshot = await report({ routeKey: context.routeKey });
    const lines = ['助理状态', '入口 · ' + routeKey(context.route), '角色 · ' + (context.role?.id ?? 'default')];
    const connection = (/** @type {Record<string,string>|undefined} */ (snapshot.通道))?.[context.route.channel];
    if (connection !== undefined && !full) lines.push('通道 · ' + (connection.startsWith('连通') ? '连通' : '不可用'));
    for (const [key, value] of Object.entries(snapshot)) {
      if (full || safeKeys.has(key)) lines.push('- ' + key + ' · ' + format(value));
    }
    const id = context.stores.routes.get(context.routeKey)?.sessionId;
    if (id !== undefined) {
      const { agent } = await sessionController.resolveAgent(id).catch(() => ({ agent: undefined }));
      const current = agent?.model?.current();
      if (current) {
        lines.push('模型 · ' + current.provider + '/' + current.model + ' · ' + (current.reasoningEffort ?? '默认推理档'));
        const backup = observedFallback?.(id, current);
        if (backup) lines.push('最近成功请求回退 · ' + selectionLabel(backup));
      }
      const teams = sessionControls.teams();
      if (agent && teams) lines.push('智能体团队 · ' + (teams.isEnabled(agent) ? '开启' : '关闭'));
    }
    lines.push(describeEntry(entryPolicy(context.route), ['reply', 'progress', 'input']));
    return lines.join('\n');
  }

  /**
   * /usage：模型、回合/步骤与 token 用量。
   *
   * 数据源是**持久会话事件**里的 `assistant/message.data.usage`（TokenUsage：inputTokens 只含未缓存输入，
   * 缓存读取/写入分开计），不是流帧：流帧可能重试、可能丢，而日志的一条对应一次真实模型调用。
   * @param {{ routeKey: string, stores: import('./stores.js').ChannelStores, role?:import('@junjiangao/assistant-runtime/role-types').AssistantRole }} context
   * @returns {Promise<string>}
   */
  async function usageText(context, /** @type {string} */ scope) {
    if (scope !== '' && scope !== 'turn' && scope !== 'session') return '用法：/usage [turn|session]。';
    const binding = context.stores.routes.get(context.routeKey);
    if (binding === undefined) return '这个聊天还没有会话；直接发一条消息开始。';
    const resolved = await sessionController.resolveAgent(binding.sessionId).catch((/** @type {unknown} */ error) => ({ agent: undefined, error }));
    const agent = resolved.agent;
    if (agent === undefined) return '原会话已不可用；发 /new 开个新会话。';
    const session = agent.session;
    const byTurn = scope === 'turn';
    const projection = byTurn ? undefined : nativeUsage(agent);
    const {events,complete} = byTurn ? await readTurn(session) : { events:[], complete:true };
    const turn = byTurn ? events.findLast(event => event.type === 'turn/end')?.data?.turn : undefined;
    if (!complete || (!byTurn && !projection && session?.seq > 1024)) return '用量未知：缺少完整的用量投影或回合记录。';
    if (byTurn && turn === undefined) return '当前会话没有已完成回合。';
    const usage = projection ?? sessionUsage(byTurn ? events :
      await session?.readEvents?.(0,session.seq) ?? session?.snapshotEvents?.() ?? [], turn);
    const current = agent.model?.current?.();
    const lines = [turn === undefined ? '当前会话用量（' + binding.sessionId + '）' : '回合 ' + turn + ' 用量'];
    lines.push('- 模型：' + (current === undefined
      ? '未选择（沿用部署默认）'
      : current.provider + '/' + current.model + (current.reasoningEffort === undefined ? '' : '（effort ' + current.reasoningEffort + '）')));
    if (usage.turns !== undefined && usage.steps !== undefined) lines.push('- 回合：' + String(usage.turns) + '；步骤：' + String(usage.steps));
    if (usage.calls === 0) {
      lines.push('- token：这个会话还没有模型调用的用量记录。');
      return lines.join('\n');
    }
    lines.push('- 输入：' + formatCount(usage.input) + ' tokens（缓存读取 ' + formatCount(usage.cacheRead) + '、缓存写入 ' + formatCount(usage.cacheWrite) + '）');
    lines.push('- 输出：' + formatCount(usage.output) + ' tokens' + (usage.reasoning > 0 ? '（含推理 ' + formatCount(usage.reasoning) + '）' : ''));
    lines.push('- 合计：' + formatCount(usage.input + usage.output + usage.cacheRead + usage.cacheWrite) + ' tokens' + (usage.calls === undefined ? '（宿主投影）' : '，共 ' + String(usage.calls) + ' 次模型调用'));
    return lines.join('\n');
  }

  /**
   * /retry：把当前会话里**最后一条人类消息**重新提交一次。
   *
   * 只认 `source.kind === 'user'`：调度注入、文件变更提示、子代理回传都不是"用户说的话"，
   * 重放它们既没有意义也可能触发副作用。
   * requestId 用入站事件的稳定标识（通道、账号、事件三元组）：重投/恢复命中 DSH 幂等，不重复执行。
   * @param {import('./protocol.js').InboundEvent} event
   * @param {{ route: { channel: string, account: string, chatId: string, threadId?: string }, routeKey: string, stores: import('./stores.js').ChannelStores }} context
   * @returns {Promise<string>}
   */
  async function retryCommand(event, context) {
    const binding = context.stores.routes.get(context.routeKey);
    if (binding === undefined) return '这个聊天还没有会话；直接发一条消息开始。';
    if (state.inFlight.has(context.routeKey)) return '当前回合仍在运行；先 /stop 或等它结束再 /retry。';
    const resolved = await sessionController.resolveAgent(binding.sessionId).catch((/** @type {unknown} */ error) => ({ agent: undefined, error }));
    const agent = resolved.agent;
    if (agent === undefined) return '原会话已不可用；发 /new 开个新会话。';
    const entry = lastUserEntry(agent);
    if (isTemporaryRequestId(entry?.source?.rpcId)) return TEMP_RETIRED;
    const last = entry?.content;
    if (last === undefined) return '这个会话里还没有可以重放的消息。';
    const oldRequest = 'retry:' + event.channel + ':' + event.rawId;
    if ((agent.session?.snapshotEvents?.() ?? []).some((/** @type {any} */ item) =>
      item.type === 'user/message' && item.data?.message?.source?.rpcId === oldRequest)) {
      return '该重试请求已受理。';
    }
    state.markInFlight(context.routeKey, binding.sessionId);
    try {
      await submitEntry(sessionController, event, {
        sessionId: binding.sessionId, content: last, requestId: entryRequestId(event, true), mode: 'queue'
      });
    } catch (error) {
      state.consumeInFlight(context.routeKey);
      return '重放失败：' + messageOf(error);
    }
    audit.record('command-retry', { channel: context.route.channel, chatId: context.route.chatId, sessionId: binding.sessionId, userId: event.userId });
    return '🔁 已重放上一条消息，正在重新生成。';
  }

  /**
   * /notify：管理"无聊天绑定会话"的默认推送目标（设计文档 §7.6）。
   * @param {import('./protocol.js').InboundEvent} event
   * @param {{ route: { channel: string, account: string, chatId: string, threadId?: string }, routeKey: string }} context
   * @returns {Promise<string>}
   */
  /** @param {any} event @param {any} context */
  async function notifyCommand(event, context) {
    const arg = (event.command?.args ?? '').trim().toLowerCase();
    if (arg === '' || arg === 'status') return notifyStatusText();
    if (['here', 'off', 'auto'].includes(arg) && !canManageNotify(event)) return '当前入口无权修改默认通知目标。';
    if (arg === 'here') {
      const effective = await notify.setHere({
        channel: context.route.channel,
        account: context.route.account,
        chatId: context.route.chatId,
        ...(context.route.threadId === undefined ? {} : { threadId: context.route.threadId })
      });
      audit.record('command-notify', { channel: context.route.channel, chatId: context.route.chatId, userId: event.userId, action: 'here', route: effective.route });
      return '✅ 默认通知将推送到这里。定时任务只投回已核对的原入口。';
    }
    if (arg === 'off') {
      await notify.off();
      audit.record('command-notify', { channel: context.route.channel, chatId: context.route.chatId, userId: event.userId, action: 'off' });
      return '✅ 已关闭默认推送。不影响已绑定的定时任务。';
    }
    if (arg === 'auto') {
      const effective = await notify.reset();
      audit.record('command-notify', { channel: context.route.channel, chatId: context.route.chatId, userId: event.userId, action: 'auto' });
      return effective.mode === 'on'
        ? '✅ 已改回跟随环境变量：推送到 ' + describeRoute(effective.route) + '。'
        : '✅ 已改回跟随环境变量，但当前没有配置默认通知路由（等同关闭）。';
    }
    return '用法：/notify here 设为本聊天；/notify off 关闭；/notify auto 跟随环境变量；/notify status 查看当前设置。';
  }

  /** @returns {string} */
  function notifyStatusText() {
    const effective = notify.effective();
    const lines = ['默认通知路由（不代收归属不明的定时任务）：'];
    if (effective.mode === 'on' && effective.route !== undefined) {
      lines.push('- 目标：' + describeRoute(effective.route));
      lines.push('- 来源：' + (effective.source === 'chat' ? '聊天里的 /notify here' : '环境变量 DSH_ASSISTANT_NOTIFY_ROUTE'));
    } else {
      lines.push('- 目标：未设置（无绑定会话的输出只记为未投递）');
    }
    lines.push('', '设置：/notify here；关闭：/notify off；跟随环境变量：/notify auto。');
    return lines.join('\n');
  }

  /**
   * @param {import('./protocol.js').InboundEvent} event
   * @param {Parameters<typeof handle>[1]} context
   */
  async function handleChoice(event, context) {
    const token = event.callback?.data;
    if (typeof token !== 'string') return false;
    if (token.startsWith('im-select:')) {
      const [, id, action] = token.split(':');
      const offered = pickers.get(id);
      if (!offered || offered.key !== context.routeKey || offered.user !== event.userId || offered.expires <= now() || offered.session !== context.stores.routes.get(context.routeKey)?.sessionId) {
        await ackChoice(event, '选择已失效，请重新查询。')?.catch(() => undefined); return true;
      }
      pickers.delete(id);
      await ackChoice(event, '正在处理')?.catch(() => undefined);
      if (action === 'next' || action === 'prev') {
        const page = offered.page + (action === 'next' ? 1 : -1);
        if (page >= 0 && page * 8 < offered.items.length) await sendDirect(context.route, '选择 ' + offered.command + ' · 第 ' + (page + 1) + ' 页', { owner:event.userId, buttons: pickerButtons(event, context, offered.command, offered.items, page) });
      } else {
        const item = offered.items[Number(action)];
        if (item) await handle({ ...event, command: { name: offered.command, args: item.args } }, context);
      }
      return true;
    }
    if (!token.startsWith('im-think:')) return false;
    const choice = choices.get(token);
    if (!choice || choice.key !== context.routeKey || choice.userId !== event.userId || choice.expires <= now()) {
      await ackChoice(event, '该选择已失效，请重新发送 /think。')?.catch(() => undefined);
      return true;
    }
    choices.delete(token);
    await ackChoice(event, '正在应用')?.catch(() => undefined);
    await handle({ ...event, command: { name: 'think', args: choice.level, expectedModel: choice.model } }, context);
    return true;
  }

  /** @param {import('./extensions.js').CommandPermission} permission @param {import('./protocol.js').InboundEvent} event */
  function allowed(permission, event) {
    if (isAuthorized && !isAuthorized(event)) return false;
    if (permission === 'entry') return canManageEntry(event);
    if (permission === 'notify') return canManageNotify(event);
    if (permission === 'owner') return (canManageOwner ?? canManageNotify)(event);
    return true;
  }
  function commandList() { return [...BUILTIN_COMMANDS, ...(extensions?.commands() ?? [])].filter(spec => !('hidden' in spec && spec.hidden)); }
  /** @param {import('./protocol.js').InboundEvent} event @param {Parameters<typeof handle>[1]} context */
  async function handleExtensionCallback(event, context) {
    if (!event.callback || !extensions) return false;
    const claim = extensions.claimCallback(event.callback.data, context.routeKey, event.userId, permission => allowed(permission,event));
    if (!claim) return false;
    audit.record('callback', {channel:event.channel,account:event.account,userId:event.userId,routeKey:context.routeKey,status:claim.status});
    await ackChoice(event, claim.status === 'claimed' ? '正在处理' : claim.status === 'denied' ? '无权操作该按钮。' : '操作已失效，请重新查询。')?.catch(() => undefined);
    if (claim.status !== 'claimed') return true;
    const reply = async (/** @type {string} */ text) => { await sendDirect(context.route, text, { owner:event.userId }); };
    try {
      const text = await claim.handler({event:readonlyCopy(event),route:readonlyCopy(context.route),routeKey:context.routeKey,actor:event.userId,payload:claim.payload,reply});
      if (typeof text === 'string') await reply(text);
    } catch (error) {
      logger.error('扩展回调失败：' + messageOf(error));
      await reply('操作执行失败，请查看服务日志。');
    }
    return true;
  }
  return { handle, handleChoice, handleExtensionCallback,
    parse: (/** @type {string} */ text) => parseCommand(text, name => extensions?.command(name) !== undefined),
    list: () => commandList().map(({name,description}) => ({name,description})) };

}

/** @param {string} requested @param {string[]} replyModes @param {Array<{name:string,input?:string,description:string}>} registry @returns {string} */
function helpText(requested, replyModes, registry) {
  if (requested !== '') {
    const item = registry.find(({ name }) => name === requested.replace(/^\//u, ''));
    if (!item) return '未识别该命令。发送 /help 查看列表。';
    const usage = '/' + item.name + (item.input === undefined ? '' : ' ' + item.input);
    return item.name === 'display' ? usage + '\n' + Object.entries(ENTRY_FIELDS).filter(([name]) => name !== 'input')
      .map(([name, values]) => name + ' · ' + (name === 'reply' ? replyModes : values).join(' / ')).join('\n') +
      '\n作用于当前聊天或话题，从下一条消息起生效。' : usage + ' — ' + item.description;
  }
  const lines = ['可用命令（不会进模型上下文）：'];
  for (const command of registry) {
    lines.push(`/${command.name}${command.input === undefined ? '' : ` ${command.input}`} — ${command.description}`);
  }
  lines.push('', 'Telegram 群可用 /new@BotName 指定机器人。/compact、/goal、/plan 和 /permission 由当前 Harness 预设提供。');
  return lines.join('\n');
}

/**
 * @param {string | undefined} value
 * @param {number} fallback
 * @param {number} max
 * @returns {number}
 */
function clampCount(value, fallback, max) {
  const parsed = Number.parseInt(String(value ?? '').trim(), 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1) return fallback;
  return Math.min(parsed, max);
}

/**
 * @param {number} milliseconds
 * @returns {string}
 */
function ageText(milliseconds) {
  const seconds = Math.max(0, Math.round(milliseconds / 1000));
  if (seconds < 60) return `${seconds} 秒前`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  return `${Math.round(hours / 24)} 天前`;
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function format(value) {
  if (value === undefined || value === null) return '—';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

/** @param {unknown} error @returns {string} */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * @param {any} agent
 */
function nativeUsage(agent) {
  try {
    const values = agent.ctx?.get?.('sessionProjections')?.getProjections(agent.session,['tokenUsage','sessionStats'])?.values;
    const usage = values?.tokenUsage;
    if (!usage) return undefined;
    return { input:usage.uncachedInputTokens, output:usage.outputTokens, cacheRead:usage.cacheReadTokens,
      cacheWrite:usage.cacheWriteTokens, reasoning:0, calls:undefined,
      turns:values.sessionStats?.turns, steps:values.sessionStats?.steps };
  } catch { return undefined; } // Older profiles may not provide this projection.
}

/** Fallback for a single bounded turn and legacy profiles.
 * @param {readonly any[]} events @param {number} [turn] */
export function sessionUsage(events, turn) {
  const turns = new Set();
  let steps = 0;
  let calls = 0;
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let reasoning = 0;
  const samples = new Map();
  let attempt = 0;
  for (const event of events) {
    if (turn !== undefined && event.data?.turn !== turn) continue;
    if (event?.type === 'turn/start') {
      turns.add(event.data?.turn);
      continue;
    }
    if (event?.type === 'step/start') {
      steps += 1;
      continue;
    }
    if (event.type === 'llm/retry-started') { attempt++; continue; }
    if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') continue;
    const usage = event.data?.usage ?? event.data?.stream?.findLast?.((/** @type {any} */ r) =>
      r.type === 'chunk' && r.chunk?.type === 'usage')?.chunk?.usage;
    if (usage && Number.isFinite(usage.inputTokens) && Number.isFinite(usage.outputTokens))
      samples.set(JSON.stringify([event.data.turn,event.data.step,attempt]),usage);
  }
  for (const usage of samples.values()) {
    calls += 1;
    input += countOf(usage.inputTokens);
    output += countOf(usage.outputTokens);
    cacheRead += countOf(usage.cacheReadTokens);
    cacheWrite += countOf(usage.cacheWriteTokens);
    reasoning += countOf(usage.reasoningTokens);
  }
  return { turns: turns.size, steps, calls, input, output, cacheRead, cacheWrite, reasoning };
}

/**
 * 最后一条人类消息的内容块。
 * @param {{ session?: any }} agent
 * @returns {any[] | undefined}
 */
export function lastUserMessage(agent) {
  return lastUserEntry(agent)?.content;
}

/** @param {{ session?: any }} agent */
function lastUserEntry(agent) {
  const session = agent?.session;
  const events = typeof session?.snapshotEvents === 'function' ? session.snapshotEvents() : [];
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.type !== 'user/message') continue;
    if (event.data?.source?.kind !== 'user') continue;
    const content = event.data?.content;
    if (!Array.isArray(content) || content.length === 0) continue;
    return event.data;
  }
  return undefined;
}

/** @param {unknown} value @returns {number} */
function countOf(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/** @param {number} value @returns {string} */
function formatCount(value) {
  return value.toLocaleString('en-US');
}

/** @param {{ channel: string, account: string, chatId: string, threadId?: string } | undefined} route @returns {string} */
function describeRoute(route) {
  if (route === undefined) return '未设置';
  return route.channel + '/' + route.account + '/' + route.chatId + (route.threadId === undefined ? '' : '/' + route.threadId);
}
