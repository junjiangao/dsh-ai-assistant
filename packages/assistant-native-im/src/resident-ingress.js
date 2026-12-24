import { randomUUID } from 'node:crypto';
import { resourceReferences } from './resource-reference.js';
import { openBuffer } from './resident-buffer.js';
import { readMedia, stageMedia, verifyAttachments } from './resident-media.js';
import { buttonFrame, replyFields } from './resident-interactions.js';

/** @typedef {import('./resident-buffer.js').Account} Account */
/** @typedef {'online'|'offline'} Status */
/** @typedef {{account:Account,ready:()=>boolean,accept:(frame:any)=>Promise<any>,status?:(value:Status)=>void|Promise<void>}} Endpoint */
/** @typedef {{start:()=>Promise<void>,stop:()=>Promise<void>,send:(target:any,input:any)=>Promise<any>,readResource?:(id:string)=>Promise<any>,residentFileUpload?:boolean,confirmPassive?:(frame:any,admitted:boolean)=>void}} Client */
/** @typedef {{emit:(frame:any)=>Promise<unknown>,status:(value:Status)=>void,canInteract?:(chat:string,message:string)=>boolean}} Hooks */

const unavailable=()=>Object.assign(Error('Native transport generation is not active'),{published:'no'});

/** Protocol boundary, not a second IM host. Not selected by a production
 * profile. The caller owns credential routing, source readiness and the
 * business drain; this module only fences operations at the adapter seam.
 * @param {Parameters<typeof openBuffer>[0] & {payloadMode?:'text-only'|'bounded-media'|'bounded-interactions'}} options */
export function createResidentIngress(options) {
  return openIngress(options,false);
}

/** Isolated QQ-only proof. No generic client registration, IPC mode or
 * production inventory. The official adapter lives on the resident side.
 * @param {Parameters<typeof openBuffer>[0]} options */
export function createQQIngressTrial(options) {
  const {start,...control}=openIngress(options,true);
  return {...control,
    /** @param {Account} account @param {any} bot */
    async startQQ(account,bot) {
      const {qqPassiveClient}=await import('./resident-qq.js');
      return start(account,hooks=>qqPassiveClient(account,bot,hooks));
    }
  };
}

/** @param {Parameters<typeof createResidentIngress>[0]} options @param {boolean} qq */
function openIngress(options,qq) {
  const {payloadMode}=options;
  if (qq && payloadMode!==undefined) throw unavailable();
  const platform=qq ? /^qq:[0-9]+$/u : /^(?:telegram|wecom|discord):.+/u;
  const interactions=payloadMode==='bounded-interactions';
  const media=payloadMode==='bounded-media' || interactions;
  if (payloadMode!==undefined && payloadMode!=='text-only' && !media) throw unavailable();
  const accounts=options.accounts.map(({source,bot,revision})=>Object.freeze({source,bot,revision}));
  if (!accounts.length || new Set(accounts.map(a=>a.bot)).size!==accounts.length ||
      new Set(accounts.map(a=>a.source)).size!==accounts.length ||
      accounts.some(a=>!/^im-connector:.+/u.test(a.source) || !platform.test(a.bot) ||
        typeof a.revision!=='string' || !a.revision.trim())) throw Error('Incomplete native connector inventory');
  // Only the parent can resolve stable platform IDs. A replacement DSH
  // worker can read its own account's history during this resident lifetime;
  // restarting the resident deliberately invalidates these opaque routes.
  const resources=new Map(accounts.filter(a=>media && !a.bot.startsWith('wecom:'))
    .map(a=>[a.bot,resourceReferences(randomUUID(),JSON.stringify([a.bot,a.source,a.revision]))]));
  const buffer=openBuffer({...options,accounts});
  /** @type {Map<string,Client>} */
  const clients=new Map();
  /** @type {Map<string,Map<string,Endpoint>>} */
  const workers=new Map();
  /** @type {Set<string>} */
  const online=new Set(), pumping=new Set();
  /** @type {Map<string,{chat:any,actions:Set<string>,seen:Set<string>,expires:number}>} */
  const cards=new Map();
  let cardEpoch=0;
  /** @type {Set<Promise<unknown>>} */
  const accepted=new Set(), operations=new Set();
  /** @type {string|null} */
  let generation=null;
  let paused=true, forwarding=false, fenced=true, closed=false, failed=false, activating=false;

  /** @param {Account} account */
  function verify(account) {
    const known=accounts.find(a=>a.bot===account.bot);
    if (closed || !known || account.source!==known.source || account.revision!==known.revision) throw unavailable();
    return known;
  }
  /** @param {string} owner */
  function requireOwner(owner) {
    if (closed || !owner || owner!==generation) throw unavailable();
  }
  /** @param {Endpoint|undefined} endpoint */
  function ready(endpoint) {
    try {return endpoint?.ready()===true;} catch {return false;}
  }
  function pause() {
    paused=true;
    forwarding=false;
    cardEpoch++;
    cards.clear();
  }
  function fault() {
    failed=fenced=true;
    pause();
  }
  function counts() {
    const value=buffer.counts();
    if (value.uncertain) pause();
    return value;
  }
  const expiry=setInterval(()=>{try {counts();} catch {fault();}},Math.min(options.retentionMs,30000)).unref();
  /** @template T @param {Set<Promise<unknown>>} set @param {()=>Promise<T>} operation */
  async function track(set,operation) {
    const request=Promise.resolve().then(operation);
    set.add(request);
    try {return await request;} finally {set.delete(request);}
  }
  /** @param {string} bot */
  function pump(bot) {
    if (closed || !forwarding || !generation || pumping.has(bot)) return;
    const endpoint=workers.get(generation)?.get(bot);
    if (!endpoint || !ready(endpoint)) return pause();
    try {
      if (counts().uncertain) return;
      const row=buffer.take(bot);
      if (!row) return;
      pumping.add(bot);
      void track(accepted,async()=>{
        let confirmed=false;
        try {
          // An empty Satori listener list also resolves. Both sides of
          // receive must still belong to the same live native source.
          if (ready(endpoint)) {
            const eventId=row.frame.eventId ?? row.frame.id;
            if (media && row.frame.attachments?.length) {
              verifyAttachments(bot,row.frame);
              for (const attachment of row.frame.attachments) {
                const id=resources.get(bot)?.seal(attachment.id);
                if (!id) throw unavailable();
                attachment.id=id;
              }
            }
            const ack=await endpoint.accept(row.frame);
            confirmed=ready(endpoint) && ack?.bot===bot && ack.source===endpoint.account.source && ack.eventId===eventId;
            if (qq && confirmed) clients.get(bot)?.confirmPassive?.(row.frame,ack.message===bot+'|'+row.frame.id);
          }
        } catch { confirmed=false; /* Keep the ambiguous record; never guess or resend. */ }
        buffer.settle(row.seq,confirmed);
        if (!confirmed) pause();
      }).catch(fault).finally(()=>{
        pumping.delete(bot);
        pump(bot);
      });
    } catch {fault();}
  }
  /** @param {Account} account @param {any} frame */
  async function stage(account,frame) {
    if (closed || failed) throw unavailable();
    if (payloadMode) {
      if (frame.button && !interactions) return false;
      if (payloadMode==='text-only' && frame.attachments?.length) throw unavailable();
      if (media) verifyAttachments(account.bot,frame);
    }
    if (frame.button) {
      // rc.1 interactions have no durable receive record. Only a live
      // message card issued on this uninterrupted generation can be used.
      const endpoint=generation && workers.get(generation)?.get(account.bot);
      const key=JSON.stringify([account.bot,frame.button.chat?.id,frame.button.message?.id]);
      const card=cards.get(key);
      if (!forwarding || paused || fenced || !endpoint || !ready(endpoint) || !card || card.expires<=Date.now()) return false;
      if (interactions) {
        try {frame=buttonFrame(account.bot,frame);} catch {return false;}
        if (!card.actions.has(frame.button.id) || card.chat.id!==frame.button.chat.id ||
            card.chat.type!==frame.button.chat.type || card.chat.rootMessageId!==frame.button.chat.rootMessageId ||
            card.seen.size>=64 || card.seen.has(frame.eventId)) return false;
        // Reserve before crossing IPC. A lost callback response is not replayable.
        card.seen.add(frame.eventId);
      }
      return track(accepted,async()=>{
        if (paused || !ready(endpoint) || cards.get(key)!==card) return false;
        await endpoint.accept(frame);
        return true;
      });
    }
    // SQLite has committed before this resolves to getUpdates, HTTP or
    // Gateway Resume. DSH's independent receive ACK removes the row later.
    buffer.append(account,frame);
    queueMicrotask(()=>pump(account.bot));
  }
  /** @param {string} id */
  function detach(id) {
    if (id===generation) {
      requireOwner(id);
      if (!paused || !fenced || operations.size || accepted.size) throw unavailable();
      generation=null;
    }
    workers.delete(id);
  }
  /** @param {string} id */
  function beginResume(id) {
    const group=workers.get(id);
    if (closed || !paused || !group || failed || activating || online.size!==accounts.length ||
        (!fenced && id!==generation) || (fenced && (operations.size || accepted.size)) ||
        counts().uncertain || accounts.some(a=>!ready(group.get(a.bot)))) throw unavailable();
    // The claim is visible but grants neither platform output nor intake.
    activating=true;
    generation=id;
    paused=false;
    fenced=true;
    return group;
  }
  /** @param {string} id @param {Map<string,Endpoint>} group */
  function finishResume(id,group) {
    if (generation!==id || closed || paused || failed || online.size!==accounts.length ||
        counts().uncertain || accounts.some(a=>!ready(group.get(a.bot)))) throw unavailable();
    fenced=false;
    forwarding=true;
    for (const {bot} of accounts) queueMicrotask(()=>pump(bot));
  }
  const snapshot=()=>({
    ...counts(),generation,paused,fenced,payloadMode:qq ? 'qq-passive-trial' : payloadMode,drained:fenced && !operations.size && !accepted.size,
    inflight:operations.size+accepted.size,accounts:accounts.slice(),online:!failed && online.size===accounts.length
  });
  return {
    snapshot,detach,belongsTo:buffer.belongsTo,
    /** @param {Account} account @param {(hooks:Hooks)=>Client} build */
    async start(account,build) {
      const bound=verify(account);
      const {bot}=bound;
      if (clients.has(bot)) throw unavailable();
      const client=build({
        emit:frame=>clients.get(bot)===client ? stage(bound,frame) : Promise.reject(unavailable()),
        canInteract:(chat,message)=>forwarding && (cards.get(JSON.stringify([bot,chat,message]))?.expires ?? 0)>Date.now(),
        status:value=>{
          if (clients.get(bot)!==client) return;
          if (value==='online') online.add(bot); else online.delete(bot);
          if (generation) {
            try {
              void Promise.resolve(workers.get(generation)?.get(bot)?.status?.(value)).catch(fault);
            } catch {fault();}
          }
        }
      });
      clients.set(bot,client);
      try {await client.start();}
      catch (error) {
        online.delete(bot);
        await client.stop().catch(fault);
        clients.delete(bot);
        throw error;
      }
    },
    /** Bind a standby to this process only. No read/write/receive is
     * possible until all endpoints are verified in resume().
     * @param {string} id @param {Endpoint} endpoint */
    attach(id,endpoint) {
      const account=verify(endpoint.account);
      const {bot}=account;
      const client=clients.get(bot);
      const group=workers.get(id) ?? new Map();
      if (!id || !client || group.has(bot) || generation===id) throw unavailable();
      group.set(bot,endpoint);
      workers.set(id,group);
      function admit() {
        if (closed || failed || fenced || generation!==id || workers.get(id)?.get(bot)!==endpoint ||
            !ready(endpoint) || clients.get(bot)!==client) throw unavailable();
      }
      return {
        interactions,
        /** @param {any} target @param {any} input */
        async send(target,input) {
          admit();
          const epoch=cardEpoch;
          return track(operations,async()=>{
            if (payloadMode && (target.preview!==undefined || input.preview!==undefined ||
                (!interactions && (input.buttons?.length || target.referrer || input.quote)) ||
                (!media && (input.file || input.album)))) throw unavailable();
            if (interactions) {
              if (input.buttons?.length && (paused || epoch!==cardEpoch)) throw unavailable();
              replyFields(bot,target.chat,target.referrer,input);
              target={chat:target.chat,...(target.referrer ? {referrer:target.referrer} : {})};
            }
            if (media && (input.file || input.album)) {
              if (bot.startsWith('wecom:') && client.residentFileUpload!==true) throw unavailable();
              return stageMedia(input,prepared=>client.send(target,prepared));
            }
            if (qq) {
              if (!online.has(bot) || counts().uncertain) throw unavailable();
              try {return await client.send(target,input);}
              catch (error) {
                if (/** @type {any} */ (error)?.published!=='no') fault();
                throw error;
              }
            }
            const parts=await client.send(target,input);
            if (!paused && epoch===cardEpoch && input.buttons?.length && Array.isArray(parts)) {
              // Both protocol adapters put controls on the final text chunk.
              for (const part of interactions ? parts.slice(-1) : parts) if (part?.id) {
                cards.set(JSON.stringify([bot,target.chat.id,part.id]),{chat:target.chat,
                  actions:new Set(input.buttons.map((/** @type {any} */ b)=>b.id)),seen:new Set(),
                  expires:Date.now()+(interactions ? 15*60000 : 3600000)});
                if (cards.size>1024) cards.delete(cards.keys().next().value ?? '');
              }
            }
            return parts;
          });
        },
        /** @param {string} key */
        async readResource(key) {
          admit();
          const locator=payloadMode ? resources.get(bot)?.open(key) : key;
          if (!locator) throw unavailable();
          return track(operations,async()=>{
            const result=await client.readResource?.(locator);
            return media ? readMedia(result) : result;
          });
        },
        async stop() {
          const current=workers.get(id);
          if (current?.get(bot)!==endpoint) return;
          // A DSH fiber owns one endpoint, not the coordinator's generation
          // fence. Keep the drained generation observable through teardown.
          if (generation===id && (!paused || !fenced || operations.size || accepted.size)) fault();
          current.delete(bot);
        }
      };
    },
    /** @param {string} id */
    pause(id) {requireOwner(id);pause();},
    /** Uncertain owner: prohibit new requests immediately, without
     * cancelling an already published operation. @param {string} id */
    fence(id) {requireOwner(id);pause();fenced=true;},
    /** A lost active worker is different from intentional fencing. Keep
     * its generation and block automatic reassignment. @param {string} id */
    invalidate(id) {requireOwner(id);fault();},
    /** @param {string} id */
    async waitAccepted(id) {
      requireOwner(id);
      if (!paused) throw unavailable();
      await Promise.allSettled(accepted);
      requireOwner(id);
      if (!paused || failed || counts().uncertain) throw unavailable();
    },
    /** @param {string} id */
    async drain(id) {
      requireOwner(id);
      if (!paused) throw unavailable();
      fenced=true;
      await Promise.allSettled([...operations,...accepted]);
      requireOwner(id);
      if (!paused || failed || counts().uncertain) throw unavailable();
    },
    /** Same-process compatibility. @param {string} id @param {()=>boolean} [verifyOpen] */
    resume(id,verifyOpen=()=>true) {
      const group=beginResume(id);
      try {
        for (const {bot} of accounts) {
          const reported=group.get(bot)?.status?.('online');
          if (typeof reported?.then==='function') {
            void Promise.resolve(reported).catch(fault);
            throw unavailable(); // asynchronous endpoints must use resumeVerified()
          }
        }
        if (verifyOpen()!==true) throw unavailable();
        finishResume(id,group);
      } catch (error) {pause(); throw error;}
      finally {activating=false;}
    },
    /** Keep intake and platform sends fenced until all worker LIVE status
     * replies and a supervisor's host readback have arrived.
     * @param {string} id @param {()=>boolean|Promise<boolean>} verifyOpen */
    async resumeVerified(id,verifyOpen) {
      const group=beginResume(id);
      try {
        const reported=await Promise.allSettled(accounts.map(async({bot})=>group.get(bot)?.status?.('online')));
        if (reported.some(item=>item.status==='rejected')) throw unavailable();
        if (paused || failed || closed || generation!==id || await verifyOpen()!==true) throw unavailable();
        finishResume(id,group);
      } catch (error) {pause(); throw error;}
      finally {activating=false;}
    },
    async close() {
      if (closed) return;
      closed=fenced=true;
      pause();
      clearInterval(expiry);
      await Promise.allSettled([...operations,...accepted]);
      const stopped=await Promise.allSettled([...clients.values()].map(client=>client.stop()));
      if (stopped.some(result=>result.status==='rejected')) throw Error('Native transport release is unconfirmed');
      buffer.close();
    }
  };
}

/** An explicit alternative build callback for registerNativePlatform, never
 * a fallback to direct login. Provisioning must supply a fresh host lifecycle
 * fence (including live Satori listener and connector revision) separately.
 * @param {{snapshot:()=>{accounts:Account[],preparedBytes?:boolean},
 *   attach:(id:string,endpoint:Endpoint)=>ReturnType<ReturnType<typeof createResidentIngress>['attach']> |
 *    Promise<ReturnType<ReturnType<typeof createResidentIngress>['attach']>>}} ingress
 * @param {string} generation
 * @param {(account:Account)=>boolean} ready */
export function residentBuild(ingress,generation,ready) {
  /** @param {Hooks & {bot:string,source:string,ctx:any}} config */
  return function build({bot,source,ctx,emit,status}) {
    const snapshot=ingress.snapshot();
    const account=snapshot.accounts.find(a=>a.bot===bot && a.source===source);
    if (!account) throw unavailable();
    /** @type {Awaited<ReturnType<typeof ingress.attach>>|undefined} */
    let bound;
    return {
      preparedBytes:snapshot.preparedBytes===true,
      get interactions() {return bound?.interactions===true;},
      async start() {
        bound=await ingress.attach(generation,{account,status,
          async accept(frame) {
            await emit(frame);
            if (frame.button) return;
            // Proposed host extension, not a stock rc.1 API. The transport
            // must stay held without an exact durable event receipt.
            const im=ctx.get('im');
            const eventId=frame.eventId ?? frame.id;
            const receipt=im?.getReceivedEvent?.(bot,eventId);
            if (!Number.isSafeInteger(receipt?.receivedAt)) return;
            // rc.1 also remembers ignored and oversized events. Settling
            // staging is not a claim that a command or agent ran.
            if (receipt.message===undefined) return {source,bot,eventId};
            const key=bot+'|'+frame.id;
            if (receipt.message!==key) return;
            const stored=im.history.get(key);
            const {admitted}=await import('./routing.js');
            // Adapter fibers are not injected with IM services. Resolve the
            // optional capabilities through Cordis, then recheck live policy.
            const imConnector=ctx.get('imConnector');
            if (bot.startsWith('qq:') && (!frame.referrer?.qqPassiveV1 ||
                frame.referrer.qqPassiveV1!==stored?.referrer?.qqPassiveV1)) return;
            if (stored?.via==='platform' && stored.sender.self===false && imConnector && admitted({im,imConnector},stored) &&
                stored.key===key && stored.chat.bot===bot &&
                stored.chat.source===source && stored.chat.key===bot+'|'+frame.chat.id && stored.chat.ref.id===frame.chat.id &&
                stored.chat.ref.type===frame.chat.type && stored.chat.ref.rootMessageId===frame.chat.rootMessageId &&
                stored.chat.ref.parent?.id===frame.chat.parent?.id &&
                stored.sender.id===frame.sender.id) return {source,bot,eventId,...(bot.startsWith('qq:') ? {message:key} : {})};
          },
          ready:()=>ready(account) && typeof ctx.get('im')?.getReceivedEvent==='function' &&
            ctx.get('im')?.sources.get(source)?.bot===bot &&
            ctx.get('imConnector')?.list().some((/** @type {any} */ row)=>row.enabled && row.externalTransport===true &&
              row.satoriId===bot && 'im-connector:'+row.id===source)});
      },
      async stop() {await bound?.stop(); bound=undefined;},
      /** @param {any} target @param {any} input */
      async send(target,input) {
        if (!bound) throw unavailable();
        return bound.send(target,input);
      },
      /** @param {string} key */
      async readResource(key) {
        if (!bound) throw unavailable();
        return bound.readResource(key);
      }
    };
  };
}
