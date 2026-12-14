import { createHash } from 'node:crypto';
import { admitted, matches, OWNER } from './routing.js';
import { adoptionAvailable, adoptionChoice, adoptRoot } from './adopt-root.js';
import { entryEditor } from './commands-settings.js';

const MAX_BYTES = 4096;
/** @param {unknown} value */
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** Enumerate admitted physical destinations, never arbitrary addresses supplied
 * by a browser. Do not open sessions, read history or reveal users, prompts,
 * account options, workspace paths or the notification destination.
 * An explicit owner POST can inspect the selected entry's sender lanes.
 * @param {any} ctx @param {string} [inspectId] */
function entries(ctx,inspectId) {
  const inspect = entryEditor(ctx);
  const unique = new Map();
  for (const record of ctx.im.sessions.list({owner:OWNER})) {
    const {meta,bindings} = record;
    const binding = bindings[0];
    if (!meta || meta.preparing || !binding?.home || !meta.chatId || !meta.senderId ||
        binding.chat !== meta.bot + '|' + meta.chatId) continue;
    const message = {chat:{key:binding.chat,bot:meta.bot,source:meta.source,ref:{id:meta.chatId,type:meta.chatType}},
      sender:{id:meta.senderId},...(binding.thread ? {thread:{id:binding.thread}} : {})};
    if (!matches(record,message)) continue;
    const source = admitted(ctx,message);
    if (!source) continue;
    const editor = inspect(message,source);
    if (!editor) continue;
    const {controls,preview} = editor;
    const id = digest(editor.key);
    const revision = digest([id,controls,preview]);
    const view = {id,revision,bot:meta.bot,chatId:meta.chatId,threadId:binding.thread,controls,preview};
    const lanes=unique.get(id)?.lanes ?? new Map();
    if (id===inspectId && adoptionAvailable(ctx)) {
      const choice=adoptionChoice(ctx,message,record);
      if (choice) lanes.set(choice.id,{row:record,message,choice});
    }
    unique.set(id,{view,update:editor.update,lanes});
  }
  return unique;
}

/** @param {import('node:http').IncomingMessage} req */
async function readUpdate(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    const part = Buffer.from(chunk);
    size += part.length;
    if (size > MAX_BYTES) throw new Error('size');
    chunks.push(part);
  }
  const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (req.method==='POST') {
    if (typeof data?.id!=='string' || typeof data.revision!=='string' ||
        Object.keys(data).some(key=>!['id','revision','lane','target','confirmed'].includes(key))) throw Error('format');
    if (Object.keys(data).length===2) return data;
    if (typeof data.lane!=='string' || !data.lane || typeof data.target!=='string' ||
        (data.confirmed!==true && data.confirmed!=='group') ||
        !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/u.test(data.target) || data.target.startsWith('im-')) throw Error('format');
    return data;
  }
  if (typeof data?.id !== 'string' || typeof data.revision !== 'string' ||
      Object.keys(data).some(key => !['id','revision','changes'].includes(key)) ||
      (data.changes !== null && (typeof data.changes !== 'object' || Array.isArray(data.changes)))) {
    throw new Error('format');
  }
  return data;
}

/** Use the same host authentication and write-origin contract as the role
 * settings. The host owns the listener, credentials and route disposer.
 * @param {any} ctx */
export function registerEntrySettings(ctx) {
  ctx.inject?.(['webServer'],(/** @type {any} */ child) => {
    child.effect(() => child.webServer.register({
      kind:'exact',path:'/assistant-settings/entries',auth:'required',
      /** @param {import('node:http').IncomingMessage} request @param {import('node:http').ServerResponse} response
       * @param {{principal?:{kind?:string}}} [peer] */
      async handler(request,response,peer) {
        /** @param {number} status @param {object} value */
        const send = (status,value) => {
          response.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});
          response.end(JSON.stringify(value));
        };
        if (peer?.principal?.kind !== 'owner') return send(403,{error:'需要宿主所有者权限。'});
        const canAdopt=adoptionAvailable(ctx);
        if (request.method !== 'GET' && request.method !== 'PUT' && !(request.method==='POST' && canAdopt)) {
          response.setHeader('Allow',canAdopt ? 'GET, PUT, POST' : 'GET, PUT');
          return send(405,{error:'此方法不可用。'});
        }
        let edit;
        if (request.method !== 'GET') {
          const {origin,host} = request.headers;
          if (!host || origin !== child.webServer.protocol+'//'+host) return send(403,{error:'请从控制台页面保存。'});
          if (request.headers['content-type']?.split(';',1)[0]?.trim() !== 'application/json' ||
              Number(request.headers['content-length'] ?? 0) > MAX_BYTES) return send(400,{error:'请求格式无效。'});
          try { edit = await readUpdate(request); }
          catch { return send(400,{error:'入口设置格式无效。'}); }
        }
        try {
          // Re-check live grants and revision after the body is fully received.
          // No await between the read and the atomic settings write.
          if (edit) {
            const item = entries(ctx,request.method==='POST' ? edit.id : undefined).get(edit.id);
            if (!item) return send(404,{error:'入口已不可用，请重新载入。'});
            if (edit.revision !== item.view.revision) return send(409,{error:'入口设置已在别处更新，请重新载入。'});
            if (request.method==='POST') {
              if (!edit.lane) return send(200,{lanes:[...item.lanes.values()].map(lane=>lane.choice)});
              const lane=item.lanes.get(edit.lane);
              if (!lane || edit.confirmed!==(lane.choice.group ? 'group' : true))
                return send(409,{error:'入口或群聊确认已失效，请刷新后重新选择。'});
              const saved=await adoptRoot(ctx,lane,edit.target);
              if (saved==='uncertain') return send(503,{error:'接入结果未确认。该会话已隔离个人记忆和 Web 委派。请刷新会话入口，核对发送者、角色和当前会话 ID，不要直接重试。'});
              if (!saved)
                return send(409,{error:'未确认接入。请重新核对入口、工作区、角色、预设、权限与空闲状态。'});
              return send(200,{sessionId:edit.target});
            }
            if (!item.update(edit.changes)) return send(400,{error:'当前入口不支持该设置。'});
          }
          return send(200,{canAdopt,entries:[...entries(ctx).values()].map(item => item.view)});
        } catch {
          return send(503,{error:'暂时无法确认消息入口设置，请重新载入核对。'});
        }
      }
    }),'assistant-native-im: entry settings');
  });
}
