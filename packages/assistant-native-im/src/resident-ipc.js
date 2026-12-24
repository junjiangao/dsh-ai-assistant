import { randomUUID } from 'node:crypto';
import { decodeBytes, transferMedia } from './resident-media.js';
import { buttonFrame, replyFields } from './resident-interactions.js';

/** @typedef {import('./resident-buffer.js').Account} Account */
/** @typedef {ReturnType<typeof import('./resident-ingress.js').createResidentIngress>} Ingress */
/** @typedef {ReturnType<typeof import('./resident-ingress.js').createQQIngressTrial>} QQTrial */
/** @typedef {Parameters<Ingress['attach']>[1]} Endpoint */
/** @typedef {ReturnType<Ingress['attach']>} Link */
/** @typedef {import('node:child_process').ChildProcess | NodeJS.Process} Channel */
/** @typedef {{value:any, error?:never} | {error:{published:'unknown'|'no',parts?:any[]},value?:never}} Reply */

const protocol = 'dsh-resident/2';
const maxBytes = 256 * 1024;
const maxPending = 32;
/** @type {WeakMap<Ingress|QQTrial,Set<string>>} */
const boundGenerations=new WeakMap();
const failure = (/** @type {'no'|'unknown'} */ published)=>Object.assign(
  Error(published==='no' ? 'Resident IPC did not dispatch' : 'Resident IPC outcome is unknown'),{published});

const token = (/** @type {unknown} */ value)=>typeof value==='string' && value.length>0 && value.length<=512;
const locator = (/** @type {unknown} */ value)=>typeof value==='string' && value.length<=1580 &&
  /^r1\.[A-Za-z0-9_-]+$/u.test(value);
const identifier = (/** @type {unknown} */ value)=>typeof value==='string' && token(value) &&
  !/[\\/\u0000-\u001f\u007f]/u.test(value) && value.trim().length>0;
const parts = (/** @type {any} */ value)=>Array.isArray(value) ? value.filter(x=>identifier(x?.id)).slice(0,64)
  .map(({id,aliases,chat,referrer})=>({id,...(Array.isArray(aliases)?{aliases:aliases.filter(identifier).slice(0,64)}:{}),
    ...(chat ? {chat} : {}),...(referrer ? {referrer} : {})})) : [];

/** Bounded, inherited child_process IPC, not an independently reachable
 * service. A lost reply is unknown; neither side retransmits requests.
 * Each pipe belongs to one trusted worker. This is not a same-UID sandbox.
 * @param {Channel} channel @param {string} generation
 * @param {(cmd:string,body:any)=>Promise<any>} receive @param {()=>void} onClose
 * @param {number} timeoutMs */
function peer(channel,generation,receive,onClose,timeoutMs) {
  if (!/^[a-zA-Z0-9_-]{1,80}$/u.test(generation) || !channel.connected || typeof channel.send!=='function' ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs<1 || timeoutMs>120000) throw failure('no');
  // A routing slot and terminal state are owned by this pipe, not by the
  // generation identifier supplied in a message.
  let closed=false, inflight=0, last=0, sequence=0;
  /** @type {Map<number,{resolve:(value:any)=>void,reject:(reason:any)=>void,timer:NodeJS.Timeout}>} */
  const pending=new Map();
  function close() {
    if (closed) return;
    closed=true;
    channel.off('message',message);
    channel.off('disconnect',close);
    // Keep the error listener through IPC closure: child_process can emit
    // an error after disconnect while the last write callback settles.
    for (const {reject,timer} of pending.values()) {
      clearTimeout(timer);
      reject(failure('unknown'));
    }
    pending.clear();
    try {if (channel.connected) channel.disconnect?.();} catch { /* terminal pipe */ }
    onClose();
  }
  /** @param {any} value */
  function encode(value) {
    const encoded=JSON.stringify(value);
    if (Buffer.byteLength(encoded)>maxBytes) throw failure('no');
    return encoded;
  }
  /** @param {string} encoded */
  function write(encoded) {
    if (closed || !channel.connected) return close();
    try {channel.send?.(encoded,undefined,undefined,error=>{if(error)close();});}
    catch {close();}
  }
  /** @param {number} id @param {Reply} result */
  function reply(id,result) {
    try {write(encode([protocol,generation,id,'reply',result]));}
    // Request may have taken effect even though its reply is too large.
    catch {close();}
  }
  /** @param {unknown} encoded */
  function message(encoded) {
    if (closed) return;
    if (typeof encoded!=='string' || Buffer.byteLength(encoded)>maxBytes) return close();
    let frame;
    try {frame=JSON.parse(encoded);} catch {return close();}
    if (!Array.isArray(frame) || frame.length!==5 || frame[0]!==protocol || frame[1]!==generation ||
        !Number.isSafeInteger(frame[2]) || frame[2]<1 || typeof frame[3]!=='string') return close();
    const [, , id, cmd, body]=frame;
    if (cmd==='reply') {
      const work=pending.get(id);
      if (!work) return close();
      pending.delete(id);
      clearTimeout(work.timer);
      if (body && Object.hasOwn(body,'value') && !Object.hasOwn(body,'error')) return work.resolve(body.value);
      if (body?.error?.published==='no' || body?.error?.published==='unknown') {
        return work.reject(Object.assign(failure(body.error.published),{parts:parts(body.error.parts)}));
      }
      work.reject(failure('unknown'));
      return close();
    }
    // Incoming requests are strictly increasing on the ordered inherited
    // channel. A repeated frame never reaches a platform operation.
    if (id<=last || inflight>=maxPending) return close();
    last=id;
    inflight++;
    Promise.resolve().then(()=>receive(cmd,body)).then(
      value=>reply(id,{value:value??null}),
      error=>{
        const known=parts(error?.parts);
        return reply(id,{error:{published:!error?.parts?.length && error?.published==='no'?'no':'unknown',parts:known}});
      }
    ).finally(()=>{inflight--;});
  }
  channel.on('message',message);
  channel.once('disconnect',close);
  channel.on('error',close);
  return {
    close,
    alive:()=>!closed && channel.connected,
    /** @param {string} cmd @param {any} body */
    async call(cmd,body) {
      if (closed || !channel.connected || pending.size>=maxPending) throw failure('no');
      // Allocate the next number only after the local size gate succeeds.
      const id=sequence+1, msg=encode([protocol,generation,id,cmd,body]);
      sequence=id;
      return new Promise((resolve,reject)=>{
        const timer=setTimeout(close,timeoutMs).unref();
        pending.set(id,{resolve,reject,timer});
        write(msg);
      });
    }
  };
}

/**
 * @param {string} bot @param {any} target @param {any} input
 * @param {boolean} media @param {boolean} interactions @param {boolean} [decode] */
function transferSend(bot,target,input,media,interactions,decode=false) {
  const hasMedia=input?.file!==undefined || input?.album!==undefined;
  const chat=target?.chat;
  if (!identifier(chat?.id) || !input || (typeof input.text!=='string' && !(hasMedia && input.text===undefined)) ||
      (hasMedia && !media) || target.preview!==undefined || input.preview!==undefined ||
      (!interactions && ((input.buttons!==undefined && (!Array.isArray(input.buttons) || input.buttons.length)) ||
        target.referrer!==undefined || input.quote!==undefined)) ||
      Object.keys(input).some(k=>!['text','file','album','buttons','signal','quote','preview'].includes(k)) ||
      Object.keys(target).some(k=>!['chat','preview','referrer'].includes(k)) ||
      Object.keys(chat).some(k=>!['id','type','name','parent','rootMessageId'].includes(k))) throw failure('no');
  const {id,type}=chat;
  const threaded=type==='thread';
  if (!['group','direct','topic','thread'].includes(type) ||
      (threaded && (!chat.parent || !['direct','group','topic'].includes(chat.parent.type) || !identifier(chat.parent.id) ||
        !identifier(chat.rootMessageId))) || (type!=='thread' && (chat.parent!==undefined || chat.rootMessageId!==undefined)) ||
      (media && (bot.startsWith('wecom:') && threaded))) throw failure('no');
  const reply=interactions ? replyFields(bot,chat,target.referrer,input) : {fields:{}};
  return {target:{chat,...(target.referrer ? {referrer:target.referrer} : {})},
    input:{text:input.text ?? '',...reply.fields,...(hasMedia ? transferMedia(bot,input,decode) : {})}};
}

// QQ can only answer a resident-issued route, never a bare chat. Keep
// this wire projection separate from cards, generic quote and media modes.
/** @param {any} target @param {any} input */
function transferQQ(target,input) {
  const route=target?.referrer?.qqPassiveV1;
  const {id,type}=target?.chat ?? {};
  if (!identifier(id) || !['direct','group'].includes(type) ||
      typeof route!=='string' || !/^[0-9a-f-]{36}$/u.test(route) ||
      Object.keys(target.referrer).length!==1 || Object.keys(target).some(k=>!['chat','referrer'].includes(k)) ||
      !identifier(input?.operation) || input.operation.length>256 ||
      typeof input.text!=='string' || !input.text.trim() || Buffer.byteLength(input.text)>1800 ||
      Object.entries(input).some(([k,v])=>v!==undefined && !['text','operation','signal'].includes(k))) throw failure('no');
  return {target:{chat:{id,type},referrer:{qqPassiveV1:route}},input:{text:input.text,operation:input.operation}};
}

/** Hold resident platform clients in the parent. The worker gets neither
 * login credentials nor arbitrary filesystem/URL operations through IPC.
 * @param {Ingress} ingress @param {string} generation
 * @param {import('node:child_process').ChildProcess} child @param {number} [timeoutMs] */
export function bindResidentChild(ingress,generation,child,timeoutMs=30000) {
  return bindPipe(ingress,generation,child,timeoutMs,false);
}

/** Not an eligible production inventory. Both sides opt into this
 * separate QQ-only trial; do not widen bindResidentChild.
 * @param {QQTrial} ingress @param {string} generation
 * @param {import('node:child_process').ChildProcess} child @param {number} [timeoutMs] */
export function bindQQTrialChild(ingress,generation,child,timeoutMs=30000) {
  return bindPipe(ingress,generation,child,timeoutMs,true);
}

/** @param {Ingress|QQTrial} ingress @param {string} generation
 * @param {import('node:child_process').ChildProcess} child @param {number} timeoutMs @param {boolean} qq */
function bindPipe(ingress,generation,child,timeoutMs,qq) {
  const {accounts,payloadMode}=ingress.snapshot();
  const interactions=payloadMode==='bounded-interactions';
  const media=payloadMode==='bounded-media' || interactions;
  if (accounts.length>maxPending || (qq ? payloadMode!=='qq-passive-trial' ||
      accounts.some(a=>!/^qq:[0-9]+$/u.test(a.bot)) : payloadMode!=='text-only' && !media)) throw failure('no');
  const used=boundGenerations.get(ingress) ?? new Set();
  if (used.size>=4096 || used.has(generation)) throw failure('no');
  used.add(generation);
  boundGenerations.set(ingress,used);
  /** @type {Map<string,{link:Link,key:string}>} */
  const active=new Map();
  const link=peer(child,generation,async(cmd,body)=>{
    if (!link.alive() || !token(body?.bot) || !token(body?.key)) throw failure('no');
    if (cmd==='attach') {
      const account=accounts.find(x=>x.bot===body.bot && x.source===body.source && x.revision===body.revision);
      if (!account || active.has(account.bot)) throw failure('no');
      const key=body.key;
      const port=ingress.attach(generation,{
        account,
        ready:()=>link.alive() && active.get(account.bot)?.key===key,
        async accept(frame) {
          if ((frame.button && !interactions) || (frame.attachments?.length && !media)) throw failure('no');
          return await link.call('accept',{bot:account.bot,key,frame});
        },
        async status(value) {
          if (await link.call('status',{bot:account.bot,key,value})!==true) throw failure('unknown');
        }
      });
      active.set(account.bot,{link:port,key});
      return payloadMode;
    }
    const owned=active.get(body.bot);
    if (!owned || owned.key!==body.key) throw failure('no');
    if (cmd==='send') {
      const {target,input}=qq ? transferQQ(body.target,body.input) :
        transferSend(body.bot,body.target,body.input,media,interactions,true);
      const published=await owned.link.send(target,input);
      const receipt=parts(published);
      if (!receipt.length || receipt.length!==published.length ||
          ('album' in input && input.album && (receipt.length!==input.album.length || new Set(receipt.map(p=>p.id)).size!==receipt.length))) {
        if (qq) ingress.invalidate(generation);
        throw Object.assign(failure('unknown'),{parts:receipt});
      }
      return receipt;
    }
    if (cmd==='resource' && media && locator(body.id)) return owned.link.readResource(body.id);
    if (cmd==='stop') {
      await owned.link.stop();
      active.delete(body.bot);
      return true;
    }
    throw failure('no');
  },()=>{
    // Do not detach an unsettled generation. Its owner/receipts are for
    // reconciliation; mark an active child unavailable without touching a
    // different generation that is now responsible for the same accounts.
    try {
      const state=ingress.snapshot();
      if (state.generation===generation) {
        if (active.size || !state.paused || !state.drained) ingress.invalidate(generation);
        else ingress.fence(generation);
      }
    } catch { /* The resident may already be shutting down. */ }
  },timeoutMs);
  return {close:link.close,alive:link.alive};
}

/** In the worker, supply the parent's non-secret deployment inventory.
 * Both halves use residentBuild's native receipt + source checks.
 * @param {NodeJS.Process} channel @param {string} generation
 * @param {Account[]} accounts @param {number} [timeoutMs] */
export function residentWorkerPort(channel,generation,accounts,timeoutMs=30000) {
  return workerPipe(channel,generation,accounts,timeoutMs,false);
}

/** @param {NodeJS.Process} channel @param {string} generation
 * @param {Account[]} accounts @param {number} [timeoutMs] */
export function residentQQTrialPort(channel,generation,accounts,timeoutMs=30000) {
  if (!accounts.length || accounts.some(a=>!/^qq:[0-9]+$/u.test(a.bot))) throw failure('no');
  return workerPipe(channel,generation,accounts,timeoutMs,true);
}

/** @param {NodeJS.Process} channel @param {string} generation
 * @param {Account[]} accounts @param {number} timeoutMs @param {boolean} qq */
function workerPipe(channel,generation,accounts,timeoutMs,qq) {
  const inventory=accounts.map(({bot,source,revision})=>Object.freeze({bot,source,revision}));
  /** @type {Map<string,{endpoint:Endpoint,key:string,media:boolean,interactions:boolean}>} */
  const local=new Map();
  const ipc=peer(channel,generation,async(cmd,body)=>{
    const bound=local.get(body?.bot);
    if (!bound || bound.key!==body.key) throw failure('no');
    if (cmd==='status' && ['online','offline'].includes(body.value)) {
      if (body.value==='online' && !bound.endpoint.ready()) throw failure('no');
      await bound.endpoint.status?.(body.value);
      return true;
    }
    if (cmd==='accept' && bound.endpoint.ready()) {
      if (body.frame?.button) {
        if (!bound.interactions) throw failure('no');
        return await bound.endpoint.accept(buttonFrame(body.bot,body.frame));
      }
      if (body.frame?.attachments?.length && (!bound.media || body.bot.startsWith('wecom:') ||
          body.frame.attachments.some((/** @type {any} */ item)=>!locator(item.id)))) throw failure('no');
      return await bound.endpoint.accept(body.frame);
    }
    throw failure('no');
  },()=>{
    for (const {endpoint} of local.values()) endpoint.status?.('offline');
    local.clear();
  },timeoutMs);
  return {
    close:ipc.close,
    snapshot:()=>({accounts:inventory.slice(),preparedBytes:true}),
    /** @param {string} owner @param {Endpoint} endpoint @returns {Promise<Link>} */
    async attach(owner,endpoint) {
      const {bot,source,revision}=endpoint.account;
      if (owner!==generation || local.has(bot) || !inventory.some(x=>x.bot===bot &&
          x.source===source && x.revision===revision)) throw failure('no');
      const key=randomUUID();
      const current={key,endpoint,media:false,interactions:false};
      local.set(bot,current);
      try {
        const mode=await ipc.call('attach',{bot,source,revision,key});
        current.interactions=mode==='bounded-interactions';
        current.media=mode==='bounded-media' || current.interactions;
        if (qq ? mode!=='qq-passive-trial' : mode!=='text-only' && !current.media) throw failure('unknown');
      } catch (error) {local.delete(bot);throw error;}
      return {
        interactions:current.interactions,
        async send(target,input) {
          if (local.get(bot)?.key!==key || !endpoint.ready()) throw failure('no');
          input?.signal?.throwIfAborted();
          const request=qq ? transferQQ(target,input) : transferSend(bot,target,input,current.media,current.interactions);
          return await ipc.call('send',{bot,key,...request});
        },
        async readResource(id) {
          if (!current.media || !locator(id) || bot.startsWith('wecom:') ||
              local.get(bot)?.key!==key || !endpoint.ready()) throw failure('no');
          const result=await ipc.call('resource',{bot,key,id});
          if (result===null) return;
          return {body:decodeBytes(result.bytes),mime:result.mime};
        },
        async stop() {
          if (local.get(bot)?.key!==key) return;
          try {await ipc.call('stop',{bot,key});} finally {local.delete(bot);}
        }
      };
    }
  };
}
