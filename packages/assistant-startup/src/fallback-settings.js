import { createHash } from 'node:crypto';
import { readFallbackPolicy } from './model-fallback.js';

const PATH = '/assistant-settings/model-fallback';
const MAX_BODY_BYTES = 16384;
const ENTRY = 'assistant-model-fallback';

/** @param {any} config */
function readRoutes(config) {
  return readFallbackPolicy(config).routes.map(({ provider, model, reasoningEffort }) => ({
    provider, model,
    ...(reasoningEffort === undefined ? {} : { reasoning_effort: reasoningEffort })
  }));
}

/** @param {ReturnType<typeof readRoutes>} routes */
function revisionOf(routes) {
  return createHash('sha256').update(JSON.stringify(routes)).digest('base64url');
}

/** @param {import('node:http').ServerResponse} response @param {number} status @param {object} value */
function send(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(value));
}

/** @param {import('node:http').IncomingMessage} request */
async function readUpdate(request) {
  let bytes = 0;
  /** @type {Buffer[]} */
  const chunks = [];
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > MAX_BODY_BYTES) throw new Error('备用配置过大');
    chunks.push(buffer);
  }
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (typeof body?.revision !== 'string' || !Array.isArray(body.routes) || body.routes.length > 32) throw new Error('备用配置格式无效，最多 32 项');
  for (const route of body.routes) {
    if (route === null || typeof route !== 'object' || Array.isArray(route) ||
        Object.keys(route).some((field) => !['provider', 'model', 'reasoning_effort'].includes(field))) {
      throw new Error('备用配置只接受供应商、模型和推理强度');
    }
  }
  const routes = readRoutes({ fallback_providers: body.routes });
  if (routes.length !== body.routes.length) throw new Error('备用模型不能重复');
  return { revision: body.revision, routes };
}

/** @param {{webServer:any,configEditor:any,sessionController:any,logger:any}} services */
export function createFallbackSettingsHandler({ webServer, configEditor, sessionController, logger }) {
  /**
   * @param {import('node:http').IncomingMessage} request
   * @param {import('node:http').ServerResponse} response
   * @param {{principal?: {kind?: string}}} [peer]
   */
  return async function handle(request, response, peer) {
    if (peer?.principal?.kind !== 'owner') {
      send(response, 403, { error: '需要宿主所有者权限' });
      return;
    }
    if (request.method !== 'GET' && request.method !== 'PUT') {
      response.setHeader('Allow', 'GET, PUT');
      send(response, 405, { error: '此方法不可用' });
      return;
    }
    const entry = configEditor.entries().find((/** @type {any} */ item) => item.options.id === ENTRY);
    if (!entry) {
      send(response, 503, { error: '当前 profile 没有启用备用模型配置' });
      return;
    }
    if (request.method === 'GET') {
      try {
        const routes = readRoutes(entry.options.config ?? {});
        const catalog = await sessionController.modelCatalog();
        send(response, 200, {
          revision: revisionOf(routes), routes, primary: catalog.default,
          groups: catalog.groups.map((/** @type {any} */ group) => ({
            id: group.id, name: group.name,
            models: group.models.map((/** @type {any} */ model) => ({ id: model.id, name: model.name }))
          }))
        });
      } catch {
        send(response, 503, { error: '暂时无法读取模型配置' });
      }
      return;
    }
    if (request.headers.origin !== webServer.protocol + '//' + request.headers.host) {
      send(response, 403, { error: '请从控制台页面保存' });
      return;
    }
    if (request.headers['content-type']?.split(';', 1)[0] !== 'application/json' ||
        Number(request.headers['content-length'] ?? 0) > MAX_BODY_BYTES) {
      send(response, 400, { error: '备用模型配置格式无效' });
      return;
    }

    let update;
    try { update = await readUpdate(request); }
    catch (error) {
      send(response, 400, { error: error instanceof SyntaxError ? '无法读取备用模型配置' : /** @type {Error} */ (error).message });
      return;
    }
    const stored = readRoutes(entry.options.config ?? {});
    const added = update.routes.filter((route) =>
      !stored.some((existing) => existing.provider === route.provider && existing.model === route.model));
    if (added.length > 0) {
      try {
        const catalog = await sessionController.modelCatalog();
        if (added.some((route) => !catalog.groups.some((/** @type {any} */ group) =>
          group.id === route.provider && group.models.some((/** @type {any} */ model) => model.id === route.model)))) {
          send(response, 400, { error: '新增的备用模型已不在模型目录中，请重新载入' });
          return;
        }
      } catch {
        send(response, 503, { error: '暂时无法核对新增的备用模型' });
        return;
      }
    }
    let conflict = false;
    try {
      await configEditor.edit(entry, (/** @type {Record<string, unknown>} */ current) => {
        if (revisionOf(readRoutes(current)) !== update.revision) {
          conflict = true;
          throw new Error('备用模型配置已更新');
        }
        return { ...current, fallback_providers: update.routes };
      });
      send(response, 200, { revision: revisionOf(update.routes), routes: update.routes });
    } catch {
      if (!conflict) logger.warn('Web 备用模型配置未保存');
      send(response, conflict ? 409 : 503, { error: conflict ? '备用顺序已在别处修改，请重新载入' : 'DSH 未能保存备用模型配置' });
    }
  };
}

/** @param {any} ctx */
export function registerFallbackSettings(ctx) {
  ctx.inject?.(['webServer', 'configEditor', 'sessionController'], (/** @type {any} */ child) => {
    child.effect(() => child.webServer.register({
      kind: 'exact', path: PATH, auth: 'required',
      handler: createFallbackSettingsHandler({
        webServer: child.webServer, configEditor: child.configEditor,
        sessionController: child.sessionController, logger: child.logger
      })
    }), 'assistant-startup: fallback settings');
  });
}
