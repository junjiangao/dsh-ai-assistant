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
    protocol: 'http:',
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

const okHealth = () => ({ ok: true, state: 'listening', detail: '入站回调服务已就绪' });

/** @param {ReturnType<typeof createCtx>} host @param {any[]} mounted */
function register(host, mounted) {
  registerWecomSettingsOverview(host.ctx, mounted);
}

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

const single = [{ config: /** @type {any} */ (config), getHealth: okHealth }];

describe('channel-wecom 控制台状态接口', () => {
  it('注册 exact 路由并要求鉴权', () => {
    const host = createCtx();
    register(host, single);
    const route = host.routes[0];
    assert.equal(route.kind, 'exact');
    assert.equal(route.path, '/assistant-settings/wecom');
    assert.equal(route.auth, 'required');
  });

  it('一个实例都没启用时不注册任何路由', () => {
    const host = createCtx();
    register(host, []);
    assert.equal(host.routes.length, 0);
  });

  it('非默认实例保留子路径，并在响应里自报实例名', () => {
    const host = createCtx();
    register(host, [{ config: /** @type {any} */ ({ ...config, instance: 'prod' }), getHealth: okHealth }]);
    const paths = host.routes.map((route) => route.path);
    assert.deepEqual(paths, ['/assistant-settings/wecom', '/assistant-settings/wecom/prod']);
    const body = JSON.parse(String(call(host, { path: '/assistant-settings/wecom/prod' }).body));
    assert.equal(body.instance, 'prod');
    assert.equal(body.instances, undefined, '单实例子路径只给这一个实例');
  });

  it('多个实例时默认路径一次返回全部 instances，顶层仍是默认实例', () => {
    const host = createCtx();
    register(host, [
      { config: /** @type {any} */ (config), getHealth: okHealth },
      { config: /** @type {any} */ ({ ...config, instance: 'bot-chat', mode: 'bot', account: 'default' }),
        getHealth: () => ({ ok: true, state: 'connected', detail: '长连接已连接' }) }
    ]);
    const body = JSON.parse(String(call(host).body));
    // 顶层保持默认实例，旧脚本读 mode/account/health 不受影响。
    assert.equal(body.instance, 'wecom');
    assert.equal(body.mode, 'wecom');
    assert.deepEqual(body.instances.map((/** @type {any} */ entry) => entry.instance), ['wecom', 'bot-chat']);
    assert.deepEqual(body.instances[1], {
      instance: 'bot-chat', mode: 'bot', account: 'default', allowedUserCount: 2,
      health: { ok: true, state: 'connected', detail: '长连接已连接' }
    });
    // 非默认实例同时保留子路径
    assert.deepEqual(host.routes.map((route) => route.path), [
      '/assistant-settings/wecom', '/assistant-settings/wecom/bot-chat'
    ]);
  });

  it('非 owner 返回 403，不泄露任何配置', () => {
    const host = createCtx();
    register(host, single);
    const response = call(host, { principal: 'guest' });
    assert.equal(response.status, 403);
    assert.equal(response.headers['Cache-Control'], 'no-store');
    assert.equal(response.headers['Content-Type'], 'application/json; charset=utf-8');
    assert.deepEqual(Object.keys(JSON.parse(response.body)), ['error']);
  });

  it('非 GET 返回 405 并声明 Allow', () => {
    const host = createCtx();
    register(host, single);
    for (const method of ['POST', 'PUT', 'DELETE']) {
      const response = call(host, { method });
      assert.equal(response.status, 405, method);
      assert.equal(response.headers.Allow, 'GET', method);
      assert.equal(response.headers['Cache-Control'], 'no-store', method);
    }
  });

  it('owner 的 GET 只返回非敏感字段', () => {
    const host = createCtx();
    register(host, single);
    const response = call(host);
    assert.equal(response.status, 200);
    assert.equal(response.headers['Cache-Control'], 'no-store');
    assert.equal(response.headers['Content-Type'], 'application/json; charset=utf-8');
    const view = {
      mode: 'wecom',
      instance: 'wecom',
      account: 'default',
      allowedUserCount: 2,
      health: { ok: true, state: 'listening', detail: '入站回调服务已就绪' }
    };
    assert.deepEqual(JSON.parse(response.body), { ...view, instances: [view] });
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
    register(host, [{ config: /** @type {any} */ (config), getHealth: () => noisyHealth }]);
    const response = call(host);
    assert.equal(response.status, 200);
    const body = JSON.parse(response.body);
    assert.deepEqual(body.health, { ok: false, state: 'error', detail: '入站回调启动失败（EADDRINUSE）' });
    assert.deepEqual(body.instances[0].health, body.health);
    assert.equal(response.body.includes('/home/user'), false);
  });
});

it('owner 可并发编辑不同 Bot 的展示设置，同实例旧版本冲突且可恢复默认', async (t) => {
  const { Readable } = await import('node:stream');
  const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createReplySettings } = await import('../src/settings.js');
  const root = await mkdtemp(join(tmpdir(), 'wecom-reply-setting-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'reply.json');
  await writeFile(path, JSON.stringify({ ops: { revision: 1, mode: 'stream' } }));
  const model = createReplySettings(path);
  const host = createCtx();
  register(host, ['ops', 'work'].map((instance) => ({
    config: { ...config, instance, mode: 'bot' },
    getHealth: okHealth,
    streaming: () => model.read(instance, 'off', '部署'),
    edit: (revision, patch) => model.save(instance, revision, patch)
  })));
  async function save(instance, changes, revision = 0, origin = 'http://local') {
    const route = host.routes.find(({ path }) => path === '/assistant-settings/wecom');
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ instance, revision, ...changes }))]), {
      method: 'PUT', headers: { origin, host: 'local', 'content-type': 'application/json' }
    });
    let status;
    await route.handler(req, { writeHead(value) { status = value; return this; }, end() {} }, { principal: { kind: 'owner' } });
    return status;
  }
  assert.equal(model.read('ops', 'off', '部署').showThinking, true);
  assert.equal(await save('ops', { showThinking: false }, 1, 'https://another.example'), 403);
  assert.equal(await save('ops', { showThinking: 'false' }, 1), 400);
  assert.equal(await save('ops', {}, 1), 400);
  assert.equal(await save('ops', { showThinking: false }, 1), 200);
  assert.equal(await save('work', { mode: 'status' }), 200);
  assert.equal(await save('ops', { mode: 'off' }, 1), 409);
  const saved = createReplySettings(path).read('ops', 'off', '部署');
  assert.equal(saved.mode, 'stream');
  assert.equal(saved.showThinking, false);
  assert.equal(saved.thinkingOverride, true);
  assert.equal(await save('ops', { mode: 'status' }, 2), 200);
  assert.equal(model.read('ops', 'off', '部署').showThinking, false);
  assert.equal(await save('ops', { showThinking: null }, 3), 200);
  assert.equal(model.read('ops', 'off', '部署').mode, 'status');
  assert.equal(model.read('ops', 'off', '部署').showThinking, true);
  assert.equal(model.read('ops', 'off', '部署', false).showThinking, false);
  assert.equal(model.read('work', 'off', '部署').mode, 'status');
  assert.equal(model.read('work', 'off', '部署').showThinking, true);
});

it('自建应用可在控制台切换出站消息格式，清空覆盖回退部署默认', async (t) => {
  const { Readable } = await import('node:stream');
  const { mkdtemp, rm, readFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createReplySettings } = await import('../src/settings.js');
  const root = await mkdtemp(join(tmpdir(), 'wecom-format-setting-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'settings.json');
  const model = createReplySettings(path);
  const host = createCtx();
  register(host, [
    {
      config: { ...config, instance: 'wecom', mode: 'wecom' }, getHealth: okHealth,
      streaming: () => ({ mode: /** @type {const} */ ('off'), source: '传输模式', revision: 0, override: false,
        showThinking: false, thinkingOverride: false }),
      msgFormat: () => model.readFormat('wecom', 'text', 'DSH_WECOM_MSG_FORMAT'),
      edit: (revision, patch) => model.save('wecom', revision, patch)
    },
    {
      config: { ...config, instance: 'bot-chat', mode: 'bot' }, getHealth: okHealth,
      streaming: () => model.read('bot-chat', 'off', '部署'),
      edit: (revision, patch) => model.save('bot-chat', revision, patch)
    }
  ]);
  const route = host.routes.find(({ path: value }) => value === '/assistant-settings/wecom');
  assert.ok(route !== undefined, '未注册 /assistant-settings/wecom');
  /** @param {any} input */
  async function put(input) {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(input))]), {
      method: 'PUT', headers: { origin: 'http://local', host: 'local', 'content-type': 'application/json' }
    });
    let status = 0;
    let payload = '';
    await route.handler(req, {
      writeHead(value) { status = value; return this; },
      end(/** @type {string} */ value) { payload = value ?? ''; }
    }, { principal: { kind: 'owner' } });
    return { status, body: payload === '' ? undefined : JSON.parse(payload) };
  }

  const initial = JSON.parse(String(call(host).body));
  // 默认 text：微信插件只能看纯文本，切 markdown 是显式选择。
  assert.deepEqual(initial.instances[0].msgFormat, {
    value: 'text', source: 'DSH_WECOM_MSG_FORMAT', revision: 0, override: false, supported: true
  });
  assert.equal(initial.instances[0].streaming.supported, false, '自建应用的回复展示不可编辑');
  assert.equal(initial.instances[1].msgFormat, undefined, '智能机器人没有出站消息格式');

  const switched = await put({ instance: 'wecom', revision: 0, msgFormat: 'markdown' });
  assert.equal(switched.status, 200);
  assert.deepEqual(switched.body.instances[0].msgFormat, {
    value: 'markdown', source: 'Web', revision: 1, override: true, supported: true
  });
  assert.equal(model.readFormat('wecom', 'text', 'x').value, 'markdown', '保存后立即生效');

  assert.equal((await put({ instance: 'wecom', revision: 1, msgFormat: 'html' })).status, 400, '非法格式');
  assert.equal((await put({ instance: 'wecom', revision: 1, mode: 'stream' })).status, 400, '回复展示字段只给 bot');
  assert.equal((await put({ instance: 'bot-chat', revision: 0, msgFormat: 'markdown' })).status, 400, '智能机器人没有消息格式');
  assert.equal((await put({ instance: 'wecom', revision: 0, msgFormat: 'text' })).status, 409, '旧版本冲突');

  const cleared = await put({ instance: 'wecom', revision: 1, msgFormat: null });
  assert.equal(cleared.status, 200);
  assert.deepEqual(cleared.body.instances[0].msgFormat, {
    value: 'text', source: 'DSH_WECOM_MSG_FORMAT', revision: 2, override: false, supported: true
  });
  const saved = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(saved.wecom.msgFormat, null, '清空覆盖写回 null，下一次读回退到部署默认');
});
