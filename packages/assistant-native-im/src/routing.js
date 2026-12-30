import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { imDeliveryScope as scopeKey, legacyDeliveryScope } from '@junjiangao/assistant-runtime/im-origin';
import { describeRole } from '@junjiangao/assistant-runtime/role-types';
import { readSessionMetadata } from '@junjiangao/assistant-runtime/session-metadata';
import { createSessionModel } from '@junjiangao/assistant-runtime/session-model';
import { canonicalWorkspacePath } from '@junjiangao/assistant-runtime/workspace';
import { ImError } from '@deepseek-ai/dsh-im';
import { installPickers } from './pickers.js';
import { registryCommandName } from './command-names.js';
import { presetAvailableForNew } from './preset-options.js';
import { migratedPresetPair, migratedStandardToPtc } from './preset-migration.js';

export const OWNER = 'assistant-native-im';
// RC1 tools.ts:112–209,344–363: an omitted binding.thread means *any*
// thread. An unthreaded Telegram or Lark message is not proof of General.
const readTools = new Set(['im_read','im_history','im_read_image','im_read_file']);

/** @param {string} bot */
const threadedPlatform = bot => bot.startsWith('telegram:') || bot.startsWith('lark:');

/** Preserve the connector's entire mask and remove only the four inherited readers.
 * @param {any} message @param {any} restriction */
function restrictReaders(message,restriction) {
  if (message.chat.ref.type === 'thread' || !threadedPlatform(message.chat.bot)) return restriction;
  return {...restriction,deny:[...new Set([...(restriction?.deny ?? []),...readTools])]};
}

const aliases = new Map([['new','assistant-new'], ['clear','assistant-new'], ['stop','assistant-stop'],
  ['model',registryCommandName('model')]]);
/** @param {string} text */
const success = text => ({kind:'success', text});
/** @param {string} text */
const error = text => ({kind:'error', text});
/** @param {any} data */
const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');

/** The connector remains the admission authority, including after queued work or a configuration change.
 * @param {any} ctx @param {any} message */
export function admitted(ctx, message) {
  const {source, bot, ref} = message.chat;
  const current = ctx.im.sources.get(source);
  if (!current?.dispatch || current.bot !== bot || !message.sender.id ||
      (current.users?.length && !current.users.includes(message.sender.id)) ||
      (current.chats?.length && !current.chats.includes(ref.id) &&
        !(ref.type === 'thread' && ref.parent?.id && current.chats.includes(ref.parent.id)))) return;
  if (ctx.imConnector.list().some((/** @type {any} */ entry) =>
    entry.enabled && entry.satoriId === bot && source === 'im-connector:' + entry.id)) return current;
}

/** @param {any} record @param {any} message */
function sameChat(record, message) {
  const meta = record?.meta;
  return record?.owner === OWNER && !record.parent && meta?.source === message.chat.source &&
    meta.bot === message.chat.bot && meta.senderId === message.sender.id && meta.chatId === message.chat.ref.id &&
    (!message.chat.ref.type || meta.chatType === message.chat.ref.type) &&
    meta.parentChatId === message.chat.ref.parent?.id && meta.rootMessageId === message.chat.ref.rootMessageId &&
    record.chat === message.chat.key;
}

/** Also accepts a saved task destination (no text or chat type).
 * @param {any} record @param {any} message */
export function matches(record, message) {
  return sameChat(record,message);
}

/**
 * 只用于定时任务的旧来源转换。用候选会话的角色和目录重算旧作用域，
 * 同时核对宿主聊天表及当前作用域。调用者还须核对写权限和候选唯一性。
 * @param {any} ctx @param {any} home
 * @returns {Array<{sessionId:string,message:any}>}
 */
export function scheduleOriginCandidates(ctx,home) {
  const {trigger,scope}=home;
  const {chat:old,sender,thread}=trigger;
  if (!scope || !old?.ref?.id || !sender?.id || (thread!==undefined && !thread?.id)) return [];
  const rows=thread ? ctx.im.sessions.list({owner:OWNER}) : ctx.im.sessions.forChat(old.key);
  const candidates=[];
  for (const row of rows) {
    if (!row.chat || row.meta?.preparing || row.owner!==OWNER || row.parent) continue;
    const chat=ctx.im.chat(row.chat);
    if (!chat || chat.source!==old.source || chat.bot!==old.bot) continue;
    if (thread) {
      if (chat.ref.type!=='thread' || chat.parent!==old.key ||
          chat.ref.parent?.id!==old.ref.id || chat.ref.rootMessageId!==thread.id) continue;
    } else if (chat.key!==old.key || chat.ref.id!==old.ref.id ||
        (old.ref.type && old.ref.type!==chat.ref.type) ||
        (old.parent && old.parent!==chat.parent) || (old.rootMessage && old.rootMessage!==chat.rootMessage) ||
        (old.ref.parent && old.ref.parent.id!==chat.ref.parent?.id) ||
        (old.ref.rootMessageId && old.ref.rootMessageId!==chat.ref.rootMessageId)) continue;
    const message={key:trigger.key,sender,chat};
    const role=row.meta?.roleId,cwd=row.composition?.cwd;
    if (!role || !cwd || !matches(row,message)) continue;
    const current=scopeKey(message,role,cwd);
    const prior=legacyDeliveryScope(trigger,role,cwd);
    if (row.meta.scopeKey!==current || (scope!==prior && (thread || scope!==current))) continue;
    candidates.push({sessionId:row.sessionId,message});
  }
  return candidates;
}

/** @param {string} text */
const escape = text => text.replaceAll('&','&amp;').replaceAll('"','&quot;').replaceAll('<','&lt;').replaceAll('>','&gt;');
/** @param {any} chat */
function header(chat) {
  return '<im-chat key="' + escape(chat.key) + '" source="' + escape(chat.source) + '" type="' + escape(chat.ref.type) + '" />';
}

/** rc.1 sessions.ts checks the entire serialized delivery before recording
 * the intent. An admitted audio message can still exceed that limit with
 * the transcript and a second copy of the trigger. Decide before dispatch:
 * never attempt a second delivery after an error.
 * @param {any} ctx @param {any} trigger @param {any} original @param {any} annotated @param {string} mode */
function voiceDelivery(ctx,trigger,original,annotated,mode) {
  const base={id:trigger.key,mode,media:true,header:header(trigger.chat)};
  const delivery={...base,trigger,content:[annotated]};
  const limit=ctx.im.config?.maxInputBytes;
  const fits=(/** @type {any} */ value)=>Buffer.byteLength(JSON.stringify(value))<=limit;
  if (!Number.isSafeInteger(limit) || fits(delivery)) return {delivery};
  // The native formatter reads the element tree. Do not repeat a long
  // transcript verbatim in the convenience text field at the budget edge.
  const lean={...delivery,content:[{...annotated,text:original.text}]};
  if (fits(lean)) return {delivery:lean};
  // A fresh input (including a command-free copy) retains the same native
  // key, sender and topic. DSH can derive its trigger from that single row.
  const raw={...base,content:[original]};
  const command={...raw,trigger};
  return {delivery:original!==trigger && fits(command) ? command : raw,
    notice:'语音转写超出 DSH 输入大小限制，已提交原消息和附件引用，未附加转写。'};
}

/** DSH serializes im/message within each chat. Only routing preferences and role snapshots
 * live in the hosted record's meta; all IDs, inbox deliveries, retries and agents belong to DSH.
 * @param {any} ctx @param {{sessionIdleTimeoutMs?:number,inputMode?:(ctx:any,message:any)=>string|undefined,groupDecision?:(event:any)=>boolean|undefined|Promise<boolean|undefined>,hasPending?:(id:string)=>boolean,hasUnsettled?:(id:string)=>boolean}} [options] */
export function installRouting(ctx, {sessionIdleTimeoutMs = 0, inputMode, hasPending,hasUnsettled, groupDecision} = {}) {
  if (!Number.isSafeInteger(sessionIdleTimeoutMs) || sessionIdleTimeoutMs < 0) throw new TypeError('sessionIdleTimeoutMs 必须是非负整数');
  const sessions = ctx.im.sessions;
  // 首次 ensure 仅建立准备中的记录。正式绑定后再唤醒延迟通知。
  async function bindChat(/** @type {any} */ spec) {
    const row=await sessions.ensure(spec);
    if (row.chat && !row.meta?.preparing) {
      const command=commands.getStore();
      if (command?.open) command.bound=row.sessionId;
      else ctx.emit?.('assistant-native-im/bound',row.sessionId);
    }
    return row;
  }
  const roles = () => ctx.get('assistantRoles');
  /** @typedef {{id:string,message:any,open:boolean,bound?:string,valid?:()=>boolean,
   * after?:(status?:string)=>Promise<void>,replyStatus?:string}} CommandFrame */
  /** @type {AsyncLocalStorage<CommandFrame>} */
  const commands = new AsyncLocalStorage();

  // 命令处理结束后宿主才发送回复。只记录本次发布的结果，退出发送链后再执行后续操作。
  ctx.on('im/publish',async (/** @type {any} */ outgoing,/** @type {()=>Promise<any>} */ next)=>{
    const frame=commands.getStore();
    if (!frame?.open || !frame.after || outgoing.chat!==frame.message.chat.key ||
        outgoing.options?.operationId!=='session-commands:reply:'+frame.message.key) return next();
    const result=await next();
    frame.replyStatus=result?.status;
    return result;
  },{global:true});

  /** @param {string} id @param {NonNullable<CommandFrame['after']>} callback */
  function afterCommandReply(id,callback) {
    const frame=commands.getStore();
    if (!frame || frame.after || !commandTrigger(id) || frame.message.command?.picker) return false;
    frame.after=callback;
    return true;
  }
  /** @type {Map<string,{until:number,ids:string[]}>} */
  const recent = new Map();

  /** @param {string} id */
  function commandTrigger(id) {
    const active = commands.getStore();
    if (!active?.open || active.id !== id || (active.valid && !active.valid()) || !admitted(ctx,active.message) || !matches(sessions.get(id),active.message)) return;
    return active.message;
  }

  /** @param {string} id */
  function busy(id) {
    const agent = ctx.get('agents')?.get(id);
    return agent?.status === 'running' || agent?.inbox?.nextTurn?.length > 0 ||
      agent?.inbox?.nextStep?.length > 0 || hasPending?.(id);
  }

  /** @param {any} message @returns {any[]} */
  function lane(message) {
    const all = sessions.list?.({owner:OWNER}) ?? sessions.forChat(message.chat.key);
    return all.filter((/** @type {any} */ row) => {
      if (row.owner !== OWNER || row.parent || row.meta?.preparing) return false;
      if (row.chat !== undefined && row.chat !== message.chat.key) return false;
      const meta = row.meta;
      return meta.source === message.chat.source && meta.bot === message.chat.bot &&
        meta.senderId === message.sender.id && meta.chatId === message.chat.ref.id &&
        (!message.chat.ref.type || meta.chatType === message.chat.ref.type) &&
        meta.parentChatId === message.chat.ref.parent?.id && meta.rootMessageId === message.chat.ref.rootMessageId;
    }).sort((/** @type {any} */ a, /** @type {any} */ b) => b.meta.focus - a.meta.focus);
  }

  // The action contains an opaque nonce, never a command. Execute only the
  // originally offered value through the DSH registry (including its lifecycle
  // events), scoped to this invocation. Do not forge an inbound IM message.
  const offer = installPickers(ctx,commandTrigger,message=>lane(message)[0],async (choice,agent,value,signal)=>{
    const {name,id,valid,message} = choice;
    const registry = ctx.get('commands');
    const registered = registryCommandName(name);
    if (!registry.list(agent).some((/** @type {any} */ item)=>item.name === registered))
      return '命令当前不可用，请重新查询。';
    const rawInput = ' '+value;
    const frame = {id,open:true,valid,message:{...message,command:{name,rawInput,picker:true}}};
    try {
      const result = await commands.run(frame,()=>registry.execute(agent,'/'+registered+rawInput,[],signal));
      return result?.result.text ?? '命令未获确认，请核对原会话。';
    } finally { frame.open = false; }
  });

  /** @param {any} message */
  function bindingFor(message) {
    const {bot,ref} = message.chat;
    const at = bot.indexOf(':');
    const thread = ref.type === 'thread';
    return roles().routing.match({channel:bot.slice(0,at), account:bot.slice(at+1),
      chatId:thread ? ref.parent?.id : ref.id, threadId:thread ? ref.rootMessageId : undefined});
  }

  // The hosted composition is the cold-start plan. For a live session the
  // mounted preset wins, then DSH's committed projection, then the plan.
  /** @param {any} row */
  async function selectedPreset(row) {
    const live = ctx.get('agents')?.get(row.sessionId);
    const mounted = live?.ctx && ctx.get('agentPresets')?.composedPreset?.(live.ctx);
    return mounted ?? (await readSessionMetadata(ctx,row.sessionId)).agentPreset ?? row.composition.agentPreset;
  }

  /** Resolve a new session's declared preset through the host's default and alias rules.
   * @param {string|undefined} declared */
  async function expectedNewPreset(declared) {
    const presets = ctx.get('agentPresets');
    if (typeof presets?.resolve !== 'function') return declared;
    let resolved;
    try { resolved = await presets.resolve(declared); }
    catch { throw Object.assign(new Error('宿主无法解析要新建的预设。'),{code:'preset/unavailable'}); }
    if (!resolved || typeof resolved.id !== 'string' || resolved.broken !== undefined)
      throw Object.assign(new Error('宿主无法解析要新建的预设。'),{code:'preset/unavailable'});
    return resolved.id;
  }

  /** A key denotes an individual resumable session. Do not reset away the previous
   * generation: /resume and outstanding task notifications must still address it.
   * @param {any} message @param {{selection?:string|null,fresh?:boolean,preset?:string}} [request] */
  async function select(message, request = {}) {
    const source = admitted(ctx,message);
    if (!source) return;
    const {dispatch} = source;
    const records = lane(message);
    const previous = records[0];
    const rule = bindingFor(message);
    const selected = request.selection === undefined ? previous?.meta.selection : request.selection;
    const manual = selected && roles().routing.roles.has(selected) ? selected : undefined;
    const roleId = rule?.mode === 'fixed' ? rule.roleId : manual ?? rule?.roleId ?? 'default';
    const role = roles().routing.roles.get(roleId);
    if (!role) throw Object.assign(new Error('入口绑定的角色不存在。'),{code:'role/missing'});
    const cwd = roles().workspaces.prepare(role,dispatch.cwd);
    const sourcePolicy = digest([dispatch.cwd,dispatch.agentPreset,dispatch.provider,dispatch.model,dispatch.restrict]);
    const restrict = restrictReaders(message,dispatch.restrict);
    const current = records.find(row => row.meta.roleId === roleId);
    const changing = request.selection !== undefined || previous?.sessionId !== current?.sessionId;
    const commandNew = !request.fresh && request.selection === undefined && !!message.command &&
      (message.command.name === 'new' || message.command.name === 'clear');
    const commandArgs = commandNew ? (message.command.rawInput ?? '').trim() : '';
    const commandPreset = commandArgs && !/\s/u.test(commandArgs) ? commandArgs : undefined;
    const requestedPreset = request.preset ?? commandPreset;
    const expire = current && !changing && !message.command && sessionIdleTimeoutMs > 0 &&
      Date.now() - Math.max(current.lastActiveAt,current.meta.selectedAt) >= sessionIdleTimeoutMs &&
      !busy(current.sessionId) && !hasUnsettled?.(current.sessionId);
    const migrationCompatible = !!current && current.meta.sourcePolicy !== sourcePolicy &&
      migratedStandardToPtc(ctx, message, current, dispatch, digest);
    const compatible = current && (current.meta.sourcePolicy === sourcePolicy || migrationCompatible) &&
      current.composition.cwd === cwd && isDeepStrictEqual(current.composition.restrict,restrict);
    // /new 与 /clear 先沿用现有记录把命令交给宿主；真正的新建由 assistant-new
    // 在核对旧会话忙碌状态后只执行一次，避免首次选择先换新再新建两个会话。
    const reuse = (compatible && !request.fresh && !expire) || (commandNew && !!current);
    const focus = (previous?.meta.focus ?? 0) + 1;
    const preferences = {focus,selectedAt:Date.now(),selection:manual ?? null};
    if (reuse) {
      if (commandNew && !!current) return current;
      if (!changing && current.chat === message.chat.key && current.output === dispatch.output) return current;
      if (changing) {
        await sessions.agent(current.sessionId);
        if (!isDeepStrictEqual(admitted(ctx,message),source)) return;
      }
      return await bindChat({...current, chat:message.chat.key, output:dispatch.output,
        meta:changing ? {...current.meta,...preferences} : current.meta});
    }
    // 角色不再提供预设；无参数新建始终使用入口当前配置，不继承旧会话模式。
    if (requestedPreset !== undefined) {
      if (!await presetAvailableForNew(ctx, requestedPreset))
        throw Object.assign(new Error('请求的预设当前不可选择。'), { code: 'preset/unavailable' });
    }
    const composition = {
      cwd, agentPreset:requestedPreset ?? dispatch.agentPreset,
      provider:role.model?.provider ?? dispatch.provider, model:role.model?.model ?? dispatch.model,
      ...(restrict ? {restrict} : {})
    };
    const {source:sourceId,bot,ref} = message.chat;
    const key = OWNER + ':' + digest([sourceId,bot,message.chat.key,message.chat.ref.type === 'thread' ? message.chat.ref.id : undefined,message.sender.id,roleId,composition,
      message.key,request.fresh === true ? 'new' : 'input']);
    const meta = {source:sourceId,bot,chatId:ref.id,chatType:ref.type,parentChatId:ref.parent?.id,
      rootMessageId:ref.rootMessageId,senderId:message.sender.id,roleId,
      sourcePolicy,scopeKey:scopeKey(message,roleId,cwd),scopeVersion:2,
      ...(commandNew ? {createdByCommand:message.key} : {}),
      ...(role.persona ? {persona:role.persona} : {}), ...(role.name ? {name:role.name} : {}), ...preferences};
    const spec = {key,owner:OWNER,composition,output:dispatch.output,chat:message.chat.key,meta};
    // A failed model/preset/workspace must not become the selected session, and
    // a failed automatic rollover must not block an otherwise usable route.
    try {
      if (role.model) await createSessionModel(ctx).validate(role.model);
      const expected = requestedPreset === undefined
        ? await expectedNewPreset(dispatch.agentPreset) : requestedPreset;
      const trial = await sessions.ensure({...spec,chat:undefined,meta:{...meta,preparing:true}});
      const agent = await sessions.agent(trial.sessionId);
      const actual = await selectedPreset(trial);
      if (actual !== expected)
        throw Object.assign(new Error(requestedPreset === undefined
          ? '入口配置的预设与宿主实际挂载不符。' : '显式请求的预设与宿主实际挂载不符。'),{code:'preset/mismatch'});
      if (role.model?.reasoningEffort) await createSessionModel(ctx).select(agent,role.model);
      if (!isDeepStrictEqual(admitted(ctx,message),source)) return;
      if (expire && (busy(current.sessionId) || hasUnsettled?.(current.sessionId))) return current;
      return await bindChat({...spec,composition:{...composition,agentPreset:actual}});
    } catch (failure) {
      if (!expire || !compatible) throw failure;
      ctx.logger.warn('原生 IM 闲置换新失败，保留原会话 %s。',current.sessionId);
      return current;
    }
  }

  /** @param {string} id @param {string} args */
  async function switchRole(id,args) {
    const message = commandTrigger(id);
    if (!message) return error('角色切换需要当前 IM 入口。');
    const rule = bindingFor(message);
    const roleId = sessions.get(id).meta.roleId;
    const configured = roles().routing.roles;
    if (!args || args === 'list') return success([
      ...(rule ? ['入口' + (rule.mode === 'fixed' ? '固定' : '默认') + '角色：' + rule.roleId] : []),
      ...[...configured.values()].map(role => (role.id === roleId ? '当前 · ' : '') + describeRole(role))
    ].join('\n'));
    if (rule?.mode === 'fixed') return error('此入口固定为 ' + rule.roleId + '，不能切换角色。');
    const selection = args === 'reset' ? null : /^use\s+(\S+)$/u.exec(args)?.[1];
    if (selection !== null && !configured.has(selection)) return error('用法：/agent list、/agent use <角色> 或 /agent reset。');
    if (busy(id)) return error('当前会话尚未空闲，请先 /stop 或等待本轮结束。');
    try {
      const record = await select(message,{selection});
      return record ? success('当前角色：' + describeRole(configured.get(record.meta.roleId)) + ' · ' + record.sessionId)
        : error('当前入口已变化，未切换角色。');
    } catch {
      return error('角色切换未获确认，请核对角色工作区、预设和模型后再试。');
    }
  }

  /** @param {any} row */
  const listKey = row => row.meta.scopeKey;

  /** 命令执行期间其他会话可能临时解除聊天关联，仍须逐项核对入口和角色。
   * @param {any} message @param {any} current @returns {any[]} */
  function visible(message,current) {
    /** @type {any[]} */
    const records = sessions.list({owner:OWNER});
    return records.filter(row => !row.meta?.preparing && !row.parent && row.owner===OWNER &&
      (row.chat===undefined || row.chat===message.chat.key) &&
      row.meta?.source===message.chat.source && row.meta.bot===message.chat.bot &&
      row.meta.senderId===message.sender.id && row.meta.chatId===message.chat.ref.id &&
      row.meta.chatType===message.chat.ref.type && row.meta.scopeKey===current.meta.scopeKey &&
      row.meta.roleId===current.meta.roleId && row.composition.cwd===current.composition.cwd &&
      isDeepStrictEqual(row.composition.restrict,current.composition.restrict))
      .sort((a,b)=>b.meta.focus-a.meta.focus);
  }

  /** @param {string} id @param {string} reference @param {{fromTopic?:boolean}} [options] */
  async function resume(id,reference,{fromTopic = false} = {}) {
    const message = commandTrigger(id);
    const current = sessions.get(id);
    if (!message || !reference) return error('用法：/resume <序号|会话 ID>。');
    const exact = message.command?.picker === true;
    const indexed = !exact && /^\d+$/u.test(reference);
    const list = recent.get(listKey(current));
    if (indexed && (!list || list.until <= Date.now())) return error('列表未读取或已过期，请先发 /sessions。');
    const ref = indexed ? list?.ids[Number(reference)-1] : reference;
    let target;
    if (fromTopic) {
      if (!message.chat.bot.startsWith('telegram:') || message.chat.ref.type !== 'thread' || message.chat.ref.parent?.type !== 'direct' || indexed)
        return error('仅支持从 Telegram 私聊话题使用完整会话 ID 接回。');
      target = sessions.get(reference);
      if (!target) return error('只可接回同一私聊本人且角色、工作区一致的会话。');
      const sameDirect = target.owner === OWNER && !target.parent && target.meta?.source === message.chat.source &&
        target.meta.bot === message.chat.bot && target.meta.senderId === message.sender.id &&
        (target.meta.chatType === 'direct' ? target.meta.chatId === message.chat.ref.parent.id
          : target.meta.chatType === 'thread' && target.meta.parentChatId === message.chat.ref.parent.id);
      const dispatch = ctx.im.sources.get(message.chat.source)?.dispatch;
      const policyMatch = target.meta.sourcePolicy === current.meta.sourcePolicy ||
        migratedPresetPair(ctx,message,target,current,dispatch,digest);
      if (!sameDirect || target.sessionId !== reference || target.meta.roleId !== current.meta.roleId ||
          target.composition.cwd !== current.composition.cwd || !policyMatch)
        return error('只可接回同一私聊本人且角色、工作区一致的会话。');
    } else {
      const items = visible(message,current);
      const possible = ref ? items.filter(row => row.sessionId.startsWith(ref)) : [];
      target = possible.find(row => row.sessionId === ref) ?? (!exact && possible.length === 1 ? possible[0] : undefined);
      if (!target) return error('未找到唯一匹配的会话，请先发 /sessions。');
    }
    if (busy(id) || busy(target.sessionId)) return error('请等待相关会话空闲后再接回。');
    try { await sessions.agent(target.sessionId); }
    catch { return error('无法打开目标会话，请核对当前工作区与预设。'); }
    const live = sessions.get(target.sessionId);
    const role = roles().routing.roles.get(current.meta.roleId);
    if (!role || !commandTrigger(id) || !isDeepStrictEqual(live,target) || busy(id) || busy(target.sessionId))
      return error('会话或入口状态已变化，请重新查询。');
    const {restrict:_oldMask,...base} = live.composition;
    const composition = {...base,...(current.composition.restrict ? {restrict:current.composition.restrict} : {})};
    await bindChat({...live,chat:current.chat,output:current.output,composition,
      meta:{...live.meta,
        ...(fromTopic ? {chatId:current.meta.chatId,chatType:current.meta.chatType,
          parentChatId:current.meta.parentChatId,rootMessageId:current.meta.rootMessageId} : {}),
        scopeKey:current.meta.scopeKey,
        sourcePolicy:fromTopic ? live.meta.sourcePolicy : current.meta.sourcePolicy,
        focus:current.meta.focus+1,selectedAt:Date.now(),selection:current.meta.selection}});
    return success('已接回会话 ' + target.sessionId + '，下一条消息会进入该会话。');
  }

  /** Use the current command as delivery ID/trigger; a retry may carry original media but never its old destination.
   * @param {string} id @param {any} message @param {string} text @param {string} mode @param {any} [previous] */
  async function submit(id,message,text,mode,previous) {
    const trigger = commandTrigger(id);
    const record = sessions.get(id);
    if (!trigger || message.key !== trigger.key || !matches(record,message) ||
        (previous && (!matches(record,previous) || (previous.key !== message.key && sessions.deliveredTo(record.key,previous.key) !== id))) ||
        !['queue','steer'].includes(mode)) throw new Error('原生 IM 输入与当前会话不符。');
    const valid=()=>commandTrigger(id)?.key===trigger.key && matches(sessions.get(id),trigger) && !!admitted(ctx,trigger);
    // A new /queue, /steer or /plan has the original voice media on its
    // command-free IM copy. A replay must not re-run a transcription provider.
    const annotated=previous?.key===trigger.key
      ? await ctx.get('assistantStt')?.annotate(previous,valid,true) : undefined;
    if (!valid()) throw new Error('原生 IM 输入归属已变化。');
    const method=mode === 'queue' ? 'followup' : 'steer';
    if (annotated) {
      const {delivery,notice}=voiceDelivery(ctx,trigger,previous,annotated,method);
      await sessions.deliver(id,delivery);
      return notice;
    }
    await sessions.deliver(id,{id:trigger.key,trigger,mode:method,
      ...(previous ? {content:[previous],media:true,header:header(trigger.chat)} : {content:[{type:'text',text}]})});
  }

  /** @param {string} name @param {string} id @param {string} args */
  async function execute(name,id,args) {
    const message = commandTrigger(id);
    if (!message) return error('此命令仅适用于当前 IM 入口。');
    if (name === 'assistant-stop') return success(await sessions.stop(id) ? '已请求停止当前会话。' : '当前会话没有正在运行的回合。');
    if (name === 'assistant-new') {
      if (busy(id)) return error('请先 /stop 或等本轮结束再新建会话。');
      const preset = args.split(/\s+/u)[0] || undefined;
      if (/\s/u.test(args.trim())) return error('用法：/new [预设]。');
      const existing = sessions.get(id);
      if (existing?.meta?.createdByCommand === message.key) {
        // 新入口的 /new 在首次选择时已按当前配置和显式预设建立唯一会话。
        return success('已新建会话 ' + existing.sessionId + '（预设 ' + existing.composition.agentPreset + '）');
      }
      try {
        const fresh = await select(message,{fresh:true,...(preset === undefined ? {} : {preset})});
        return fresh ? success('已新建会话 ' + fresh.sessionId + '（预设 ' + fresh.composition.agentPreset + '）')
          : error('入口已变化，未新建会话。');
      } catch (failure) {
        const code = /** @type {any} */ (failure)?.code;
        const subject = preset ? '请求的预设' : '入口配置的预设';
        if (code === 'preset/unavailable') return error(subject + '当前不可选择，未新建会话；原绑定保留。');
        if (code === 'preset/mismatch') return error(subject + '与宿主实际挂载不符，未新建会话；原绑定保留。');
        return error('新建会话未获确认，请检查 /preset 和工作区，使用 /sessions 核对。');
      }
    }
    if (name === 'resume') return await resume(id,args);
    const current = sessions.get(id);
    const items = visible(message,current);
    const shown = items.slice(0,Math.min(50,Math.max(1,Number.parseInt(args,10) || 10)));
    if (recent.size >= 256) recent.delete(/** @type {string} */ (recent.keys().next().value));
    const ids = shown.map(row => row.sessionId);
    recent.set(listKey(current),{until:Date.now()+600000,ids});
    await offer(id,'resume',ids);
    return success(['当前入口 · ' + current.meta.roleId + '（共 ' + items.length + ' 个）',
      ...shown.map((row,i) => (i+1) + '. ' + row.sessionId + (row.sessionId === id ? '（当前）' : '') + (busy(row.sessionId) ? '（运行中）' : '')),
      '/resume <序号|会话 ID> 接回，/new 新建。'].join('\n'));
  }

  // hosting.ts:84–110 reuses agents already opened by Web without running IM
  // setup. Agent-local definitions are also exempt from inherited masks. Use
  // DSH's own execution guard for these two cases, scoped by the hosted record.
  let guarded = false;
  ctx.inject?.(['tools'], (/** @type {any} */ child) => child.effect(() => {
    const remove = child.get('tools').guard((/** @type {any} */ call) => {
      if (!call.agent) return;
      let row = sessions.of(call.agent.session.id);
      const seen = new Set();
      while (row && !seen.has(row.sessionId)) {
        if (readTools.has(call.name) && row.owner === OWNER && threadedPlatform(row.meta.bot) &&
            row.chat && ctx.im.chat(row.chat)?.ref?.type !== 'thread')
          return '未确认当前话题，不能读取其他消息或附件。请使用本次输入中的内容。';
        seen.add(row.sessionId);
        row = row.parent && sessions.get(row.parent);
      }
    });
    guarded = true;
    return () => { guarded=false; remove?.(); };
  },'assistant-native-im: scoped history and adopted roots'));

  ctx.inject?.(['commands'], (/** @type {any} */ child) => {
    for (const [name,description] of [['sessions','列出当前入口和角色的会话'],['resume','接回当前入口的会话'],
      ['assistant-new','在当前入口使用 /new 新建会话'],['assistant-stop','在当前入口使用 /stop 停止当前会话']]) {
      child.effect(() => child.get('commands').register({name,description,
        handler:(/** @type {any} */ {agent,rawInput}) => execute(name,agent.id,rawInput.trim())
      }),'assistant-native-im: ' + name);
    }
  });
  ctx.inject?.(['systemPrompt'], (/** @type {any} */ child) =>
    child.effect(() => child.get('systemPrompt').section({name:'assistant:im-guidance',order:81,interpolate:false,
      text:(/** @type {any} */ {session}) => {
        const row = session && sessions.of(session.id);
        return row?.owner === OWNER ? ctx.im.sources.get(row.meta.source)?.dispatch?.prompt ?? '' : '';
      }
    }),'assistant-native-im: prompt'));

  /** @param {any} record @param {any} message */
  function commandAllowed(record,message) {
    const live = sessions.get(record.sessionId);
    return matches(live,message) && admitted(ctx,message) && live.chat === message.chat.key;
  }

  /** @param {any} record @param {any} message @param {() => Promise<any>} next */
  async function forward(record,message,next) {
    const others = sessions.forChat(message.chat.key).filter((/** @type {any} */ row) => row.sessionId !== record.sessionId);
    if (others.some((/** @type {any} */ row) => row.owner !== OWNER)) return {kind:'ignored',reason:'ambiguous IM home'};
    const command = message.command;
    const withPlanContent=command.name==='plan' && (command.rawInput.trim() || message.content?.children?.some(
      (/** @type {any} */ item)=>['image','img','audio','video','file'].includes(item.type)));
    const alias = withPlanContent ? 'assistant-plan-input' :
      command.name==='start' && message.chat.bot.startsWith('telegram:') ? 'help' : aliases.get(command.name);
    /** @type {CommandFrame} */
    const frame = {id:record.sessionId,message:{...message},open:true,bound:undefined};
    const changed = [];
    try {
      for (const row of others) {
        const chat = row.chat;
        await sessions.setChat(row.sessionId,undefined);
        changed.push({row,chat});
      }
      if (!commandAllowed(record,message)) return {kind:'ignored',reason:'changed IM home'};
      if (alias) message.command = {...command,name:alias};
      return await commands.run(frame,async ()=>{
        let completed=false;
        try {
          const outcome=await next();
          completed=true;
          return outcome;
        } finally {
          if (frame.after) {
            try { await frame.after(completed ? frame.replyStatus : undefined); }
            catch { ctx.logger.warn('命令回复后的操作未完成。'); }
          }
        }
      });
    } finally {
      frame.open = false;
      if (alias) message.command = command;
      // A trigger is not restored across process restarts. In that case
      // outputs.ts:410 needs the original home to open the queued renderer;
      // the Web entry selector also reads it. Do not undo a real rebind.
      for (const {row,chat} of changed) {
        const current = sessions.get(row.sessionId);
        if (current?.sessionId !== row.sessionId || current.key !== row.key ||
            current.chat !== undefined) continue;
        try { await sessions.setChat(row.sessionId,chat); }
        catch { ctx.logger.warn('原生 IM 会话 %s 主绑定未能恢复，请在原入口核对。',row.sessionId); }
      }
      // 临时解绑期间不能把仅剩的一个候选误判为唯一入口。
      if (frame.bound || changed.length) ctx.emit?.('assistant-native-im/bound',frame.bound ?? record.sessionId);
    }
  }

  // A declined passthrough must not reach the source-wide dispatcher.
  ctx.on('im/resolve-chat', async (/** @type {any} */ request, /** @type {()=>Promise<any>} */ next) => {
    if (request.session?.owner !== OWNER) return next();
    const deny = () => { throw new ImError('access','此原生 IM 会话不能访问该聊天。'); };
    const row = sessions.get(request.session.sessionId);
    if (!row || row.sessionId !== request.session.sessionId || row.key !== request.session.key || !row.chat ||
        (request.trigger && (!matches(row,request.trigger) || !admitted(ctx,request.trigger))))
      return deny();
    const chat = await next();
    const current = sessions.get(request.session.sessionId);
    const source = ctx.im.sources.get(row.meta.source);
    const ref = chat.ref;
    const allowedChat = source?.chats?.length === 0 || !source?.chats?.length || source.chats.includes(ref.id) ||
      ref.type === 'thread' && !!ref.parent?.id && source?.chats?.includes(ref.parent.id);
    const allowedSender = !source?.users?.length || source.users.includes(row.meta.senderId);
    if (current?.sessionId !== row.sessionId || current.key !== row.key || current.chat !== row.chat ||
        chat.key !== row.chat || chat.source !== row.meta.source || chat.bot !== row.meta.bot ||
        source?.bot !== chat.bot || !source.dispatch || !allowedChat || !allowedSender ||
        (request.kind !== 'read' && !source.writable))
      return deny();
    if (request.trigger && (!matches(current,request.trigger) || !admitted(ctx,request.trigger)))
      throw new ImError('access','此原生 IM 会话不能访问该聊天。');
    return chat;
  }, {global:true, prepend:true});
  ctx.on('im/message', (/** @type {any} */ event, /** @type {()=>any} */ next) =>
    commands.getStore()?.open ? {kind:'ignored',reason:'unhandled IM command'} : next(), {global:true});
  ctx.on('im/message', async (/** @type {any} */ event, /** @type {()=>any} */ next) => {
    const {message} = event;
    if (!message.chat.source.startsWith('im-connector:')) return next();
    if (message.sender.self || !admitted(ctx,message)) return {kind:'ignored'};
    const group = await groupDecision?.(event);
    if (group === false) return {kind:'ignored',reason:'not-selected'};
    if (!message.addressed && (message.command || group !== true)) return {kind:'ignored'};
    // RC2 原生 /permission 带参即写入；已准入且可写的入口可直接切换当前会话权限预设，只读入口仅允许查询。
    if (message.command?.name==='permission' && message.command.rawInput.trim() &&
        !admitted(ctx,message)?.writable) {
      return {kind:'handled',by:OWNER};
    }
    const handled = (/** @type {string} */ id) => ({kind:'handled',by:OWNER,sessions:[id]});
    if (!message.command) for (const row of sessions.forChat(message.chat.key)) {
      if (row.owner !== OWNER) continue;
      const prior = sessions.deliveredTo(row.key,message.key);
      if (prior) return handled(prior);
    }
    let record;
    try { record = await select(message); }
    catch (failure) {
      const code = /** @type {any} */ (failure)?.code;
      if (code !== 'role/workspace' && code !== 'role/missing' && code !== 'role/preset' && code !== 'preset/unavailable' && code !== 'preset/mismatch') throw failure;
      const text = code === 'role/workspace' ? '当前角色工作区不可用。' :
        code === 'role/preset' || code === 'preset/unavailable' || code === 'preset/mismatch' ? '预设与实际挂载不符或不可用。' : '入口绑定的角色不存在。';
      if (admitted(ctx,message)) await event.reply(text + '请检查个人助手设置。',{operationId:OWNER+':role:'+message.key});
      return {kind:'handled',by:OWNER};
    }
    const valid = () => record && matches(sessions.get(record.sessionId),message) && !!admitted(ctx,message);
    if (!valid()) return {kind:'ignored'};
    if (message.command) return await forward(record,message,next);
    const annotated = await ctx.get('assistantStt')?.annotate(message,valid,group === true);
    if (!valid()) return {kind:'ignored'};
    const input = inputMode?.(ctx,message);
    const mode = input === 'queue' ? 'followup' : input ?? admitted(ctx,message).dispatch.delivery;
    const {delivery,notice}=annotated ? voiceDelivery(ctx,message,message,annotated,mode)
      : {delivery:{mode,media:true,header:header(message.chat)},notice:undefined};
    await event.deliver(record.sessionId,delivery);
    if (notice && valid() && admitted(ctx,message).writable) {
      try {
        const receipt=await event.reply(notice,{operationId:OWNER+':voice-budget:'+message.key});
        if (receipt?.status!=='confirmed') ctx.logger.warn('语音已提交，但转写超限提示未获确认。');
      } catch { ctx.logger.warn('语音已提交，但转写超限提示未获确认。'); }
    }
    return handled(record.sessionId);
  }, {prepend:true,global:true});

  /** Read-only scope for receipt lookup; do not open a new session or
   * create a role directory just to inspect delivery status.
   * @param {any} message */
  function receiptScope(message) {
    const source=admitted(ctx,message);
    if(!source) return;
    const records=lane(message);
    const selected=records[0]?.meta.selection;
    const rule=bindingFor(message);
    const role=rule?.mode==='fixed' ? rule.roleId : (selected && roles().routing.roles.has(selected) ? selected : rule?.roleId ?? 'default');
    const {dispatch}=source;
    const configured=roles().routing.roles.get(role);
    if(!configured) return;
    const workDir=canonicalWorkspacePath(configured.cwd ?? dispatch.cwd);
    const policy=digest([dispatch.cwd,dispatch.agentPreset,dispatch.provider,dispatch.model,dispatch.restrict]);
    return records.find(row=>row.meta.roleId===role && row.composition.cwd===workDir &&
      (row.meta.sourcePolicy===policy || migratedStandardToPtc(ctx,message,row,dispatch,digest)))?.meta.scopeKey;
  }

  return {commandTrigger,afterCommandReply,matches,submit,switchRole,resume,receiptScope,offer,
    scheduleOriginCandidates:(/** @type {any} */ home)=>scheduleOriginCandidates(ctx,home)};
}
