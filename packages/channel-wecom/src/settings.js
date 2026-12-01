/**
 * 控制台「消息通道」页签用的企业微信状态接口。
 *
 * 与 channel-telegram 的同名接口保持同样的鉴权与错误语义（非 owner 403、非 GET 405），
 * 只暴露**非敏感**字段：模式、账号、owner 白名单人数与健康状态。
 * corpSecret、token、encodingAESKey、botId/corpId、代理与 allowedUsers 成员列表一律不出接口：
 * 这些值复制到浏览器里没有任何用途，却会被缓存、截图或误贴到别处。
 *
 * **多实例**：同进程可以有多个企业微信实例（`DSH_WECOM_INSTANCES`），每个实例各自持有
 * 模式、账号与健康状态。控制台必须一次看全，否则"只显示默认实例"会让另一个实例的
 * 断线/失败完全隐形。因此默认路径返回 `instances` 数组，顶层字段保留默认实例的值
 * 兼容既有脚本；非默认实例另外保留单实例子路径，供程序化探针直连。
 *
 * @typedef {object} WecomHealth
 * @property {boolean} ok
 * @property {string} state 启动阶段：starting / connected / disconnected / listening / ready / error
 * @property {string} detail 一行说明；不得包含凭据或本机路径
 */

import { DEFAULT_INSTANCE } from './config.js';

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
 * @param {Readonly<import('./config.js').WecomConfig>} config
 * @param {() => WecomHealth} getHealth
 * @returns {{ instance: string, mode: string, account: string, allowedUserCount: number, health: WecomHealth }}
 */
function instanceView(config, getHealth) {
  const health = getHealth();
  return {
    instance: config.instance,
    mode: config.mode,
    account: config.account,
    allowedUserCount: config.allowedUsers.length,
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
 * @param {{ config: Readonly<import('./config.js').WecomConfig>, getHealth: () => WecomHealth }[]} mounted
 * @returns {void}
 */
export function registerWecomSettingsOverview(ctx, mounted) {
  if (!Array.isArray(mounted) || mounted.length === 0) return;
  ctx.inject?.(['webServer'], (/** @type {any} */ child) => {
    /**
     * @param {string} path
     * @param {() => object} build
     */
    const serve = (path, build) => child.effect(() => child.webServer.register({
      kind: 'exact', path, auth: 'required',
      /**
       * @param {import('node:http').IncomingMessage} request
       * @param {import('node:http').ServerResponse} response
       * @param {{principal?:{kind?:string}}} [peer]
       */
      handler(request, response, peer) {
        const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
        if (peer?.principal?.kind !== 'owner') {
          response.writeHead(403, headers).end(JSON.stringify({ error: '需要宿主所有者权限' }));
        } else if (request.method !== 'GET') {
          response.writeHead(405, { ...headers, Allow: 'GET' }).end(JSON.stringify({ error: '此方法不可用' }));
        } else {
          response.writeHead(200, headers).end(JSON.stringify(build()));
        }
      }
    }), 'channel-wecom: settings ' + path);

    // 默认路径：默认实例的字段摊在顶层（兼容旧脚本），另外附全量 instances。
    serve('/assistant-settings/wecom', () => {
      const instances = mounted.map(({ config, getHealth }) => instanceView(config, getHealth));
      const primary = instances.find((view) => view.instance === DEFAULT_INSTANCE) ?? instances[0];
      return { ...primary, instances };
    });

    // 非默认实例的单实例子路径：运维脚本按实例名直连，不必自己从数组里挑。
    for (const { config, getHealth } of mounted) {
      if (config.instance === DEFAULT_INSTANCE) continue;
      serve(wecomSettingsPath(config.instance), () => instanceView(config, getHealth));
    }
  });
}
