import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { AuditLog } from '@junjiangao/assistant-runtime/audit';
import { isImAdmin } from '@junjiangao/assistant-runtime/im-admin';
import { readJsonIfExists, writeJsonAtomicSync } from '@junjiangao/assistant-runtime/state-files';

const LOCAL = '未执行升级。可在本机执行 dsh-assistant upgrade，期间服务会短暂停止。';
const USAGE = '用法：/upgrade check、/upgrade confirm、/upgrade cancel 或 /upgrade status。仅支持停机维护，不支持在线热切换。';
const WARNING = '这是停机维护，消息通道会短暂断开，期间可能收不到消息。';
const TTL = 5 * 60_000;
const RESULT_GRACE = 10 * 60_000;
const ASSISTANT_ID = /^(?:commit:(?:[a-f0-9]{40}|[a-f0-9]{64})|release:v[0-9][0-9A-Za-z.+-]{0,79}(?:@sha256:[a-f0-9]{64})?)$/u;
const VERSION = /^[0-9][0-9A-Za-z.+-]{0,79}$/u;
const COMMIT = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const RELEASE = /^v[0-9][0-9A-Za-z.+-]{0,79}$/u;
const ID = /^[a-f0-9]{24}$/u;
const GEN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const COMPAT_CLASSES = new Set(['bidirectional', 'forward_only', 'reversible', 'irreversible', 'unknown']);
const outcomes = new Map([
  ['committed','维护升级已提交。'], ['skipped','本次维护已跳过。'],
  ['rolled_back','维护未成功，助手已回滚。'], ['failed','维护失败，请在本机核对实际生效版本和日志。'],
  ['needs_attention','维护需要人工介入，请在本机核对恢复状态与日志。']
]);

/** Only Rust's unique target-plan v1 record is authoritative. No stdout diagnostics reach chat.
 * @param {string} output */
function planRecord(output) {
  const prefix = 'upgrade: target-plan ';
  const lines = output.split(/\r?\n/u).filter(line => line.startsWith(prefix));
  if (lines.length !== 1) return;
  try { return JSON.parse(lines[0].slice(prefix.length)); } catch { return; }
}

/** @param {string} output */
export function maintenancePlan(output) {
  const plan = planRecord(output);
  if (plan?.schema !== 1 || plan.mode !== 'maintenance' || plan.executable !== true || plan.reason !== null ||
      typeof plan.unitRunning !== 'boolean' || !['private', 'pnpm', 'npm'].includes(plan.source) ||
      typeof plan.currentDsh !== 'string' || !VERSION.test(plan.currentDsh) ||
      typeof plan.dshPin !== 'string' || !VERSION.test(plan.dshPin)) return;
  const active = plan.activeAssistant;
  if (active !== null && !(typeof active === 'string' && ASSISTANT_ID.test(active))) return;
  const target = plan.target;
  let identity;
  if (target?.kind === 'release' && typeof target.tag === 'string' && RELEASE.test(target.tag) &&
      typeof target.sha256 === 'string' && /^[a-f0-9]{64}$/u.test(target.sha256)) {
    identity = {kind:'release', tag:target.tag, sha256:target.sha256};
  } else if (['local','git'].includes(target?.kind) && typeof target.commit === 'string' && COMMIT.test(target.commit)) {
    identity = {kind:target.kind, commit:target.commit};
  } else return;

  /** @type {Record<string, unknown>} */
  const extra = {};
  if ('cliMethod' in plan) {
    if (!['source','release','none'].includes(plan.cliMethod) || typeof plan.cliVersion!=='string' ||
        !VERSION.test(plan.cliVersion.replace(/^v/u,''))) return;
    extra.cliMethod=plan.cliMethod;
    extra.cliVersion=plan.cliVersion;
  }
  if (plan.change != null) {
    if (!['current','docs','local','different'].includes(plan.change)) return;
    extra.change = plan.change;
  }
  if (plan.configuration != null) {
    if (typeof plan.configuration !== 'string' || !/^[a-f0-9]{64}$/u.test(plan.configuration)) return;
    extra.configuration = plan.configuration;
  }
  if ('currentGenerationId' in plan) {
    if (plan.currentGenerationId !== null && !(typeof plan.currentGenerationId === 'string' && GEN_ID.test(plan.currentGenerationId))) return;
    extra.currentGenerationId = plan.currentGenerationId;
  }
  if ('compatibility' in plan) {
    const compat = plan.compatibility;
    if (compat === null) extra.compatibility = null;
    else if (typeof compat === 'string' && COMPAT_CLASSES.has(compat)) extra.compatibility = compat;
    else if (compat && typeof compat === 'object' && typeof compat.class === 'string' && COMPAT_CLASSES.has(compat.class) && compat.allowsActivation !== false) {
      extra.compatibility = { class: compat.class };
    } else return;
  }
  for (const flag of ['crossHost', 'runtimeReuse', 'downtimeRequired']) {
    if (flag in plan) {
      if (typeof plan[flag] !== 'boolean') return;
      extra[flag] = plan[flag];
    }
  }

  return /** @type {any} */ ({
    schema:1, mode:'maintenance', executable:true, reason:null, target:identity,
    dshPin:plan.dshPin, currentDsh:plan.currentDsh, activeAssistant:active, source:plan.source, unitRunning:plan.unitRunning,
    ...extra
  });
}

/** @typedef {{
 *   schema: 1, mode: 'maintenance', executable: true, reason: null,
 *   target: {kind:'release', tag:string, sha256:string} | {kind:'local'|'git', commit:string},
 *   dshPin: string, currentDsh: string, activeAssistant: string | null,
 *   source: 'private'|'pnpm'|'npm', unitRunning: boolean,
 *   currentGenerationId?: string | null, configuration?: string,
 *   compatibility?: string | { class: string } | null,
 *   change?: string, crossHost?: boolean, runtimeReuse?: boolean, downtimeRequired?: boolean
 * }} Plan */
/** @typedef {{sessionId:string, trigger:{key:string, sender:{id:string}, chat:{key:string,source:string,bot:string,ref:{id:string,type?:string,parent?:{id:string,type?:string},rootMessageId?:string},parent?:string,rootMessage?:string}}}} Origin */
/** @typedef {{status:string,planId?:string,previousEffectiveCommit?:string,phase?:string,effectiveAssistant?:string,effectiveGenerationId?:string,toDshVersion?:string}} Outcome */
/** @typedef {{schema:1, id:string, origin:Origin, pending?:string, missing?:string, missingAt?:number, final?:string, outcome?:Outcome}} Notice */
/** @typedef {{code:string,expires:number,plan?:Plan,card?:{key:string,token:string,origin:Origin}}} Pending */
/** @typedef {(file:string, args:string[], timeout:number)=>Promise<{ok:boolean,stdout:string}>} Runner */

// Preserve only the Rust transaction's established identities, not the requested
// target, checkout HEAD, log text or environment. Revalidate on disk read too.
/** @param {any} result @returns {Outcome|undefined} */
function outcomeOf(result) {
  if (!outcomes.has(result?.status)) return;
  const {status,effectiveAssistant,effectiveAppCommit,effectiveGenerationId,toDshVersion} = result;
  return {
    status,
    planId:typeof result.planId === 'string' && /^plan-[0-9]+-[a-f0-9]{10}$/u.test(result.planId) ? result.planId : undefined,
    previousEffectiveCommit:typeof result.previousEffectiveCommit === 'string' && COMMIT.test(result.previousEffectiveCommit) ? result.previousEffectiveCommit : undefined,
    phase:['preflight','stopping','checkpointed','switching','validating'].includes(result.phase) ? result.phase : undefined,
    effectiveAssistant:typeof effectiveAssistant === 'string' && ASSISTANT_ID.test(effectiveAssistant) ? effectiveAssistant :
      typeof effectiveAppCommit === 'string' && COMMIT.test(effectiveAppCommit) ? 'commit:'+effectiveAppCommit : undefined,
    effectiveGenerationId:typeof effectiveGenerationId === 'string' && GEN_ID.test(effectiveGenerationId) ? effectiveGenerationId : undefined,
    toDshVersion:typeof toDshVersion === 'string' && VERSION.test(toDshVersion) ? toDshVersion : undefined
  };
}

/** @param {Outcome} outcome */
function describe(outcome) {
  const {status,effectiveAssistant:identity,effectiveGenerationId,toDshVersion} = outcome;
  const version = identity?.startsWith('commit:') ? identity.slice(7,19) : identity?.slice(8).replace(/@sha256:(.{12}).+$/u,' SHA-256 $1');
  if (status === 'failed' && outcome.phase === 'preflight') {
    return '维护失败，未取得切换结果。请重新 /upgrade check 并在本机核对 status 和维护日志。';
  }
  const stage = new Map([['stopping','停服'],['checkpointed','检查点'],['switching','切换'],['validating','候选验收']]).get(outcome.phase ?? '');
  return String(outcomes.get(status)) +
    (stage ? ' 失败阶段：'+stage+'。' : '') +
    (outcome.planId ? ' 计划 '+outcome.planId+'。' : '') +
    (outcome.previousEffectiveCommit ? ' 维护前助手：'+outcome.previousEffectiveCommit.slice(0,12)+'。' : '') +
    (version ? ' 本次生效助手：'+version+'。' : '') +
    (effectiveGenerationId ? ' 本次生效代：'+effectiveGenerationId+'。' : '') +
    (toDshVersion ? ' 本次记录的 DSH：'+toDshVersion+'。' : '');
}

/** @type {Runner} */
const execute = (file, args, timeout) => new Promise(resolve => {
  execFile(file,args,{timeout,maxBuffer:2*1024*1024,encoding:'utf8',shell:false},
    (error,stdout) => resolve({ok:!error, stdout:stdout ?? ''}));
});

/** @param {string} sessionId @param {any} message @returns {Origin} */
function capture(sessionId,message) {
  const {key,bot,source,ref,parent,rootMessage} = message.chat;
  const refParent = ref?.parent?.id
    ? {id:ref.parent.id,...(ref.parent.type ? {type:ref.parent.type} : {})}
    : undefined;
  return {sessionId,trigger:{key:message.key, sender:{id:message.sender.id}, chat:{key,bot,source,
    ref:{id:ref.id,...(ref.type ? {type:ref.type} : {}),
      ...(refParent ? {parent:refParent} : {}),
      ...(ref.rootMessageId ? {rootMessageId:ref.rootMessageId} : {})},
    ...(parent ? {parent} : {}),...(rootMessage ? {rootMessage} : {})}}};
}

/** @param {Origin} origin */
function route({sessionId,trigger}) {
  const {chat,sender} = trigger;
  return JSON.stringify([sessionId,chat.source,chat.bot,chat.key,chat.ref.id,chat.ref.type,
    chat.ref.parent?.id,chat.ref.rootMessageId,chat.parent,chat.rootMessage,sender.id]);
}

/** Re-check DSH's live operator policy, current binding and the original message.
 * A recent trigger is never a substitute, including after restart.
 * @param {any} ctx @param {Origin} origin */
function allowed(ctx,origin) {
  const {sessionId,trigger} = origin;
  if (!isImAdmin(ctx,trigger,'upgrade') || !ctx.get('assistantNativeIm')?.canNotify(sessionId,trigger)) return false;
  const im = ctx.get('im');
  const stored = im.history.get(trigger.key);
  return !!stored && stored.key === trigger.key && route(capture(sessionId,stored)) === route(origin) &&
    im.sessions.forChat(trigger.chat.key).some((/** @type {any} */ row)=>row.sessionId === sessionId);
}

/** @param {any} ctx @param {Origin} origin */
function connected(ctx,{trigger}) {
  const connector = ctx.get('imConnector');
  const bot = connector?.list().find((/** @type {any} */ row) => row.enabled && row.satoriId === trigger.chat.bot);
  const state = bot && connector.state(bot.id);
  // @deepseek-ai/cordis-plugin-im-core public Status.ONLINE.
  return state?.kind === 'running' && state.status === 1;
}

/** @param {any} ctx @param {Origin} origin @param {string} text @param {string} operationId */
async function publish(ctx,{sessionId,trigger},text,operationId) {
  const receipt = await ctx.get('im').send(trigger.chat.key,text,{
    session:sessionId,quote:trigger.key,operationId
  });
  return receipt.status === 'confirmed' ? 'confirmed' : 'unconfirmed';
}

/** @param {any} ctx @param {string} dshHome
 * @param {{runner?:Runner,now?:()=>number,env?:NodeJS.ProcessEnv}} [options] */
export function createMaintenance(ctx,dshHome,{runner=execute,now=Date.now,env=process.env}={}) {
  const audit = new AuditLog({dir:join(dshHome,'audit'),logger:ctx.logger});
  const cli = env.DSH_ASSISTANT_BIN && isAbsolute(env.DSH_ASSISTANT_BIN) ? env.DSH_ASSISTANT_BIN : 'dsh-assistant';
  const runDir = join(dshHome,'run');
  const journal = join(runDir,'upgrade-transaction');
  const noticePath = join(runDir,'upgrade-notice.json');
  const resultPath = join(runDir,'upgrade-result.json');
  const lifetime = new AbortController();
  /** @type {Map<string,Pending>} */
  const plans = new Map();
  /** @type {Map<string,number>} */
  const handled = new Map();
  let acknowledging = 0, launching = false, reporting = false, closed = false;

  /** @param {string} id */
  const logPath = id => join(dshHome,'logs','upgrade-'+id+'.log');
  /** @returns {Notice|undefined} */
  function notice() {
    const value = /** @type {any} */ (readJsonIfExists(noticePath));
    if (value?.schema === 1 && typeof value.id === 'string' && ID.test(value.id) && value.origin?.trigger?.key) return value;
    if (existsSync(noticePath)) throw new Error('无法核验已有升级通知');
  }

  /** @returns {Promise<string|undefined>} */
  async function units() {
    const result = await runner('systemctl',['--user','list-units','--type=service',
      '--state=active,activating,reloading,deactivating','--no-legend','--no-pager','dsh-assistant-upgrade-*.service'],10_000);
    return result.ok ? result.stdout.trim() : undefined;
  }

  /** @param {Notice|undefined} current */
  function resultFor(current) {
    const result = /** @type {any} */ (readJsonIfExists(resultPath));
    if (!current || result?.logPath === logPath(current.id)) return outcomeOf(result);
    const failure = /** @type {any} */ (readJsonIfExists(join(dshHome,'logs','upgrade-'+current.id+'.result.json')));
    if (failure?.logPath === logPath(current.id) && failure.status === 'failed') return outcomeOf(failure);
  }

  /** @param {Notice|undefined} current */
  async function progress(current) {
    if (launching) return {state:'busy',text:'正在提交维护任务。'};
    const live = await units();
    if (live === undefined) return {state:'unknown',text:'无法核实维护单元状态。'};
    if (live) return {state:'busy',text:'维护单元正在运行。'};
    if (existsSync(journal)) return {state:'pending',text:'升级事务待恢复，请在本机核对 dsh-assistant upgrade --recover。'};
    const outcome = (current?.final && outcomeOf(current.outcome)) || resultFor(current);
    if (outcome) return {state:'final',text:describe(outcome),outcome};
    if (!current) return {state:'none',text:'没有可核实的升级结果。'};
    return {state:'missing',text:'暂未收到关联的升级结果，无法确认版本是否变更，请在本机核对。'};
  }

  /** One durable notice tracks a single maintenance. Delayed results use DSH receipts.
   * Do not retry unknown/partial sends; defer without sending while the connector is offline. */
  async function report() {
    if (closed || acknowledging || launching || reporting || !existsSync(noticePath)) return;
    reporting = true;
    try {
      const current = notice();
      if (!current || current.final || !allowed(ctx,current.origin) || !connected(ctx,current.origin)) return;
      // A temporarily absent result is not a terminal receipt. Do not keep
      // invoking systemctl once notified; notice the matching result or recovery.
      if (current.missing && !existsSync(journal) && !resultFor(current)) return;
      const {state,text,outcome} = await progress(current);
      if ((state !== 'pending' && state !== 'missing' && state !== 'final') || current[state] || closed ||
          !allowed(ctx,current.origin) || !connected(ctx,current.origin) || notice()?.id !== current.id) return;
      // Record uncertainty before publishing: even a crash between send and receipt must not reissue it.
      if (state === 'missing') current.missingAt = now();
      if (state === 'final') current.outcome = outcome;
      current[state] = 'unknown';
      writeJsonAtomicSync(noticePath,current);
      current[state] = await publish(ctx,current.origin,text,'assistant-upgrade:'+current.id+':'+state);
      if (notice()?.id === current.id) writeJsonAtomicSync(noticePath,current);
      audit.record('upgrade-report',{id:current.id,state,delivery:current[state]});
    } finally { reporting = false; }
  }

  /** @param {any} message @param {Origin} origin @param {string} [expectedKey] */
  function ownCard(message,{trigger},expectedKey) {
    const chat = message?.chat;
    return !!message?.key && (!expectedKey || message.key === expectedKey) && message.via === 'self' && message.sender?.self === true &&
      chat?.source === trigger.chat.source && chat.bot === trigger.chat.bot && chat.key === trigger.chat.key &&
      chat.ref?.id === trigger.chat.ref.id && chat.ref?.type === trigger.chat.ref.type &&
      chat.ref?.parent?.id === trigger.chat.ref.parent?.id && chat.ref?.rootMessageId === trigger.chat.ref.rootMessageId &&
      chat.parent === trigger.chat.parent && chat.rootMessage === trigger.chat.rootMessage;
  }

  /** RC.1 session-commands replies have no session attribution. Keep their
   * text/receipt intact. Only the exact, checked invocation may add a separate
   * session-owned card. Missing confirmation leaves text as the sole option.
   * @param {Origin} origin @param {Pending} entry @param {AbortSignal} signal */
  async function controls(origin,entry,signal) {
    const {sessionId,trigger} = origin;
    const native = ctx.get('assistantNativeIm');
    const input = native?.commandTrigger(sessionId);
    if (!native?.actionCard || input?.key !== trigger.key || input.command?.name !== 'upgrade' ||
        !['','check'].includes(input.command.rawInput.trim()) || route(capture(sessionId,input)) !== route(origin) ||
        !ctx.get('imConnector')?.list().some((/** @type {any} */ row)=>row.enabled &&
          row.platform === 'telegram' && row.satoriId === trigger.chat.bot && 'im-connector:'+row.id === trigger.chat.source) ||
        !connected(ctx,origin)) return;
    const token = randomBytes(12).toString('hex');
    const card = native.actionCard('确认本次停机升级？',[
      {id:'assistant-upgrade:run:'+token,label:'确认停机升级'},
      {id:'assistant-upgrade:cancel:'+token,label:'取消'}
    ]);
    const im = ctx.get('im');
    const result = await im.send(trigger.chat.key,card,{session:sessionId,quote:trigger.key,
      operationId:'assistant-upgrade:controls:'+trigger.key,signal});
    if (result.status === 'confirmed' && ownCard(result.message,origin) &&
        ownCard(im.history.get(result.message.key),origin,result.message.key)) {
      entry.card = {key:result.message.key,token,origin};
    }
  }

  /** DSH resolves the click's admitted chat and producing session from the
   * stored own message, not from the button payload. No fabricated commands.
   * @param {any} event */
  async function button(event) {
    const parsed = /^assistant-upgrade:(run|cancel):([a-f0-9]{24})$/u.exec(event.id ?? '');
    if (closed || !parsed || !event.session || !event.user?.id || !event.message?.key || !event.chat?.ref?.id) return;
    const [,action,token] = parsed;
    const key = route({sessionId:event.session,trigger:{key:event.message.key,chat:event.chat,sender:event.user}});
    const entry = plans.get(key), card = entry?.card;
    if (!entry?.plan || !card || card.token !== token || card.key !== event.message.key ||
        event.bot?.id !== card.origin.trigger.chat.bot || !ownCard(event.message,card.origin) ||
        !ownCard(ctx.get('im').history.get(card.key),card.origin,card.key) || !allowed(ctx,card.origin) ||
        !connected(ctx,card.origin)) return;
    audit.record('upgrade-button',{action,origin:card.origin});
    acknowledging++;
    try {
      let text;
      if (entry.expires <= now() || action === 'cancel') {
        plans.delete(key);
        text = entry.expires <= now() ? '确认已过期，请重新 /upgrade check。' : '已取消待确认的升级计划。';
      } else {
        // run() consumes the same plan as text, synchronously before its first await.
        text = await run(card.origin,entry.code,lifetime.signal);
      }
      if (!closed && allowed(ctx,card.origin) && connected(ctx,card.origin)) {
        await publish(ctx,card.origin,text,'assistant-upgrade:choice:'+token);
      }
    } finally { acknowledging--; }
  }

  /** @param {Origin} origin @param {AbortSignal} signal */
  async function check(origin,signal) {
    const key = route(origin);
    for (const [id,p] of plans) if (p.expires <= now()) plans.delete(id);
    plans.delete(key);
    if (plans.size >= 1024) return '待确认升级计划过多，请稍后重试。';
    const entry = {code:randomBytes(12).toString('hex'),expires:now()+TTL};
    plans.set(key,entry);
    // --sync is deliberately absent: old CLIs could switch the cache even with --dry-run.
    const result = await runner(cli,['upgrade','--dry-run','--check-target','--home',dshHome],60_000);
    if (plans.get(key) !== entry) return '本次预检已被替换或取消。';
    plans.delete(key);
    if (!result.ok && !closed && !signal.aborted && allowed(ctx,origin)) {
      return '无法核实精确升级计划。'+LOCAL;
    }
    const plan = result.ok && maintenancePlan(result.stdout);
    if (!plan && !closed && !signal.aborted && allowed(ctx,origin)) {
      const blocked=planRecord(result.stdout);
      if (blocked?.schema===1 && blocked.mode==='maintenance' && blocked.executable===false) {
        if (blocked.reason==='rust_toolchain_unavailable') return '本次需要从源码更新 CLI，维护环境无法使用 Cargo 或 rustc。服务未停止，请检查 Rust 工具链和服务 PATH。';
        if (blocked.reason==='cli_version_unknown') return '无法确认目标 CLI 版本，服务未停止，请核对升级来源。';
        if (blocked.reason==='assistant_tools_unavailable') return 'assistant 角色无法执行 Node 或 pnpm，请在本机核对部署工具路径。服务未停止。';
      }
    }
    if (!plan || closed || signal.aborted || !allowed(ctx,origin)) return '无法核实精确升级计划。'+LOCAL;
    const target = plan.target.kind === 'release' ? plan.target.tag+' '+plan.target.sha256?.slice(0,12)
      : (plan.target.kind === 'git' ? 'Git ' : '本地源码 ')+plan.target.commit?.slice(0,12);
    const genSuffix = plan.currentGenerationId ? '，当前代 '+plan.currentGenerationId : '';
    const cliNote=plan.cliMethod==='source' ? '将从源码更新 CLI 至 '+plan.cliVersion+'。' :
      plan.cliMethod==='release' ? '将使用发布版 CLI。' : plan.cliMethod==='none' ? 'CLI 无需更新。' : '';
    const text = '只读预检：当前助手 '+(plan.activeAssistant ?? '未记录')+genSuffix+'，目标 '+target+'。DSH '+plan.currentDsh+'，目标基线 '+plan.dshPin+'。'+cliNote;
    if (plan.source === 'private' && plan.target.kind !== 'local' && plan.currentDsh === plan.dshPin) {
      if (plan.change === 'current') return text+'已是目标版本，无需重复升级。';
      if (plan.change === 'docs') return text+'仅 Markdown 文档变化，无需部署。';
    }
    if (plan.target.kind === 'local') return text+'本地工作区可能包含未提交修改，须本机维护。请在本机执行 dsh-assistant upgrade。';
    if (!plan.unitRunning || (plan.source === 'private' && !plan.currentGenerationId)) {
      return text+'服务未运行或缺少当前代信息，须本机维护（在本机执行 dsh-assistant upgrade）。';
    }
    const pending = {...entry,expires:now()+TTL};
    plans.set(key,pending);
    const registered=ctx.get('assistantNativeIm')?.afterCommandReply?.(origin.sessionId,async (/** @type {string|undefined} */ status)=>{
      if (plans.get(key)!==pending) return;
      if (status!=='confirmed' || closed || signal.aborted || !allowed(ctx,origin) ||
          !connected(ctx,origin) || now()>=pending.expires) {
        plans.delete(key);
        return;
      }
      const ready={...pending,plan};
      plans.set(key,ready);
      try { await controls(origin,ready,signal); }
      catch { ctx.logger.warn('升级确认卡未获核实，请使用原命令文字确认。'); }
    });
    if (!registered) {
      plans.delete(key);
      return LOCAL;
    }
    return text+'\n'+WARNING+'确认请在 5 分钟内从原聊天发送 /upgrade confirm，取消用 /upgrade cancel。';
  }

  /** @param {Origin} origin @param {string} code @param {AbortSignal} signal */
  async function run(origin,code,signal) {
    const key = route(origin), entry = plans.get(key);
    if (!entry?.plan || entry.code !== code || entry.expires <= now()) return '确认码无效或已过期，请重新 /upgrade check。';
    plans.delete(key);
    if (launching || reporting) return '维护任务正在处理，请查询 /upgrade status。';
    launching = true;
    try {
      const previous = notice();
      // Keep the last unmatched notice until an independently confirmed new
      // request, and never replace a result that is still waiting for delivery.
      if (existsSync(journal) || await units() !== '' || (previous && !previous.final &&
          (!previous.missing || !Number.isSafeInteger(previous.missingAt) ||
           now() - Number(previous.missingAt) < RESULT_GRACE || resultFor(previous)))) {
        return '已有待处理升级或无法核实维护单元，请查询 /upgrade status。';
      }
      if (!(await runner('systemd-run',['--version'],10_000)).ok ||
          !(await runner('systemctl',['--user','is-active','dsh-assistant.service'],10_000)).ok) {
        return '无法核实独立升级单元或助手服务。'+LOCAL;
      }
      const id = randomBytes(12).toString('hex'), log = logPath(id);
      const ready = () => !closed && !signal.aborted && entry.expires > now() && !existsSync(journal) &&
        notice()?.id === previous?.id && (!previous || previous.final || !resultFor(previous)) &&
        allowed(ctx,origin) && connected(ctx,origin);
      if (!ready()) return LOCAL;
      const warning = await publish(ctx,origin,WARNING+'正在申请独立维护单元，原聊天可用 /upgrade status 查询。','assistant-upgrade:'+id+':start');
      if (warning !== 'confirmed' || !ready()) return '维护提醒未确认或授权已变化。'+LOCAL;
      mkdirSync(join(dshHome,'logs'),{recursive:true,mode:0o700});
      writeJsonAtomicSync(noticePath,{schema:1,id,origin});
      const forwardEnvKeys = ['PATH','PNPM_HOME','CARGO_HOME','RUSTUP_HOME','XDG_CONFIG_HOME','XDG_DATA_HOME','ASSISTANT_CONFIG_DIR'];
      if (entry.plan.source !== 'private' && env.DSH_ASSISTANT_MANAGED !== '1') {
        forwardEnvKeys.splice(2, 0, 'DSH_BIN');
      }
      const launched = await runner('systemd-run',[
        '--user','--unit=dsh-assistant-upgrade-'+id,'--collect',
        '--setenv=DSH_ASSISTANT_UPGRADE_LOG='+log,'--setenv=DSH_HOME='+dshHome,
        ...forwardEnvKeys
          .filter(k=>env[k]).map(k=>'--setenv='+k+'='+env[k]),
        '--property=StandardOutput=append:'+log,'--property=StandardError=append:'+log,
        '--',...(isAbsolute(cli) ? [cli] : ['/usr/bin/env','dsh-assistant']),
        'upgrade','--maintenance','--sync','--expect-target',JSON.stringify(entry.plan),'--home',dshHome
      ],15_000);
      audit.record('upgrade-submit',{id,accepted:launched.ok});
      return launched.ok ? '已提交维护单元，恢复后向原聊天回报。' : '未确认维护单元启动，请先查询 /upgrade status，不要重复提交。';
    } finally { launching = false; }
  }

  /** @param {any} invocation */
  async function handler({agent,rawInput,signal}) {
    try {
      const message = agent?.id && ctx.get('assistantNativeIm')?.commandTrigger(agent.id);
      if (!message?.addressed || message.command?.name !== 'upgrade' || message.command.rawInput !== rawInput ||
          closed || signal?.aborted || !isImAdmin(ctx,message,'upgrade')) {
        audit.record('upgrade-denied',{session:agent?.id});
        return {kind:'error',text:'仅限显式配置的 DSH IM 管理员。'+LOCAL};
      }
      const origin = capture(agent.id,message);
      if (!allowed(ctx,origin)) {
        audit.record('upgrade-denied',{session:agent.id});
        return {kind:'error',text:LOCAL};
      }
      const input = rawInput.trim();
      const confirmed = input === 'confirm';
      const action = confirmed ? 'confirm' : input || 'check';
      audit.record('upgrade-command',{action:['confirm','check','status','cancel'].includes(action) ? action : 'invalid',origin});
      if (['check','confirm','cancel'].includes(action)) {
        const id=JSON.stringify([route(origin),origin.trigger.key]);
        for (const [key,expires] of handled) if (expires<=now()) handled.delete(key);
        if (handled.has(id)) return {kind:'success',text:'该命令已处理，请用 /upgrade status 查询。'};
        if (handled.size>=4096) return {kind:'error',text:'维护命令过多，请稍后重试。'};
        handled.set(id,now()+TTL);
      }
      let text = USAGE;
      if (action === 'status') {
        const current = notice();
        if (current && route(current.origin) !== route(origin)) text = '当前聊天没有关联的维护通知。';
        else {
          text = (await progress(current)).text;
          if (closed || signal.aborted || !allowed(ctx,origin)) return {kind:'error',text:LOCAL};
          if (current?.final && current.final !== 'confirmed') text += ' 上次结果未确认送达，不自动重发。';
          if (current) text += ' 本机日志：$DSH_HOME/logs/upgrade-'+current.id+'.log';
        }
      } else if (action === 'cancel') {
        text = plans.delete(route(origin)) ? '已取消待确认的升级计划。' : '没有待确认的升级计划。';
      } else if (action === 'check') text = await check(origin,signal);
      else if (confirmed) {
        const pending = plans.get(route(origin));
        if (!pending?.plan) text='没有待确认的升级计划，请先发送 /upgrade check。';
        else if (!ctx.get('assistantNativeIm')?.afterCommandReply?.(origin.sessionId,async ()=>{ acknowledging--; })) text=LOCAL;
        else {
          acknowledging++;
          text=await run(origin,pending.code,signal);
        }
      }
      return {kind:'success',text};
    } catch {
      ctx.logger.warn('无法核实维护状态，请在本机检查。');
      return {kind:'error',text:'无法核实维护状态，请在本机检查，不要重复提交。'};
    }
  }
  return {handler,report,button,dispose(){closed=true;lifetime.abort();plans.clear();handled.clear();}};
}

/** @param {any} ctx @param {string} dshHome */
export function registerUpgradeCommand(ctx,dshHome) {
  const manager = createMaintenance(ctx,dshHome);
  ctx.inject(['commands'],(/** @type {any} */ scope) => {
    scope.commands.register({
      definitionId:'@junjiangao/assistant-startup/upgrade',name:'upgrade',recordInput:false,
      description:'管理员只读预检、确认停机维护或查询升级状态',handler:manager.handler
    });
  });
  ctx.on('im/button',(/** @type {any} */ event)=>{
    void manager.button(event).catch(()=>ctx.logger.warn('维护按钮的结果未确认，请核对 /upgrade status。'));
  },{global:true});
  ctx.effect(()=>{
    const timer = setInterval(()=>void manager.report().catch(()=>ctx.logger.warn('待核实维护通知，请检查本机状态。')),5_000);
    timer.unref();
    return ()=>{clearInterval(timer);manager.dispose();};
  },'assistant-startup: maintenance result');
}
