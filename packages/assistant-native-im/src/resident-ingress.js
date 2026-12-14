import { openBuffer } from './resident-buffer.js';

/** @typedef {import('./resident-buffer.js').Account} Account */
/** @typedef {'online'|'offline'} Status */
/** @typedef {{account:Account,ready:()=>boolean,accept:(frame:any)=>Promise<any>,status?:(value:Status)=>void}} Endpoint */
/** @typedef {{start:()=>Promise<void>,stop:()=>Promise<void>,send:(target:any,input:any)=>Promise<any>,readResource?:(id:string)=>Promise<any>}} Client */
/** @typedef {{emit:(frame:any)=>Promise<unknown>,status:(value:Status)=>void,canInteract?:(chat:string,message:string)=>boolean}} Hooks */

const unavailable=()=>Object.assign(Error('Native transport generation is not active'),{published:'no'});

/** Protocol boundary, not a second IM host. Not selected by a production
 * profile. The caller owns credential routing, source readiness and the
 * business drain; this module only fences operations at the adapter seam.
 * @param {Parameters<typeof openBuffer>[0]} options */
export function createResidentIngress(options) {
  const accounts=options.accounts.map(({source,bot,revision})=>Object.freeze({source,bot,revision}));
  if (!accounts.length || new Set(accounts.map(a=>a.bot)).size!==accounts.length ||
      new Set(accounts.map(a=>a.source)).size!==accounts.length ||
      accounts.some(a=>!/^im-connector:.+/u.test(a.source) || !/^(?:telegram|wecom|discord):.+/u.test(a.bot) ||
        typeof a.revision!=='string' || !a.revision.trim())) throw Error('Incomplete native connector inventory');
  const buffer=openBuffer({...options,accounts});
  /** @type {Map<string,Client>} */
  const clients=new Map();
  /** @type {Map<string,Map<string,Endpoint>>} */
  const workers=new Map();
  /** @type {Set<string>} */
  const online=new Set(), pumping=new Set(), cards=new Set();
  /** @type {Set<Promise<unknown>>} */
  const accepted=new Set(), operations=new Set();
  /** @type {string|null} */
  let generation=null;
  let paused=true, forwarding=false, fenced=true, closed=false, failed=false;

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
            const ack=await endpoint.accept(row.frame);
            confirmed=ready(endpoint) && ack?.bot===bot && ack.source===endpoint.account.source && ack.eventId===eventId;
          }
        } catch { /* Keep the ambiguous record; never guess or resend. */ }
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
    if (frame.button) {
      // rc.1 interactions have no durable receive record. Only a live
      // message card issued on this uninterrupted generation can be used.
      const endpoint=generation && workers.get(generation)?.get(account.bot);
      const key=JSON.stringify([account.bot,frame.button.chat?.id,frame.button.message?.id]);
      if (paused || !endpoint || !ready(endpoint) || !cards.has(key)) return false;
      return track(accepted,async()=>{
        if (paused || !ready(endpoint)) return false;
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
  const snapshot=()=>({
    ...counts(),generation,paused,fenced,drained:fenced && !operations.size && !accepted.size,
    inflight:operations.size+accepted.size,accounts:accounts.slice(),online:!failed && online.size===accounts.length
  });
  return {
    snapshot,detach,
    /** @param {Account} account @param {(hooks:Hooks)=>Client} build */
    async start(account,build) {
      const bound=verify(account);
      const {bot}=bound;
      if (clients.has(bot)) throw unavailable();
      const client=build({
        emit:frame=>clients.get(bot)===client ? stage(bound,frame) : Promise.reject(unavailable()),
        canInteract:(chat,message)=>!paused && cards.has(JSON.stringify([bot,chat,message])),
        status:value=>{
          if (clients.get(bot)!==client) return;
          if (value==='online') online.add(bot); else online.delete(bot);
          if (generation) workers.get(generation)?.get(bot)?.status?.(value);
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
        /** @param {any} target @param {any} input */
        async send(target,input) {
          admit();
          return track(operations,async()=>{
            const parts=await client.send(target,input);
            if (!paused && input.buttons?.length && Array.isArray(parts)) {
              for (const part of parts) if (part?.id) {
                cards.add(JSON.stringify([bot,target.chat.id,part.id]));
                if (cards.size>1024) cards.delete(cards.values().next().value ?? '');
              }
            }
            return parts;
          });
        },
        /** @param {string} key */
        async readResource(key) {
          admit();
          return track(operations,async()=>client.readResource?.(key));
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
    /** @param {string} id @param {()=>boolean} [verifyOpen] */
    resume(id,verifyOpen=()=>true) {
      const group=workers.get(id);
      if (closed || !paused || !group || failed || online.size!==accounts.length ||
          (!fenced && id!==generation) || (fenced && (operations.size || accepted.size)) ||
          counts().uncertain || accounts.some(a=>!ready(group.get(a.bot)))) throw unavailable();
      // No await between checking every account and switching the sole owner.
      generation=id;
      paused=false;
      fenced=true;
      try {
        // Announce every mounted adapter before the supervisor's synchronous
        // open/readback. No protocol work may escape a failed inventory.
        for (const {bot} of accounts) group.get(bot)?.status?.(online.has(bot) ? 'online' : 'offline');
        if (verifyOpen()!==true || generation!==id || closed || paused || failed ||
            online.size!==accounts.length || accounts.some(a=>!ready(group.get(a.bot)))) throw unavailable();
      } catch (error) {
        pause();
        throw error;
      }
      fenced=false;
      forwarding=true;
      for (const {bot} of accounts) queueMicrotask(()=>pump(bot));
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
 * @param {ReturnType<typeof createResidentIngress>} ingress
 * @param {string} generation
 * @param {(account:Account)=>boolean} ready */
export function residentBuild(ingress,generation,ready) {
  /** @param {Hooks & {bot:string,source:string,ctx:any}} config */
  return function build({bot,source,ctx,emit,status}) {
    const account=ingress.snapshot().accounts.find(a=>a.bot===bot && a.source===source);
    if (!account) throw unavailable();
    /** @type {ReturnType<typeof ingress.attach>|undefined} */
    let bound;
    return {
      async start() {
        bound=ingress.attach(generation,{account,status,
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
            if (stored?.via==='platform' && stored.sender.self===false && admitted(ctx,stored) &&
                stored.key===key && stored.chat.bot===bot &&
                stored.chat.source===source && stored.chat.key===bot+'|'+frame.chat.id && stored.chat.ref.id===frame.chat.id &&
                stored.chat.ref.type===frame.chat.type && stored.thread?.id===frame.thread?.id &&
                stored.sender.id===frame.sender.id) return {source,bot,eventId};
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
