import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { registerWecomSettingsOverview } from '../src/settings.js';

/** 只实现插件用到的 inject/effect/webServer 三面。 */
function createCtx() {
  /** @type {any[]} */
  const routes = [];
  /** @type {(() => any)[]} */
  const disposers = [];
  const webServer = {
    /** @param {any} route */
    register(route) {
      routes.push(route);
      return () => {};
    }
  };
  const ctx = {
    /**
     * @param {string[]} names
     * @param {(child: any) => void} callback
     */
    inject(names, callback) {
      if (!names.includes('webServer')) return;
      callback({
        effect(/** @type {() => any} */ factory) {
          const dispose = factory();
          if (typeof dispose === 'function') disposers.push(dispose);
          return dispose;
        },
        webServer
      });
    }
  };
  return { ctx, routes, disposers };
}

/** 配置里塞满不该外泄的字段：接口只允许返回模式、账号、人数与健康状态。 */
const config = {
  mode: /** @type {const} */ ('wecom'),
  instance: 'wecom',
  account: 'default',
  allowedUsers: Object.freeze(['zhangsan', 'lisi']),
  corpId: 'ww-corp-id',
  corpSecret: 'corp-secret-value',
  token: 'callback-token',
  encodingAESKey: 'encoding-aes-key',
  bot: { id: 'bot-id-value', secret: 'bot-secret-value', url: 'wss://example.invalid' },
  bridge: { sendUrl: 'http://127.0.0.1:8788/send', key: 'bridge-key-value' },
  proxy: 'http://user:pass@proxy.invalid:8080'
};

/**
 * 同步驱动注册好的 handler：这些接口不读写请求流，不需要真开端口。
 * @param {{ routes: any[] }} host
 * @param {{ method?: string, principal?: string, path?: string }} [options]
 */
function call(host, { method = 'GET', principal = 'owner', path = '/assistant-settings/wecom' } = {}) {
  const route = host.routes.find((entry) => entry.path === path);
  assert.ok(route !== undefined, '未注册 ' + path);
  /** @type {any} */
  const response = {
    status: 0,
    headers: /** @type {Record<string, string>} */ ({}),
    body: '',
    /** @param {number} status @param {Record<string, string>} headers */
    writeHead(status, headers) {
      this.status = status;
      this.headers = headers;
      return this;
    },
    /** @param {string} body */
    end(body) {
      this.body = body;
      return this;
    }
  };
  route.handler({ method }, response, { principal: { kind: principal } });
  return response;
}

describe('channel-wecom 控制台状态接口', () => {
  it('注册 exact 路由并要求鉴权', () => {
    const host = createCtx();
    registerWecomSettingsOverview(host.ctx, /** @type {any} */ (config), () => ({ ok: true, state: 'listening', detail: '入站回调服务已就绪' }));
    const route = host.routes[0];
    assert.equal(route.kind, 'exact');
    assert.equal(route.path, '/assistant-settings/wecom');
    assert.equal(route.auth, 'required');
  });

  it('非默认实例挂到子路径，并在响应里自报实例名', () => {
    const host = createCtx();
    registerWecomSettingsOverview(host.ctx, /** @type {any} */ ({ ...config, instance: 'prod' }), () => ({ ok: true, state: 'listening', detail: 'ok' }));
    const route = host.routes[0];
    assert.equal(route.path, '/assistant-settings/wecom/prod');
    const response = call(host, { path: '/assistant-settings/wecom/prod' });
    const body = JSON.parse(String(response.body));
    assert.equal(body.instance, 'prod');
  });

  it('非 owner 返回 403，不泄露任何配置', () => {
    const host = createCtx();
    registerWecomSettingsOverview(host.ctx, /** @type {any} */ (config), () => ({ ok: true, state: 'listening', detail: '入站回调服务已就绪' }));
    const response = call(host, { principal: 'guest' });
    assert.equal(response.status, 403);
    assert.equal(response.headers['Cache-Control'], 'no-store');
    assert.equal(response.headers['Content-Type'], 'application/json; charset=utf-8');
    assert.deepEqual(Object.keys(JSON.parse(response.body)), ['error']);
  });

  it('非 GET 返回 405 并声明 Allow', () => {
    const host = createCtx();
    registerWecomSettingsOverview(host.ctx, /** @type {any} */ (config), () => ({ ok: true, state: 'listening', detail: '入站回调服务已就绪' }));
    for (const method of ['POST', 'PUT', 'DELETE']) {
      const response = call(host, { method });
      assert.equal(response.status, 405, method);
      assert.equal(response.headers.Allow, 'GET', method);
      assert.equal(response.headers['Cache-Control'], 'no-store', method);
    }
  });

  it('owner 的 GET 只返回非敏感字段', () => {
    const host = createCtx();
    registerWecomSettingsOverview(host.ctx, /** @type {any} */ (config), () => ({ ok: true, state: 'listening', detail: '入站回调服务已就绪' }));
    const response = call(host);
    assert.equal(response.status, 200);
    assert.equal(response.headers['Cache-Control'], 'no-store');
    assert.equal(response.headers['Content-Type'], 'application/json; charset=utf-8');
    assert.deepEqual(JSON.parse(response.body), {
      mode: 'wecom',
      instance: 'wecom',
      account: 'default',
      allowedUserCount: 2,
      health: { ok: true, state: 'listening', detail: '入站回调服务已就绪' }
    });
    // 白名单成员与全部凭据都不能出现在响应原文里。
    for (const forbidden of ['zhangsan', 'lisi', 'corp-secret-value', 'callback-token', 'encoding-aes-key',
      'bot-id-value', 'bot-secret-value', 'bridge-key-value', 'ww-corp-id', 'proxy.invalid']) {
      assert.equal(response.body.includes(forbidden), false, '响应泄露了 ' + forbidden);
    }
  });

  it('health 上的额外字段不会透传出去', () => {
    const host = createCtx();
    // 将来的 transport 若在 health 上挂诊断字段，也不能跟着出去。
    const noisyHealth = /** @type {any} */ ({
      ok: false,
      state: 'error',
      detail: '入站回调启动失败（EADDRINUSE）',
      token: 'callback-token',
      inboxDir: '/home/user/.dsh-assistant/channels'
    });
    registerWecomSettingsOverview(host.ctx, /** @type {any} */ (config), () => noisyHealth);
    const response = call(host);
    assert.equal(response.status, 200);
    assert.deepEqual(JSON.parse(response.body).health, {
      ok: false, state: 'error', detail: '入站回调启动失败（EADDRINUSE）'
    });
    assert.equal(response.body.includes('/home/user'), false);
  });
});
