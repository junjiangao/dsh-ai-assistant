/**
 * 看门狗探针状态机（纯逻辑，注入时钟/调度器，便于确定性单测）。
 *
 * 角色分工：**Worker 是计时与判定方**，主线程只负责"在内存里回包"。
 * 这样主线程被同步阻塞（事件循环停摆）时，回包发不出来，而 Worker 自己的定时器照常走——
 * 阻塞因此可被观测到。反过来（主线程计时、Worker 回包）是测不出阻塞的。
 *
 * 一轮 = 发一个带递增 seq 的探针，然后在 timeoutMs 内等"同一个 seq"的回包：
 * - 回包 seq 精确匹配 ⇒ 本轮成功，strikes 清零，等 intervalMs 再发下一轮；
 * - 回包 seq 不匹配（上一轮迟到的回包）⇒ **忽略**，不能替当前轮通过，也不清零 strikes；
 * - timeoutMs 内没等到 ⇒ strikes + 1，达到 maxStrikes 触发 onTrip；
 * - 超时回调来得远晚于预期（> timeoutMs + intervalMs）⇒ 说明**探针自己**被挂起/失调度，
 *   本轮作废并重新采样，不补算成连续失败（避免把"机器整体卡顿"误判成主线程阻塞）；
 * - 启动后 startupGraceMs 内的超时不计 strikes（启动阶段本来就会长时间同步加载）。
 *
 * @typedef {object} ProbeTripDetail
 * @property {number} strikes 触发时的连续失败次数
 * @property {number} seq 最后一个探针序号
 * @property {number} latencyMs 最后一轮从发出到超时的实际耗时
 *
 * @typedef {object} ProbeMachineOptions
 * @property {(seq: number) => void} send 发出探针（Worker 侧=postMessage）
 * @property {() => number} now 单调毫秒时钟
 * @property {(delayMs: number, fn: () => void) => any} schedule 单次定时
 * @property {(handle: any) => void} cancel 取消定时
 * @property {(detail: ProbeTripDetail) => void} onTrip 判定阻塞后的触发动作
 * @property {number} [intervalMs] 每轮之间的间隔，默认 30000
 * @property {number} [timeoutMs] 单轮等待回包的上限，默认 10000
 * @property {number} [maxStrikes] 连续失败次数阈值，默认 3（约 90–120s）
 * @property {number} [startupGraceMs] 启动宽限，默认 20000
 */

/**
 * @param {ProbeMachineOptions} options
 */
export function createProbeMachine(options) {
  const intervalMs = options.intervalMs ?? 30000;
  const timeoutMs = options.timeoutMs ?? 10000;
  const maxStrikes = options.maxStrikes ?? 3;
  const startupGraceMs = options.startupGraceMs ?? 20000;
  const { send, now, schedule, cancel, onTrip } = options;

  const startedAt = now();
  let seq = 0;
  let strikes = 0;
  /** @type {{ seq: number, armedAt: number, timer: any } | null} */
  let pending = null;
  /** @type {any} */
  let nextTimer = null;
  let stopped = false;
  let tripped = false;

  const reschedule = () => {
    if (stopped || tripped) return;
    nextTimer = schedule(intervalMs, () => {
      nextTimer = null;
      arm();
    });
  };

  const arm = () => {
    if (stopped || tripped) return;
    seq += 1;
    const current = seq;
    const armedAt = now();
    const timer = schedule(timeoutMs, () => onTimeout(current, armedAt));
    pending = { seq: current, armedAt, timer };
    send(current);
  };

  /**
   * @param {number} current
   * @param {number} armedAt
   */
  const onTimeout = (current, armedAt) => {
    if (stopped || tripped) return;
    // 已经被本轮回包结束（或已被 stop）⇒ 这个定时器是过期的
    if (pending === null || pending.seq !== current) return;
    pending = null;
    const elapsed = now() - armedAt;
    if (elapsed > timeoutMs + intervalMs) {
      // 探针自身被挂起（Worker 失调度）：本轮作废，重新采样，不补算成连续失败
      strikes = 0;
      reschedule();
      return;
    }
    if (now() - startedAt < startupGraceMs) {
      // 启动宽限：重启/首启阶段本来就长时间同步加载，不计 strikes
      reschedule();
      return;
    }
    strikes += 1;
    if (strikes >= maxStrikes) {
      tripped = true;
      onTrip({ strikes, seq: current, latencyMs: elapsed });
      return;
    }
    reschedule();
  };

  return {
    /** 开始探测（幂等）。 */
    start() {
      if (stopped || tripped) return;
      if (pending !== null || nextTimer !== null) return;
      arm();
    },
    /**
     * 收到回包：只有 seq 与当前在等的那一轮精确匹配才算数。
     * @param {number} pongSeq
     * @returns {boolean} 是否被本轮接受（测试用）
     */
    onPong(pongSeq) {
      if (stopped || tripped || pending === null) return false;
      if (pongSeq !== pending.seq) return false;
      cancel(pending.timer);
      pending = null;
      strikes = 0;
      reschedule();
      return true;
    },
    /** 停止探测（幂等）：清掉所有定时器，之后不再发送/触发。 */
    stop() {
      if (stopped) return;
      stopped = true;
      if (pending !== null) {
        cancel(pending.timer);
        pending = null;
      }
      if (nextTimer !== null) {
        cancel(nextTimer);
        nextTimer = null;
      }
    },
    /** 只读状态（测试/诊断用）。 */
    get state() {
      return { seq, strikes, stopped, tripped, pending: pending === null ? null : pending.seq };
    }
  };
}
