import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { Adapter, ElementRegistry, PartialSendError, PlatformError, Status, createThreadChat, h, normalize, splitDirectives } from '@deepseek-ai/cordis-plugin-im-core';
import z from '@deepseek-ai/schemastery';
import { resourceReferences } from './resource-reference.js';
import { ACCEPTED_WITHOUT_ID } from './receipt-codes.js';

export { z };

const media = {img:'image', file:'file', audio:'audio', video:'video'};

/** Convert physical transport receipts to native Satori receipts, without inventing ids.
 * @param {any} value @param {any} [chat] */
function partsOf(value, chat) {
  const values = Array.isArray(value) ? value : [value];
  return values.filter(part => typeof part?.id === 'string' && part.id.trim())
    .map(part => ({id:part.id, kind:'message', time:Date.now(),
      ...((part.chat ?? chat) ? {chat:part.chat ?? chat} : {}),
      ...(part.aliases?.length ? {aliases:part.aliases} : {}),
      ...(part.referrer === undefined ? {} : {referrer:part.referrer})}));
}

/** A connector owns provisioning, credentials and admission. Only wire its platform protocol here. */
/** @param {any} ctx @param {{platform:string,buttons?:boolean,albums?:boolean,options:any,build:(options:any)=>any,externalBuild?:(options:any)=>any}} plugin */
export function registerNativePlatform(ctx, {platform, buttons = false, albums = false, options, build, externalBuild}) {
  // The three adapters may choose different text limits. Satori lowers rich elements through
  // its shared registry, while each transport remains responsible for platform chunk sizes.
  const elements = /** @type {any} */ (new ElementRegistry());
  elements.register('text', (/** @type {any} */ el) => el.attrs.content);
  elements.register('p', (/** @type {any} */ el, /** @type {any} */ render) => [...render.render(el.children), '\n\n']);
  elements.register('br', () => '\n');
  for (const [tag, kind] of Object.entries(media)) {
    elements.register(tag, (/** @type {any} */ el, /** @type {any} */ render) => {
      // rc.1 im_send_file encodes image filenames as alt, including for
      // data URLs. Do not treat arbitrary descriptive alt text as a path.
      const {src,alt,mime} = el.attrs;
      const name = el.attrs.name || (tag === 'img' && typeof alt === 'string' &&
        /^[^\\/\u0000-\u001f]+\.(?:png|jpe?g|gif|webp)$/iu.test(alt) ? alt : undefined);
      return {tag,resource:render.resource(kind,src,{name,mime})};
    });
  }
  if (buttons) {
    elements.register('button-group', (/** @type {any} */ el, /** @type {any} */ render) => render.render(el.children));
    elements.register('button', (/** @type {any} */ el, /** @type {any} */ render) => {
      const label = render.text(el.children).trim();
      const {id,type,data} = el.attrs;
      if (type !== 'action' || !label || typeof id !== 'string' || !id) return label;
      return {action:{id,label,...(typeof data === 'string' ? {data} : {})}};
    }, {variants:['action','inline']});
  }
  const textMode = {
    id:'assistant-platform',elements,limits:{},
    /** @param {any[]} nodes */
    assemble(nodes) {
      /** @type {any[]} */
      const drafts = [];
      let text = '';
      const actions = [];
      for (const node of nodes) {
        if (typeof node === 'string') text += node;
        else if (node?.action) actions.push(node.action);
        else if (node?.resource) {
          drafts.push({text:text.trim(), ...node});
          text = '';
        }
      }
      if (text.trim() || drafts.length === 0) drafts.push({text:text.trim()});
      if (actions.length) Object.assign(drafts.at(-1),{buttons:actions});
      // Only group adjacent media in one native publication. A second IM
      // operation, interleaved prose or buttons must not change ownership.
      if (albums && !actions.length && drafts.length > 1 && ['img','video'].includes(drafts[0].tag) &&
          drafts.every(item=>item.tag===drafts[0].tag && item.text.length<=1024)) {
        const groups=[];
        for (let i=0;i<drafts.length;i+=10) {
          const album=drafts.slice(i,i+10);
          groups.push(album.length===1 ? album[0] : {album});
        }
        return groups;
      }
      return drafts;
    },
    /** @param {any} prepared */
    serialize({draft,resolved}) {
      if (draft.album) return {album:draft.album.map((/** @type {any} */ item)=>({
        kind:item.tag,caption:item.text,...resolved.get(item.resource)?.extra
      }))};
      return {text:draft.text,
        ...(draft.buttons ? {buttons:draft.buttons} : {}),
        ...(draft.resource ? {file:{kind:draft.tag, ...resolved.get(draft.resource)?.extra}} : {})};
    }
  };

  class NativeTransport extends Adapter {
    modes = {platform:textMode};
    modeOrder = ['platform'];
    /** @param {any} parent @param {string} rootMessageId @param {string} [name] */
    threadChat(parent,rootMessageId,name) {
      if (platform!=='telegram' || !['direct','group'].includes(parent?.type) ||
          !/^[1-9]\d{0,19}$/u.test(rootMessageId)) return;
      return createThreadChat(parent,rootMessageId,name);
    }
    /** @type {Map<string,string>} */
    resources = new Map();
    /** @type {Set<Promise<unknown>>} */
    admitted = new Set();
    accepting = false;

    /** @template T @param {()=>Promise<T>} operation @returns {Promise<T>} */
    async whileAdmitted(operation) {
      if (!this.accepting || !this.isActive) {
        throw new PlatformError('retryable','Connector is stopping',{published:'no'});
      }
      const pending=Promise.resolve().then(operation);
      this.admitted.add(pending);
      try { return await pending; }
      finally { this.admitted.delete(pending); }
    }

    /** @param {any} context @param {any} config */
    constructor(context, config) {
      const {appId, secret, options} = config;
      if (typeof appId !== 'string' || !/^[a-z\d_.:-]+$/iu.test(appId)) throw new Error('invalid application id');
      super(context, config, {id:`${platform}:${appId}`,platform});
      this.selfId = options?.selfId || appId;
      // Telegram file_id and Discord's channel/message/attachment tuple can
      // be resolved again by the actual platform transport. WeCom bot URLs
      // and decryption keys are deliberately not revived here.
      this.stableResources = ['telegram','discord'].includes(platform) &&
        typeof secret==='string' && secret ? resourceReferences(secret,this.id) : undefined;
      const connect=config.externalTransport===true ? externalBuild : build;
      if (!connect) throw Error('External native transport unavailable');
      this.transport = connect({ctx:context, bot:this.id, source:config.source, appId, secret, options,
        emit:(/** @type {any} */ message)=>this.accept(message),
        status:(/** @type {'online'|'offline'} */ state)=>{
          if (!this.isActive || this.status === Status.DISCONNECT) return;
          if (state === 'online') this.online(); else this.status=Status.RECONNECT;
        }});
      // The prototype IPC worker has no bot credential. Its routes have
      // already been sealed in the parent, which checks scope on every read.
      this.residentResources=config.externalTransport===true && this.transport.preparedBytes===true &&
        ['telegram','discord'].includes(platform);
      this.defineInternalRoute('/assistant-assets/:opaque', async request => {
        const id = this.residentResources ? request.params.opaque :
          this.stableResources?.open(request.params.opaque) ?? this.resources.get(request.params.opaque);
        const result = id === undefined ? undefined : await this.transport.readResource?.(id);
        if (!result) return new Response(null,{status:404});
        return result instanceof Response ? result
          : new Response(result.body, {headers:{'Content-Type':result.mime || 'application/octet-stream'}});
      });
    }

    async connect() {
      this.accepting=true;
      try { await this.transport.start(); }
      catch(error) { this.accepting=false; await this.transport.stop().catch(()=>{}); throw error; }
    }

    async disconnect() {
      this.accepting=false;
      if(this.admitted.size) {
        /** @type {ReturnType<typeof setTimeout>|undefined} */ let timer;
        try {
          const deadline=new Promise(resolve=>{timer=setTimeout(()=>resolve(false),10_000);});
          const drained=await Promise.race([Promise.allSettled(this.admitted).then(()=>true),deadline]);
          if (!drained) this.ctx.logger.warn('原生平台 %s 停止前有未结算的操作；请核对回执，不确认未完成请求。',this.id);
        } finally { clearTimeout(timer); }
      }
      // Stop only this native transport. The DSH IM bundle owns the other
      // bots and the session store; this is not a process handoff protocol.
      await this.transport.stop();
      this.resources.clear();
    }

    /** Convert an already parsed, ordinary platform event. The promise is the DSH durable intake ACK.
     * @param {any} input */
    async accept(input) {
      return this.whileAdmitted(()=>this.acceptNative(input));
    }

    /** @param {any} input */
    async acceptNative(input) {
      if (buttons && input.button) {
        const button = {...input.button,bot:this};
        if (!button.id || !button.chat?.id || !button.user?.id || !button.message?.id) {
          throw new PlatformError('invalid','Button missing platform identity',{published:'no'});
        }
        return this.receive(this.session({type:'interaction/button',id:input.eventId,timestamp:button.time,button,referrer:button.referrer}));
      }
      const {id,chat,sender,time,referrer,quote} = input;
      if (!id || !chat?.id || !sender?.id) throw new PlatformError('invalid','Event missing platform identity',{published:'no'});
      // rc.1 parseCommand reads the first direct text child. normalize()
      // would wrap it in a paragraph and turn /stop etc. into model input.
      const elements = input.text?.trim() ? [h.text(input.text)] : [];
      for (const item of input.attachments ?? []) {
        if (!Object.hasOwn(media,item.kind) || typeof item.id !== 'string' || !item.id) continue;
        const stable=this.residentResources ? item.id : this.stableResources?.seal(item.id);
        const key=stable ?? randomUUID();
        if(!stable) {
          this.resources.set(key,item.id);
          if (this.resources.size > 4096) { const first=this.resources.keys().next().value; if(first) this.resources.delete(first); }
        }
        elements.push(h(item.kind, {src:this.getInternalUrl('/assistant-assets/'+key),
          name:item.name,mime:item.mime}));
      }
      if (!elements.length) return;
      const quoted = typeof quote === 'string' ? {id:quote}
        : quote?.text ? {id:quote.id,content:h('message',h.text(quote.text))} : quote;
      const message = {id,chat,sender,referrer, ...(quoted ? {quote:quoted} : {}),
        ...(albums && input.aliases?.length ? {aliases:input.aliases} : {}),
        content:h('message', ...elements), time:time ?? Date.now(),
        mentions:{self:input.mentionsSelf === true, all:false, users:[]}};
      await this.receive(this.session({type:'message',id:input.eventId ?? id,timestamp:message.time,message,referrer}));
    }

    /** @param {any} target @param {string} kind */
    resourceScope(target, kind) { return `${target.chat.id}:${kind}`; }

    /** Keep the resolved resource inside Satori's send operation. Nothing is uploaded before authorization.
     * @param {any} ref @param {string} _scope @param {any} prepare */
    async upload(ref, _scope, prepare) {
      const fetched = await prepare.fetch(ref.src, prepare.signal);
      return {key:createHash('sha256').update(fetched.data).digest('hex'),expiresAt:Date.now(),
        extra:{bytes:fetched.data,name:ref.meta.name || fetched.name || 'attachment'}};
    }

    /** @param {any} payload @param {any} target @param {any} sendContext */
    async sendPayload(payload,target,sendContext) {
      let dir;
      try {
        const files = [];
        for (const item of payload.album ?? (payload.file ? [payload.file] : [])) {
          if (!item.bytes) throw new PlatformError('invalid','Missing prepared attachment',{published:'no'});
          if (this.transport.preparedBytes===true) {
            // The external resident owns staging. Do not give the IPC
            // worker any path-taking operation on the parent filesystem.
            files.push({bytes:item.bytes,name:item.name,kind:item.kind,...(item.caption ? {caption:item.caption} : {})});
            continue;
          }
          dir ??= await mkdtemp(join(tmpdir(),'dsh-im-out-'));
          const name = basename(String(item.name || 'attachment')).replace(/[\\/]/gu,'_');
          const path = join(dir,'staged-'+files.length+'-'+(name === '.' || name === '..' ? 'attachment' : name));
          await writeFile(path,item.bytes,{mode:0o600});
          files.push({path,name,kind:item.kind,...(item.caption ? {caption:item.caption} : {})});
        }
        sendContext.options?.signal?.throwIfAborted();
        const receipts=partsOf(await this.transport.send(target,{text:payload.text,quote:sendContext.quote,
          ...(platform==='qq' && this.transport.preparedBytes===true ?
            {operation:sendContext.options?.idempotencyKey} : {}),
          ...(payload.album ? {album:files} : {file:files[0]}),
          ...(payload.buttons ? {buttons:payload.buttons} : {}), signal:sendContext.options?.signal}),target.chat);
        if (!receipts.length) throw new PlatformError('fatal','Platform did not confirm publication');
        const [first,...rest]=receipts;
        // The native adapter hook returns one part. Preserve extra physical parts for the native sender below.
        return {...first, ...(rest.length ? {raw:{assistantParts:rest},aliases:[...(first.aliases ?? []),...rest.map(x=>x.id)]} : {})};
      } catch (error) {
        throw this.classify(error);
      } finally {
        if (dir) await rm(dir,{recursive:true,force:true}).catch(()=>{});
      }
    }

    /** @param {any} target @param {any} content @param {any} options */
    async send(target,content,options={}) {
      return this.whileAdmitted(()=>this.publishNative(target,content,options));
    }

    /** @param {any} target @param {any} content @param {any} options */
    async publishNative(target,content,options) {
      /** @param {any[]} parts */
      const expand = parts => parts.flatMap(item => [item,...(item.raw?.assistantParts ?? [])]);
      if (this.transport.preparedBytes===true) {
        // A trailing card may share a logical message with earlier media
        // drafts. Reject the whole operation before sending the first file.
        const root=normalize(splitDirectives(content).content);
        /** @param {any} node @param {string[]} types @returns {boolean} */
        const has=(node,types)=>types.includes(node.type) || node.children.some((/** @type {any} */ child)=>has(child,types));
        const controls=has(root,['button','button-group']);
        if ((platform==='qq' && (has(root,Object.keys(media)) || !options?.idempotencyKey)) ||
            (this.transport.interactions!==true && (controls || has(root,['quote']))) ||
            (controls && (!buttons || has(root,Object.keys(media))))) {
          throw new PlatformError('invalid','Unsupported resident interaction',{published:'no'});
        }
      }
      try {
        const result=await super.send(target,content,options);
        result.handle.parts=expand(result.handle.parts);
        return result;
      } catch (error) {
        const partial=error instanceof PartialSendError ? error : undefined;
        const cause=/** @type {any} */ (partial?.cause ?? error);
        const known=cause?.assistantParts ?? [];
        if(!partial && !known.length) throw error;
        const handle=partial?.handle ?? {bot:this.id,target,mode:textMode.id,parts:[],createdAt:Date.now(),edits:0,content:normalize(content)};
        handle.parts=[...expand(handle.parts),...known];
        throw new PartialSendError(handle,cause,partial?.report);
      }
    }

    /** @param {any} error */
    classify(error) {
      if (PlatformError.is(error)) return error;
      const known=partsOf(error?.parts);
      const kind=error?.retryAfterMs ? 'rate-limit' : error?.kind === 'retryable' ? 'retryable' : 'fatal';
      const accepted=platform==='wecom' && error?.published==='unknown' && error?.acceptedWithoutId===true;
      return Object.assign(new PlatformError(kind,accepted ? ACCEPTED_WITHOUT_ID : 'Platform operation failed',{
        published:!known.length && error?.published === 'no' ? 'no' : 'unknown', retryAfterMs:error?.retryAfterMs,
      }),known.length ? {assistantParts:known}:{});
    }
  }

  // Optional Connector candidate only. No production platform supplies an
  // externalBuild. Never pass a credential to this standalone proxy.
  const externalTransport=externalBuild && {
    adapter:NativeTransport,
    /** @param {any} bot @param {any} options @param {AbortSignal} signal */
    async configure(bot,options,signal) {
      signal.throwIfAborted();
      if (!bot.enabled || bot.externalTransport!==true || !bot.id || bot.satoriId!==platform+':'+bot.appId) {
        throw Error('External native connector identity unavailable');
      }
      return {appId:bot.appId,options,source:'im-connector:'+bot.id,externalTransport:true};
    }
  };
  return ctx.effect(() => ctx.imConnector.registerPlatform({id:platform, options,
    ...(externalTransport ? {externalTransport} : {}),
    adapter:NativeTransport, satoriId:(/** @type {string} */ appId)=>`${platform}:${appId}`,
    adapterConfig:(/** @type {any} */ bot, /** @type {any} */ options, /** @type {string} */ secret)=>({appId:bot.appId,options,secret})
  }),`native-im:${platform}`);
}
