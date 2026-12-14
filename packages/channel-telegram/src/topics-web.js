import { privateTopicTargets as targets } from './topics.js';

/** @typedef {ReturnType<typeof import('./transport.js').createHttpTransport>} Api */
/** @typedef {Map<string,Api>} Connections */
const MAX_BYTES = 4096;

/** Probe once per connected bot, only when the owner opens or refreshes the
 * topic panel. Re-evaluate grants before returning any local topic names.
 * @param {any} ctx @param {Connections} connections */
async function list(ctx,connections) {
  const active = new Set([...targets(ctx,connections).values()].map(row=>row.api));
  const capabilities = new Map();
  await Promise.all([...active].map(async api=>{
    try { capabilities.set(api,(await api.getMe()).has_topics_enabled === true); }
    catch { capabilities.set(api,null); }
  }));
  const entries = [];
  for (const [id,{api,bot,chatId,store}] of targets(ctx,connections)) {
    if (capabilities.has(api)) entries.push({id,bot,chatId,hasTopics:capabilities.get(api),topics:store.list()});
  }
  return entries;
}

/** @param {import('node:http').IncomingMessage} request */
async function readCreate(request) {
  const parts = [];
  let bytes = 0;
  for await (const chunk of request) {
    const part = Buffer.from(chunk);
    bytes += part.length;
    if (bytes > MAX_BYTES) throw Error('size');
    parts.push(part);
  }
  const data = JSON.parse(Buffer.concat(parts).toString('utf8'));
  const {id,requestId,name} = data;
  if (Object.keys(data).some(key=>!['id','requestId','name'].includes(key)) ||
      typeof id !== 'string' || !/^[a-f0-9]{64}$/u.test(id) || typeof requestId !== 'string' ||
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/iu.test(requestId) ||
      typeof name !== 'string' || !/^.{1,80}$/u.test(name.trim())) throw Error('format');
  return {id,requestId,name:name.trim()};
}

/** @param {any} ctx @param {Connections} connections */
export function registerTelegramTopics(ctx,connections) {
  ctx.inject(['webServer','im','assistantNativeIm','assistantRuntime'],(/** @type {any} */ child)=>
    child.effect(()=>child.webServer.register({
      kind:'exact',path:'/assistant-settings/telegram-topics',auth:'required',
      /** @param {import('node:http').IncomingMessage} request @param {import('node:http').ServerResponse} response
       * @param {{principal?:{kind?:string}}} [peer] */
      async handler(request,response,peer) {
        /** @param {number} status @param {object} value */
        const send = (status,value)=>{
          response.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});
          response.end(JSON.stringify(value));
        };
        if (peer?.principal?.kind !== 'owner') return send(403,{error:'需要宿主所有者权限。'});
        if (request.method !== 'GET' && request.method !== 'POST') {
          response.setHeader('Allow','GET, POST');
          return send(405,{error:'此方法不可用。'});
        }
        let edit;
        if (request.method === 'POST') {
          const {host,origin} = request.headers;
          if (!host || origin !== child.webServer.protocol+'//'+host) return send(403,{error:'请从控制台页面创建。'});
          if (request.headers['content-type']?.split(';',1)[0]?.trim() !== 'application/json' ||
              Number(request.headers['content-length'] ?? 0) > MAX_BYTES) return send(400,{error:'请求格式无效。'});
          try { edit = await readCreate(request); }
          catch { return send(400,{error:'请选择私聊并填写 1 到 80 个字符的话题名称。'}); }
        }
        try {
          if (!edit) return send(200,{entries:await list(child,connections)});
          const {id,name,requestId} = edit;
          const target = targets(child,connections).get(id);
          const unavailable = {error:'私聊入口已变更，请刷新并核对 Telegram 话题列表。'};
          if (!target) return send(409,unavailable);
          const allowed = ()=>targets(child,connections).get(id)?.api === target.api;
          const result = await target.store.create(target.api,name,'web:'+requestId,allowed);
          if (!allowed()) return send(409,unavailable);
          return send(200,{confirmed:result.kind==='success',message:result.text,topics:target.store.list()});
        } catch {
          return send(503,{error:'暂时无法确认话题状态，请先核对 Telegram 话题列表。'});
        }
      }
    }),'channel-telegram: private topic settings'));
}
