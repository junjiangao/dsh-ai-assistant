import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { runDoctor } from '../src/doctor.js';

/**
 * 造一个"看起来健康"的数据根。
 * @returns {{ home: string, now: number, ctx: any, env: Record<string, string> }}
 */
function healthyHome() {
  const home = mkdtempSync(join(tmpdir(), 'doctor-'));
  mkdirSync(join(home, 'identity'), { recursive: true });
  mkdirSync(join(home, 'run'), { recursive: true });
  mkdirSync(join(home, 'sessions', 'session-1'), { recursive: true });
  mkdirSync(join(home, 'storages'), { recursive: true });
  mkdirSync(join(home, 'identity-history', '20261109T000000Z'), { recursive: true });
  writeFileSync(join(home, 'identity', 'SOUL.md'), '你是助理。\n');
  writeFileSync(join(home, 'identity', 'SYSTEM.md'), '不要宽范围删除。\n');
  const now = Date.now();
  writeFileSync(join(home, 'run', 'heartbeat.json'), JSON.stringify({ ts: now - 5000, pid: process.pid, startedAt: now - 60000, inFlight: 0, queueDepth: 0, lastError: null }));
  writeFileSync(join(home, 'run', 'host.pid'), `${process.pid}\n`);
  writeFileSync(join(home, 'storages', 'schedule.json'), JSON.stringify({ tasks: {} }));
  writeFileSync(join(home, 'identity-history', '20261109T000000Z', 'DIFF.txt'), '');
  return {
    home,
    now,
    env: {},
    ctx: {
      get: (/** @type {string} */ name) => {
        if (name === 'agentPresets') return { list: async () => [{ id: 'standard' }, { id: 'minimal' }] };
        if (name === 'schedule') return { list: async () => ({ items: [{ id: 't1' }] }) };
        return undefined;
      }
    }
  };
}

describe('doctor', () => {
  it('无代理配置时按 Telegram 探活结果报告通道状态', async () => {
    const fixture = healthyHome();
    const report = await runDoctor({
      ctx: fixture.ctx,
      config: { dshHome: fixture.home, probeTimeoutMs: 1000 },
      env: /** @type {any} */ (fixture.env),
      now: fixture.now,
      channels: [{ id: 'telegram', probe: async () => ({ ok: true, detail: '占位符传输' }) }]
    });
    assert.equal(report.ok, true);
    assert.equal(report.checks.filter((check) => check.status === 'fail').length, 0);
    assert.equal(report.checks.find((check) => check.name === '通道 telegram')?.status, 'ok');
    assert.match(report.text, /助理诊断（DSH_HOME=/u);
    assert.match(report.text, /结论：可运行/u);
    const names = report.checks.map((check) => check.name);
    assert.ok(!names.includes('代理'));
    for (const name of ['数据根', '身份', '心跳', '单实例', '通道 telegram', '调度', '预设', '会话', '留痕']) {
      assert.ok(names.includes(name), `缺少检查项 ${name}`);
    }
  });

  it('数据根不存在是 fail；陈旧 pid 锁与陈旧心跳是 warn', async () => {
    const missing = await runDoctor({
      ctx: { get: () => undefined },
      config: { dshHome: join(tmpdir(), 'doctor-does-not-exist'), probeTimeoutMs: 1000 },
      env: /** @type {any} */ ({}),
      channels: [{ id: 'telegram', probe: async () => ({ ok: false, detail: '未配置' }) }]
    });
    assert.equal(missing.ok, false);
    assert.equal(missing.checks.find((check) => check.name === '数据根')?.status, 'fail');

    const fixture = healthyHome();
    const deadPid = 2 ** 22 + 54321;
    writeFileSync(join(fixture.home, 'run', 'host.pid'), `${deadPid}\n`);
    writeFileSync(join(fixture.home, 'run', 'heartbeat.json'), JSON.stringify({ ts: fixture.now - 600000, pid: deadPid, inFlight: 1, queueDepth: 0, lastError: 'boom' }));
    const report = await runDoctor({
      ctx: fixture.ctx,
      config: { dshHome: fixture.home, probeTimeoutMs: 1000 },
      env: /** @type {any} */ (fixture.env),
      now: fixture.now,
      channels: [{ id: 'telegram', probe: async () => ({ ok: true }) }]
    });
    assert.equal(report.checks.find((check) => check.name === '单实例')?.status, 'warn');
    assert.equal(report.checks.find((check) => check.name === '心跳')?.status, 'warn');
    assert.equal(report.ok, true, '只有提示不应判定为失败');
  });

  it('长期记忆：有服务时报体积，超上限降级为 warn', async () => {
    const fixture = healthyHome();
    /** @param {{ bytes: number }} memory @param {{ bytes: number }} user */
    const withMemory = (memory, user) => ({
      get: (/** @type {string} */ name) => {
        if (name === 'assistantMemory') {
          return {
            status: () => ({
              dir: join(fixture.home, 'memory'),
              limit_bytes: 16384,
              files: [
                { target: 'memory', bytes: memory.bytes, limit_bytes: 16384 },
                { target: 'user', bytes: user.bytes, limit_bytes: 16384 }
              ]
            })
          };
        }
        return fixture.ctx.get(name);
      }
    });
    const normal = await runDoctor({
      ctx: withMemory({ bytes: 120 }, { bytes: 0 }),
      config: { dshHome: fixture.home, probeTimeoutMs: 1000 },
      env: /** @type {any} */ (fixture.env),
      now: fixture.now,
      channels: [{ id: 'telegram', probe: async () => ({ ok: true }) }]
    });
    const memoryCheck = normal.checks.find((check) => check.name === '记忆');
    assert.equal(memoryCheck?.status, 'ok');
    assert.match(memoryCheck?.detail ?? '', /MEMORY\.md 120\/16384B/u);

    const truncated = await runDoctor({
      ctx: withMemory({ bytes: 20000 }, { bytes: 0 }),
      config: { dshHome: fixture.home, probeTimeoutMs: 1000 },
      env: /** @type {any} */ (fixture.env),
      now: fixture.now,
      channels: [{ id: 'telegram', probe: async () => ({ ok: true }) }]
    });
    assert.equal(truncated.checks.find((check) => check.name === '记忆')?.status, 'warn');
    assert.equal(truncated.ok, true, '截断只是提示，不应判定为失败');
  });

  it('探活失败是 fail；缺失服务降级为 warn', async () => {
    const fixture = healthyHome();
    const report = await runDoctor({
      ctx: { get: () => undefined },
      config: { dshHome: fixture.home, probeTimeoutMs: 1000 },
      env: /** @type {any} */ ({}),
      now: fixture.now,
      channels: [{ id: 'telegram', probe: async () => ({ ok: false, detail: '401 Unauthorized' }) }]
    });
    assert.equal(report.checks.find((check) => check.name === '通道 telegram')?.status, 'fail');
    assert.equal(report.checks.find((check) => check.name === '预设')?.status, 'warn');
    assert.equal(report.ok, false);
    assert.match(report.text, /有 1 项需要处理/u);
  });

  it('多通道：按启用情况分条探活，未启用的通道不算 fail（reviewer #5）', async () => {
    const fixture = healthyHome();
    const both = await runDoctor({
      ctx: fixture.ctx,
      config: { dshHome: fixture.home, probeTimeoutMs: 1000 },
      env: /** @type {any} */ (fixture.env),
      now: fixture.now,
      channels: [
        { id: 'telegram', probe: async () => ({ ok: true, detail: '占位符传输' }) },
        { id: 'wecom', probe: async () => ({ ok: false, detail: 'gettoken 失败：40013 invalid corpid' }) }
      ]
    });
    assert.equal(both.checks.find((check) => check.name === '通道 telegram')?.status, 'ok');
    assert.equal(both.checks.find((check) => check.name === '通道 wecom')?.status, 'fail');
    assert.equal(both.ok, false);
    assert.match(both.text, /通道 wecom：gettoken 失败/u);

    const onlyTelegram = await runDoctor({
      ctx: fixture.ctx,
      config: { dshHome: fixture.home, probeTimeoutMs: 1000 },
      env: /** @type {any} */ (fixture.env),
      now: fixture.now,
      channels: [
        { id: 'telegram', probe: async () => ({ ok: true, detail: '占位符传输' }) },
        { id: 'wecom', detail: '未启用（未设置 DSH_WECOM_MODE）' }
      ]
    });
    const wecom = onlyTelegram.checks.find((check) => check.name === '通道 wecom');
    assert.equal(wecom?.status, 'ok', '未启用不该记成 fail 或 warn');
    assert.match(wecom?.detail ?? '', /未启用/u);
    assert.equal(onlyTelegram.ok, true);
  });

  it('探活抛异常时记 fail，不影响其它通道', async () => {
    const fixture = healthyHome();
    const report = await runDoctor({
      ctx: fixture.ctx,
      config: { dshHome: fixture.home, probeTimeoutMs: 1000 },
      env: /** @type {any} */ (fixture.env),
      now: fixture.now,
      channels: [
        { id: 'telegram', probe: async () => ({ ok: true }) },
        { id: 'wecom', probe: async () => { throw new Error('ECONNREFUSED'); } }
      ]
    });
    assert.equal(report.checks.find((check) => check.name === '通道 telegram')?.status, 'ok');
    const wecom = report.checks.find((check) => check.name === '通道 wecom');
    assert.equal(wecom?.status, 'fail');
    assert.match(wecom?.detail ?? '', /ECONNREFUSED/u);
  });
});

it('只读核对原生模型重试、不同备用路由和搜索状态，不发起推理或索引查询', async () => {
  const fixture = healthyHome();
  const current = { provider: 'p', model: 'a' };
  const services = {
    agentDefaultModel: { currentSelection: () => current },
    llm: { providerRetryPolicy: () => ({ mode: 'normal', maxRetries: 3 }) },
    loader: { entries: () => [{ options: { name: '@deepseek-ai/dsh-llm-retry' }, fiber: { uid: 1 } }] },
    assistantModelFallback: { providers: () => [current, { provider: 'p', model: 'b' }] },
    assistantMemory: { historySearch: () => true },
    sessionQuery: { searchEvents() { assert.fail('不可查询私有数据'); } }
  };
  const report = await runDoctor({
    ctx: { get: key => services[key] ?? fixture.ctx.get(key) },
    config: { dshHome: fixture.home, probeTimeoutMs: 1000 }, env: fixture.env, now: fixture.now
  });
  assert.match(report.text, /最多重试 3 次.*1 条备用路由/u);
  assert.match(report.text, /当前私有会话的 DSH 搜索/u);
});
