import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { apply } from '../src/index.js';
import { sleep } from './support/fake-host.js';

const AES_KEY = 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG';

/**
 * 假 ctx：只实现插件用到的面，并把 effect/disposer 收起来。
 * @param {{ services?: Record<string, any> }} [options]
 */
function createCtx({ services = {} } = {}) {
  /** @type {Map<string, any>} */
  const provided = new Map(Object.entries(services));
  /** @type {any[]} */
  const adapters = [];
  /** @type {string[]} */
  const logs = [];
  /** @type {(() => any)[]} */
  const disposers = [];
  /** @type {any[]} */
  const webRoutes = [];
  const webServer = {
    /** @param {any} route */
    register(route) {
      webRoutes.push(route);
      return () => {};
    }
  };

  /** @type {any[]} */
  const ingested = [];
  /** @type {any} */
  const channelCore = {
    /** @param {any} adapter */
    registerAdapter(adapter) {
      adapters.push(adapter);
      return {
        ingest: async (/** @type {any} */ event) => {
          ingested.push(event);
          return { status: 'accepted' };
        },
        cursor: { get: () => null },
        advanceCursor: async () => ({ advanced: false }),
        reportPoll: () => {},
        reportError: () => {},
        reportHealth: () => {},
        saveAttachment: async () => '/tmp/inbox/x',
        inboxDir: '/tmp/inbox',
        stats: () => ({ inFlight: 0, queueDepth: 0 }),
        log: { info: () => {}, warn: () => {} }
      };
    }
  };
  provided.set('channelCore', channelCore);

  /** @type {any} */
  const ctx = {
    get: (/** @type {string} */ name) => provided.get(name),
    provide(/** @type {string} */ name, /** @type {any} */ value) {
      provided.set(name, value);
      return () => provided.delete(name);
    },
    effect(/** @type {() => any} */ factory) {
      const dispose = factory();
      if (typeof dispose === 'function') disposers.push(dispose);
      return dispose;
    },
    /**
     * 只模拟 webServer 注入：settings 接口靠它注册路由。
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
    },
    logger: {
      debug: () => {},
      info: (/** @type {string} */ message) => logs.push(message),
      warn: (/** @type {string} */ message) => logs.push('warn: ' + message),
      error: (/** @type {string} */ message) => logs.push('error: ' + message)
    }
  };

  return {
    ctx,
    provided,
    adapters,
    ingested,
    logs,
    webRoutes,
    home: '',
    async disposeAll() {
      for (const dispose of [...disposers].reverse()) await dispose();
    }
  };
}

/**
 * 临时设置 process.env 并在 restore 时还原：多实例的实例名与前缀凭据都由 env 驱动，
 * 而插件读的是 process.env（与 systemd EnvironmentFile 一致），只能这样喂。
 */
class EnvScope {
  /** @param {Record<string, string>} values */
  constructor(values) {
    /** @type {Map<string, string | undefined>} */
    this.saved = new Map();
    for (const [key, value] of Object.entries(values)) {
      this.saved.set(key, process.env[key]);
      process.env[key] = value;
    }
  }

  restore() {
    for (const [key, value] of this.saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** @param {Record<string, string>} [overrides] */
const baseEnv = (overrides = {}) => ({
  DSH_WECOM_ALLOWED_USERS: 'zhangsan',
  DSH_WECOM_CORP_ID: 'ww-corp',
  DSH_WECOM_CORP_SECRET: 'secret',
  DSH_WECOM_AGENT_ID: '1000002',
  DSH_WECOM_TOKEN: 'token',
  DSH_WECOM_ENCODING_AES_KEY: AES_KEY,
  ...overrides
});

/**
 * 用显式配置而不是 process.env：测试之间不互相污染。
 * `home` 也显式给临时目录：否则 dshHome 会落到真实的 ~/.dsh-assistant。
 * @param {Record<string, any>} raw
 * @param {{ services?: Record<string, any>, home?: string }} [options]
 */
function start(raw, options = {}) {
  const host = createCtx(options);
  const home = options.home ?? mkdtempSync(join(tmpdir(), 'wecom-plugin-'));
  apply(host.ctx, { port: 0, home, ...raw });
  host.home = home;
  return host;
}

/**
 * 直接同步驱动 settings 接口的 handler：这些接口不读写请求流，不需要真开端口。
 * @param {ReturnType<typeof start>} host
 * @param {{ method?: string, principal?: string }} [options]
 */
function readWecomSettings(host, { method = 'GET', principal = 'owner' } = {}) {
  const route = host.webRoutes.find((entry) => entry.path === '/assistant-settings/wecom');
  assert.ok(route !== undefined, '未注册 /assistant-settings/wecom');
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
  return /** @type {{ status: number, headers: Record<string, string>, body: string }} */ (response);
}

/** @param {ReturnType<typeof start>} host */
function settingsOverview(host) {
  const response = readWecomSettings(host);
  assert.equal(response.status, 200, response.body);
  return JSON.parse(response.body);
}

describe('channel-wecom 插件', () => {
  it('没配置模式时静默关闭：不注册适配器、不起端口', async () => {
    const host = start({});
    assert.equal(host.adapters.length, 0);
    assert.ok(host.logs.some((line) => line.includes('未启用')), host.logs.join('\n'));
    await host.disposeAll();
  });

  it('--once / --doctor 下直接返回（与 telegram 同一条兜底）', async () => {
    const host = start({ mode: 'simulated', allowedUsers: ['zhangsan'] }, {
      services: { assistantStartup: { mode: 'doctor' } }
    });
    assert.equal(host.adapters.length, 0);
    await host.disposeAll();
  });

  it('占位符模式：注册 wecom 适配器、声明不可编辑，dispose 后停掉轮询', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wecom-plugin-'));
    const host = start({ mode: 'simulated', allowedUsers: ['zhangsan'], simulateDir: dir });
    assert.equal(host.adapters.length, 1);
    assert.equal(host.adapters[0].id, 'wecom');
    assert.equal(host.adapters[0].capabilities.edit, false);
    await sleep(40);
    await host.disposeAll();
  });

  it('wecom 模式缺配置时抛错（启动即失败，不静默降级）', () => {
    assert.throws(() => start({ mode: 'wecom' }, { services: {} }), /DSH_WECOM_CORP_ID|缺少/u);
  });

  it('wecom 模式：注册适配器并起 loopback 入站服务', async () => {
    // apiBase 指向本地空端口：探活立刻失败，测试不会真的访问企业微信。
    const host = start({
      mode: 'wecom',
      allowedUsers: ['zhangsan'],
      corpId: 'ww-corp',
      corpSecret: 'secret',
      agentId: '1000002',
      token: 'token',
      encodingAESKey: AES_KEY,
      apiBase: 'http://127.0.0.1:1'
    });
    assert.equal(host.adapters.length, 1);
    await sleep(60);
    const line = host.logs.find((entry) => entry.includes('入站回调监听'));
    assert.ok(line !== undefined, host.logs.join('\n'));
    assert.match(String(line), /http:\/\/127\.0\.0\.1:\d+\/wecom\/callback/u);
    await host.disposeAll();
  });

  it('bridge 模式：起入站服务，并且能收到桥接进程推来的 JSON', async () => {
    const host = start({
      mode: 'bridge',
      allowedUsers: ['zhangsan'],
      bridgeSendUrl: 'http://127.0.0.1:1/send',
      bridgeKey: 'shared'
    });
    await sleep(60);
    const line = host.logs.find((entry) => entry.includes('入站回调监听'));
    const match = /http:\/\/127\.0\.0\.1:(\d+)(\/[^\s（]+)/u.exec(String(line));
    assert.ok(match !== null, host.logs.join('\n'));
    const url = 'http://127.0.0.1:' + String(match?.[1]) + String(match?.[2]);
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'x-bridge-key': 'shared' },
      body: JSON.stringify({ id: 'b-1', userId: 'zhangsan', text: '在吗' })
    });
    assert.equal(response.status, 200);
    await sleep(20);
    await host.disposeAll();
    // dispose 之后端口必须关掉。
    await assert.rejects(fetch(url, { method: 'POST', body: '{}' }));
  });


  it('启动恢复失败（epoch 无法落盘）：start() 拒绝、ready=false、accept 与 enqueue 都被拒', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wecom-plugin-epochfail-'));
    const home = join(root, 'home');
    const inboxDir = join(home, 'channels', 'wecom', 'default');
    mkdirSync(inboxDir, { recursive: true });
    mkdirSync(join(inboxDir, 'choice-epoch.json'), { recursive: true }); // 让 rename 落到目录上
    const host = start({
      mode: 'wecom',
      allowedUsers: ['zhangsan'],
      corpId: 'ww-corp',
      corpSecret: 'secret',
      agentId: '1000002',
      token: 'token',
      encodingAESKey: AES_KEY,
      apiBase: 'http://127.0.0.1:1',
      port: 0
    }, { home });
    await sleep(80);
    assert.ok(host.logs.some((line) => line.includes('通道启动失败')), host.logs.join('\n'));
    assert.equal(host.logs.some((line) => line.includes('入站回调监听')), false, '启动失败时绝不能开放入站回调');
    const health = settingsOverview(host).health;
    assert.equal(health.ok, false);
    assert.equal(health.state, 'error');
    assert.match(health.detail, /^通道启动失败/u);
    assert.equal(health.detail.includes(root), false, health.detail);
    await host.disposeAll();
  });

  it('未启用通道时不注册 settings 接口（控制台得到 404）', async () => {
    const host = start({});
    assert.equal(host.webRoutes.length, 0);
    await host.disposeAll();
  });

  it('占位符模式：health 从 starting 变为 ready，接口只返回非敏感字段', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wecom-plugin-'));
    const host = start({ mode: 'simulated', allowedUsers: ['zhangsan', 'lisi'], simulateDir: dir });
    // apply 返回时适配器还在异步启动：如实报告 starting，而不是假装就绪。
    const initial = settingsOverview(host);
    assert.equal(initial.health.state, 'starting');
    assert.equal(initial.health.ok, false);
    assert.equal(initial.health.detail, '正在启动企业微信通道');

    await sleep(60);
    const overview = settingsOverview(host);
    const view = {
      mode: 'simulated',
      instance: 'wecom',
      account: 'default',
      allowedUserCount: 2,
      modeSource: 'Profile', notes: [],
      streaming: { mode: 'off', source: '传输模式', revision: 0, override: false,
        showThinking: false, thinkingOverride: false, supported: false },
      health: { ok: true, state: 'ready', detail: '本地模拟传输已就绪' }
    };
    // 单实例时 instances 里就它自己：控制台按数组渲染，旧脚本仍读顶层字段。
    assert.deepEqual(overview, { ...view, instances: [view] });
    assert.equal(JSON.stringify(overview).includes('zhangsan'), false);
    assert.equal(readWecomSettings(host, { principal: 'guest' }).status, 403);
    assert.equal(readWecomSettings(host, { method: 'POST' }).status, 405);
    await host.disposeAll();
  });

  it('wecom 模式：入站服务就绪后 health.state 变为 listening', async () => {
    const host = start({
      mode: 'wecom',
      allowedUsers: ['zhangsan'],
      corpId: 'ww-corp',
      corpSecret: 'secret',
      agentId: '1000002',
      token: 'token',
      encodingAESKey: AES_KEY,
      apiBase: 'http://127.0.0.1:1',
      port: 0
    });
    await sleep(80);
    const overview = settingsOverview(host);
    assert.deepEqual(overview.health, { ok: true, state: 'listening', detail: '入站回调服务已就绪' });
    // 自建应用暴露可在线切换的出站消息格式；默认 text 兼容微信插件。
    assert.deepEqual(overview.msgFormat, { value: 'text', source: '默认', revision: 0, override: false, supported: true });
    assert.equal(overview.streaming.supported, false, '自建应用不走智能机器人的回复展示');
    await host.disposeAll();
  });

  it('入站服务起不来时 health.state 变为 error，detail 不带本机路径', async () => {
    // 先占住端口：插件的 server.start() 会拿到 EADDRINUSE。
    const blocker = createServer(() => {});
    await new Promise((/** @type {(value?: unknown) => void} */ resolve) => blocker.listen(0, '127.0.0.1', resolve));
    const address = /** @type {import('node:net').AddressInfo} */ (blocker.address());
    try {
      const host = start({
        mode: 'wecom',
        allowedUsers: ['zhangsan'],
        corpId: 'ww-corp',
        corpSecret: 'secret',
        agentId: '1000002',
        token: 'token',
        encodingAESKey: AES_KEY,
        apiBase: 'http://127.0.0.1:1',
        port: address.port
      });
      await sleep(120);
      const health = settingsOverview(host).health;
      assert.equal(health.ok, false);
      assert.equal(health.state, 'error');
      assert.match(health.detail, /^入站回调启动失败/u);
      assert.equal(health.detail.includes(host.home), false, health.detail);
      await host.disposeAll();
    } finally {
      await new Promise((/** @type {(value?: unknown) => void} */ resolve) => blocker.close(resolve));
    }
  });

  it('DSH_WECOM_INSTANCES 列两个实例：适配器 id、收件箱目录与设置页路径互不冲突', async () => {
    // 一次 apply 挂两个实例，复现"一个宿主进程里两个企业微信账号"的真实形态。
    // 凭据走 DSH_WECOM_<NAME>_* 前缀，因此不需要在 patch 里新增行。
    const multi = new EnvScope({
      DSH_WECOM_INSTANCES: 'work,home',
      DSH_WECOM_WORK_MODE: 'simulated',
      DSH_WECOM_WORK_ALLOWED_USERS: 'zhangsan',
      DSH_WECOM_HOME_MODE: 'simulated',
      DSH_WECOM_HOME_ALLOWED_USERS: 'lisi'
    });
    const host = createCtx();
    const home = mkdtempSync(join(tmpdir(), 'wecom-multi-'));
    try {
      apply(host.ctx, { home });
      assert.equal(host.adapters.length, 2);
      assert.equal(host.ingested.length, 0);
      assert.deepEqual(host.adapters.map((/** @type {any} */ adapter) => adapter.id), ['work', 'home']);
      // 默认路径一次返回全部实例，非默认实例另挂子路径（互不覆盖）。
      assert.deepEqual(host.webRoutes.map((/** @type {any} */ route) => route.path).sort(), [
        '/assistant-settings/wecom',
        '/assistant-settings/wecom/home',
        '/assistant-settings/wecom/work'
      ]);
      // 收件箱目录按实例隔离：各自的队列与收据不能共享。
      await sleep(60);
      for (const name of ['work', 'home']) {
        assert.equal(existsSync(join(home, 'channels', name, 'default')), true, name);
      }
      assert.equal(host.logs.some((line) => line.includes('实例=work')), true, host.logs.join('\n'));
      assert.equal(host.logs.some((line) => line.includes('实例=home')), true, host.logs.join('\n'));

      // 最关键的一点：入站事件的 channel 必须是实例名。core 按 event.channel 索引
      // stores 与 owners，写死 'wecom' 会让两个实例的路由、白名单与账本混在一起。
      writeFileSync(join(home, 'channels', 'work', 'sim', 'inbox.jsonl'),
        JSON.stringify({ id: 'w-1', userId: 'zhangsan', chatId: 'zhangsan', text: '工作号' }) + '\n');
      await sleep(400);
      const routed = host.ingested.filter((/** @type {any} */ event) => event.rawId === 'w-1');
      assert.equal(routed.length, 1, '实例 work 没有消费自己的 inbox');
      assert.equal(routed[0].channel, 'work');
      assert.equal(routed[0].account, 'default');
      await host.disposeAll();
    } finally {
      multi.restore();
    }
  });

  it('某实例没配 mode 时只跳过该实例，其它实例照常启动', async () => {
    const multi = new EnvScope({
      DSH_WECOM_INSTANCES: 'work,home',
      DSH_WECOM_WORK_MODE: 'simulated',
      DSH_WECOM_WORK_ALLOWED_USERS: 'zhangsan'
    });
    const host = createCtx();
    try {
      apply(host.ctx, { home: mkdtempSync(join(tmpdir(), 'wecom-multi-skip-')) });
      assert.deepEqual(host.adapters.map((/** @type {any} */ adapter) => adapter.id), ['work']);
      assert.equal(host.logs.some((line) => line.includes('home · 缺少 DSH_WECOM_HOME_MODE')), true, host.logs.join('\n'));
      await host.disposeAll();
    } finally {
      multi.restore();
    }
  });

  it('默认实例名仍是 wecom，且非法实例名在启动时就报错', () => {
    const host = start({ mode: 'simulated', allowedUsers: ['zhangsan'], simulateDir: mkdtempSync(join(tmpdir(), 'wecom-sim-')) });
    assert.equal(host.adapters[0].id, 'wecom');
    assert.equal(host.webRoutes[0]?.path, '/assistant-settings/wecom');
    // 实例名只认 env：patch 里手写一个与 env 分叉的 instance 必须在启动时喊出来。
    assert.throws(() => start({ mode: 'simulated', instance: 'Bad/Name', allowedUsers: ['zhangsan'] }), /实例名/u);
    const bad = new EnvScope({ DSH_WECOM_INSTANCES: 'Bad/Name' });
    try {
      assert.throws(() => start({ mode: 'simulated', allowedUsers: ['zhangsan'] }), /实例名/u);
    } finally {
      bad.restore();
    }
  });

  it('插件导出与 core 契约一致', async () => {
    const module = await import('../src/index.js');
    assert.equal(module.name, 'channel-wecom');
    assert.deepEqual(module.inject, ['channelCore']);
    for (const exported of ['createWecomAdapter', 'resolveWecomConfig', 'normalizeWecomMessage', 'createInboundServer', 'parseXml', 'computeSignature']) {
      assert.equal(typeof module[/** @type {keyof typeof module} */ (exported)], 'function', '缺少导出 ' + exported);
    }
  });
});
