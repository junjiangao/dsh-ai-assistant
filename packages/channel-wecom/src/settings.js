/**
 * 控制台「消息通道」页签用的企业微信状态接口。
 *
 * 与 channel-telegram 的同名接口保持同样的鉴权与错误语义（非 owner 403、非 GET 405），
 * 只暴露**非敏感**字段：模式、账号、owner 白名单人数与健康状态。
 * corpSecret、token、encodingAESKey、botId/corpId、代理与 allowedUsers 成员列表一律不出接口：
 * 这些值复制到浏览器里没有任何用途，却会被缓存、截图或误贴到别处。
 *
 * @typedef {object} WecomHealth
 * @property {boolean} ok
 * @property {string} state 启动阶段：starting / connected / disconnected / listening / ready / error
 * @property {string} detail 一行说明；不得包含凭据或本机路径
 */

/**
 * 设置页路径。默认实例沿用 `/assistant-settings/wecom`（既有前端、文档与脚本都指着它），
 * 其余实例挂在子路径下——同一进程注册两个相同 path 会互相覆盖，也会让"看的是哪一个"失去意义。
 * @param {string} instance
 * @returns {string}
 */
export function wecomSettingsPath(instance) {
  return instance === 'wecom' ? '/assistant-settings/wecom' : '/assistant-settings/wecom/' + instance;
}

/**
 * @param {any} ctx
 * @param {Readonly<import('./config.js').WecomConfig>} config
 * @param {() => WecomHealth} getHealth 每次请求时取当前状态（启动是异步的，注册时还没有结论）
 * @returns {void}
 */
export function registerWecomSettingsOverview(ctx, config, getHealth) {
  ctx.inject?.(['webServer'], (/** @type {any} */ child) => {
    child.effect(() => child.webServer.register({
      kind: 'exact', path: wecomSettingsPath(config.instance), auth: 'required',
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
          const health = getHealth();
          response.writeHead(200, headers).end(JSON.stringify({
            mode: config.mode,
            instance: config.instance,
            account: config.account,
            allowedUserCount: config.allowedUsers.length,
            // 逐字段挑而不是整对象透传：将来 transport 在 health 上附加诊断字段也不会漏出去。
            health: { ok: health.ok === true, state: String(health.state), detail: String(health.detail) }
          }));
        }
      }
    }), 'channel-wecom: settings overview');
  });
}
