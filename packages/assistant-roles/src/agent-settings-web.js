import { configuredRoleBindings } from './role-bindings.js';
import { configuredRoles } from './agent-routing.js';
import { validateTaskTimeout } from '@junjiangao/assistant-runtime/util';

const PATH = '/assistant-settings/agent';
const MAX_BODY_BYTES = 131072;
const ROLE_FIELDS = ['name', 'description', 'persona', 'preset', 'presetLocked', 'cwd', 'model'];

/** @typedef {ReturnType<import('./agent-settings.js').createAgentSettings>} AgentSettings */
/** @typedef {Parameters<AgentSettings['save']>[0]} Update */
/** @typedef {import('./agent-routing.js').AgentRole} AgentRole */
/** @typedef {{id:string,name?:string}} Choice */
/** @typedef {Choice & {models: Array<Choice & {efforts:Choice[]}>}} ModelGroup */

/** @param {import('node:http').ServerResponse} response @param {number} status @param {object} value */
function send(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(value));
}

/** @param {unknown} value @param {string[]} fields @returns {value is Record<string, unknown>} */
function hasOnlyFields(value, fields) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every((field) => fields.includes(field));
}

/** @param {import('node:http').IncomingMessage} request @returns {Promise<Update>} */
async function readUpdate(request) {
  let bytes = 0;
  /** @type {Buffer[]} */
  const chunks = [];
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > MAX_BODY_BYTES) throw new Error('个人助手配置过大');
    chunks.push(buffer);
  }
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (typeof body?.revision !== 'string') throw new Error('配置版本无效，请重新载入');
  if (body.section === 'tasks' && hasOnlyFields(body, ['section', 'revision', 'taskTimeoutMs'])) {
    return { section: 'tasks', revision: body.revision, taskTimeoutMs: validateTaskTimeout(body.taskTimeoutMs) };
  }
  if (body.section === 'bindings' && hasOnlyFields(body, ['section', 'revision', 'bindings']) &&
      (body.bindings === null || Array.isArray(body.bindings))) {
    return { section: 'bindings', revision: body.revision,
      bindings: body.bindings === null ? null : configuredRoleBindings(body.bindings) };
  }
  if (body.section !== 'roles' || !hasOnlyFields(body, ['section', 'revision', 'roles']) || !Array.isArray(body.roles)) {
    throw new Error('配置格式无效');
  }
  /** @type {Map<string, Record<string, unknown>>} */
  const raw = new Map();
  for (const role of body.roles) {
    if (!hasOnlyFields(role, ['id', ...ROLE_FIELDS]) || typeof role.id !== 'string' || raw.has(role.id)) {
      throw new Error('每个角色须有唯一 ID');
    }
    const { id, ...fields } = role;
    if (fields.model !== undefined && !hasOnlyFields(fields.model, ['provider', 'model', 'reasoningEffort'])) {
      throw new Error('角色 ' + id + ' 的模型配置无效');
    }
    if (typeof fields.cwd === 'string' && /[\x00\r\n]/u.test(fields.cwd)) throw new Error('角色 ' + id + ' 的工作目录无效');
    raw.set(id, fields);
  }
  return { section: 'roles', revision: body.revision, roles: [...configuredRoles(Object.fromEntries(raw)).values()] };
}

/** @param {()=>any} agentPresets @returns {Promise<Choice[]>} */
async function loadPresets(agentPresets) {
  const registry = agentPresets();
  if (typeof registry?.list !== 'function') throw new Error('预设目录不可用');
  const rows = await registry.list();
  // RC1 的 list() 也列出装配失败的定义；沿用旧绑定，但不再提供给新选择。
  return rows.filter((/** @type {{broken?:string}} */ row) => row.broken === undefined)
    .map((/** @type {Choice} */ row) => ({ id: row.id, name: row.name ?? row.id }));
}

/**
 * 模型目录来自宿主的 `modelController` 服务。服务缺位时抛错，
 * 由 GET 的 `Promise.allSettled` 与 PUT 的 catch 分别降级成 `groups: null` 与 503。
 * @param {()=>any} modelController 惰性取值，避免 Web 与模型服务的注入顺序竞态
 * @returns {Promise<ModelGroup[]>}
 */
async function loadModels(modelController) {
  const controller = modelController?.();
  if (typeof controller?.catalog !== 'function') throw new Error('模型目录不可用');
  const { groups } = await controller.catalog();
  return groups.map((/** @type {any} */ group) => ({
    id: group.id, name: group.name,
    models: group.models.map((/** @type {any} */ model) => ({
      id: model.id, name: model.name,
      efforts: (model.reasoning?.efforts ?? []).map((/** @type {Choice} */ effort) => ({ id: effort.id, name: effort.name })
    ) }))
  }));
}

/** @param {AgentRole[]} before @param {AgentRole[]} after */
function changedReferences(before, after) {
  const previous = new Map(before.map((role) => [role.id, role]));
  return {
    presets: after.filter(({ id, preset }) => preset !== undefined && preset !== previous.get(id)?.preset),
    models: after.filter(({ id, model }) => model !== undefined && JSON.stringify(model) !== JSON.stringify(previous.get(id)?.model))
  };
}

/** @param {{webServer:{protocol:string}, settings:AgentSettings, agentPresets:()=>any, modelController:()=>any, details?:()=>Record<string,unknown>, logger:{warn:(text:string)=>void}}} deps */
export function createAgentSettingsHandler({ webServer, settings, agentPresets, modelController, details, logger }) {
  /**
   * @param {import('node:http').IncomingMessage} request
   * @param {import('node:http').ServerResponse} response
   * @param {{principal?: {kind?: string}}} [peer]
   */
  return async function handle(request, response, peer) {
    if (peer?.principal?.kind !== 'owner') return send(response, 403, { error: '需要宿主所有者权限' });
    if (request.method === 'GET') {
      const [presets, models] = await Promise.allSettled([loadPresets(agentPresets), loadModels(modelController)]);
      return send(response, 200, {
        ...settings.read(),
        ...details?.(),
        presets: presets.status === 'fulfilled' ? presets.value : null,
        groups: models.status === 'fulfilled' ? models.value : null
      });
    }
    if (request.method !== 'PUT') {
      response.setHeader('Allow', 'GET, PUT');
      return send(response, 405, { error: '此方法不可用' });
    }
    if (request.headers.origin !== webServer.protocol + '//' + request.headers.host) {
      return send(response, 403, { error: '请从控制台页面保存' });
    }
    if (request.headers['content-type']?.split(';', 1)[0] !== 'application/json' ||
        Number(request.headers['content-length'] ?? 0) > MAX_BODY_BYTES) {
      return send(response, 400, { error: '个人助手配置格式无效' });
    }
    let update;
    try { update = await readUpdate(request); }
    catch (error) {
      return send(response, 400, { error: error instanceof SyntaxError ? '无法读取个人助手配置' : /** @type {Error} */ (error).message });
    }
    const before = settings.read();
    const conflict = { error: '此页签的配置已在别处更新，请重新载入' };
    if (update.revision !== (update.section === 'roles' ? before.roleRevision
      : update.section === 'bindings' ? before.bindingRevision : before.taskRevision)) {
      return send(response, 409, conflict);
    }
    if (update.section === 'roles') {
      const changed = changedReferences(before.roles, update.roles);
      try {
        const [presets, groups] = await Promise.all([
          changed.presets.length ? loadPresets(agentPresets) : [],
          changed.models.length ? loadModels(modelController) : []
        ]);
        for (const role of changed.presets) {
          if (!presets.some(({ id }) => id === role.preset)) {
            return send(response, 400, { error: '角色 ' + role.id + ' 的预设不存在或未成功加载' });
          }
        }
        for (const role of changed.models) {
          const selection = /** @type {NonNullable<AgentRole['model']>} */ (role.model);
          const model = groups.find(({ id }) => id === selection.provider)?.models.find(({ id }) => id === selection.model);
          if (!model || (selection.reasoningEffort !== undefined && !model.efforts.some(({ id }) => id === selection.reasoningEffort))) {
            return send(response, 400, { error: '角色 ' + role.id + ' 的模型或推理强度已不在目录中' });
          }
        }
      } catch {
        return send(response, 503, { error: '暂时无法核对修改的 DSH 预设或模型' });
      }
    }
    try {
      const saved = settings.save(update);
      return saved === undefined ? send(response, 409, conflict) : send(response, 200, { ...saved, ...details?.() });
    } catch (error) {
      if (error instanceof TypeError) return send(response, 400, { error: error.message });
      logger.warn('Web 个人助手配置未能应用');
      return send(response, 503, { error: '保存个人助手配置失败，请重新载入核对' });
    }
  };
}

/** @param {any} ctx @param {AgentSettings} settings @param {()=>Record<string,unknown>} [details] */
export function registerAgentSettings(ctx, settings, details) {
  ctx.inject?.(['webServer'], (/** @type {any} */ child) => {
    child.effect(() => child.webServer.register({
      kind: 'exact', path: PATH, auth: 'required',
      handler: createAgentSettingsHandler({
        webServer: child.webServer, settings, details, agentPresets: () => child.get('agentPresets'),
        // 惰性 getter：webServer 先就绪、modelController 后挂载时仍能取到目录。
        modelController: () => child.get('modelController'), logger: child.logger
      })
    }), 'assistant-roles: agent settings');
  });
}

/** @param {{protocol:string}} webServer @param {(id:string)=>Promise<any>} create */
export function createRoleSessionHandler(webServer, create) {
  /** @param {import('node:http').IncomingMessage} request @param {import('node:http').ServerResponse} response @param {any} peer */
  return async (request, response, peer) => {
    if (peer?.principal?.kind !== 'owner') return send(response, 403, {error:'需要宿主所有者权限'});
    if (request.method !== 'POST') {response.setHeader('Allow','POST');return send(response,405,{error:'此方法不可用'});}
    if (request.headers.origin !== webServer.protocol+'//'+request.headers.host) return send(response,403,{error:'请从控制台页面创建会话'});
    if (request.headers['content-type']?.split(';',1)[0] !== 'application/json') return send(response,400,{error:'请求格式无效'});
    let body;
    try {
      let bytes=0;
      const chunks=[];
      for await (const chunk of request) {
        const buffer=Buffer.from(chunk);bytes+=buffer.length;
        if(bytes>4096)throw new Error('请求过大');
        chunks.push(buffer);
      }
      body=JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if(!hasOnlyFields(body,['roleId']) || typeof body.roleId!=='string')throw new Error('请选择已保存的角色');
    } catch {return send(response,400,{error:'请选择已保存的角色'});}
    try {return send(response,201,await create(body.roleId));}
    catch {return send(response,503,{error:'角色会话创建失败，请核对工作区和角色配置'});}
  };
}
