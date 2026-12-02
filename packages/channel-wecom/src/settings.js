/**
 * 控制台「消息通道」页签用的企业微信状态接口。
 *
 * 与 channel-telegram 的同名接口保持同样的鉴权与错误语义（非 owner 403、非 GET 405），
 * 只暴露**非敏感**字段：模式、账号、owner 白名单人数、健康状态，以及可在线编辑的两项设置——
 * 智能机器人的回复展示、自建应用的出站消息格式（text / markdown）。
 * corpSecret、token、encodingAESKey、botId/corpId、代理与 allowedUsers 成员列表一律不出接口：
 * 这些值复制到浏览器里没有任何用途，却会被缓存、截图或误贴到别处。
 *
 * **多实例**：同进程可以有多个企业微信实例（`DSH_WECOM_INSTANCES`），每个实例各自持有
 * 模式、账号与健康状态。控制台必须一次看全，否则"只显示默认实例"会让另一个实例的
 * 断线/失败完全隐形。因此默认路径返回 `instances` 数组，顶层字段保留默认实例的值
 * 兼容既有脚本；非默认实例另外保留单实例子路径，供程序化探针直连。
 *
 * **在线编辑**：PUT 带 `instance` + `revision` + 要改的字段（`mode`/`showThinking` 只给 bot，
 * `msgFormat` 只给自建应用），字段与实例能力不配套时按 400 拒绝；`null` 表示清空覆盖、回退部署默认。
 * 两类设置共用同一个 revision 计数器（同一个文件），并发写只会有一次成功，另一次拿到 409。
 *
 * @typedef {object} WecomHealth
 * @property {boolean} ok
 * @property {string} state 启动阶段：starting / connected / disconnected / listening / ready / error
 * @property {string} detail 一行说明；不得包含凭据或本机路径
 */

import { readFileSync } from 'node:fs';
import { writeJsonAtomicSync } from '@junjiangao/channel-core';
import { DEFAULT_INSTANCE } from './config.js';

/** @typedef {'off'|'status'|'stream'} ReplyMode */
/** @typedef {'text'|'markdown'} MsgFormat */
/** @typedef {{mode:ReplyMode,source:string,revision:number,override:boolean,showThinking:boolean,thinkingOverride:boolean}} ReplySetting */
/** @typedef {{value:MsgFormat,source:string,revision:number,override:boolean}} FormatSetting */
/** @typedef {{mode?:ReplyMode|null,showThinking?:boolean|null,msgFormat?:MsgFormat|null}} SettingsPatch */
/** @typedef {{config:Pick<import('./config.js').WecomConfig,'instance'|'account'|'mode'|'allowedUsers'>,
 * getHealth:()=>WecomHealth, modeSource?:string, notes?:string[], streaming?:()=>ReplySetting,
 * msgFormat?:()=>FormatSetting, edit?:(revision:number,patch:SettingsPatch)=>boolean}} MountedInstance */

/** @param {unknown} mode @returns {mode is ReplyMode} */
function validReplyMode(mode) {
  return mode === 'off' || mode === 'status' || mode === 'stream';
}

/** @param {unknown} format @returns {format is MsgFormat} */
function validMsgFormat(format) {
  return format === 'text' || format === 'markdown';
}

/** @param {string} path */
export function createReplySettings(path) {
  /** @type {Record<string,{revision:number,mode:ReplyMode|null,showThinking?:boolean|null,msgFormat?:MsgFormat|null}>} */
  let states = Object.create(null);
  try {
    const value = JSON.parse(readFileSync(path, 'utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        Object.values(value).some((row) => !row || !Number.isSafeInteger(row.revision) || row.revision < 0 ||
          (row.mode !== null && !validReplyMode(row.mode)) ||
          (row.msgFormat != null && !validMsgFormat(row.msgFormat)) ||
          (row.showThinking != null && typeof row.showThinking !== 'boolean'))) throw new Error();
    states = Object.assign(Object.create(null), value);
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error)?.code !== 'ENOENT') throw new Error('无法读取企微实例设置');
  }
  return {
    /**
     * @param {string} instance @param {ReplyMode} fallback @param {string} source
     * @param {boolean} [fallbackThinking] @returns {ReplySetting}
     */
    read(instance, fallback, source, fallbackThinking = true) {
      const state = states[instance];
      return {
        mode: state?.mode ?? fallback,
        source: state?.mode != null ? 'Web' : source,
        revision: state?.revision ?? 0,
        override: state?.mode != null,
        showThinking: state?.showThinking ?? fallbackThinking,
        thinkingOverride: state?.showThinking != null
      };
    },
    /**
     * 自建应用的出站消息格式。与回复展示共用一份文件与同一个 revision 计数器：
     * 一个实例只会有一种模式，两个入口不会互相覆盖。
     * @param {string} instance @param {MsgFormat} fallback @param {string} source @returns {FormatSetting}
     */
    readFormat(instance, fallback, source) {
      const state = states[instance];
      return {
        value: state?.msgFormat ?? fallback,
        source: state?.msgFormat != null ? 'Web' : source,
        revision: state?.revision ?? 0,
        override: state?.msgFormat != null
      };
    },
    /**
     * @param {string} instance @param {number} revision @param {SettingsPatch} patch
     */
    save(instance, revision, patch) {
      const state = states[instance];
      if (revision !== (state?.revision ?? 0)) return false;
      const next = Object.assign(Object.create(null), states, { [instance]: {
        revision: revision + 1,
        mode: patch.mode === undefined ? state?.mode ?? null : patch.mode,
        showThinking: patch.showThinking === undefined ? state?.showThinking ?? null : patch.showThinking,
        msgFormat: patch.msgFormat === undefined ? state?.msgFormat ?? null : patch.msgFormat
      } });
      writeJsonAtomicSync(path, next);
      states = next;
      return true;
    }
  };
}

const MAX_BODY_BYTES = 2048;

/** @param {import('node:http').IncomingMessage} request */
async function readUpdate(request) {
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    const data = Buffer.from(chunk);
    size += data.length;
    if (size > MAX_BODY_BYTES) return undefined;
    chunks.push(data);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/**
 * 设置页路径。默认实例沿用 `/assistant-settings/wecom`（既有前端、文档与脚本都指着它），
 * 其余实例挂在子路径下——同一进程注册两个相同 path 会互相覆盖，也会让"看的是哪一个"失去意义。
 * @param {string} instance
 * @returns {string}
 */
export function wecomSettingsPath(instance) {
  return instance === DEFAULT_INSTANCE ? '/assistant-settings/wecom' : '/assistant-settings/wecom/' + instance;
}

/**
 * 单个实例的非敏感视图。逐字段挑而不是整对象透传：
 * 将来 transport 在 health 上附加诊断字段也不会漏出去。
 * 可编辑设置沿用配置项名（streaming / msgFormat），值里带 revision 供 PUT 做乐观并发。
 * @param {MountedInstance} entry
 */
function instanceView({ config, getHealth, modeSource, notes, streaming, msgFormat, edit }) {
  const health = getHealth();
  return {
    instance: config.instance,
    mode: config.mode,
    account: config.account,
    allowedUserCount: config.allowedUsers.length,
    ...(modeSource === undefined ? {} : { modeSource }),
    ...(notes === undefined ? {} : { notes }),
    // 回复展示只对智能机器人可编辑；出站消息格式只对自建应用可编辑。两者共用同一个 edit。
    ...(streaming === undefined ? {} : { streaming: { ...streaming(), supported: edit !== undefined && config.mode === 'bot' } }),
    ...(msgFormat === undefined ? {} : { msgFormat: { ...msgFormat(), supported: edit !== undefined } }),
    health: { ok: health.ok === true, state: String(health.state), detail: String(health.detail) }
  };
}

/**
 * 注册通道状态接口。由 `apply` 在**收集完所有实例之后**调用一次：
 * 聚合口径只有一处，避免每个实例各注册一次同路径互相覆盖。
 *
 * 一个实例都没启用时不注册任何路由（前端据此显示"当前实例未启用企业微信"）。
 *
 * @param {any} ctx
 * @param {MountedInstance[]} mounted
 * @returns {void}
 */
export function registerWecomSettingsOverview(ctx, mounted) {
  if (!Array.isArray(mounted) || mounted.length === 0) return;
  ctx.inject?.(['webServer'], (/** @type {any} */ child) => {
    /**
     * @param {string} path
     * @param {() => object} build
     * @param {MountedInstance[]} editable
     */
    const serve = (path, build, editable) => child.effect(() => child.webServer.register({
      kind: 'exact', path, auth: 'required',
      /**
       * @param {import('node:http').IncomingMessage} request
       * @param {import('node:http').ServerResponse} response
       * @param {{principal?:{kind?:string}}} [peer]
       */
      async handler(request, response, peer) {
        const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
        if (peer?.principal?.kind !== 'owner') {
          response.writeHead(403, headers).end(JSON.stringify({ error: '需要宿主所有者权限' }));
        } else if (request.method === 'GET') {
          response.writeHead(200, headers).end(JSON.stringify(build()));
        } else if (request.method === 'PUT' && editable.length > 0) {
          const error = (/** @type {number} */ status, /** @type {string} */ message) =>
            response.writeHead(status, headers).end(JSON.stringify({ error: message }));
          if (request.headers.origin !== child.webServer.protocol + '//' + request.headers.host) {
            error(403, '请求来源无效');
            return;
          }
          if (request.headers['content-type']?.split(';', 1)[0]?.trim() !== 'application/json' ||
              Number(request.headers['content-length'] ?? 0) > MAX_BODY_BYTES) {
            error(400, '请求格式无效');
            return;
          }
          let input;
          try { input = await readUpdate(request); }
          catch { error(400, '请求格式无效'); return; }
          const entry = editable.find((row) => row.config.instance === input?.instance);
          /** @type {SettingsPatch} */
          const patch = {};
          if (input?.mode !== undefined) patch.mode = input.mode;
          if (input?.showThinking !== undefined) patch.showThinking = input.showThinking;
          if (input?.msgFormat !== undefined) patch.msgFormat = input.msgFormat;
          const replyFields = patch.mode !== undefined || patch.showThinking !== undefined;
          if (entry?.edit === undefined || !Number.isSafeInteger(input?.revision) || input.revision < 0 ||
              Object.keys(patch).length === 0 ||
              (patch.mode != null && !validReplyMode(patch.mode)) ||
              (patch.showThinking != null && typeof patch.showThinking !== 'boolean') ||
              (patch.msgFormat != null && !validMsgFormat(patch.msgFormat)) ||
              // 字段与能力必须配套：回复展示只给 bot，消息格式只给自建应用。
              (replyFields && (entry.streaming === undefined || entry.config.mode !== 'bot')) ||
              (patch.msgFormat !== undefined && entry.msgFormat === undefined)) {
            error(400, '实例、展示设置或版本无效');
            return;
          }
          try {
            if (!entry.edit(input.revision, patch)) {
              error(409, '设置已在其他页面更新，请刷新后重试');
              return;
            }
            response.writeHead(200, headers).end(JSON.stringify(build()));
          } catch {
            error(500, '无法保存回复展示设置');
          }
        } else {
          response.writeHead(405, { ...headers, Allow: editable.length > 0 ? 'GET, PUT' : 'GET' }).end(JSON.stringify({ error: '此方法不可用' }));
        }
      }
    }), 'channel-wecom: settings ' + path);

    // 默认路径：默认实例的字段摊在顶层（兼容旧脚本），另外附全量 instances。
    serve('/assistant-settings/wecom', () => {
      const instances = mounted.map(instanceView);
      const primary = instances.find((view) => view.instance === DEFAULT_INSTANCE) ?? instances[0];
      return { ...primary, instances };
    }, mounted.filter((entry) => entry.edit !== undefined));

    // 非默认实例的单实例子路径：运维脚本按实例名直连，不必自己从数组里挑。
    for (const entry of mounted) {
      if (entry.config.instance === DEFAULT_INSTANCE) continue;
      serve(wecomSettingsPath(entry.config.instance), () => instanceView(entry), entry.edit === undefined ? [] : [entry]);
    }
  });
}
