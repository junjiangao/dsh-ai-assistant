import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { Adapter, ElementRegistry, PartialSendError, PlatformError, Status, h, normalize } from '@deepseek-ai/cordis-plugin-im-core';
import z from '@deepseek-ai/schemastery';

export { z };

const media = {img:'image', file:'file', audio:'audio', video:'video'};

/** Convert physical transport receipts to native Satori receipts, without inventing ids. @param {any} value */
function partsOf(value) {
  const values = Array.isArray(value) ? value : [value];
  return values.filter(part => typeof part?.id === 'string' && part.id.trim())
    .map(part => ({id:part.id, kind:'message', time:Date.now(),
      ...(part.aliases?.length ? {aliases:part.aliases} : {}), ...(part.thread ? {thread:part.thread} : {})}));
}

/** A connector owns provisioning, credentials and admission. Only wire its platform protocol here. */
/** @param {any} ctx @param {{platform:string,options:any,build:(options:any)=>any}} plugin */
export function registerNativePlatform(ctx, {platform, options, build}) {
  // The three adapters may choose different text limits. Satori lowers rich elements through
  // its shared registry, while each transport remains responsible for platform chunk sizes.
  const elements = /** @type {any} */ (new ElementRegistry());
  elements.register('text', (/** @type {any} */ el) => el.attrs.content);
  elements.register('p', (/** @type {any} */ el, /** @type {any} */ render) => [...render.render(el.children), '\n\n']);
  elements.register('br', () => '\n');
  for (const [tag, kind] of Object.entries(media)) {
    elements.register(tag, (/** @type {any} */ el, /** @type {any} */ render) =>
      ({tag, resource:render.resource(kind, el.attrs.src, {name:el.attrs.name, mime:el.attrs.mime})}));
  }
  const textMode = {
    id:'assistant-platform',elements,limits:{},
    /** @param {any[]} nodes */
    assemble(nodes) {
      const drafts = [];
      let text = '';
      for (const node of nodes) {
        if (typeof node === 'string') text += node;
        else if (node?.resource) {
          drafts.push({text:text.trim(), ...node});
          text = '';
        }
      }
      if (text.trim() || drafts.length === 0) drafts.push({text:text.trim()});
      return drafts;
    },
    /** @param {any} prepared */
    serialize({draft,resolved}) {
      return {text:draft.text,
        ...(draft.resource ? {file:{kind:draft.tag, ...resolved.get(draft.resource)?.extra}} : {})};
    }
  };

  class NativeTransport extends Adapter {
    modes = {platform:textMode};
    modeOrder = ['platform'];
    /** @type {Map<string,string>} */
    resources = new Map();

    /** @param {any} context @param {any} config */
    constructor(context, config) {
      const {appId, secret, options} = config;
      if (typeof appId !== 'string' || !/^[a-z\d_.:-]+$/iu.test(appId)) throw new Error('invalid application id');
      super(context, config, {id:`${platform}:${appId}`,platform});
      this.selfId = options?.selfId || appId;
      this.transport = build({ctx:context, appId, secret, options,
        emit:(/** @type {any} */ message)=>this.accept(message),
        status:(/** @type {'online'|'offline'} */ state)=>{
          if (!this.isActive || this.status === Status.DISCONNECT) return;
          if (state === 'online') this.online(); else this.status=Status.RECONNECT;
        }});
      this.defineInternalRoute('/assistant-assets/:opaque', async request => {
        const id = this.resources.get(request.params.opaque);
        const result = id === undefined ? undefined : await this.transport.readResource?.(id);
        if (!result) return new Response(null,{status:404});
        return result instanceof Response ? result
          : new Response(result.body, {headers:{'Content-Type':result.mime || 'application/octet-stream'}});
      });
    }

    async connect() {
      try { await this.transport.start(); }
      catch(error) { await this.transport.stop().catch(()=>{}); throw error; }
    }
    async disconnect() { await this.transport.stop(); }

    /** Convert an already parsed, ordinary platform event. The promise is the DSH durable intake ACK.
     * @param {any} input */
    async accept(input) {
      if (!this.isActive) throw new PlatformError('retryable','Connector is stopped',{published:'no'});
      const {id,chat,thread,sender,time,referrer,quote} = input;
      if (!id || !chat?.id || !sender?.id) throw new PlatformError('invalid','Event missing platform identity',{published:'no'});
      // rc.1 parseCommand reads the first direct text child. normalize()
      // would wrap it in a paragraph and turn /stop etc. into model input.
      const elements = input.text?.trim() ? [h.text(input.text)] : [];
      for (const item of input.attachments ?? []) {
        if (!Object.hasOwn(media,item.kind) || typeof item.id !== 'string' || !item.id) continue;
        const key=randomUUID();
        this.resources.set(key,item.id);
        if (this.resources.size > 4096) { const first=this.resources.keys().next().value; if(first) this.resources.delete(first); }
        elements.push(h(item.kind, {src:this.getInternalUrl('/assistant-assets/'+key),
          name:item.name,mime:item.mime}));
      }
      if (!elements.length) return;
      const quoted = typeof quote === 'string' ? {id:quote}
        : quote?.text ? {id:quote.id,content:h('message',h.text(quote.text))} : quote;
      const message = {id,chat,sender,thread,referrer, ...(quoted ? {quote:quoted} : {}),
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
        let file;
        if (payload.file) {
          if (!payload.file.bytes) throw new PlatformError('invalid','Missing prepared attachment',{published:'no'});
          dir = await mkdtemp(join(tmpdir(),'dsh-im-out-'));
          const name = basename(String(payload.file.name || 'attachment')).replace(/[\\/]/gu,'_');
          const path = join(dir,'staged-'+(name === '.' || name === '..' ? 'attachment' : name));
          await writeFile(path,payload.file.bytes,{mode:0o600});
          file={path,name,kind:payload.file.kind};
        }
        sendContext.options?.signal?.throwIfAborted();
        const receipts=partsOf(await this.transport.send(target,{text:payload.text,quote:sendContext.quote,file,
          signal:sendContext.options?.signal}));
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
      /** @param {any[]} parts */
      const expand = parts => parts.flatMap(item => [item,...(item.raw?.assistantParts ?? [])]);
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
      return Object.assign(new PlatformError(kind,'Platform operation failed',{
        published:!known.length && error?.published === 'no' ? 'no' : 'unknown', retryAfterMs:error?.retryAfterMs,
      }),known.length ? {assistantParts:known}:{});
    }
  }

  return ctx.effect(() => ctx.imConnector.registerPlatform({id:platform, options,
    adapter:NativeTransport, satoriId:(/** @type {string} */ appId)=>`${platform}:${appId}`,
    adapterConfig:(/** @type {any} */ bot, /** @type {any} */ options, /** @type {string} */ secret)=>({appId:bot.appId,options,secret})
  }),`native-im:${platform}`);
}
