import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeJsonAtomicSync } from '@junjiangao/assistant-runtime/json-store';
import { isImAdmin } from '@junjiangao/assistant-runtime/im-admin';

/** @type {Record<string,string[]>} */
const choices = {
  reply:['final', 'stream', 'status'], progress:['on', 'off'], typing:['on','off'],
  anchor:['off','first','all'], trigger:['legacy','mention','all','off'],
  steps:['compact','standard','detailed'], replies:['all','final'], usage:['off','compact','detailed'],
  input:['queue','steer']
};
const base = {
  reply:'final', progress:'on', typing:'on', anchor:'first', trigger:'legacy',
  steps:'standard', replies:'all', usage:'off'
};

/** Per physical entrance, not per session. The connector id and actual bot
 * both matter: an app can be deleted and registered under a new source.
 * @param {any} message */
function location({chat}) {
  return JSON.stringify([chat.source,chat.bot,chat.key]);
}

/** @typedef {{version:1, entries:Record<string,Record<string,string>>, notify?:{mode:'here'|'off',sessionId?:string,trigger?:any}}} Settings */
/** @param {any} ctx @returns {string|undefined} */
function file(ctx) {
  const home=ctx.get('assistantRuntime')?.dshHome ?? ctx.get('assistantStartup')?.config?.dshHome;
  return typeof home==='string' ? join(home,'assistant','im-command-settings.json') : undefined;
}

/** Read-modify-write is synchronous. Never silently replace unreadable settings,
 * or re-enable an environment destination when we cannot read an opt-out.
 * @param {any} ctx @returns {Settings} */
function read(ctx) {
  let state;
  const path=file(ctx);
  if(!path) return {version:1,entries:{}};
  try { state = JSON.parse(readFileSync(path,'utf8')); }
  catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') return {version:1,entries:{}};
    throw error;
  }
  if (state?.version !== 1 || !state.entries || typeof state.entries !== 'object' || Array.isArray(state.entries) ||
      Object.values(state.entries).some(row => !row || typeof row !== 'object' || Array.isArray(row) ||
        Object.entries(row).some(([key,value]) => !Object.hasOwn(choices,key) || !choices[key].includes(value))) ||
      (state.notify !== undefined && !['here','off'].includes(state.notify?.mode))) throw new Error('invalid IM settings');
  return state;
}

 /** @param {any} ctx @param {Settings} state */
function save(ctx,state) {
  const path=file(ctx);
  if(!path)throw new Error('IM settings data root is not configured');
  writeJsonAtomicSync(path,state);
}

/** @param {any} ctx @param {any} message */
export function inputMode(ctx,message) {
  return read(ctx).entries[location(message)]?.input;
}

/** @param {any} ctx @param {any} message */
export function connector(ctx,message) {
  return ctx.get('imConnector')?.list().find((/** @type {any} */ bot) => bot.enabled &&
    bot.satoriId === message.chat.bot && 'im-connector:' + bot.id === message.chat.source);
}

/** The inherited transport does not own a local preview/typing client.
 * @param {any} bot */
const externalOnly=bot=>bot?.externalTransport===true && ['telegram','wecom','discord'].includes(bot.platform);

/** Connector stores the raw options. A WeCom smart bot added through
 * AddBotDialog may have no explicit mode; only its live adapter can confirm
 * support in that case, not a guess from its application id.
 * @param {any} ctx @param {any} message @param {any} bot */
function wecomPreview(ctx,message,bot) {
  return bot?.platform==='wecom' && !externalOnly(bot) && (bot.options?.mode==='bot' ||
    (!bot.options?.mode && ctx.get('assistantWecom')?.capable?.(message)===true));
}

/** @param {any} ctx @param {any} message @param {any} bot */
function botDefaults(ctx,message,bot) {
  const options = bot?.options;
  if (bot?.platform === 'telegram') return {reply:options?.streaming === 'off' ? 'final' : 'stream',
    progress:options?.showThinking === false ? 'off' : 'on',trigger:options?.groupTrigger ?? 'mention'};
  if (wecomPreview(ctx,message,bot)) {
    return {reply:['stream','status'].includes(options?.streaming) ? options.streaming : 'final',
      progress:options?.showThinking === false ? 'off' : 'on'};
  }
  return {};
}

/** @param {any} message */
function displayFields(message,external=false) {
  if (external) return ['reply',...(message.chat.bot.startsWith('telegram:') ? ['trigger','anchor'] : []),'steps','replies','usage'];
  return ['reply','progress',...(message.chat.bot.startsWith('telegram:') ? ['typing','trigger','anchor']
    : message.chat.bot.startsWith('discord:') ? ['typing'] : []),'steps','replies','usage'];
}

/** @param {any} source */
function defaultInput(source) {
  return source?.dispatch?.delivery === 'followup' ? 'queue' : source?.dispatch?.delivery ?? 'steer';
}

/** One synchronous read/validate/save roundtrip per Web request. Only a
 * field's public enum, default and override leave the store; /notify, group
 * triggering and all unrelated physical locations are out of scope.
 * @param {any} ctx */
export function entryEditor(ctx) {
  const state = read(ctx);
  /** @param {any} message @param {any} source */
  return function inspect(message,source) {
    const key = location(message);
    const bot = connector(ctx,message);
    if (!bot) return;
    const external = externalOnly(bot);
    const policy = external ? {reply:'final'} : botDefaults(ctx,message,bot);
    // streaming:off is a bot default, not a ban on a per-topic override.
    const preview = !external && (bot.platform === 'telegram' || wecomPreview(ctx,message,bot));
    const fields = source.writable && source.dispatch.output === 'assistant-final'
      ? [...displayFields(message,external).filter(field => field !== 'trigger'),'input'] : ['input'];
    /** @type {Record<string,string>} */
    const defaults = {...base,...policy,input:defaultInput(source)};
    const previous = state.entries[key] ?? {};
    const controls = fields.map(field => ({
      field, values:field === 'reply' && !preview ? ['final'] : choices[field],
      fallback:defaults[field], override:external && field==='reply' ? null : previous[field] ?? null
    }));
    return {key,controls,preview,
      /** @param {Record<string,string|null>|null} changes */
      update(changes) {
        const patch = changes ?? Object.fromEntries(fields.map(field => [field,null]));
        const edits = Object.entries(patch);
        if (!edits.length || edits.some(([field,value]) => !controls.some(control =>
          control.field === field && (value === null || control.values.includes(value))))) return false;
        const next = {...previous};
        for (const [field,value] of edits) {
          if (value === null) delete next[field];
          else next[field] = value;
        }
        if (Object.keys(next).length) state.entries[key] = next;
        else delete state.entries[key];
        save(ctx,state);
        return true;
      }};
  };
}

/** Adapters may supply their own defaults; never mutate a live turn's snapshot.
 * @param {any} ctx @param {any} message @param {Record<string,string>} [defaults] */
export function effectiveDisplay(ctx,message,defaults={}) {
  const {input,...overrides} = read(ctx).entries[location(message)] ?? {};
  const bot=connector(ctx,message);
  return {...base,...botDefaults(ctx,message,bot),...defaults,...overrides,
    ...(externalOnly(bot) ? {reply:'final',typing:'off',progress:'off'} : {})};
}

/** @param {any} ctx @param {any} message @param {string} name @param {string} raw */
/** @param {any} ctx @param {any} chat */
export function isDirectChat(ctx,chat) {
  if (chat?.ref?.type === 'direct') return true;
  return chat?.ref?.type === 'thread' && Boolean(chat.parent) && ctx.im?.chat?.(chat.parent)?.ref?.type === 'direct';
}

/** @param {any} ctx @param {any} message @param {string} name @param {string} raw */
export function entryCommand(ctx,message,name,raw) {
  const input = name === 'input';
  const telegram = message.chat.bot.startsWith('telegram:');
  const source = ctx.im.sources.get(message.chat.source);
  const bot=connector(ctx,message), external=externalOnly(bot);
  const fields = input ? ['input'] : displayFields(message,external);
  const preview = !external && (telegram ? bot?.platform === 'telegram'
    : message.chat.bot.startsWith('wecom:') && ctx.get('assistantWecom')?.capable(message));
  const supported = preview ? choices.reply : ['final'];
  const state = read(ctx);
  const key = location(message);
  const overrides = {...state.entries[key]};
  const [first='status',second,extra] = raw.split(/\s+/u).filter(Boolean);
  const status = first === 'status' && !second;
  if (!status) {
    if (!isDirectChat(ctx,message.chat) &&
        !(source?.users?.length === 1 && source.users[0] === message.sender.id) && !isImAdmin(ctx,message)) {
      return '群聊共享入口只允许来源唯一授权用户或 DSH 指定管理员修改。';
    }
    const reset = first === 'reset';
    const field = input ? 'input' : reset ? second : first;
    const value = input ? first : second;
    if (!extra && reset && !field) {
      for (const item of fields) delete overrides[item];
    } else if (!extra && (!input || !second) && field && fields.includes(field) &&
               (reset || (value && choices[field].includes(value)))) {
      if (!reset && field === 'reply' && !supported.includes(value)) return '此入口支持：' + supported.join(' / ') + '。';
      if (reset) delete overrides[field];
      else overrides[field] = value;
    } else {
      return input ? '用法：/input [queue|steer|status|reset]。' :
        ['【/display 用法】',
          '• 设置：/display <字段> <值>',
          '• 重置：/display reset [字段]',
          '',
          '【可选字段】',
          ...fields.map(item => '• ' + item + ' · ' + (item === 'reply' ? supported : choices[item]).join(' / '))
        ].join('\n');
    }
    if (Object.keys(overrides).length) state.entries[key] = overrides;
    else delete state.entries[key];
    save(ctx,state);
  }
  /** @type {Record<string,string>} */
  const values = {...effectiveDisplay(ctx,message),input:overrides.input ?? defaultInput(source)};
  const rows = fields.map(field => '• ' + field + ' · ' + values[field] + (external && field==='reply' ? '（当前连接）'
    : Object.hasOwn(overrides,field) ? '（入口覆盖）' : '（默认）'));
  const notes = [];
  if (!input && !preview) notes.push('• 此入口当前不提供临时步骤预览。');
  if (!input && !supported.includes(values.reply)) notes.push('• 当前入口不支持所选模式，使用终稿。');
  if (!input && values.reply === 'stream' && values.replies === 'final') notes.push('• 正文等待最终回答。');
  if (!input && values.reply === 'status' && values.progress === 'off') notes.push('• 已关闭进度，仅发送终稿。');
  const head = status ? '【当前聊天/话题设置】' : '【已保存，从下一条消息起生效】';
  return [[head,...rows].join('\n'), ...(notes.length ? [['【提示】',...notes].join('\n')] : [])].join('\n\n');
}

/** Resolve only an explicit deployment route. A changed/revoked grant, a
 * duplicate account or ambiguous home must never become a guessed target.
 * @param {any} ctx @param {Settings} state */
function destination(ctx,state) {
  if (state.notify?.mode === 'off') return;
  const service = ctx.get('assistantNativeIm');
  const saved = state.notify?.trigger;
  if (state.notify && (!saved || !isImAdmin(ctx,saved))) return;
  const parts = process.env.DSH_ASSISTANT_NOTIFY_ROUTE?.trim().split(':') ?? [];
  if (!saved && (parts.length < 2 || parts.length > 4)) return;
  const [platform,account,chat,thread] = parts.length === 4 ? parts : [parts[0],undefined,parts[1],parts[2]];
  const matches = [];
  for (const record of ctx.im.sessions.list({owner:'assistant-native-im'})) {
    if (saved && record.sessionId !== state.notify?.sessionId) continue;
    const trigger = saved ?? ctx.im.sessions.trigger(record.sessionId);
    if (!trigger || !service.matches(record,trigger)) continue;
    const threadId = trigger.chat.ref.rootMessageId ?? trigger.chat.ref.id;
    const parentId = trigger.chat.ref.parent?.id ?? (trigger.chat.parent ? ctx.im.chat?.(trigger.chat.parent)?.ref?.id : undefined);
    if (!saved && (!platform || !chat || (thread ? trigger.chat.ref.type !== 'thread' || threadId !== thread || parentId !== chat
          : trigger.chat.ref.id !== chat || trigger.chat.ref.type === 'thread') ||
        !(account && account !== 'default' ? trigger.chat.bot === platform + ':' + account : trigger.chat.bot.startsWith(platform + ':')))) continue;
    if (record.chat !== trigger.chat.key) continue;
    if (service.canNotify(record.sessionId,trigger)) matches.push({sessionId:record.sessionId,trigger});
  }
  return matches.length === 1 ? matches[0] : undefined;
}

/** Only for an explicitly requested unbound notification. Schedule and task
 * results carry their own home and must never call this as a fallback.
 * @param {any} ctx @param {string} text @param {string} operationId */
export async function notifyDefault(ctx,text,operationId) {
  if (!text?.trim() || !operationId?.trim()) return 'failed';
  const target = destination(ctx,read(ctx));
  if (!target) return 'failed';
  const {sessionId,trigger} = target;
  const outcome = await ctx.im.send(trigger.chat.key,text,{session:sessionId,operationId:'assistant:notify:'+operationId});
  return outcome.status;
}

/** @param {any} ctx @param {any} message @param {string} raw @param {string} sessionId */
export function notifyCommand(ctx,message,raw,sessionId) {
  if (!isImAdmin(ctx,message)) return '部署默认通知需要 DSH im-session-commands 的 allow: admins 和明确的管理员。';
  const state = read(ctx);
  if (raw === 'here') {
    const {chat,sender,key} = message;
    state.notify = {mode:'here',sessionId,trigger:{key,sender:{id:sender.id},chat:{source:chat.source,bot:chat.bot,key:chat.key,
      ref:{id:chat.ref.id,type:chat.ref.type,
        ...(chat.ref.parent ? {parent:chat.ref.parent} : {}),
        ...(chat.ref.rootMessageId ? {rootMessageId:chat.ref.rootMessageId} : {})},...(chat.parent ? {parent:chat.parent} : {}),
      ...(chat.rootMessage ? {rootMessage:chat.rootMessage} : {})}}};
    if (!destination(ctx,state)) return '无法确认唯一、可写的当前入口，默认通知未变更。';
  } else if (raw === 'off') state.notify = {mode:'off'};
  else if (raw === 'auto') delete state.notify;
  else if (raw && raw !== 'status') return '用法：/notify [here|off|auto|status]。';
  if (raw && raw !== 'status') save(ctx,state);
  const target = destination(ctx,state)?.trigger;
  const source = state.notify?.mode ?? 'DSH_ASSISTANT_NOTIFY_ROUTE';
  const parent = target?.chat.parent ? ctx.im.chat(target.chat.parent) : undefined;
  const label = target ? [target.chat.bot,...(parent ? [parent.ref.id] : []),target.chat.ref.id].filter(Boolean).join(' / ') :
    state.notify?.mode === 'off' ? '已关闭' : '没有唯一可用的目标';
  return '部署默认通知 · ' + label + '（' + source + '）。不代收任务或定时提醒。';
}
