import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { modelCredential, runDoctor } from '../src/doctor.js';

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
        if (name === 'agentPresets') return { list: async () => [{ id: 'ptc' }, { id: 'standard' }] };
        if (name === 'schedule') return { list: async () => ({ items: [{ id: 't1' }] }) };
        return undefined;
      }
    }
  };
}

describe('doctor', () => {
  it('只查询默认提供方的凭据状态，区分已配置、确实缺失和无法读取',async()=>{
    const services={
      agentDefaultModel:{currentSelection:()=>({provider:'selected'})},
      llm:{listConfigurableProviders:()=>[{provider:'other'},{provider:'selected',settingsNs:'models',settingsPath:['primary']}]},
      settings:{describe(options){
        assert.equal(options.redactSecrets,true);
        return [{ns:'models',value:{primary:{apiKeyEnv:'MODEL_REF'}}}];
      }},
      credentials:{describe:async ref=>({configured:ref==='MODEL_REF',preview:'do-not-print'})}
    };
    const ctx={get:name=>services[name]};
    const report=await modelCredential(ctx,{});
    assert.equal(report.status,'ok');
    assert.doesNotMatch(report.detail,/do-not-print|MODEL_REF/u);
    services.credentials.describe=async()=>({configured:false});
    assert.equal((await modelCredential(ctx,{MODEL_REF:'unused'})).status,'fail');
    services.credentials.describe=async()=>{throw Error('do-not-print');};
    const unknown=await modelCredential(ctx,{});
    assert.equal(unknown.status,'warn');
    assert.doesNotMatch(unknown.detail,/do-not-print/u);
    delete services.credentials;
    assert.equal((await modelCredential(ctx,{MODEL_REF:'fixture'})).status,'ok');
    assert.equal((await modelCredential(ctx,{})).status,'fail');
  });

  it('只展示新鲜且匹配 pid 锁的连接快照，重连不阻塞维护',async()=>{
    const {home,now,ctx}=healthyHome();
    async function check(pid,ts) {
      const im=[{platform:'telegram',state:'reconnecting'},{platform:'wecom',state:'online'}];
      writeFileSync(join(home,'run','heartbeat.json'),JSON.stringify({ts,pid,adapters:{im}}));
      const report=await runDoctor({ctx,config:{dshHome:home},now,env:{}});
      assert.equal(report.ok,true);
      return report.checks.find(row=>row.name==='消息通道');
    }
    const live=await check(process.pid,now);
    assert.equal(live.status,'warn');
    assert.match(live.detail,/telegram 重连中.*wecom 在线/u);
    assert.doesNotMatch((await check(process.pid,now-120000)).detail,/wecom 在线/u);
    assert.doesNotMatch((await check(process.pid+1,now)).detail,/wecom 在线/u);
  });
  it('离线诊断说明原生 IM 检查范围与维护升级方式', async () => {
    const fixture = healthyHome();
    const report = await runDoctor({
      ctx: fixture.ctx,
      config: { dshHome: fixture.home },
      env: /** @type {any} */ (fixture.env),
      now: fixture.now,
    });
    assert.equal(report.ok, true);
    assert.equal(report.checks.filter((check) => check.status === 'fail').length, 0);
    assert.equal(report.checks.find((check) => check.name === '消息通道')?.status, 'warn');
    assert.match(report.text, /未探测平台连通性/u);
    assert.match(report.text, /本机维护升级.*DSH IM 管理员.*同基座停机维护.*不支持在线热切换/u);
    assert.match(report.text, /助理诊断（DSH_HOME=/u);
    assert.match(report.text, /结论：可运行/u);
    const names = report.checks.map((check) => check.name);
    assert.ok(!names.includes('代理'));
    for (const name of ['数据根', '身份', '心跳', '单实例', '消息通道', '调度', '预设', '会话', '留痕']) {
      assert.ok(names.includes(name), `缺少检查项 ${name}`);
    }
  });

  it('数据根不存在是 fail；陈旧 pid 锁与陈旧心跳是 warn', async () => {
    const missing = await runDoctor({
      ctx: { get: () => undefined },
      config: { dshHome: join(tmpdir(), 'doctor-does-not-exist') },
      env: /** @type {any} */ ({}),
    });
    assert.equal(missing.ok, false);
    assert.equal(missing.checks.find((check) => check.name === '数据根')?.status, 'fail');

    const fixture = healthyHome();
    const deadPid = 2 ** 22 + 54321;
    writeFileSync(join(fixture.home, 'run', 'host.pid'), `${deadPid}\n`);
    writeFileSync(join(fixture.home, 'run', 'heartbeat.json'), JSON.stringify({ ts: fixture.now - 600000, pid: deadPid, inFlight: 1, queueDepth: 0, lastError: 'boom' }));
    const report = await runDoctor({
      ctx: fixture.ctx,
      config: { dshHome: fixture.home },
      env: /** @type {any} */ (fixture.env),
      now: fixture.now,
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
      config: { dshHome: fixture.home },
      env: /** @type {any} */ (fixture.env),
      now: fixture.now,
    });
    const memoryCheck = normal.checks.find((check) => check.name === '记忆');
    assert.equal(memoryCheck?.status, 'ok');
    assert.match(memoryCheck?.detail ?? '', /MEMORY\.md 120\/16384B/u);

    const truncated = await runDoctor({
      ctx: withMemory({ bytes: 20000 }, { bytes: 0 }),
      config: { dshHome: fixture.home },
      env: /** @type {any} */ (fixture.env),
      now: fixture.now,
    });
    assert.equal(truncated.checks.find((check) => check.name === '记忆')?.status, 'warn');
    assert.equal(truncated.ok, true, '截断只是提示，不应判定为失败');
  });

  it('预设诊断要求受管 PTC 存在且可用，旧 standard 仅作兼容提示', async () => {
    const fixture = healthyHome();
    const withPresets = list => ({ get: name => name === 'agentPresets' ? { list: async () => list } : fixture.ctx.get(name) });
    const ok = await runDoctor({ ctx: withPresets([{ id: 'ptc' }, { id: 'standard' }]),
      config: { dshHome: fixture.home }, env: fixture.env, now: fixture.now });
    assert.equal(ok.checks.find(row => row.name === '预设')?.status, 'ok');
    const missing = await runDoctor({ ctx: withPresets([{ id: 'standard' }, { id: 'minimal' }]),
      config: { dshHome: fixture.home }, env: fixture.env, now: fixture.now });
    assert.equal(missing.checks.find(row => row.name === '预设')?.status, 'warn');
    assert.match(missing.checks.find(row => row.name === '预设')?.detail ?? '', /缺少受管 PTC 预设 ptc/u);
    const broken = await runDoctor({ ctx: withPresets([{ id: 'ptc', broken: '装配失败' }]),
      config: { dshHome: fixture.home }, env: fixture.env, now: fixture.now });
    assert.match(broken.checks.find(row => row.name === '预设')?.detail ?? '', /PTC 预设 ptc 无效/u);
  });

  it('已注册的诊断失败是 fail；缺失预设服务降级为 warn', async () => {
    const fixture = healthyHome();
    const report = await runDoctor({
      ctx: { get: () => undefined },
      config: { dshHome: fixture.home },
      env: fixture.env,
      now: fixture.now,
      diagnostics: [{ id: 'example', label: '本机配置', ok: false, detail: '未配置' }]
    });
    assert.equal(report.checks.find((check) => check.name === '本机配置')?.status, 'fail');
    assert.equal(report.checks.find((check) => check.name === '预设')?.status, 'warn');
    assert.equal(report.ok, false);
    assert.match(report.text, /有 1 项需要处理/u);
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
    config: { dshHome: fixture.home }, env: fixture.env, now: fixture.now
  });
  assert.match(report.text, /DSH 默认模型.*p\/a.*未验证推理/u);
  assert.match(report.text, /最多重试 3 次.*1 条备用路由/u);
  assert.match(report.text, /当前私有会话的 DSH 搜索/u);
});

it('区分 candidate 启动方式与当前提交状态',async t=>{
  const {home,now,ctx}=healthyHome();
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  writeFileSync(join(home,'run','active.json'),JSON.stringify({generationId:'gen-a'}));
  writeFileSync(join(home,'run','heartbeat.json'),JSON.stringify({ts:now,pid:process.pid,
    runtime:{generationId:'gen-a',launchMode:'candidate'}}));
  const report=await runDoctor({ctx,config:{dshHome:home},now,env:{}});
  assert.match(report.text,/与已提交代一致.*启动模式 candidate/u);
});
