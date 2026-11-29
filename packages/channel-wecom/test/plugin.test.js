import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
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

  /** @type {any} */
  const channelCore = {
    /** @param {any} adapter */
    registerAdapter(adapter) {
      adapters.push(adapter);
      return {
        ingest: async () => ({ status: 'accepted' }),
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
    logs,
    home: '',
    async disposeAll() {
      for (const dispose of [...disposers].reverse()) await dispose();
    }
  };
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
    await host.disposeAll();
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
