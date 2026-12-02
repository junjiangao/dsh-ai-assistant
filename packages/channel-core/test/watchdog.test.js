import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { closeSync, constants as fsConstants, existsSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createProbeMachine } from '../src/watchdog-probe.js';
import { createTripAction } from '../src/watchdog-trip.js';
import { resolveWatchdogConfig, startWatchdog } from '../src/watchdog.js';
import { PidLock, isAlive } from '../src/lock.js';
import { apply } from './support/apply-core.js';
import { createFakeDsh } from './support/fake-dsh.js';

/**
 * 确定性时钟 + 手动调度器：看门狗的状态机全部走注入点，单测里没有真实定时器。
 * @param {Record<string, any>} [overrides]
 */
function makeMachine(overrides = {}) {
  let now = 1000;
  const timers = [];
  let id = 0;
  const sent = [];
  const trips = [];
  const machine = createProbeMachine({
    send: (seq) => sent.push(seq),
    now: () => now,
    schedule: (delayMs, fn) => {
      const timer = { id: (id += 1), at: now + delayMs, fn, cancelled: false };
      timers.push(timer);
      return timer;
    },
    cancel: (timer) => {
      if (timer !== undefined && timer !== null) timer.cancelled = true;
    },
    onTrip: (detail) => trips.push(detail),
    intervalMs: 100,
    timeoutMs: 50,
    maxStrikes: 3,
    startupGraceMs: 0,
    ...overrides
  });

  /** 推进时间，按顺序触发到期定时器。 */
  const advance = (ms) => {
    const target = now + ms;
    for (;;) {
      const due = timers
        .filter((timer) => !timer.cancelled && timer.at <= target)
        .sort((a, b) => a.at - b.at)[0];
      if (due === undefined) break;
      now = due.at;
      due.cancelled = true;
      due.fn();
    }
    now = target;
  };

  /**
   * 只触发"下一个到期定时器"，可把时钟额外推到它的截止时间之后再执行。
   * 用来模拟"探针自身被挂起"（超时回调远晚于预期）。
   * @param {number} [skewMs]
   */
  const fireNext = (skewMs = 0) => {
    const next = timers.filter((timer) => !timer.cancelled).sort((a, b) => a.at - b.at)[0];
    if (next === undefined) return false;
    now = next.at + skewMs;
    next.cancelled = true;
    next.fn();
    return true;
  };

  return { machine, sent, trips, advance, fireNext };
}

describe('看门狗探针状态机', () => {
  it('正常回包：每轮都在内存里被接受，strikes 恒为 0，不触发', () => {
    const h = makeMachine();
    h.machine.start();
    assert.deepEqual(h.sent, [1], '一开始就发第一个探针');
    for (let round = 1; round <= 20; round += 1) {
      assert.equal(h.machine.onPong(h.sent.at(-1)), true);
      assert.equal(h.machine.state.strikes, 0);
      assert.equal(h.machine.state.pending, null, '一轮只挂一个探针');
      h.fireNext(); // 只触发"等 intervalMs 再发下一轮"的那个定时器
      assert.equal(h.sent.length, round + 1);
      assert.equal(h.machine.state.pending, round + 1, '同一时刻只有一个探针在等');
    }
    assert.deepEqual(h.trips, []);
    h.machine.stop();
  });

  it('连续 maxStrikes 次超时触发一次 onTrip（不重入）', () => {
    const h = makeMachine({ intervalMs: 100, timeoutMs: 50, maxStrikes: 3 });
    h.machine.start();
    h.fireNext();
    assert.equal(h.machine.state.strikes, 1);
    assert.deepEqual(h.trips, []);
    h.fireNext(); // 间隔后发下一轮
    h.fireNext();
    assert.equal(h.machine.state.strikes, 2);
    h.fireNext();
    h.fireNext();
    assert.equal(h.trips.length, 1);
    assert.equal(h.trips[0].strikes, 3);
    assert.equal(h.trips[0].latencyMs, 50);

    const sentWhenTripped = h.sent.length;
    h.advance(10_000);
    assert.equal(h.sent.length, sentWhenTripped, '触发后完全停止探测');
    assert.equal(h.trips.length, 1, 'onTrip 只触发一次');
    h.machine.stop();
  });

  it('迟到的旧 seq 回包不能替下一轮通过，也不清零 strikes', () => {
    const h = makeMachine();
    h.machine.start(); // seq 1
    h.fireNext(); // seq 1 超时 → strike 1
    assert.equal(h.machine.state.strikes, 1);
    h.fireNext(); // 间隔后发 seq 2
    assert.deepEqual(h.sent, [1, 2]);

    assert.equal(h.machine.onPong(1), false, '旧 seq 必须被忽略');
    assert.equal(h.machine.state.strikes, 1, '旧回包不清零');
    assert.equal(h.machine.state.pending, 2, '当前轮仍在等 seq 2');

    assert.equal(h.machine.onPong(2), true, '本轮回包才算数');
    assert.equal(h.machine.state.strikes, 0, '有效回包清零');

    // 清零之后的新一轮再超时，只从 1 开始重新计数
    h.fireNext(); // → arm seq 3
    h.fireNext(); // seq 3 超时
    assert.equal(h.machine.state.strikes, 1);
    h.machine.stop();
  });

  it('恢复后清零：两次失败 + 一次成功回包，再来两次失败也不触发', () => {
    const h = makeMachine({ maxStrikes: 3 });
    h.machine.start();
    h.fireNext();
    h.fireNext();
    h.fireNext();
    assert.equal(h.machine.state.strikes, 2);
    h.fireNext(); // → 发下一轮
    assert.equal(h.machine.onPong(h.sent.at(-1)), true);
    assert.equal(h.machine.state.strikes, 0);

    // 再来两轮失败（中间每轮都要先等 intervalMs 才发下一个探针）
    let fires = 0;
    while (h.machine.state.strikes < 2 && fires < 10) {
      h.fireNext();
      fires += 1;
    }
    assert.equal(h.machine.state.strikes, 2);
    assert.deepEqual(h.trips, [], '中间成功过就不算"连续"失败');
    h.machine.stop();
  });

  it('启动宽限内超时不计 strikes，宽限结束后恢复计数', () => {
    const h = makeMachine({ startupGraceMs: 1000 });
    h.machine.start();
    h.fireNext();
    h.fireNext();
    h.fireNext();
    assert.equal(h.machine.state.strikes, 0, '宽限期内不累计');
    assert.deepEqual(h.trips, []);

    // 时间自然越过宽限（每轮 50ms 超时 + 100ms 间隔），之后超时必须开始计数
    let fires = 0;
    while (h.machine.state.strikes === 0 && fires < 60) {
      h.fireNext();
      fires += 1;
    }
    assert.equal(h.machine.state.strikes, 1, '宽限期结束后恢复计数');
    assert.deepEqual(h.trips, [], '只是开始计数，还没到阈值');
    h.machine.stop();
  });

  it('探针自身被挂起（超时回调远晚于预期）只重新采样，不补算成连续失败', () => {
    const h = makeMachine({ intervalMs: 100, timeoutMs: 50, maxStrikes: 2 });
    h.machine.start(); // seq 1，定时器应在 +50 到期
    // 模拟 Worker 自己失调度：这一轮的定时器直到 5000ms 后才执行（远超 timeoutMs + intervalMs）
    h.fireNext(5000);
    assert.equal(h.machine.state.strikes, 0, '失调度不计 strike');
    assert.deepEqual(h.trips, []);

    // 恢复后重新采样：正常节拍下连续两次超时仍然会触发
    h.fireNext(); // 间隔后发下一轮
    h.fireNext(); // 超时 1
    assert.equal(h.machine.state.strikes, 1);
    h.fireNext(); // 间隔后发下一轮
    h.fireNext(); // 超时 2 → 触发
    assert.equal(h.trips.length, 1);
    h.machine.stop();
  });

  it('stop 幂等：清掉定时器、不再发送、之后回包无效', () => {
    const h = makeMachine();
    h.machine.start();
    const before = h.sent.length;
    h.machine.stop();
    h.machine.stop();
    assert.equal(h.machine.onPong(1), false);
    h.advance(10_000);
    assert.equal(h.sent.length, before, 'stop 之后不再发探针');
    assert.deepEqual(h.trips, []);
    assert.equal(h.machine.state.stopped, true);
  });
});

describe('看门狗配置', () => {
  it('默认关闭；DSH_ASSISTANT_WATCHDOG=1 打开、=0 显式关闭（覆盖配置）', () => {
    assert.equal(resolveWatchdogConfig({}).enabled, false);
    assert.equal(resolveWatchdogConfig({ DSH_ASSISTANT_WATCHDOG: '1' }).enabled, true);
    assert.equal(resolveWatchdogConfig({ DSH_ASSISTANT_WATCHDOG: '0' }, { enabled: true }).enabled, false);
    assert.equal(resolveWatchdogConfig({}, { enabled: true }).enabled, true);
    assert.throws(() => resolveWatchdogConfig({ DSH_ASSISTANT_WATCHDOG: 'maybe' }), /只能是 0\/1/u);
    assert.throws(() => resolveWatchdogConfig({}, { intervalMs: 5 }), /intervalMs/u);
    const config = resolveWatchdogConfig({ DSH_ASSISTANT_WATCHDOG: '1' });
    assert.equal(config.intervalMs, 30000);
    assert.equal(config.timeoutMs, 10000);
    assert.equal(config.maxStrikes, 3);
    assert.equal(config.startupGraceMs, 20000);
    assert.equal(config.diagnosticFd, 2, '默认写 stderr；只有测试才把它指到别的 fd');
  });
});

/**
 * 假 Worker：记录回调，可手动触发 message/error/exit。
 */
function createFakeWorker() {
  /** @type {Map<string, Function[]>} */
  const handlers = new Map();
  const posted = [];
  const worker = {
    posted,
    unrefCalled: 0,
    terminateCalled: 0,
    on(/** @type {string} */ event, /** @type {Function} */ handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return worker;
    },
    postMessage(/** @type {any} */ message) {
      posted.push(message);
      return true;
    },
    unref() {
      worker.unrefCalled += 1;
    },
    terminate() {
      worker.terminateCalled += 1;
      return Promise.resolve(0);
    },
    emit(/** @type {string} */ event, /** @type {any} */ payload) {
      for (const handler of handlers.get(event) ?? []) handler(payload);
    }
  };
  return worker;
}

describe('触发动作：异步日志 + 限时兜底强杀', () => {
  it('日志回调永远不来时，500ms 兜底照样强杀（不依赖 stderr 是否写得出去）', () => {
    /** @type {Array<{ fn: () => void, ms: number }>} */
    const timers = [];
    let kills = 0;
    const action = createTripAction({
      // 模拟"管道写满且无读者"：回调既不成功也不失败，永远不调用
      writeImpl: () => {},
      killImpl: () => { kills += 1; },
      timeoutMs: 500,
      setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }
    });

    action.trip('诊断');
    assert.equal(timers.length, 1, '必须挂兜底定时器');
    assert.equal(timers[0].ms, 500, '兜底期限 500ms');
    assert.equal(kills, 0, '日志没写完前不抢跑');

    timers[0].fn();
    assert.equal(kills, 1, '兜底定时器到点必须强杀');
    assert.equal(action.killed, true);
  });

  it('日志写完 / 写失败都立刻强杀，且强杀幂等（只杀一次）', () => {
    for (const mode of ['callback', 'callback-with-error', 'throw']) {
      /** @type {Array<() => void>} */
      const timers = [];
      let kills = 0;
      const action = createTripAction({
        writeImpl: (_fd, _buffer, callback) => {
          if (mode === 'throw') throw Object.assign(new Error('EBADF'), { code: 'EBADF' });
          if (mode === 'callback-with-error') {
            callback(new Error('EAGAIN'));
            return;
          }
          callback(null);
        },
        killImpl: () => { kills += 1; },
        setTimer: (fn) => { timers.push(fn); return timers.length; }
      });

      action.trip('诊断');
      assert.equal(kills, 1, mode + '：写完/写错后应立即强杀');
      // 之后兜底定时器到点、或再次触发，都不能重复强杀
      for (const fn of timers) fn();
      action.killOnce();
      action.trip('再触发');
      assert.equal(kills, 1, mode + '：killOnce 必须幂等');
    }
  });

  it('强杀本身抛错不会再抛出去（没有退路，只能吞）', () => {
    const action = createTripAction({
      writeImpl: (_fd, _buffer, callback) => callback(null),
      killImpl: () => { throw new Error('EPERM'); },
      setTimer: () => 0
    });
    assert.doesNotThrow(() => action.trip('诊断'));
    assert.equal(action.killed, true);
  });
});

describe('看门狗主线程侧', () => {
  /** @returns {{ logs: string[], logger: any }} */
  function makeLogger() {
    /** @type {string[]} */
    const logs = [];
    return {
      logs,
      logger: {
        info: (m) => logs.push('info: ' + m),
        warn: (m) => logs.push('warn: ' + m),
        error: (m) => logs.push('error: ' + m)
      }
    };
  }

  it('探针只在内存里回同一个 seq（不碰磁盘）', () => {
    const worker = createFakeWorker();
    const { logger } = makeLogger();
    const handle = startWatchdog({
      config: resolveWatchdogConfig({ DSH_ASSISTANT_WATCHDOG: '1' }, { workerFactory: () => worker }),
      logger
    });
    assert.equal(worker.unrefCalled, 1, 'Worker 必须 unref，不能阻止正常退出');

    worker.emit('message', { type: 'probe', seq: 7 });
    worker.emit('message', { type: 'probe', seq: 8 });
    worker.emit('message', { type: 'noise' });
    worker.emit('message', null);
    assert.deepEqual(worker.posted, [
      { type: 'pong', seq: 7 },
      { type: 'pong', seq: 8 }
    ]);
    assert.equal(handle.running, true);
    handle.stop();
  });

  it('stop/terminate 幂等，停止后不再回包', () => {
    const worker = createFakeWorker();
    const { logger, logs } = makeLogger();
    const handle = startWatchdog({
      config: resolveWatchdogConfig({ DSH_ASSISTANT_WATCHDOG: '1' }, { workerFactory: () => worker }),
      logger
    });
    handle.stop();
    handle.terminate();
    handle.terminate();
    assert.equal(worker.terminateCalled, 1, 'terminate 只真正执行一次');
    assert.equal(handle.running, false);
    worker.emit('message', { type: 'probe', seq: 9 });
    assert.equal(worker.posted.filter((m) => m.type === 'pong').length, 0, '停止后不再回包');
    assert.deepEqual(logs, [], '正常停止不写异常日志');
  });

  it('Worker 异常/意外退出只记日志，不影响主流程', () => {
    const worker = createFakeWorker();
    const { logger, logs } = makeLogger();
    const handle = startWatchdog({
      config: resolveWatchdogConfig({ DSH_ASSISTANT_WATCHDOG: '1' }, { workerFactory: () => worker }),
      logger
    });
    worker.emit('error', new Error('boom'));
    assert.match(logs.join('\n'), /看门狗 worker 异常.*boom/u);
    assert.equal(handle.running, false);
    worker.emit('exit', 1);
    assert.match(logs.join('\n'), /意外退出（code=1）/u);
    handle.stop(); // 仍然幂等
  });

  it('Worker 建不起来时只告警，返回可用句柄', () => {
    const { logger, logs } = makeLogger();
    const handle = startWatchdog({
      config: resolveWatchdogConfig({ DSH_ASSISTANT_WATCHDOG: '1' }, {
        workerFactory: () => {
          throw Object.assign(new Error('EAGAIN'), { code: 'EAGAIN' });
        }
      }),
      logger
    });
    assert.match(logs.join('\n'), /看门狗启动失败.*EAGAIN/u);
    assert.equal(handle.running, false);
    handle.stop();
  });
});

describe('看门狗与启动模式', () => {
  it('--once / --doctor 不创建 Worker、不取 pid 锁', () => {
    for (const mode of ['once', 'doctor']) {
      const fake = createFakeDsh();
      fake.services.set('assistantStartup', { mode });
      let created = 0;
      apply(fake.ctx, {
        home: fake.home,
        owners: { telegram: ['7'] },
        watchdog: {
          enabled: true,
          workerFactory: () => {
            created += 1;
            return createFakeWorker();
          }
        }
      });
      assert.equal(created, 0, mode + ' 模式绝不能创建看门狗 Worker');
      assert.equal(existsSync(join(fake.home, 'run', 'host.pid')), false, mode + ' 模式不取 pid 锁');
      assert.equal(fake.ctx.get('channelCore'), undefined, mode + ' 模式不提供 channelCore');
    }
  });

  it('daemon 模式启用时创建 Worker，dispose 时先停看门狗再收尾', async () => {
    const fake = createFakeDsh();
    const worker = createFakeWorker();
    let created = 0;
    apply(fake.ctx, {
      home: fake.home,
      owners: { telegram: ['7'] },
      heartbeatIntervalMs: 1000,
      watchdog: {
        enabled: true,
        workerFactory: () => {
          created += 1;
          return worker;
        }
      }
    });
    assert.equal(created, 1);
    assert.equal(worker.unrefCalled, 1);
    const core = /** @type {any} */ (fake.ctx.get('channelCore'));
    const status = await core.status();
    assert.match(String(status.看门狗), /运行中/u);

    await fake.dispose();
    assert.equal(worker.terminateCalled, 1, 'dispose 必须停掉看门狗');
    assert.equal(existsSync(join(fake.home, 'run', 'host.pid')), false);
  });
});

describe('真实 Worker + 隔离子进程', () => {

  it('诊断 fd 是阻塞模式的满 FIFO 时，500ms 兜底仍然强杀（主线程同时被真阻塞）', async (t) => {
    if (process.platform !== 'linux') {
      t.skip('mkfifo 与 /proc/self/fdinfo 只有 Linux 提供；其它平台无法构造"阻塞模式的满管道"');
      return;
    }
    const root = join(import.meta.dirname, '..');
    const dir = mkdtempSync(join(tmpdir(), 'channel-core-fifo-'));
    const fifo = join(dir, 'stderr.fifo');
    const scriptPath = join(dir, 'child.mjs');
    execFileSync('mkfifo', [fifo]);
    // holder：O_RDWR|O_NONBLOCK 在 Linux 上立刻返回，并且永远算"有读者"（不会出现 EOF）；
    // 用它灌满管道缓冲时不会把父进程自己阻塞住。
    const holder = openSync(fifo, fsConstants.O_RDWR | fsConstants.O_NONBLOCK);
    try {
      const filler = Buffer.alloc(65536, 0x61);
      let filled = 0;
      // 灌到 EAGAIN 为止 = 内核管道缓冲确实满了（默认 64 KiB）。
      for (;;) {
        if (filled === filler.length) break;
        try {
          filled += writeSync(holder, filler, filled);
        } catch (error) {
          if (/** @type {any} */ (error).code !== 'EAGAIN') throw error;
          break;
        }
      }
      assert.ok(filled > 0, '必须先把管道缓冲写满（EAGAIN），否则写端压根不会阻塞；实际写入 ' + String(filled) + ' 字节');

      writeFileSync(scriptPath, `
import { openSync, readFileSync, writeSync } from 'node:fs';
import { startWatchdog, resolveWatchdogConfig } from ${JSON.stringify(root + '/src/watchdog.js')};

// 父进程已把 FIFO 灌满且从不读。这里由子进程自己 open 一个写端：Node 的 fs.open 不动 O_NONBLOCK，
// 所以它是**真正的阻塞模式**（与 Node 给 pipe/FIFO 类型的 fd 2 强加的 O_NONBLOCK 无关）。
const fd = openSync(${JSON.stringify(fifo)}, 'w');
const flagsLine = readFileSync('/proc/self/fdinfo/' + fd, 'utf8');
const flags = Number.parseInt(/flags:\\s*(\\d+)/u.exec(flagsLine)[1], 8);
// 把实测 flags 交给父进程断言（O_NONBLOCK = 04000 必须没有置位）；再单独打一行给失败的用例看。
process.stdout.write('fdflags:' + flags + '\\n');
process.stdout.write('fdinfo:' + flagsLine.replace(/\\n/g, ' | ') + '\\n');

startWatchdog({
  config: resolveWatchdogConfig({ DSH_ASSISTANT_WATCHDOG: '1' }, {
    intervalMs: 50, timeoutMs: 50, maxStrikes: 2, startupGraceMs: 0, diagnosticFd: fd
  }),
  logger: { info: () => {}, warn: () => {}, error: () => {} }
});
process.stdout.write('ready\\n');
// 主线程再卡一次真阻塞写：同一个已满的 FIFO，这次 write 不会返回。
// Worker 侧诊断写的也是这个 fd —— 同步 writeSync 会连 Worker 自己一起卡住，异步写也永远不回调，
// 所以只有 500ms 兜底定时器能杀。
writeSync(fd, Buffer.alloc(4096, 0x61));
process.stdout.write('should-not-reach\\n');
`);
      // 子进程只继承 stdout/stderr 管道；FIFO 由它自己打开（父进程不读，读了就不是满管道了）。
      const childProcess = spawn(process.execPath, [scriptPath], {
        stdio: ['ignore', 'pipe', 'pipe']
      });
      /** @type {string} */
      let stdout = '';
      childProcess.stdout.on('data', (chunk) => { stdout += String(chunk); });

      const started = Date.now();
      const result = await new Promise((resolve) => {
        const timer = setTimeout(() => {
          childProcess.kill('SIGKILL');
          resolve({ code: null, signal: 'TIMEOUT' });
        }, 10_000);
        childProcess.on('exit', (code, signal) => {
          clearTimeout(timer);
          resolve({ code, signal });
        });
      });
      const elapsed = Date.now() - started;

      const flagsMatch = /fdflags:([0-9]+)/u.exec(stdout);
      assert.ok(flagsMatch !== null, '子进程必须报出诊断 fd 的实测 flags；实际 stdout：' + JSON.stringify(stdout));
      const flags = Number.parseInt(flagsMatch[1], 10);
      assert.equal(flags & 0o4000, 0, '诊断 fd 必须处于阻塞模式（O_NONBLOCK 未置位），实测 flags=0' + flags.toString(8));
      assert.match(stdout, /ready/u, '子进程必须真正启动过');
      assert.doesNotMatch(stdout, /should-not-reach/u, '主线程必须真的卡在阻塞写里');
      assert.equal(result.signal, 'SIGKILL', '阻塞的诊断 fd 不能阻止强杀（code=' + String(result.code) + '，用时 ' + String(elapsed) + 'ms）');
      assert.ok(elapsed < 5000, '必须在期限内完成（同步写会挂死 Worker，只剩 500ms 兜底能救），实际 ' + String(elapsed) + 'ms');
    } finally {
      closeSync(holder);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('只有看门狗时进程仍能自然退出（unref 在监听器之后才对）', async () => {
    const root = join(import.meta.dirname, '..');
    const child = `
import { startWatchdog, resolveWatchdogConfig } from '${root}/src/watchdog.js';

startWatchdog({
  config: resolveWatchdogConfig({ DSH_ASSISTANT_WATCHDOG: '1' }, { intervalMs: 1000, timeoutMs: 500 }),
  logger: { info: () => {}, warn: () => {}, error: () => {} }
});
process.stdout.write('started\\n');
`;
    const childProcess = spawn(process.execPath, ['--input-type=module', '-e', child], {
      stdio: ['ignore', 'pipe', 'pipe']
    });
    /** @type {string} */
    let stdout = '';
    childProcess.stdout.on('data', (chunk) => { stdout += String(chunk); });

    const started = Date.now();
    const result = await new Promise((resolve) => {
      const timer = setTimeout(() => {
        childProcess.kill('SIGKILL');
        resolve({ code: null, signal: 'TIMEOUT' });
      }, 8000);
      childProcess.on('exit', (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal });
      });
    });

    assert.match(stdout, /started/u);
    assert.equal(result.signal, null, '不该被信号杀死');
    assert.equal(result.code, 0, '如果没有 unref（或在监听器之前 unref），进程会挂住直到超时');
    assert.ok(Date.now() - started < 5000, '必须很快自然退出');
  });

  it('主线程被同步阻塞时 Worker 直写 stderr 并 SIGKILL 整个进程，残留 pid 锁可被新实例接管', async () => {
    const root = join(import.meta.dirname, '..');
    // 用系统临时目录：不往仓库里丢东西，也不会和并行测试互相踩。
    const home = mkdtempSync(join(tmpdir(), 'channel-core-watchdog-'));
    const child = `
import { PidLock, isAlive } from '${root}/src/lock.js';
import { resolveWatchdogConfig, startWatchdog } from '${root}/src/watchdog.js';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';

const home = '${home}';
mkdirSync(join(home, 'run'), { recursive: true, mode: 0o700 });
const lock = new PidLock({ path: join(home, 'run', 'host.pid') });
lock.acquire();
const logger = { info: () => {}, warn: () => {}, error: () => {} };
const handle = startWatchdog({
  config: resolveWatchdogConfig({ DSH_ASSISTANT_WATCHDOG: '1' }, {
    intervalMs: 50, timeoutMs: 50, maxStrikes: 2, startupGraceMs: 0
  }),
  logger
});
process.stdout.write('ready\\n');
setTimeout(() => {
  // 同步阻塞主线程：事件循环停摆，Worker 的探针再也收不到回包
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000);
}, 120);
`;
    const childProcess = spawn(process.execPath, ['--input-type=module', '-e', child], {
      stdio: ['ignore', 'pipe', 'pipe']
    });
    /** @type {string} */
    let stdout = '';
    /** @type {string} */
    let stderr = '';
    childProcess.stdout.on('data', (chunk) => { stdout += String(chunk); });
    childProcess.stderr.on('data', (chunk) => { stderr += String(chunk); });

    const result = await new Promise((resolve) => {
      const timer = setTimeout(() => {
        childProcess.kill('SIGKILL');
        resolve({ code: null, signal: 'TIMEOUT' });
      }, 20000);
      childProcess.on('exit', (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal });
      });
    });

    assert.match(stdout, /ready/u, '子进程必须真正启动过（否则测的是别的东西）');
    assert.equal(result.signal, 'SIGKILL', '阻塞的主线程必须被看门狗 SIGKILL');
    assert.match(stderr, /看门狗判定主线程阻塞/u, '诊断必须由 Worker 直写 fd 2');
    assert.match(stderr, /SIGKILL/u);

    // SIGKILL 不删 pid 锁：新实例按既有"接管已死进程遗留锁"规则接手
    const lockPath = join(home, 'run', 'host.pid');
    assert.ok(existsSync(lockPath), 'pid 锁文件必须残留（交给下次启动接管）');
    const recorded = Number(readFileSync(lockPath, 'utf8').trim());
    assert.equal(recorded, childProcess.pid);
    assert.equal(isAlive(recorded), false, '子进程已死');
    const takeover = new PidLock({ path: lockPath });
    const acquired = takeover.acquire();
    assert.equal(acquired.stolenFrom, recorded, '新实例必须能接管残留锁');
    takeover.release();
    rmSync(home, { recursive: true, force: true });
  });
});
