import { ENTRY_FIELDS, isEntryField, validEntryRoute } from './entry-settings.js';
import { routeKey } from './util.js';

const MAX_BYTES = 4096;

/** @param {import('node:http').IncomingMessage} request */
async function readUpdate(request) {
  const parts = [];
  let bytes = 0;
  for await (const chunk of request) {
    const buffer = Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > MAX_BYTES) throw new Error('请求过大');
    parts.push(buffer);
  }
  return JSON.parse(Buffer.concat(parts).toString('utf8'));
}

/**
 * @param {any} ctx
 * @param {{routes:()=>import('./entry-settings.js').EntryRoute[],
 * bindings?:(route:import('./entry-settings.js').EntryRoute)=>Array<{key:string,sessionId:string,userId?:string}>,
 * attach?:(route:import('./entry-settings.js').EntryRoute,action:{key:string,previous:string,sessionId:string})=>Promise<string|undefined>,
 * store:ReturnType<import('./entry-settings.js').createEntrySettings>,
 * read:(route:import('./entry-settings.js').EntryRoute)=>import('./entry-settings.js').EntryView}} options
 */
export function registerEntrySettings(ctx, { routes, store, read, bindings, attach }) {
  ctx.inject?.(['webServer'], (/** @type {any} */ child) => {
    child.effect(() => child.webServer.register({
      kind: 'exact', path: '/assistant-settings/entries', auth: 'required',
      /**
       * @param {import('node:http').IncomingMessage} request
       * @param {import('node:http').ServerResponse} response
       * @param {{principal?:{kind?:string}}} peer
       */
      async handler(request, response, peer) {
        const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
        const send = (/** @type {number} */ status, /** @type {object} */ data) => response.writeHead(status, headers).end(JSON.stringify(data));
        const view = () => ({ fields: ENTRY_FIELDS, writable: store.writable(),
          entries: routes().map((route) => ({ route, key: routeKey(route), ...read(route), bindings: bindings?.(route) ?? [] })) });
        if (peer?.principal?.kind !== 'owner') return send(403, { error: '需要宿主所有者权限。' });
        if (request.method === 'GET') return send(200, view());
        if (request.method !== 'PUT' && (request.method !== 'POST' || attach === undefined)) {
          response.setHeader('Allow', attach === undefined ? 'GET, PUT' : 'GET, PUT, POST');
          return send(405, { error: '不支持此方法。' });
        }
        if (request.headers.origin !== child.webServer.protocol + '//' + request.headers.host) {
          return send(403, { error: '请求来源无效。' });
        }
        if (request.headers['content-type']?.split(';', 1)[0]?.trim() !== 'application/json' ||
            Number(request.headers['content-length'] ?? 0) > MAX_BYTES) return send(400, { error: '请求格式无效。' });
        let input;
        try { input = await readUpdate(request); }
        catch { return send(400, { error: '请求格式无效。' }); }
        if (!validEntryRoute(input?.route) || (request.method === 'PUT' &&
            (!Number.isSafeInteger(input.revision) || input.revision < 0))) {
          return send(400, { error: '消息入口或配置版本无效。' });
        }
        const target = routes().find((route) => routeKey(route) === routeKey(input.route));
        if (target === undefined) return send(404, { error: '消息入口不存在。' });
        if (request.method === 'POST' && attach !== undefined) {
          if (typeof input.key !== 'string' || typeof input.previous !== 'string' ||
              typeof input.sessionId !== 'string' || !/^[^:\s\p{Cc}]{1,160}$/u.test(input.sessionId)) {
            return send(400, { error: '会话引用无效。' });
          }
          try {
            const error = await attach(target, { key: input.key, previous: input.previous, sessionId: input.sessionId });
            return error === undefined ? send(200, view()) : send(409, { error });
          } catch {
            return send(500, { error: '会话接入失败。' });
          }
        }
        const changes = input.changes;
        if (changes !== null && (!changes || typeof changes !== 'object' || Array.isArray(changes) ||
          !Object.keys(changes).length || Object.entries(changes).some(([key, value]) => !isEntryField(key) ||
            (value !== null && (typeof value !== 'string' || !ENTRY_FIELDS[key].includes(value)))))) {
          return send(400, { error: '配置字段或取值无效。' });
        }
        if (changes?.reply != null && !read(target).supported.includes(changes.reply)) {
          return send(400, { error: '当前传输不支持此回复模式。' });
        }
        try {
          if (!store.save(target, input.revision, changes)) return send(409, { error: '入口已在别处更新，请重新查看。' });
          return send(200, view());
        } catch {
          return send(500, { error: '入口设置保存失败。' });
        }
      }
    }), 'channel-core: entry settings');
  });
}
