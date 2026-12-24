import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { describeRole } from '@junjiangao/assistant-runtime/role-types';
import { readSessionMetadata } from '@junjiangao/assistant-runtime/session-metadata';
import { createSessionModel } from '@junjiangao/assistant-runtime/session-model';
import { canonicalWorkspacePath } from '@junjiangao/assistant-runtime/workspace';
import { ImError } from '@deepseek-ai/dsh-im';
import { installPickers } from './pickers.js';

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

const aliases = new Map([['new','assistant-new'], ['clear','assistant-new'], ['stop','assistant-stop']]);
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

/** Stable across a new session, not across topic transfer, role or workspace change.
 * @param {any} message @param {string} roleId @param {string} cwd */
function scopeKey(message,roleId,cwd) {
  return digest([message.chat.source,message.chat.bot,message.sender.id,message.chat.key,message.chat.ref.parent?.id,
    message.chat.ref.rootMessageId,roleId,cwd]);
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
export function installRouting(ctx, {sessionIdleTimeoutMs = 21600000, inputMode, hasPending,hasUnsettled, groupDecision} = {}) {
  if (!Number.isSafeInteger(sessionIdleTimeoutMs) || sessionIdleTimeoutMs < 0) throw new TypeError('sessionIdleTimeoutMs 必须是非负整数');
  const sessions = ctx.im.sessions;
  const roles = () => ctx.get('assistantRoles');
  /** @type {AsyncLocalStorage<{id:string,message:any,open:boolean,valid?:()=>boolean}>} */
  const commands = new AsyncLocalStorage();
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
    if (!registry.list(agent).some((/** @type {any} */ item)=>item.name === name))
      return '命令当前不可用，请重新查询。';
    const rawInput = ' '+value;
    const frame = {id,open:true,valid,message:{...message,command:{name,rawInput,picker:true}}};
    try {
      const result = await commands.run(frame,()=>registry.execute(agent,'/'+name+rawInput,[],signal));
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

  /** @param {any} message @param {any} source */
  function binding(message, source) {
    return {chat:message.chat.key, home:true, writable:source.writable};
  }

  // The hosted composition is the cold-start plan. For a live session the
  // mounted preset wins, then DSH's committed projection, then the plan.
  /** @param {any} row */
  async function selectedPreset(row) {
    const live = ctx.get('agents')?.get(row.sessionId);
    const mounted = live?.ctx && ctx.get('agentPresets')?.composedPreset?.(live.ctx);
    return mounted ?? (await readSessionMetadata(ctx,row.sessionId)).agentPreset ?? row.composition.agentPreset;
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
    const expire = current && !changing && !message.command && sessionIdleTimeoutMs > 0 &&
      Date.now() - Math.max(current.lastActiveAt,current.meta.selectedAt) >= sessionIdleTimeoutMs &&
      !busy(current.sessionId) && !hasUnsettled?.(current.sessionId);
    const compatible = current && current.meta.sourcePolicy === sourcePolicy && current.composition.cwd === cwd &&
      isDeepStrictEqual(current.composition.restrict,restrict) &&
      (!role.presetLocked || await selectedPreset(current) === role.preset);
    const reuse = compatible && !request.fresh && !expire;
    const home = binding(message,source);
    const focus = (previous?.meta.focus ?? 0) + 1;
    const preferences = {focus,selectedAt:Date.now(),selection:manual ?? null};
    if (reuse) {
      if (!changing && current.chat === message.chat.key && current.output === dispatch.output) return current;
      if (changing) {
        await sessions.agent(current.sessionId);
        if (!isDeepStrictEqual(admitted(ctx,message),source)) return;
      }
      return await sessions.ensure({...current, chat:message.chat.key, output:dispatch.output,
        meta:changing ? {...current.meta,...preferences} : current.meta});
    }
    const inherited = compatible && (request.fresh || expire) && !request.preset
      ? await selectedPreset(current) : undefined;
    const composition = {
      cwd, agentPreset:role.presetLocked ? role.preset : request.preset ?? inherited ?? role.preset ?? dispatch.agentPreset,
      provider:role.model?.provider ?? dispatch.provider, model:role.model?.model ?? dispatch.model,
      ...(restrict ? {restrict} : {})
    };
    const {source:sourceId,bot,ref} = message.chat;
    const key = OWNER + ':' + digest([sourceId,bot,message.chat.key,message.chat.ref.type === 'thread' ? message.chat.ref.id : undefined,message.sender.id,roleId,composition,
      message.key,request.fresh === true ? 'new' : 'input']);
    const meta = {source:sourceId,bot,chatId:ref.id,chatType:ref.type,parentChatId:ref.parent?.id,
      rootMessageId:ref.rootMessageId,senderId:message.sender.id,roleId,
      sourcePolicy,scopeKey:scopeKey(message,roleId,cwd),
      ...(role.persona ? {persona:role.persona} : {}), ...(role.name ? {name:role.name} : {}), ...preferences};
    const spec = {key,owner:OWNER,composition,output:dispatch.output,chat:message.chat.key,meta};
    // A failed model/preset/workspace must not become the selected session, and
    // a failed automatic rollover must not block an otherwise usable route.
    try {
      if (role.model) await createSessionModel(ctx).validate(role.model);
      const trial = await sessions.ensure({...spec,chat:undefined,meta:{...meta,preparing:true}});
      const agent = await sessions.agent(trial.sessionId);
      if (role.presetLocked && await selectedPreset(trial) !== role.preset)
        throw Object.assign(new Error('角色预设与宿主实际挂载不符。'),{code:'role/preset'});
      if (role.model?.reasoningEffort) await createSessionModel(ctx).select(agent,role.model);
      if (!isDeepStrictEqual(admitted(ctx,message),source)) return;
      if (expire && (busy(current.sessionId) || hasUnsettled?.(current.sessionId))) return current;
      return await sessions.ensure(spec);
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
      const sameDirect = target?.owner === OWNER && !target.parent && target.meta?.source === message.chat.source &&
        target.meta.bot === message.chat.bot && target.meta.senderId === message.sender.id &&
        (target.meta.chatType === 'direct' ? target.meta.chatId === message.chat.ref.parent.id
          : target.meta.chatType === 'thread' && target.meta.parentChatId === message.chat.ref.parent.id);
      if ((target?.adoptedRoot && !matches(target,message)) || !sameDirect || target.sessionId !== reference || target.meta.roleId !== current.meta.roleId ||
          target.composition.cwd !== current.composition.cwd || target.meta.sourcePolicy !== current.meta.sourcePolicy)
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
    if (role?.presetLocked && await selectedPreset(target) !== role.preset)
      return error('当前角色已固定预设 ' + role.preset + '，不能接回其他预设的会话。');
    if (!role || !commandTrigger(id) || !isDeepStrictEqual(live,target) || busy(id) || busy(target.sessionId))
      return error('会话或入口状态已变化，请重新查询。');
    const {restrict:_oldMask,...base} = live.composition;
    const composition = {...base,...(current.composition.restrict ? {restrict:current.composition.restrict} : {})};
    await sessions.ensure({...live,chat:current.chat,output:current.output,composition,
      meta:{...live.meta,
        ...(fromTopic ? {chatId:current.meta.chatId,chatType:current.meta.chatType,
          parentChatId:current.meta.parentChatId,rootMessageId:current.meta.rootMessageId} : {}),
        scopeKey:current.meta.scopeKey,sourcePolicy:current.meta.sourcePolicy,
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
      const role = roles().routing.roles.get(sessions.get(id).meta.roleId);
      if (role?.presetLocked && preset && preset !== role.preset)
        return error('当前角色已固定预设 ' + role.preset + '，不能指定其他预设。');
      try {
        const fresh = await select(message,{fresh:true,preset});
        return fresh ? success('已新建会话 ' + fresh.sessionId + '（预设 ' + fresh.composition.agentPreset + '）')
          : error('入口已变化，未新建会话。');
      } catch {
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
        if (row.adoptedRoot && row.adoptedRoot.id === row.sessionId) {
          const mask=row.composition.restrict;
          if ((mask?.allow && !mask.allow.includes(call.name)) || mask?.deny?.includes(call.name))
            return '此入口未开放该工具。';
          if (!call.name.startsWith('im_')) return;
          const trigger = ctx.get('assistantNativeIm')?.currentTrigger(row.sessionId);
          if (call.agent.session.id !== row.sessionId || !trigger || !matches(row,trigger) ||
              receiptScope(trigger) !== row.meta.scopeKey || !admitted(ctx,trigger)?.writable)
            return '此工具要求当前入口本人实际发起的 IM 回合。';
        }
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

  // rc.1 command passthrough picks the first home and its built-in /new and
  // /stop operate on the whole chat. Present one unambiguous home only for
  // the command, retaining all other write targets. DSH targets a trigger's
  // binding even without home; tools fall back to bindings[0] (tools.ts:333).
  /** @param {any} record @param {any} message @param {() => Promise<any>} next */
  async function forward(record,message,next) {
    // RC1 commands.ts:328–330,359–365 searches only the given thread
    // when at least one record (our selected one) binds it. Do not hide
    // unrelated homes: a queued turn there may open during this command.
    const thread = message.chat.ref.type === 'thread' ? message.chat.ref.id : undefined;
    const others = sessions.forChat(message.chat.key).filter((/** @type {any} */ row) => row.sessionId !== record.sessionId);
    if (others.some((/** @type {any} */ row) => row.owner !== OWNER)) return {kind:'ignored',reason:'ambiguous IM home'};
    const command = message.command;
    const withPlanContent=command.name==='plan' && (command.rawInput.trim() || message.content?.children?.some(
      (/** @type {any} */ item)=>['image','img','audio','video','file'].includes(item.type)));
    const alias = withPlanContent ? 'assistant-plan-input' :
      command.name==='start' && message.chat.bot.startsWith('telegram:') ? 'help' : aliases.get(command.name);
    const frame = {id:record.sessionId,message:{...message},open:true};
    const changed = [];
    try {
      for (const row of others) {
        const chat = row.chat;
        await sessions.setChat(row.sessionId,undefined);
        changed.push({row,chat});
      }
      if (!commandAllowed(record,message)) return {kind:'ignored',reason:'changed IM home'};
      if (alias) message.command = {...command,name:alias};
      return await commands.run(frame,next);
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
      if (code !== 'role/workspace' && code !== 'role/missing' && code !== 'role/preset') throw failure;
      const text = code === 'role/workspace' ? '当前角色工作区不可用。' :
        code === 'role/preset' ? '当前角色预设与实际挂载不符。' : '入口绑定的角色不存在。';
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
    return records.find(row=>row.meta.roleId===role && row.composition.cwd===workDir &&
      row.meta.sourcePolicy===digest([dispatch.cwd,dispatch.agentPreset,dispatch.provider,dispatch.model,dispatch.restrict]))?.meta.scopeKey;
  }

  /** Read the currently selected sender lane exactly as select() does, without switching it.
   * @param {any} message */
  function adoptionLane(message) {
    const source=admitted(ctx,message);
    const row=lane(message)[0];
    if (!guarded || !row || !source?.writable || row.chat !== message.chat.key ||
        row.output !== 'assistant-final' || source.dispatch.output !== row.output || row.meta.scopeKey !== receiptScope(message) ||
        row.meta.scopeKey !== scopeKey(message,row.meta.roleId,row.composition.cwd) ||
        !isDeepStrictEqual(row.composition.restrict,restrictReaders(message,source.dispatch.restrict)) ||
        busy(row.sessionId) || hasUnsettled?.(row.sessionId)) return;
    const role=roles().routing.roles.get(row.meta.roleId);
    if (role && (!role.presetLocked || role.preset === row.composition.agentPreset)) return row;
  }
  return {commandTrigger,matches,submit,switchRole,resume,receiptScope,offer,adoptionLane,
    adoptionGuard:()=>guarded,adoptionBusy:(/** @type {string} */ id)=>busy(id) || !!hasUnsettled?.(id)};
}
