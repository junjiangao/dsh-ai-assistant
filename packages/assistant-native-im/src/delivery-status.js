import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { readJsonIfExists, writeJsonAtomicSync } from '@junjiangao/assistant-runtime/state-files';
import { preparePresented } from './presented-files.js';
import { ACCEPTED_WITHOUT_ID } from './receipt-codes.js';

const HANDLED = { kind:'handled', by:'assistant-im-delivery-status' };
const statusText = {
  ready:'待发送', pending:'正在投递', confirmed:'已送达', failed:'平台确认未送达',
  unavailable:'附件不可用，未发送', uncertain:'送达未知', partial:'部分送达', received:'人工核对已收到', discarded:'已放弃补发'
};
const done = new Set(['confirmed','received']);
const outcomes = new Set(['confirmed','failed','partial','uncertain']);
const maxReceipts = 160;

/** @typedef {import('./presented-files.js').Artifact} Artifact */
/** @typedef {{body?:string, artifact?:Artifact, attachment?:boolean, reason?:string, attempt:number, status:keyof typeof statusText}} Part */
/** @typedef {{id:string,sessionId:string,lane?:string,scopeKey?:string,origin:any,quote?:string,
 *  allQuotes?:boolean, parts:Part[], discarded?:boolean,lastRetry?:string}} Receipt */

/** Track only Assistant-owned final output. Every part is one native DSH
 * operation; the native host alone publishes, authorizes and generates a receipt.
 * Persist never-attempted and interrupted parts separately. A whole native
 * operation that returns partial/unknown must be checked, never replayed.
 * @param {any} ctx @param {(id:string,trigger:any)=>boolean} canNotify
 * @param {(event:any)=>boolean} [acceptCommand] */
export function installImDeliveryStatus(ctx, canNotify, acceptCommand=()=>true) {
  const home = ctx.assistantStartup?.config?.dshHome;
  const file = typeof home === 'string' ? join(home,'run','native-im-final-receipts.json') : undefined;
  const loaded = file ? readJsonIfExists(file) : [];
  /** @type {Map<string,Receipt>} */
  const receipts = new Map(Array.isArray(loaded) ? loaded.flatMap(row =>
    row && typeof row.id === 'string' && typeof row.sessionId === 'string' && row.origin?.chat?.key &&
    row.origin?.sender?.id && Array.isArray(row.parts) && row.parts.length &&
    row.parts.every((/** @type {any} */ part)=>part && Number.isSafeInteger(part.attempt) &&
      part.attempt>=0 && Object.hasOwn(statusText,part.status) && (done.has(part.status) ||
        row.discarded===true || typeof part.body==='string' || typeof part.artifact?.path==='string'))
      ? [[row.id,{...row,parts:row.parts.map((/** @type {Part} */ part)=>({...part,status:part.status==='pending' ? 'uncertain' : part.status}))}]] : []) : []);
  const active = new Set();

  function save() {
    if (!file) return;
    const rows = [...receipts.values()];
    const inFlight = rows.filter(row=>active.has(row.id));
    const others = rows.filter(row=>!active.has(row.id));
    writeJsonAtomicSync(file,[...inFlight,...others.slice(Math.max(0,others.length-(maxReceipts-inFlight.length)))]);
  }

  /** @param {Receipt} receipt */
  function destination(receipt) {
    if (canNotify(receipt.sessionId,receipt.origin)) return receipt.sessionId;
    if (!receipt.lane || !receipt.scopeKey) return;
    const successor=ctx.im.sessions?.get(receipt.lane);
    if (successor?.key===receipt.lane && successor.meta?.scopeKey===receipt.scopeKey &&
      canNotify(successor.sessionId,receipt.origin)) return successor.sessionId;
  }

  /** @param {Receipt} entry @returns {Part['status']} */
  function status(entry) {
    if (entry.discarded) return 'discarded';
    const outstanding=entry.parts.find(part=>!done.has(part.status));
    if (!outstanding) return entry.parts.some(part=>part.status==='received') ? 'received' : 'confirmed';
    return ['ready','failed'].includes(outstanding.status) && entry.parts.some(part=>done.has(part.status))
      ? 'partial' : outstanding.status;
  }

  /** @param {Receipt} entry @param {unknown} [referrer] */
  async function send(entry,referrer) {
    if (active.has(entry.id) || active.size>=maxReceipts || entry.discarded) return status(entry);
    active.add(entry.id);
    try {
      for (const [index,part] of entry.parts.entries()) {
        if (done.has(part.status)) continue;
        if (!['ready','failed'].includes(part.status) || (!part.body && !part.artifact)) break;
        if (!destination(entry)) break;
        let content=/** @type {any} */ (part.body);
        if(part.artifact) {
          const prepared=await preparePresented(ctx,entry.sessionId,part.artifact).catch(()=>undefined);
          if(!prepared || prepared.reason) {
            part.reason=prepared?.reason;
            part.status='unavailable';
            try { save(); } catch { /* no publication was attempted */ }
            break;
          }
          part.artifact.digest=prepared.digest;
          content=prepared.content;
        }
        const current=destination(entry);
        if (!current) break;
        const prev={...part};
        if (part.status==='failed') part.attempt++;
        part.status='pending';
        try { save(); }
        catch {
          Object.assign(part,prev);
          ctx.logger.warn('无法保存原生终稿分段投递意图，本段未发送。');
          break;
        }
        const options = {
          session:current, operationId:'assistant-final:' + entry.id + (index ? ':' + index : '') + ':' + part.attempt,
          ...((index===0 || entry.allQuotes) && entry.quote && ctx.im.history.get(entry.quote)?.chat.key===entry.origin.chat.key
            ? {quote:entry.quote} : {}),
          ...(index===0 && !part.artifact && referrer!==undefined ? {referrer} : {})
        };
        /** @type {Part['status']} */ let state = 'uncertain';
        try {
          const outcome = await ctx.im.send(entry.origin.chat.key,content,options);
          if (outcomes.has(outcome?.status)) state=outcome.status;
          // RC2 将平台错误作为字符串透传。只保存明确的受理标记，其他异常保持未知。
          if (entry.origin.chat.bot.startsWith('wecom:') && ['partial','uncertain'].includes(state) &&
              outcome?.error===ACCEPTED_WITHOUT_ID) part.reason='accepted';
        } catch { /* nothing here proves no publication */ }
        part.status=state;
        try { save(); }
        catch {
          part.status='uncertain';
          ctx.logger.warn('原生终稿分段回执未落盘，请人工核对；不会自动重发。');
          break;
        }
        if (state!=='confirmed') break;
        delete part.body;
        delete part.artifact;
      }
      // Confirmed bytes are no longer needed. Dropping them is optional, unlike
      // persisting the pending marker before a new native operation.
      try { save(); } catch { /* authoritative status was already committed */ }
      return status(entry);
    } finally { active.delete(entry.id); }
  }

  ctx.on('im/message', async (/** @type {any} */ event, /** @type {()=>any} */ next) => {
    const {message,source} = event;
    if (!message?.addressed || message.command?.name !== 'delivery') return next();
    if (!acceptCommand(event)) return {kind:'ignored'};
    const [sub = 'status', id, ordinal, action] = message.command.rawInput.trim().split(/\s+/u).filter(Boolean);
    const scope=ctx.get?.('assistantNativeIm')?.receiptScope?.(message);
    const items = [...receipts.values()].reverse().filter(r => source?.writable === true && (!r.scopeKey || scope===r.scopeKey) &&
      source.id === r.origin.chat.source && message.chat.key === r.origin.chat.key &&
      message.chat.bot === r.origin.chat.bot && message.sender?.id === r.origin.sender.id && destination(r)!==undefined);
    const reply = async (/** @type {string} */ text) => { await event.reply(text); return HANDLED; };
    const matching = id && /^[0-9a-f]{12,64}$/u.test(id) ? items.filter(row => row.id.startsWith(id)) : [];
    const r = id === undefined ? items.find(row=>!row.discarded && row.parts.some(part=>!done.has(part.status))) ?? items[0]
      : matching.length === 1 ? matching[0] : undefined;
    if (!r) return reply('当前入口没有匹配的助手终稿回执。任务结果使用 /task status。');
    const describe = () => {
      const code=r.id.slice(0,12);
      const lines=['【终稿投递状态】','• '+code+'：'+statusText[status(r)]];
      if (r.parts.length>1) r.parts.forEach((part,i)=>{
        const label=part.attachment || part.artifact ? '（附件）' : '';
        lines.push('  - 第 '+(i+1)+' 段'+label+'：'+statusText[r.discarded && !done.has(part.status) ? 'discarded' : part.status]);
      });
      const index=r.parts.findIndex(part=>!done.has(part.status));
      const part=r.parts[index];
      if (!r.discarded && part) {
        if (part.status==='unavailable') {
          lines.push(part.reason==='oversize' ? '附件超过单文件 10 MiB 限制，请压缩或拆分后重新提交。'
            : part.reason==='host' ? '无法核实附件的原执行主机或工作区，请在原会话重新提交。'
            : part.reason==='changed' ? '附件内容已变化，未补发。请确认版本后重新提交。'
            : part.reason==='inconsistent' ? '附件读取结果不一致，请等待文件写入完成后重新提交。'
            : '请检查原工作区中的文件是否仍可读取，再重新提交。');
        } else if (['partial','uncertain'].includes(part.status)) {
          if (part.reason==='accepted') lines.push('企业微信已受理，未返回消息编号，无法确认送达。');
          lines.push('不会自动重发。仅在核对第 '+(index+1)+' 段完整收到后使用 /delivery resolve '+code+' '+(index+1)+' received');
        } else if (file && ['ready','failed'].includes(part.status)) {
          lines.push('可用 /delivery retry '+code+' 从第 '+(index+1)+' 段续发。');
        }
      }
      lines.push('回执仅说明投递状态，后台任务结果请查看 /task status <任务编号>。');
      return lines.join('\n');
    };
    if (sub === 'status') {
      const pending=items.filter(row=>!row.discarded && row.parts.some(part=>!done.has(part.status)));
      if (!id && pending.length>1) {
        const details=pending.slice(0,10).map(row=>'• '+row.id.slice(0,12)+'：'+statusText[status(row)]);
        return reply('【当前入口待核对或续发（'+pending.length+' 笔）】\n'+details.join('\n')+
          '\n\n用法：/delivery status <核对码> 查看分段。');
      }
      return reply(describe());
    }
    if (active.has(r.id)) return reply(describe() + '。请等本次投递结算。');
    if (sub === 'retry') {
      const incomplete=r.parts.find(part=>!done.has(part.status));
      if (!file || r.discarded || !incomplete || !['ready','failed'].includes(incomplete.status)) {
        return reply(describe() + '。仅续发未尝试或明确未送达的分段；部分或未知请先核对。');
      }
      if (r.lastRetry === message.key) return reply(describe());
      const oldRetry=r.lastRetry;
      r.lastRetry=message.key;
      try { save(); }
      catch { r.lastRetry=oldRetry; return reply('无法保存补发意图，本次未发送。'); }
      await send(r);
      return reply(describe());
    }
    if (sub === 'resolve' && id !== undefined && ordinal && /^[1-9]\d*$/u.test(ordinal) && (action === 'received' || action === 'discard')) {
      const part=r.parts[Number(ordinal)-1];
      if (!file || r.discarded || !part || (action==='received' ? !['uncertain','partial'].includes(part.status) : done.has(part.status))) {
        return reply(describe() + '。该分段无需人工结算。');
      }
      const prev=structuredClone(r);
      if (action==='discard') {
        r.discarded=true;
        r.parts.forEach(item=>{delete item.body; delete item.artifact;});
      } else {
        part.status='received';
        delete part.body;
        delete part.artifact;
      }
      try { save(); }
      catch { receipts.set(r.id,prev); return reply('无法保存核对状态；没有发起重发。'); }
      return reply(describe() + '。没有发起重发。');
    }
    return reply('/delivery [status|retry] [核对码]，或 /delivery resolve <核对码> <段号> received|discard。');
  }, {global:true, prepend:true});

  /** @param {{sessionId:string,turn:number,trigger:any,text:string,files?:readonly Artifact[],quote?:string,referrer?:unknown}} input */
  async function publish({sessionId,turn,trigger,text,files=[],quote,referrer}) {
    if (!canNotify(sessionId,trigger)) return;
    const id = createHash('sha256').update(JSON.stringify([sessionId,turn,trigger.key])).digest('hex');
    const previous=receipts.get(id);
    if (previous) return status(previous);
    if (active.size>=maxReceipts) return 'failed';
    const {chat:c} = trigger;
    const origin = {
      key:trigger.key,
      chat:{
        key:c.key, bot:c.bot, source:c.source,
        ref:{
          id:c.ref.id,
          ...(c.ref.type ? {type:c.ref.type} : {}),
          ...(c.ref.parent ? {parent:{id:c.ref.parent.id,...(c.ref.parent.type ? {type:c.ref.parent.type} : {})}} : {}),
          ...(c.ref.rootMessageId ? {rootMessageId:c.ref.rootMessageId} : {})
        },
        ...(c.parent ? {parent:c.parent} : {}),
        ...(c.rootMessage ? {rootMessage:c.rootMessage} : {})
      },
      sender:{id:trigger.sender.id}
    };
    const record=ctx.im.sessions?.get(sessionId);
    // Use the adapter's existing Markdown-aware splitter, not an independent
    // presentation format. For platforms without this hook keep native sending.
    const telegram=origin.chat.bot.startsWith('telegram:') ? ctx.get?.('assistantTelegram') : undefined;
    const plan=text.trim() ? telegram?.splitFinal?.(text) ?? [text] : [];
    if (!plan.length && !files.length) return;
    const allQuotes=!!quote && ctx.get?.('assistantNativeIm')?.effectiveDisplay?.(trigger,{})?.anchor==='all';
    /** @type {Receipt} */ const r = {id,sessionId,origin,quote,allQuotes,
      parts:[...plan.map((/** @type {string} */ body)=>({body,attempt:0,status:'ready'})),
        ...files.map(artifact=>({artifact:{...artifact},attachment:true,attempt:0,status:'ready'}))],
      ...(record?.owner==='assistant-native-im' && typeof record.key==='string' && typeof record.meta?.scopeKey==='string'
        ? {lane:record.key,scopeKey:record.meta.scopeKey} : {})};
    receipts.set(id,r);
    if (receipts.size>200) {
      for (const [key] of receipts) {
        if (key!==id && !active.has(key)) receipts.delete(key);
        if (receipts.size<=180) break;
      }
    }
    return send(r,referrer);
  }
  return Object.assign(publish,{pendingCount:(/** @type {string} */ sessionId)=>
    [...receipts.values()].filter(row=>row.sessionId===sessionId && !row.discarded &&
      row.parts.some(part=>!done.has(part.status))).length});
}
