/**
 * 看门狗触发动作：异步写诊断 + **限时兜底强杀**。
 *
 * 为什么单独抽出来：强杀的期限保证必须可验证。stderr 管道写满且没人读时，
 * `fs.write` 的回调可能永远不来（甚至把线程池线程一起挂住），
 * 所以"写日志"绝不能是强杀的前置条件。这里把三条路径（写完 / 写错 / 超时）都汇到幂等的 `killOnce`。
 *
 * @typedef {object} TripActionOptions
 * @property {(fd: number, buffer: Buffer, callback: (error?: Error | null) => void) => void} writeImpl 异步写（worker 里是 fs.write）
 * @property {() => void} killImpl 真正强杀（worker 里是 process.kill(process.pid, 'SIGKILL')）
 * @property {number} [timeoutMs] 日志兜底期限，默认 500ms
 * @property {number} [diagnosticFd] 诊断写入的 fd，默认 2（stderr）
 * @property {(fn: () => void, ms: number) => any} [setTimer] 测试注入
 */

/**
 * @param {TripActionOptions} options
 */
export function createTripAction({ writeImpl, killImpl, timeoutMs = 500, setTimer = setTimeout, diagnosticFd = 2 }) {
  let killed = false;

  const killOnce = () => {
    if (killed) return;
    killed = true;
    try {
      killImpl();
    } catch {
      /* 强杀本身失败也没有退路了，不再抛 */
    }
  };

  return {
    /** 幂等强杀（三条路径共用）。 */
    killOnce,
    /**
     * 触发：先挂兜底定时器，再异步写诊断；写完成/写失败都会立刻强杀。
     * @param {string} text
     */
    trip(text) {
      setTimer(killOnce, timeoutMs);
      try {
        writeImpl(diagnosticFd, Buffer.from(text, 'utf8'), () => killOnce());
      } catch {
        // 同步抛（fd 已关闭等）：立刻强杀，不等定时器
        killOnce();
      }
    },
    /** 是否已经触发过强杀（测试用）。 */
    get killed() {
      return killed;
    }
  };
}
