import { Worker } from 'node:worker_threads';

/**
 * 进程内看门狗（设计 §9.5）：单主服务 + Worker 探针，替代原来的 systemd health timer。
 *
 * 主线程这里是**被动方**：收到 Worker 的探针就在内存里回同一个 seq（不碰磁盘、不做异步等待），
 * 因此"回包出不去"精确等于"主线程事件循环停摆"。判定与强退都在 Worker 里完成
 * （见 `watchdog-worker.js` / `watchdog-probe.js`）。
 *
 * 启用范围：只有 daemon 模式、且**已经取得单实例 pid 锁并注册好清理钩子之后**才启动；
 * `--once` / `--doctor` 走不到这里（`channel-core` 在非 daemon 模式直接 return）。
 *
 * @typedef {object} WatchdogConfig
 * @property {boolean} enabled 是否启用（默认关闭；受管环境由 systemd 注入 DSH_ASSISTANT_WATCHDOG=1）
 * @property {number} intervalMs 每轮探针间隔
 * @property {number} timeoutMs 单轮等待回包上限
 * @property {number} maxStrikes 连续失败次数阈值
 * @property {number} startupGraceMs 启动宽限
 * @property {number} diagnosticFd 触发时写诊断的目标 fd（默认 2 = stderr；测试可指向一个阻塞的满管道）
 * @property {((url: URL, options: any) => any) | undefined} workerFactory 测试注入
 */

/** @type {Readonly<Record<string, boolean>>} */
const TRUTHY = Object.freeze({ '1': true, 'true': true, yes: true, on: true });
/** @type {Readonly<Record<string, boolean>>} */
const FALSY = Object.freeze({ '0': false, false: false, no: false, off: false, '': false });

/**
 * 解析看门狗配置。
 *
 * 默认**关闭**：只有受管环境（systemd 单元注入 `DSH_ASSISTANT_WATCHDOG=1`）或配置显式开启才启用。
 * `DSH_ASSISTANT_WATCHDOG=0` 显式关闭（覆盖配置里的 enabled:true），留给排障用。
 * 单测/嵌入式场景默认拿到关闭的实例，绝不会意外 SIGKILL 掉测试进程。
 * @param {NodeJS.ProcessEnv} [env]
 * @param {Record<string, unknown>} [raw]
 * @returns {Readonly<WatchdogConfig>}
 */
export function resolveWatchdogConfig(env = process.env, raw = {}) {
  const envValue = typeof env.DSH_ASSISTANT_WATCHDOG === 'string' ? env.DSH_ASSISTANT_WATCHDOG.trim().toLowerCase() : undefined;
  /** @type {boolean} */
  let enabled;
  if (envValue !== undefined && envValue in FALSY) enabled = FALSY[envValue];
  else if (envValue !== undefined && envValue in TRUTHY) enabled = TRUTHY[envValue];
  else if (envValue !== undefined && envValue !== '') {
    throw new Error('channel-core: DSH_ASSISTANT_WATCHDOG 只能是 0/1（收到 ' + JSON.stringify(env.DSH_ASSISTANT_WATCHDOG) + '）');
  } else enabled = raw.enabled === true;

  /**
   * @param {string} key
   * @param {number} fallback
   * @param {number} min
   */
  const integer = (key, fallback, min) => {
    const value = raw[key];
    if (value === undefined) return fallback;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) {
      throw new Error('channel-core: 看门狗配置 ' + key + ' 必须是 >= ' + String(min) + ' 的整数，收到 ' + JSON.stringify(value));
    }
    return value;
  };

  const intervalMs = integer('intervalMs', 30000, 10);
  const timeoutMs = integer('timeoutMs', 10000, 10);
  const maxStrikes = integer('maxStrikes', 3, 1);
  return Object.freeze({
    enabled,
    intervalMs,
    timeoutMs,
    maxStrikes,
    startupGraceMs: integer('startupGraceMs', 20000, 0),
    // 只是把"诊断写到哪个 fd"变成可注入点（默认仍是 stderr），不是对外配置项：
    // 回归测试要证明"目标 fd 是阻塞模式的满管道时兜底强杀照样生效"。
    diagnosticFd: integer('diagnosticFd', 2, 0),
    workerFactory: typeof raw.workerFactory === 'function' ? /** @type {any} */ (raw.workerFactory) : undefined
  });
}

/**
 * 启动看门狗。返回的句柄**幂等**：重复 stop()/terminate() 安全。
 *
 * 失败策略：Worker 建不起来、或随后意外 exit/error，只记日志并放弃探测——
 * 看门狗是"额外保护"，它自己坏掉不应拖垮助理进程（同 systemd 的 WatchdogSec 缺席语义）。
 * @param {{
 *   config: Readonly<WatchdogConfig>,
 *   logger: { warn: (message: string) => void, error: (message: string) => void, info: (message: string) => void },
 *   workerUrl?: URL
 * }} options
 */
export function startWatchdog({ config, logger, workerUrl }) {
  const url = workerUrl ?? new URL('./watchdog-worker.js', import.meta.url);
  const factory = config.workerFactory;
  /** @type {any} */
  let worker;
  let stopped = false;
  let exited = false;
  // workerData 要结构化克隆，函数（workerFactory）不能带过去，只传标量参数。
  const workerData = {
    intervalMs: config.intervalMs,
    timeoutMs: config.timeoutMs,
    maxStrikes: config.maxStrikes,
    startupGraceMs: config.startupGraceMs,
    diagnosticFd: config.diagnosticFd ?? 2
  };

  // execArgv 刻意清空：Worker 是自包含的 ESM 模块，不该继承宿主的调试/加载旗标
  // （`--inspect` 会争用端口，`--input-type=module -e` 对文件路径 Worker 直接报错）。
  const workerOptions = { workerData, name: 'channel-core-watchdog', execArgv: [] };

  try {
    worker = factory !== undefined
      ? factory(url, workerOptions)
      : new Worker(url, workerOptions);
  } catch (error) {
    logger.warn('看门狗启动失败（继续运行，但主线程阻塞不会被自动发现）：' + (error instanceof Error ? error.message : String(error)));
    return {
      get running() { return false; },
      stop() {},
      terminate() {}
    };
  }

  // 主线程唯一的动作：在内存里回同一个 seq（不碰磁盘、不做异步等待）。
  worker.on('message', (/** @type {any} */ message) => {
    if (stopped || message === null || typeof message !== 'object') return;
    if (message.type !== 'probe') return;
    try {
      worker.postMessage({ type: 'pong', seq: message.seq });
    } catch {
      /* worker 已退出：忽略，退出事件里会记日志 */
    }
  });

  worker.on('error', (/** @type {unknown} */ error) => {
    exited = true;
    logger.error('看门狗 worker 异常（本次运行不再有阻塞保护）：' + (error instanceof Error ? error.message : String(error)));
  });

  worker.on('exit', (/** @type {number} */ code) => {
    exited = true;
    if (stopped) return;
    logger.warn('看门狗 worker 意外退出（code=' + String(code) + '）：本次运行不再有主线程阻塞保护');
  });

  // unref 必须放在**所有监听器注册之后**：注册 'message' 监听器会让消息端口重新 ref，
  // 先 unref 再 listen 等于没 unref —— 空闲的 daemon 会因此无法自然退出。
  // 看门狗只负责"活着时发现问题"，不该成为进程不退出的原因。
  worker.unref?.();

  /** 先解除看门狗再走异步清理：disposer 入口第一步就调它（幂等，可重复调用）。 */
  const stop = () => {
    if (stopped) return;
    stopped = true;
    try {
      worker.postMessage({ type: 'disarm' });
    } catch {
      /* 已退出：忽略 */
    }
    try {
      worker.terminate?.();
    } catch {
      /* 忽略 */
    }
  };

  return {
    /** 是否仍在运行（诊断用）。 */
    get running() {
      return !stopped && !exited;
    },
    stop,
    /** 与 stop 同义（terminate 幂等可重复调用）。 */
    terminate: stop
  };
}
