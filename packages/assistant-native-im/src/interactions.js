import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { h } from '@deepseek-ai/cordis-plugin-im-core';
import { readJsonIfExists, writeJsonAtomicSync } from '@junjiangao/assistant-runtime/state-files';

/** @typedef {{id:string,question:string,detail?:string,options?:{label:string,description?:string}[],multiSelect?:boolean,intent?:{kind:string,reject?:string}}} Question */
/** @typedef {{selected:string[],id:string,custom?:string}} Answer */
/** @typedef {{agent?:any,questions?:Question[],toolName?:string,callId?:string,reason?:string,displayReason?:{en?:string,zh?:string},signal?:AbortSignal,wait?:{callId:string,timed?:boolean}}} Request */
/** @typedef {{id:string,origin:any,sessionId:string,questions?:Question[],announcedSeq?:number}} Route */
/** @typedef {Route & {settle:(value:any)=>void,announced:boolean,card?:string}} Pending */
/** @typedef {Route & {questions:Question[],callId:string,expires:number,card?:string}} Continued */
const HANDLED = { kind:'handled', by:'assistant-im-interactions' };

/** A presentation/answerer for the existing DSH waterfalls; policy, audit and tool execution remain in DSH.
 * Only the sender of the claimed IM input may settle its request in that exact conversation.
 * @param {any} ctx
 * @param {(id:string)=>any} currentTrigger
 * @param {(id:string,trigger:any)=>boolean} canNotify
 * @param {ReturnType<typeof import('./late-question-delivery.js').installLateQuestionDelivery>} [answerLate]
 * @param {(event:any)=>boolean} [acceptCommand] */
export function installImInteractions(ctx, currentTrigger, canNotify, answerLate, acceptCommand=()=>true) {
  /** @type {Map<string,Pending>} */
  const pending = new Map();
  /** @type {Set<()=>void>} */
  const withdraw = new Set();
  let disposed = false;
  const dshHome = ctx.assistantStartup?.config?.dshHome;
  const file = typeof dshHome === 'string' ? join(dshHome,'run','native-im-question-routes.json') : undefined;
  const loaded = file ? readJsonIfExists(file) : [];
  /** @type {Map<string,Continued>} */
  const continued = new Map(Array.isArray(loaded) ? loaded.flatMap(row =>
    row && typeof row.id === 'string' && typeof row.callId === 'string' && typeof row.sessionId === 'string' &&
    row.origin?.chat?.source && row.origin?.chat?.key && row.origin?.sender?.id &&
    Array.isArray(row.questions) && row.questions.every((/** @type {Question} */ q) => !q.intent) &&
    row.expires > Date.now() ? [[row.id,row]] : []) : []);
  function save() {
    if (!file) return;
    const rows = [...continued.values()].filter(row => row.expires > Date.now()).slice(-200);
    writeJsonAtomicSync(file, rows);
  }
  /** @param {string} id */
  function forget(id) {
    if (continued.delete(id)) {
      try { save(); } catch { ctx.logger.warn('无法清理已结算的 IM 迟到提问路由。'); }
    }
  }

  /** @param {Request} req @param {()=>any} next @param {boolean} approval */
  function present(req, next, approval) {
    const sessionId = req.agent?.session?.id;
    const origin = sessionId ? currentTrigger(sessionId) : undefined;
    if (disposed || !origin || !canNotify(sessionId, origin) || !origin.sender?.id || !origin.chat?.source || req.signal?.aborted) return next();
    const timedCall = req.wait?.timed && !req.questions?.some(q => q.intent) ? req.wait.callId : undefined;
    if (req.wait?.timed && (!file || !timedCall)) return next();
    const id = randomBytes(6).toString('hex');
    const approvalCall = typeof req.callId === 'string' && req.callId ? '，首次调用 ID：' + req.callId : '';
    const prompt = approval ? [
      'DSH 审批：' + (req.toolName ?? ''),
      req.displayReason?.zh ?? req.displayReason?.en ?? req.reason ?? '',
      '批准本次请求涉及的全部调用（首个工具 ' + (req.toolName ?? '未提供') + approvalCall + '）。',
      '/answer ' + id + ' 1 批准全部；/skip ' + id + ' 拒绝。'
    ].filter(Boolean).join('\n') : renderQuestions(id, req.questions ?? []);
    if (!prompt || Array.from(prompt).length > 3200) return next();
    return publishAndWait({id, origin, sessionId, ...(approval ? {} : {questions:req.questions}), prompt, signal:req.signal, next, timedCall});
  }

  /** @param {{id:string,origin:any,sessionId:string,questions?:Question[],prompt:string,signal?:AbortSignal,next:()=>any,timedCall?:string}} opts */
  async function publishAndWait({id, origin, sessionId, questions, prompt, signal, next, timedCall}) {
    /** @type {(value:any)=>void} */ let settle = () => {};
    /** @type {Promise<any>} */ const answer = new Promise(resolve => { settle = resolve; });
    /** @type {Pending} */
    const entry = {id, origin, sessionId, questions, settle, announced: false};
    const timeout = setTimeout(() => settle(undefined), 15 * 60_000);
    timeout.unref?.();
    /** @param {AbortSignal|undefined} signal */
    const abort = (signal) => settle(signal?.reason ?? new Error('interaction was withdrawn'));
    const stop = () => { pending.delete(id); abort(signal); };
    withdraw.add(stop);
    signal?.addEventListener('abort', stop, {once:true});
    pending.set(id, entry);
    try {
      if (signal?.aborted) stop();
      else {
        void Promise.resolve().then(async () => {
          if (pending.get(id)!==entry || signal?.aborted || !canNotify(sessionId, origin)) return settle(undefined);
          const supportsButtons = ctx.imConnector?.list?.().some((/** @type {any} */ row) =>
            row.enabled && ['telegram','discord'].includes(row.platform) && row.satoriId===origin.chat.bot);
          const content = supportsButtons ? cardContent(id,prompt,questions) : prompt;
          const reply = await ctx.im.send(origin.chat.key, content, {
            session:sessionId, quote:origin.key, operationId:'assistant-im-interaction:' + id,
            ...(signal ? {signal} : {})
          });
          // A side-effect may be visible even if its receipt failed; fail closed unless verified sent.
          if (pending.get(id)!==entry || signal?.aborted || reply.status !== 'confirmed' ||
              !canNotify(sessionId,origin)) return settle(undefined);
          if (Number.isSafeInteger(reply.message?.seq) && reply.message.seq>0) entry.announcedSeq=reply.message.seq;
          if (questions && timedCall && file) {
            const route = {
              key:origin.key,
              chat:{source:origin.chat.source,key:origin.chat.key,bot:origin.chat.bot,ref:{id:origin.chat.ref.id,type:origin.chat.ref.type,
                  ...(origin.chat.ref.parent ? {parent:origin.chat.ref.parent} : {}),
                  ...(origin.chat.ref.rootMessageId ? {rootMessageId:origin.chat.ref.rootMessageId} : {})},
                ...(origin.chat.parent ? {parent:origin.chat.parent} : {}),...(origin.chat.rootMessage ? {rootMessage:origin.chat.rootMessage} : {})},
              sender:{id:origin.sender.id}
            };
            // Store just the origin + answer schema; DSH owns the actual question/late-answer projection.
            const schema = questions.map(q => ({id:q.id,question:'',multiSelect:!!q.multiSelect,
              options:q.options?.map(o => ({label:o.label}))}));
            const card = typeof reply.message?.key === 'string' ? reply.message.key : undefined;
            continued.set(id,{id,sessionId,origin:route,questions:schema,callId:timedCall,announcedSeq:entry.announcedSeq,
              ...(card === undefined ? {} : {card}),
              expires:Date.now()+7*86_400_000});
            try { save(); }
            catch { continued.delete(id); ctx.logger.warn('无法持久化 IM 迟到提问路由。'); }
          }
          if (typeof reply.message?.key==='string') entry.card=reply.message.key;
          entry.announced = true;
        }).catch(() => settle(undefined));
      }
      const value = await answer;
      if (value instanceof Error || signal?.aborted) {
        if (questions === undefined) return 'cancelled';
        throw value instanceof Error ? value : new Error('interaction was withdrawn');
      }
      if (value !== undefined) forget(id);
      return value === undefined ? next() : value;
    } finally {
      pending.delete(id);
      clearTimeout(timeout);
      withdraw.delete(stop);
      signal?.removeEventListener('abort', stop);
    }
  }

  ctx.on('approval/request', (/** @type {Request} */ req, /** @type {()=>any} */ next) =>
    present(req, next, true), {global:true, prepend:true});
  ctx.on('user-questions/request', (/** @type {Request} */ req, /** @type {()=>any} */ next) =>
    present(req, next, false), {global:true, prepend:true});
  ctx.effect(() => {
    const offDeleted = ctx.on('workspace/session-deleted', (/** @type {{sessionIds?:readonly string[]}} */ {sessionIds}={}) => {
      if (disposed || !Array.isArray(sessionIds) || !sessionIds.length) return;
      const deleted = new Set(sessionIds.filter(id => typeof id === 'string' && id));
      if (!deleted.size) return;
      let changed = false;
      for (const [id, row] of continued) {
        if (deleted.has(row.sessionId)) {
          continued.delete(id);
          changed = true;
        }
      }
      if (changed) {
        try { save(); } catch { ctx.logger.warn('无法清理已删除会话的 IM 迟到提问路由。'); }
      }
    }, {global:true});
    return () => { disposed=true; offDeleted?.(); for (const stop of withdraw) stop(); };
  }, 'assistant-im-interactions: dispose');

  /** @param {Continued} row */
  function mayContinue(row) {
    if (disposed || continued.get(row.id)!==row || row.expires<=Date.now()) return false;
    try {
      const session=ctx.get('sessions')?.get(row.sessionId);
      const view=session && ctx.get('sessionProjections')?.getProjections(session,['userQuestions'])?.values?.userQuestions;
      // Projection 未加载/不可查证时保留路由，由宿主 answer 最终裁决；
      // 已加载且活动问题为空或 callId 已结算时明确视为失效。
      if (!view || !Array.isArray(view.active)) return true;
      return view.active.some((/** @type {any} */ item)=>item.callId===row.callId &&
        (item.state==='continued' || item.state==='open'));
    } catch { return true; }
  }

  /** @param {Pending|Continued} p @param {any} value @param {()=>boolean} allowed */
  async function complete(p,value,allowed) {
    if (!allowed()) return false;
    if ('settle' in p) {
      if (!pending.delete(p.id)) return false;
      p.settle(value);
      forget(p.id);
      return true;
    }
    const service = ctx.get('userQuestions');
    if (!service || !mayContinue(p)) return false;
    try {
      const agent = await ctx.im.sessions.agent(p.sessionId);
      if (!allowed() || !mayContinue(p)) return false;
      const submit=()=>service.answer(agent,p.callId,value);
      if (!(answerLate ? answerLate(agent,p,submit) : submit())) return false;
      forget(p.id);
      return true;
    } catch (error) {
      if (/** @type {{code?:string}} */ (error)?.code === 'REPLY_QUEUED') { forget(p.id); return true; }
      return false;
    }
  }

  /** @param {any} event @param {Continued} row @param {string} text */
  async function buttonNotice(event, row, text) {
    if (typeof event.reply === 'function') {
      try { await event.reply(text); return; } catch {}
    }
    try { await ctx.im.send(row.origin.chat.key, text, {session:row.sessionId}); } catch {}
  }

  ctx.on('im/button', async (/** @type {any} */ event) => {
    const match = /^assistant-answer:([a-f0-9]{12}):(skip|[1-6])$/u.exec(event.id ?? '');
    if (!match) return;
    const [,id,choice]=match;
    const p=pending.get(id);
    if (p) {
      if (!p.announced || !p.card || event.session!==p.sessionId || event.message?.key!==p.card ||
          event.chat?.source!==p.origin.chat.source || !sameOrigin({
            chat:event.chat, sender:event.user
          },p.origin) || !canNotify(p.sessionId,p.origin)) return;
      const value=choice==='skip' ? skipAnswer(p) :
        p.questions===undefined ? (choice==='1' ? 'allowed-once' : undefined) : parseAnswers(p.questions,choice);
      if (value!==undefined && pending.delete(id)) {
        p.settle(value);
        forget(id);
      }
      return;
    }
    const row = continued.get(id);
    if (!row) {
      if (typeof event.reply === 'function') {
        try { await event.reply('该提问已失效、已结算或被取消，不能再回答；如仍需处理请回到原会话重新提问。'); } catch {}
      }
      return;
    }
    if (!event.chat || event.chat.source !== row.origin.chat.source ||
        !sameOrigin({chat:event.chat,sender:event.user},row.origin) ||
        !canNotify(row.sessionId,row.origin)) return;
    // 旧路由无卡片键、上游按钮事件缺少 message/session，或卡片不匹配时，
    // 无法核对原卡片归属，不接受按钮，仅提示回原入口使用命令。
    if (event.session !== row.sessionId || !event.message || !event.message.key ||
        !row.card || event.message.key !== row.card) {
      await buttonNotice(event,row,'无法核对原询问卡片，请使用原入口命令 /answer '+id+' 回答，或 /skip '+id+' 跳过。');
      return;
    }
    if (!mayContinue(row)) {
      forget(id);
      await buttonNotice(event,row,'该提问已失效、已结算或被取消，不能再回答；如仍需处理请回到原会话重新提问。');
      return;
    }
    const value = choice==='skip' ? skipAnswer(row) : parseAnswers(row.questions,choice);
    if (value === undefined) {
      await buttonNotice(event,row,'答案与原选项不符，请使用原入口命令按提问格式回答。');
      return;
    }
    const check = () => !disposed && event.chat?.source === row.origin.chat.source &&
      sameOrigin({chat:event.chat,sender:event.user},row.origin) && canNotify(row.sessionId,row.origin);
    if (await complete(row,value,check)) return;
    if (!mayContinue(row)) forget(id);
    await buttonNotice(event,row,'该提问已失效或原会话当前未接受此答复，请回到原会话核对或重新提问。');
  }, {global:true});

  ctx.on('im/message', async (/** @type {any} */ event, /** @type {()=>any} */ next) => {
    const {message,source} = event;
    const cmd = message?.command;
    if (!message?.addressed || !['answer','skip'].includes(cmd?.name)) return next();
    if (!acceptCommand(event)) return {kind:'ignored'};
    const input = cmd.rawInput.trim();
    const ref = input.match(/^\S+/u)?.[0] ?? '';
    const data = input.slice(ref.length).trimStart();
    function allowed(/** @type {Route} */ p) {
      return !disposed && source?.id === p.origin.chat.source && source?.writable === true &&
        sameOrigin(message,p.origin) && canNotify(p.sessionId,p.origin);
    }
    const matches = [
      ...[...pending.values()].filter(p => p.announced && allowed(p)),
      ...[...continued.values()].filter(p => !pending.has(p.id) && allowed(p) && mayContinue(p))
    ];
    const targets = cmd.name === 'skip' && (ref === 'all' || ref === '' && matches.length === 1)
      ? matches : matches.filter(p => p.id === ref);
    const reply = async (/** @type {string} */ text) => { await event.reply(text); return HANDLED; };
    if (ref === '' && matches.length > 1) {
      return reply('有多个待答项：' + matches.map(p => p.id).join('、') + '。请指定编号。');
    }
    if (!targets.length) return reply('此入口没有匹配的待答项。');
    if (cmd.name === 'skip') {
      if (data) return reply('用法：/skip <编号|all>');
      // DSH redelivers a pending command with the same per-chat sequence. Never
      // resolve a new request that was announced after this unqualified skip.
      if ((!ref || ref==='all') && targets.some(p=>!p.announcedSeq ||
          !Number.isSafeInteger(message.seq) || message.seq<=p.announcedSeq)) {
        return reply('无法确认待答项早于本次命令。请使用 /skip <编号> 指定。');
      }
      let count = 0;
      for (const p of targets) {
        if (await complete(p,skipAnswer(p),()=>allowed(p))) count++;
      }
      return reply('已跳过或拒绝 ' + count + ' 项。未结算项目可回原会话核对。');
    }
    const p = targets[0];
    const result = p.questions === undefined ? (data === '1' ? 'allowed-once' : undefined) : parseAnswers(p.questions,data);
    if (result === undefined) return reply('答案与原选项不符。请按提问中的格式填写，审批不能用自由文字批准。');
    return reply(await complete(p,result,()=>allowed(p)) ? '已交给原会话处理。' : '原会话当前未接受此答复；请先核对提问状态。');
  }, {global:true, prepend:true});

  /** Keep the original routed session until its live request or actually
   * continued native question settles; a Web answer may have closed it.
   * @param {string} sessionId */
  return function hasUnsettled(sessionId) {
    if ([...pending.values()].some(row=>row.sessionId===sessionId && canNotify(row.sessionId,row.origin))) return true;
    return [...continued.values()].some(row=>row.sessionId===sessionId && canNotify(row.sessionId,row.origin) && mayContinue(row));
  };
}

/** @param {Route} p */
function skipAnswer(p) {
  if (p.questions===undefined) return 'rejected';
  return {answers:p.questions.map(q=>({
    id:q.id,selected:q.intent?.kind==='approval' && q.intent.reject ? [q.intent.reject] : []
  }))};
}

/** @param {string} id @param {string} prompt @param {Question[]|undefined} questions */
function cardContent(id,prompt,questions) {
  if (questions && (questions.length!==1 || questions[0].multiSelect || !questions[0].options?.length ||
      questions[0].options.length>6 || questions[0].options.some(o=>Array.from(o.label).length>45))) return prompt;
  const labels=questions ? questions[0].options?.map(o=>o.label) ?? [] : ['仅允许一次'];
  const action=(/** @type {string} */ code, /** @type {string} */ label)=>
    h('button',{type:'action',id:'assistant-answer:'+id+':'+code},label);
  return h('message',h('p',prompt),h('button-group',
    ...labels.map((label,index)=>action(String(index+1),label)),
    action('skip',questions ? '跳过 / 拒绝' : '拒绝')));
}

/** @param {any} message @param {any} origin */
function sameOrigin(message, origin) {
  return message.chat?.key === origin.chat.key && message.chat?.bot === origin.chat.bot &&
    message.sender?.id === origin.sender.id;
}

/** @param {string} id @param {Question[]} questions */
function renderQuestions(id, questions) {
  if (!questions.length) return '';
  const rows = questions.map(q => [
    q.question, q.detail,
    (q.options ?? []).map((o, i) => (i + 1) + '. ' + o.label + (o.description ? '：' + o.description : '')).join('\n')
  ].filter(Boolean).join('\n'));
  const hint = questions.length > 1
    ? '按题目顺序，用 JSON 数组回答；选项用编号，多个选项用数组，自由文本用字符串，例如 [1,[1,2],"自定义"]。'
    : '有选项时使用编号（多选用逗号分隔），或输入自由文字（审批及计划复核除外）。';
  return [...rows, hint, '/answer ' + id + ' <答案>；/skip ' + id + ' 跳过。'].join('\n\n');
}

/** @param {Question[]} questions @param {string} raw @returns {{answers:Answer[]}|undefined} */
export function parseAnswers(questions, raw) {
  if (!raw || !questions.length) return;
  /** @type {any[]} */ let picks;
  if (questions.length > 1) {
    try {
      const value = JSON.parse(raw);
      if (!Array.isArray(value) || value.length !== questions.length) return;
      picks = value;
    } catch { return; }
  } else {
    const ids = questions[0].options?.length && /^\d+(?:,\d+)*$/u.test(raw) ? raw.split(',').map(Number) : null;
    picks = ids ? [ids] : [raw];
  }
  /** @type {Answer[]} */ const answers = [];
  for (const [i,q] of questions.entries()) {
    const value = picks[i];
    const choices = q.options ?? [];
    const fixed = q.intent?.kind === 'approval' || q.intent?.kind === 'plan-review';
    if (typeof value === 'string') {
      const label = choices.find(o => o.label === value)?.label;
      if (label !== undefined) answers.push({id:q.id, selected:[label]});
      else if (value.trim() && !fixed) answers.push({id:q.id, selected:[], custom:value});
      else return;
      continue;
    }
    const nums = Array.isArray(value) ? value : [value];
    if (!nums.length || nums.length > 1 && !q.multiSelect || new Set(nums).size !== nums.length ||
      nums.some(n => !Number.isSafeInteger(n) || n < 1 || n > choices.length)) return;
    answers.push({id:q.id,selected:nums.map(n => choices[n-1].label)});
  }
  return {answers};
}
