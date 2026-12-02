import { randomBytes } from 'node:crypto';

/** @typedef {'any'|'entry'|'notify'|'owner'} CommandPermission */
/** @typedef {import('./protocol.js').InboundEvent} InboundEvent */
/** @typedef {{channel:string,account:string,chatId:string,threadId?:string,owner:string}} OutboundTarget */
/** @typedef {{status:'resolved',route:OutboundTarget}|{status:'not-applicable'}|{status:'denied',reason:string}} RouteResolution */
/** @typedef {{sessionId:string,source:'user'|'schedule',scheduleIds:readonly string[]}} ResolverContext */
/** @typedef {{event:Readonly<InboundEvent>,command:{name:string,args:string},route:Readonly<import('./protocol.js').ChatRef & {channel:string,account:string}>,routeKey:string,sessionId?:string,reply:(text:string,buttons?:import('./protocol.js').Button[][])=>Promise<void>,createCallback:(prefix:string,payload?:unknown,options?:number|{ttlMs?:number,group?:string})=>string}} ChannelCommandContext */
/** @typedef {{name:string,input?:string,description:string,permission?:CommandPermission,hidden?:boolean,handler:(context:ChannelCommandContext)=>Promise<void|string>|void|string}} ChannelCommandSpec */
/** @typedef {{event:Readonly<InboundEvent>,route:Readonly<import('./protocol.js').ChatRef & {channel:string,account:string}>,routeKey:string,actor:string,payload:unknown,reply:(text:string)=>Promise<void>}} CallbackContext */
/** @typedef {(context:CallbackContext)=>void|string|Promise<void|string>} CallbackHandler */
/** @typedef {{text?:string,transcripts?:Array<{index:number,text?:string,error?:string}>}} TransformResult */
/** @typedef {{event:Readonly<InboundEvent>,requestId:string,sessionId?:string}} TransformContext */
/** @typedef {{id:string,order?:number,transform:(input:Readonly<{text:string,attachments:readonly Readonly<import('./protocol.js').AttachmentRef>[]}>,context:TransformContext)=>void|TransformResult|Promise<void|TransformResult>}} InboundTransformSpec */
/** @typedef {{id:string,order?:number,resolve:(context:Readonly<ResolverContext>)=>RouteResolution}} OutboundRouteResolverSpec */
/** @typedef {{route:{channel:string,account:string,chatId:string,threadId?:string},owner:string,scope:string,denied?:boolean,taskId?:string}} InteractionRoute */
/** @typedef {{id:string,suppress?:(sessionId:string)=>boolean,interaction?:(sessionId:string)=>InteractionRoute|undefined,scopes?:(event:Readonly<InboundEvent>)=>string[]}} SessionPolicySpec */

/** @template T @param {T} value @returns {Readonly<T>} */
export function readonlyCopy(value) {
  /** @param {any} item */
  function freeze(item) {
    if (item && typeof item === 'object' && !Object.isFrozen(item)) {
      Object.freeze(item);
      for (const child of Object.values(item)) freeze(child);
    }
    return item;
  }
  return freeze(structuredClone(value));
}

/**
 * 注册项本身就是所有权 token；快照不会被注销后重装的同名项替换。
 * @param {{reservedCommands:readonly string[],changed:()=>void,now:()=>number}} options
 */
export function createChannelExtensions({ reservedCommands, changed, now }) {
  /** @type {Map<string,Readonly<ChannelCommandSpec & {id:string}>>} */
  const commands = new Map();
  /** @type {Map<string,Readonly<{handler:CallbackHandler}>>} */
  const callbacks = new Map();
  /** @type {Map<string,Readonly<InboundTransformSpec>>} */
  const transforms = new Map();
  /** @type {Map<string,Readonly<OutboundRouteResolverSpec>>} */
  const resolvers = new Map();
  /** @type {Map<string,Readonly<SessionPolicySpec>>} */
  const sessions = new Map();
  /** @type {Map<string,{registration:Readonly<{handler:CallbackHandler}>,key:string,actor:string,expires:number,payload:unknown,permission:CommandPermission,group?:string}>} */
  const tickets = new Map();
  const reserved = new Set([...reservedCommands, 'start']);
  let disposed = false;

  /** @template {{id:string}} T @param {Map<string,Readonly<T>>} map @param {T} spec */
  function register(map, spec) {
    if (disposed) throw new Error('channel-core 扩展注册表已停止');
    if (typeof spec.id !== 'string' || !spec.id.trim()) throw new Error('扩展 id 必须非空');
    if (map.has(spec.id)) throw new Error('扩展重复注册：' + spec.id);
    const owned = Object.freeze({ ...spec });
    map.set(owned.id, owned);
    return () => { if (map.get(owned.id) === owned) map.delete(owned.id); };
  }
  /** @param {number|undefined} order */
  function checkOrder(order) {
    if (order !== undefined && !Number.isSafeInteger(order)) throw new Error('order 必须为安全整数');
  }
  /** @param {CommandPermission|undefined} permission */
  function checkPermission(permission) {
    if (permission !== undefined && !['any', 'entry', 'notify', 'owner'].includes(permission)) throw new Error('命令权限无效');
  }
  return {
    /** @param {ChannelCommandSpec} spec */
    registerCommand(spec) {
      if (!/^[a-z][a-z0-9_]{0,31}$/u.test(spec.name) || typeof spec.description !== 'string' || spec.description.trim().length < 3 || spec.description.length > 256 || typeof spec.handler !== 'function') throw new Error('命令需要小写名称、3–256 字符说明与 handler');
      if (spec.input !== undefined && typeof spec.input !== 'string' || spec.hidden !== undefined && typeof spec.hidden !== 'boolean') throw new Error('命令元数据无效');
      if (reserved.has(spec.name)) throw new Error('内置命令不可覆盖：' + spec.name);
      checkPermission(spec.permission);
      const remove = register(commands, { ...spec, id: spec.name });
      changed();
      let active = true;
      return () => { if (active) { active = false; remove(); changed(); } };
    },
    /** @param {string} name */
    command: (name) => commands.get(name),
    commands: () => [...commands.values()],

    /** @param {string} prefix @param {CallbackHandler} handler */
    registerCallback(prefix, handler) {
      const protectedPrefixes = ['q:', 'a:', 'ap:', 'v1|', 'im-think:', 'im-select:'];
      if (!/^[a-z][a-z0-9_-]*:$/u.test(prefix) || prefix.length > 30 || typeof handler !== 'function') throw new Error('回调需要有效前缀与 handler');
      if (protectedPrefixes.some(p => p.startsWith(prefix) || prefix.startsWith(p))) throw new Error('回调前缀由系统保留：' + prefix);
      if ([...callbacks.keys()].some(p => p.startsWith(prefix) || prefix.startsWith(p))) throw new Error('回调前缀冲突：' + prefix);
      if (disposed) throw new Error('channel-core 扩展注册表已停止');
      const owned = Object.freeze({ handler });
      callbacks.set(prefix, owned);
      return () => {
        if (callbacks.get(prefix) !== owned) return;
        callbacks.delete(prefix);
        for (const [nonce, ticket] of tickets) if (ticket.registration === owned) tickets.delete(nonce);
      };
    },
    /** @param {{prefix:string,routeKey:string,actor:string,payload?:unknown,ttlMs?:number,permission?:CommandPermission,group?:string}} spec */
    createCallback({ prefix, routeKey, actor, payload, ttlMs = 300000, permission = 'any', group }) {
      const registration = callbacks.get(prefix);
      if (disposed || !registration) throw new Error('回调前缀尚未注册：' + prefix);
      if (!routeKey || !actor || !Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > 86400000) throw new Error('回调需要入口、操作者与有效 TTL');
      checkPermission(permission);
      if (group !== undefined && (typeof group !== 'string' || !group || group.length > 128)) throw new Error('回调 group 必须为 1–128 字符');
      for (const [nonce, ticket] of tickets) if (ticket.expires <= now()) tickets.delete(nonce);
      if (tickets.size >= 1024) throw new Error('待处理回调数量已达上限');
      const nonce = randomBytes(12).toString('base64url');
      tickets.set(nonce, { registration, key: routeKey, actor, expires: now() + ttlMs, payload: readonlyCopy(payload), permission, group });
      return prefix + nonce;
    },
    /** @param {string} data @param {string} key @param {string} actor @param {(permission:CommandPermission)=>boolean} allowed */
    claimCallback(data, key, actor, allowed) {
      const found = [...callbacks].find(([prefix]) => data.startsWith(prefix));
      if (!found) return undefined;
      const [prefix, registration] = found;
      const nonce = data.slice(prefix.length);
      const ticket = tickets.get(nonce);
      if (!ticket || ticket.registration !== registration || ticket.expires <= now()) {
        if (ticket?.expires !== undefined && ticket.expires <= now()) tickets.delete(nonce);
        return { status: /** @type {const} */ ('expired') };
      }
      if (ticket.key !== key || ticket.actor !== actor || !allowed(ticket.permission)) return { status: /** @type {const} */ ('denied') };
      tickets.delete(nonce);
      if (ticket.group !== undefined) for(const [id,other] of tickets) {
        if(other.group === ticket.group && other.registration === registration && other.key === key && other.actor === actor) tickets.delete(id);
      }
      return { status: /** @type {const} */ ('claimed'), handler: registration.handler, payload: ticket.payload };
    },

    /** @param {InboundTransformSpec} spec */
    registerInboundTransform(spec) {
      checkOrder(spec.order);
      if (typeof spec.transform !== 'function') throw new Error('入站转换需要 transform 函数');
      return register(transforms, spec);
    },
    /** @param {InboundEvent} event @param {Omit<TransformContext,'event'>} context */
    async transformInbound(event, context) {
      const snapshot = [...transforms.values()].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
      for (const spec of snapshot) {
        const view = readonlyCopy(event);
        const result = await spec.transform(Object.freeze({ text: view.text, attachments: Object.freeze(view.attachments ?? []) }), Object.freeze({ ...context, event: view }));
        if (result === undefined) continue;
        if (!result || typeof result !== 'object' || Array.isArray(result) || Object.keys(result).some(key => !['text', 'transcripts'].includes(key))) throw new Error('入站转换仅允许返回 text 和 transcripts');
        if (result.text !== undefined) {
          if (typeof result.text !== 'string') throw new Error('转换后的 text 必须为字符串');
          event.text = result.text;
        }
        if (result.transcripts !== undefined) {
          if (!Array.isArray(result.transcripts)) throw new Error('transcripts 必须为数组');
          for (const row of result.transcripts) {
            const attachment = event.attachments?.[row.index];
            if (!Number.isSafeInteger(row.index) || row.index < 0 || !attachment || !['voice', 'audio'].includes(attachment.kind) ||
                Object.keys(row).some(key => !['index', 'text', 'error'].includes(key)) ||
                row.text !== undefined && typeof row.text !== 'string' || row.error !== undefined && typeof row.error !== 'string') throw new Error('附件转写结果无效');
            if (row.text !== undefined) attachment.transcript = row.text;
            if (row.error !== undefined) attachment.transcriptError = row.error;
          }
        }
      }
    },

    /** @param {OutboundRouteResolverSpec} spec */
    registerOutboundRouteResolver(spec) {
      checkOrder(spec.order);
      if (typeof spec.resolve !== 'function') throw new Error('出站解析需要 resolve 函数');
      return register(resolvers, spec);
    },
    /** @param {ResolverContext} context @returns {RouteResolution} */
    resolveOutbound(context) {
      for (const spec of [...resolvers.values()].sort((a, b) => (a.order ?? 0) - (b.order ?? 0))) {
        try {
          const result = spec.resolve(readonlyCopy(context));
          if (result?.status === 'not-applicable') continue;
          if (result?.status === 'denied' && typeof result.reason === 'string') return result;
          if (result?.status === 'resolved' && result.route && ['channel', 'account', 'chatId', 'owner'].every(key => typeof /** @type {any} */ (result.route)[key] === 'string' && /** @type {any} */ (result.route)[key].length > 0) && (result.route.threadId === undefined || typeof result.route.threadId === 'string' && result.route.threadId.length > 0)) return readonlyCopy(result);
          throw new Error('解析器返回值必须为 resolved、not-applicable 或 denied');
        } catch (error) {
          return { status: 'denied', reason: spec.id + '：' + (error instanceof Error ? error.message : String(error)) };
        }
      }
      return { status: 'not-applicable' };
    },
    /** @param {SessionPolicySpec} spec */
    registerSessionPolicy(spec) {
      if (!['suppress','interaction','scopes'].some(key=>typeof /** @type {any} */(spec)[key]==='function')) throw new Error('会话策略需要处理器');
      return register(sessions,spec);
    },
    /** @param {string} sessionId */
    suppressSession(sessionId) {
      for (const spec of sessions.values()) {
        try {if(spec.suppress?.(sessionId))return true;} catch {return true;}
      }
      return false;
    },
    /** @param {string} sessionId */
    interactionRoute(sessionId) {
      for (const spec of sessions.values()) {
        const result=spec.interaction?.(sessionId);
        if(result)return readonlyCopy(result);
      }
      return undefined;
    },
    /** @param {InboundEvent} event */
    questionScopes(event) {
      return [...new Set([...sessions.values()].flatMap(spec=>spec.scopes?.(readonlyCopy(event)) ?? []))];
    },
    /** @param {string} channel */
    revokeChannel(channel) {for(const [nonce,ticket] of tickets)if(ticket.key.startsWith(channel+':'))tickets.delete(nonce);},
    dispose() { disposed = true; commands.clear(); callbacks.clear(); transforms.clear(); resolvers.clear(); tickets.clear(); sessions.clear(); }
  };
}
