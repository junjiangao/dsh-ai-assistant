import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { writeJsonAtomicSync } from './json-store.js';
import { createDeviceProofStore } from './device-proof.js';
import { validPart } from './util.js';

/** @typedef {import('./protocol.js').ChannelAdapter} Adapter */
/** @typedef {import('./protocol.js').InboundEvent} Event */
/** @typedef {import('./device-proof.js').DeviceScope} Scope */
/** @typedef {import('./device-proof.js').DeviceProof} Proof */
/** @typedef {NonNullable<ReturnType<ReturnType<typeof createDeviceProofStore>['lookup']>>} Binding */
/** @typedef {{channel:string,account?:string,chatId?:string,threadId?:string}} Route */
/** @typedef {{sessionId:string,valid:()=>boolean}} Pending */
/** @typedef {{event:Event,body:string,binding:Binding,valid:()=>boolean,pending:Map<string,Pending>}} Frame */
/** @type {AsyncLocalStorage<Frame>} */
const verified = new AsyncLocalStorage();
const prefix = 'device-v1-';

/** A routing discriminator only; never use it as proof.
 * @param {{chatId?:string}|undefined} route @returns {route is {chatId:string}} */
export const isDeviceRoute = route => !!route?.chatId?.startsWith(prefix);

/** Never serialize a grant, put it on a platform event or infer it from a chat ID.
 * @param {Partial<Event>} event */
function frameFor(event) {
  const frame = verified.getStore();
  if (!frame || !frame.valid()) return;
  const original = frame.event;
  if ((event.text === original.text || event.text === frame.body) && !event.attachments?.length &&
    event.rawId === original.rawId && event.channel === original.channel &&
    event.account === original.account && event.userId === original.userId &&
    event.chatType === original.chatType && event.chatId === original.chatId &&
    event.threadId === original.threadId && event.callback?.data === original.callback?.data) return frame;
}

/** Permission changes require the unchanged, signed text, not a transform or attachment.
 * @param {Event} event */
export function verifiedDeviceFor(event) {
  const frame = frameFor(event);
  if (!frame || event.text !== frame.event.text || event.callback || event.attachments?.length) return;
  return { id:frame.binding.id, epoch:frame.binding.epoch };
}

/** Use the physical chat only for policy matching. Never read this field from a platform.
 * @param {Event} event */
export function devicePolicyChat(event) {
  return frameFor(event)?.binding.chatId;
}

/** Companion messages do not share a platform offset.
 * @param {Event} event */
export function isDeviceInput(event) {
  return verified.getStore()?.event.rawId === event.rawId;
}

/** Stage only at the actual prompt boundary. Recovered inputs have no live grant.
 * @param {Event} event @param {string} sessionId @param {string} requestId */
export function stageDevicePrompt(event,sessionId,requestId) {
  if (!verified.getStore()) return;
  const frame = frameFor(event);
  if (!frame) throw Error('设备授权已失效');
  frame.pending.set(requestId, {sessionId,valid:frame.valid});
}

/** Separate device inboxes even for two phones on the same account and topic.
 * The resident gateway can deposit terminal notices while the worker is down.
 * @param {{home:string,adapterFor:(id:string)=>Adapter|undefined,authorized:(route:Route,owner:string)=>boolean}} options */
export function createDeviceDelivery({home,adapterFor,authorized}) {
  const devices = createDeviceProofStore({home});
  /** @param {Binding} row */
  function current(row) {
    const adapter = adapterFor(row.channel);
    return !!adapter?.connectionId && (adapter.account ?? 'default') === row.account &&
      (!adapter.deviceChats || adapter.deviceChats.includes(row.chatId)) &&
      (row.chatType !== 'group' || !adapter.deviceGroups || adapter.deviceGroups.includes(row.chatId)) &&
      authorized(row,row.userId) && devices.active(row,{...row,connectionId:adapter.connectionId});
  }
  /** @param {Route} route @param {string} [owner] */
  function recipient(route,owner) {
    if (!isDeviceRoute(route)) return;
    const row = devices.lookup(route.chatId.slice(prefix.length));
    if (row && row.channel === route.channel && row.account === route.account &&
      row.threadId === route.threadId && (owner === undefined || owner === row.userId) && current(row)) return row;
  }
  /** @param {Binding} row */
  const inbox = row => join(home,'channels','device-inbox',row.id+'-'+row.epoch);
  /** @param {string} dir */
  const files = dir => existsSync(dir) ? readdirSync(dir).filter(item=>item.endsWith('.json')).sort() : [];
  /** @param {Route} route @param {string} text @param {import('./protocol.js').Button[][]} [buttons] */
  function deposit(route,text,buttons) {
    const row = recipient(route);
    if (!row) throw Error('没有有效的设备接收方');
    const dir = inbox(row);
    // Atomically publish separate records: gateway and worker never rewrite each other's messages.
    // Keep paginated reads moving forwards even if consecutive messages share a millisecond.
    const last = files(dir).at(-1);
    const sequence = Math.max(Date.now(), last ? Number(last.split('-')[0])+1 : 0);
    const id = sequence+'-'+randomUUID();
    writeJsonAtomicSync(join(dir,id+'.json'),{id,text,...(buttons?.length ? {buttons}:{})});
    for (const old of files(dir).slice(0,-200)) {
      try { unlinkSync(join(dir,old)); } catch { /* concurrent retention */ }
    }
    return {messageId:id};
  }
  /** @param {Scope & {cursor?:string|null}} event @param {Proof} proof */
  function readDevice(event,proof) {
    const row = devices.verify(event,proof,'read');
    if (!row || !current(row)) throw Error('设备请求不可用');
    const dir = inbox(row);
    const items = files(dir).filter(name=>!event.cursor || name > event.cursor+'.json')
      .slice(0,40).map(name=>JSON.parse(readFileSync(join(dir,name),'utf8')));
    if (!current(row)) throw Error('设备请求不可用');
    return {items,cursor:items.at(-1)?.id ?? event.cursor ?? null};
  }
  /** Virtual adapter is a whitelist, never a wrapper that can fall through to a raw
   * native reply, file upload, platform command, preview, edit or typing function.
   * @param {Adapter} adapter @returns {Adapter} */
  function escrow(adapter) {
    const {id,account='default'} = adapter;
    return {
      id,account,capabilities:{edit:false,streaming:false,typing:false,buttons:true,documentRetry:false},
      start:async()=>{},stop:async()=>{},probe:async()=>({ok:true,detail:'仅限已配对设备'}),
      send:async(chat,text,options)=>deposit({...chat,channel:id,account},text,options?.buttons),
      edit:async()=>{throw Error('设备收件箱仅接受新消息');}
    };
  }
  return {devices,current,recipient,readDevice,deposit,escrow};
}

/** @param {any} ctx
 * @param {Parameters<typeof createDeviceDelivery>[0] & {available:(admitted?:boolean)=>boolean,
 * maxChars:number,parse:(text:string)=>{name:string,args:string}|undefined,
 * dispatch:(event:Event)=>Promise<import('./protocol.js').IngestResult>}} options */
export function createDeviceGate(ctx,options) {
  const {devices,current,recipient,readDevice,escrow} = createDeviceDelivery(options);
  /** @type {Map<string,Pending>} */
  const pending = new Map();
  /** @type {WeakMap<object,{turn:number,valid:()=>boolean}>} */
  const running = new WeakMap();
  ctx.on('agent/pre-step',(/** @type {any} */ {agent,turn,messages},/** @type {()=>Promise<any>} */ next)=>{
    const session = agent?.session;
    if (!session || !Array.isArray(messages)) return next();
    const previous = running.get(session);
    if (previous && previous.turn === turn && !previous.valid()) return {kind:'reject'};
    for (const message of messages) {
      const id = message?.source?.rpcId;
      if (!['user','retry'].includes(message?.source?.kind) || typeof id !== 'string') continue;
      const grant = pending.get(id);
      if (!grant && !id.includes(prefix) && !options.adapterFor(id.split(':')[0]) &&
          !id.startsWith('retry:[')) continue;
      pending.delete(id);
      if (!grant || grant.sessionId !== session.id || !grant.valid()) return {kind:'reject'};
      running.set(session,{turn,valid:grant.valid});
    }
    return next();
  },{global:true,prepend:true});
  ctx.on('agent/inbox/discarded',(/** @type {any} */ {message})=>{pending.delete(message?.source?.rpcId);},{global:true});
  ctx.on('tools/execute',(/** @type {any} */ exec,/** @type {()=>Promise<any>} */ next)=>{
    const grant = running.get(exec.agent?.session);
    if (grant && !grant.valid()) throw Error('设备授权已失效');
    return next();
  },{global:true,prepend:true});
  ctx.on('session/event',(/** @type {object} */ session,/** @type {any} */ event)=>{
    if(event.type==='turn/end')running.delete(session);
  },{global:true});
  /** @param {Scope & {text?:string,callbackData?:string}} input @param {Proof} proof */
  async function submitDevice(input,proof) {
    const signed = Object.freeze({...input});
    const row = devices.verify(signed,proof,'submit');
    if (!row || !current(row) || !options.available() || !validPart(row.account) ||
      !validPart(row.channel) || !validPart(row.chatId) || (row.threadId !== undefined && !validPart(row.threadId))) return {status:'denied'};
    const {channel,account,userId,chatType,threadId,nonce} = row;
    const adapter = options.adapterFor(channel);
    const text = signed.text ?? '';
    const data = signed.callbackData;
    if (data !== undefined ? signed.text !== undefined || !data : !text.trim() || text.length>options.maxChars) return {status:'denied'};
    // Only the core's own deterministic /queue and /steer syntax may unwrap a signed prompt.
    const command = options.parse(text);
    const body = command && ['queue','steer'].includes(command.name) ? command.args : text;
    /** @type {Event} */
    const event = Object.freeze({channel,account,userId,chatType,chatId:prefix+row.id,threadId,text,
      kind:data ? 'callback':'message',...(data ? {callback:Object.freeze({id:nonce,data})}:{}),
      rawId:prefix+nonce,receivedAt:Date.now(),nextCursor:0});
    // A fence blocks new requests. A turn already leased by the draining worker
    // still needs a valid pairing and connection to finish its own work.
    const valid = ()=>options.available(true) && adapter===options.adapterFor(channel) && current(row);
    const result = await verified.run({event,body,binding:row,valid,pending},()=>options.dispatch(event));
    if (!valid()) return {status:'denied'};
    return {status:result.status};
  }
  return {escrow,recipient,
    /** @param {Partial<Event>} event */
    authorized:event=>!!frameFor(event),
    api:{
      /** @param {string} id @param {string} action */
      deviceChallenge:(id,action)=>options.available()?devices.challenge(id,action):undefined,
      submitDevice,
      /** @param {Scope & {cursor?:string|null}} event @param {Proof} proof */
      readDevice:(event,proof)=>{
        if (!options.available()) throw Error('设备请求不可用');
        return readDevice(event,proof);
      }
    }
  };
}
