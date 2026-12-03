/**
 * 看门狗 Worker：独立的计时方（设计 §9.5 补充：脱离事件循环的存活自证）。
 *
 * 为什么必须放在 Worker 里：主线程被同步阻塞（某次工具调用/模型流解析卡死）时，
 * 主线程上的任何 setTimeout 都停摆——放在主线程的"超时检测"自己也不会跑。
 * Worker 有独立的 libuv 线程与事件循环，能继续计时；它是否收到主线程的回包，
 * 就是主线程事件循环是否活着的直接证据。
 *
 * 触发动作刻意都**在 Worker 内直接完成**，不依赖主线程：
 * 1. 诊断日志**异步**直写 fd 2（`fs.write(2, …)`）—— `console.error`/`process.stderr` 要等主线程转发，不能用；
 *    也不能用同步 `writeSync`：stderr 管道写满且无读者时，同步写会把 **Worker 线程**一起卡死，
 *    于是"写日志"反而阻止了强杀。
 * 2. 强杀由幂等的 `killOnce()` 执行，三条路径都汇到它：写完成、写出错、以及 500ms 兜底定时器。
 *    也就是说无论 stderr 有什么状态，**最多 500ms 必然发出 SIGKILL**。
 *    `process.kill(process.pid, 'SIGKILL')` —— 注意**不能**用 Worker 内的 `process.exit()`，那只退出 Worker 线程；
 *    也刻意不删 pid 锁文件，交给下次启动按既有死锁接管规则处理（与 SIGKILL 崩溃恢复路径完全一致）。
 */
import { write, writeSync } from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';
import { createProbeMachine } from './watchdog-probe.js';
import { createTripAction } from './watchdog-trip.js';

/** 启动阶段的同步诊断（不在强杀路径上，此时管道状态无关紧要）。 @param {string} line */
function writeDiagnostic(line) {
  try {
    writeSync(2, line.endsWith('\n') ? line : line + '\n');
  } catch {
    /* 诊断写不出去也不能妨碍启动 */
  }
}

const config = /** @type {{ intervalMs?: number, timeoutMs?: number, maxStrikes?: number, startupGraceMs?: number, diagnosticFd?: number }} */ (workerData ?? {});
// 诊断目标 fd：默认 2（stderr）。可注入只是为了让回归测试能把诊断指到一个"阻塞模式的满管道"上，
// 验证兜底强杀不依赖那次写能否返回。
const diagnosticFd = typeof config.diagnosticFd === 'number' ? config.diagnosticFd : 2;

// 强杀动作：异步写诊断 + 500ms 兜底，三条路径都汇到幂等的 killOnce。
const tripAction = createTripAction({
  writeImpl: write,
  killImpl: () => process.kill(process.pid, 'SIGKILL'),
  diagnosticFd
});

/** @type {import('node:worker_threads').MessagePort | null} */
const port = parentPort;
if (port === null) {
  writeDiagnostic('channel-core: 看门狗 worker 缺少 parentPort，未启用');
} else {
  const machine = createProbeMachine({
    intervalMs: config.intervalMs,
    timeoutMs: config.timeoutMs,
    maxStrikes: config.maxStrikes,
    startupGraceMs: config.startupGraceMs,
    send: (seq) => {
      port.postMessage({ type: 'probe', seq });
    },
    now: () => performance.now(),
    schedule: (delayMs, fn) => setTimeout(fn, delayMs),
    cancel: (handle) => clearTimeout(handle),
    onTrip: (detail) => {
      tripAction.trip(
        'channel-core: 看门狗判定主线程阻塞——连续 ' + String(detail.strikes) + ' 个探针在 '
        + String(Math.round(detail.latencyMs)) + 'ms 内没有回包（最后 seq=' + String(detail.seq) + '），'
        + '向本进程发送 SIGKILL；systemd 会按 Restart=on-failure 重新拉起\n'
      );
    }
  });

  port.on('message', (/** @type {any} */ message) => {
    if (message === null || typeof message !== 'object') return;
    if (message.type === 'pong') machine.onPong(Number(message.seq));
    else if (message.type === 'disarm') machine.stop();
  });

  machine.start();
}
