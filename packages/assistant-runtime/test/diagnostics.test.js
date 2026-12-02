import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createDoctorRegistry, createAssistantRuntime } from '../src/index.js';

const spec = (id, extra = {}) => ({ id, label: id, run: () => ({ ok: true, detail: id }), ...extra });

describe('doctor 注册表', () => {
  it('拒绝冲突，注销幂等，旧 disposer 不会删除后继探针', async () => {
    const registry = createDoctorRegistry();
    const dispose = registry.registerDoctorCheck(spec('same'));
    assert.throws(() => registry.registerDoctorCheck(spec('same')), /重复注册/u);
    dispose();
    registry.registerDoctorCheck(spec('same', { label: '新实例' }));
    dispose();
    assert.deepEqual((await registry.runDoctorChecks()).map(x => x.label), ['新实例']);
  });

  it('注册时复制配置，运行时使用有序快照', async () => {
    const registry = createDoctorRegistry();
    const first = spec('first');
    registry.registerDoctorCheck(first);
    first.run = () => { throw new Error('被外部修改'); };
    const running = registry.runDoctorChecks();
    registry.registerDoctorCheck(spec('late'));
    assert.deepEqual((await running).map(x => x.id), ['first']);
    assert.deepEqual((await registry.runDoctorChecks()).map(x => x.id), ['first', 'late']);
  });

  it('单探针超时和异常不会阻塞其他探针，超时发出取消信号', async () => {
    const registry = createDoctorRegistry();
    let aborted = false;
    registry.registerDoctorCheck(spec('slow', { timeoutMs: 15, run: signal => new Promise(() => {
      signal.addEventListener('abort', () => { aborted = true; });
    }) }));
    registry.registerDoctorCheck(spec('throw', { run: () => { throw new Error('配置失败'); } }));
    registry.registerDoctorCheck(spec('healthy'));
    const results = await registry.runDoctorChecks();
    assert.equal(aborted, true);
    assert.match(results[0].detail, /超时/u);
    assert.equal(results[0].severity, 'error');
    assert.equal(results[1].detail, '配置失败');
    assert.equal(results[2].ok, true);
  });

  it('离线模式显式跳过网络探针，保留本地检查', async () => {
    const registry = createDoctorRegistry();
    registry.registerDoctorCheck(spec('network', { network: true, run: () => { throw new Error('不应执行'); } }));
    registry.registerDoctorCheck(spec('local'));
    const result = await registry.runDoctorChecks({ offlineOnly: true });
    assert.equal(result[0].skipped, true);
    assert.equal(result[1].detail, 'local');
  });

  it('兼容调用方按探针 ID 覆盖超时，并把有效上限交给探针', async () => {
    const registry = createDoctorRegistry();
    let deadline;
    registry.registerDoctorCheck(spec('legacy', { timeoutMs: 1000, run: (_signal, timeoutMs) => {
      deadline = timeoutMs;
      return new Promise(() => {});
    } }));
    const report = await registry.runDoctorChecks({ timeouts: { legacy: 10 } });
    assert.equal(deadline, 10);
    assert.match(report[0].detail, /10ms/u);
  });

  it('验证超时范围与结果，避免无效结果被报告为健康', async () => {
    const registry = createDoctorRegistry();
    for (const timeoutMs of [0, -1, NaN, Infinity, 2147483648]) {
      assert.throws(() => registry.registerDoctorCheck(spec('bad-timeout', { timeoutMs })), /timeoutMs/u);
    }
    registry.registerDoctorCheck(spec('invalid', { run: () => ({ ok: false, skipped: true, detail: '矛盾结果' }) }));
    assert.deepEqual((await registry.runDoctorChecks())[0], { id: 'invalid', label: 'invalid', ok: false, severity: 'error', detail: '探针返回值无效' });
  });

  it('运行时创建不建目录、不执行网络探针', () => {
    const runtime = createAssistantRuntime({ args: ['--doctor'], home: '/not-created/assistant', env: {} });
    assert.equal(runtime.mode, 'doctor');
    assert.equal(runtime.runDir, '/not-created/assistant/run');
    assert.ok(Object.isFrozen(runtime.selection));
  });
});
