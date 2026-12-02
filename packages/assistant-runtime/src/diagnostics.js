/**
 * @typedef {{ok:boolean, detail:string, severity?:'error'|'warn'|'info', skipped?:boolean}} DoctorCheckResult
 * @typedef {{id:string, label:string, timeoutMs?:number, network?:boolean, run:(signal:AbortSignal, timeoutMs:number)=>DoctorCheckResult|Promise<DoctorCheckResult>}} DoctorCheckSpec
 * @typedef {{id:string, label:string} & DoctorCheckResult} DoctorReport
 */

/**
 * 注册快照保证正在执行的诊断不会被插件增删改变；旧 disposer 不能删除后继注册。
 * 不在注册时执行探针，避免 daemon 启动期间访问网络。
 */
export function createDoctorRegistry() {
  /** @type {Map<string, Readonly<DoctorCheckSpec>>} */
  const checks = new Map();
  return {
    /** @param {DoctorCheckSpec} spec @returns {()=>void} */
    registerDoctorCheck(spec) {
      if (typeof spec.id !== 'string' || !spec.id.trim() || typeof spec.label !== 'string' || !spec.label.trim() || typeof spec.run !== 'function') {
        throw new Error('doctor 探针需要非空 id、label 与 run 函数');
      }
      if (spec.timeoutMs !== undefined && (!Number.isSafeInteger(spec.timeoutMs) || spec.timeoutMs <= 0 || spec.timeoutMs > 2147483647)) {
        throw new Error('doctor timeoutMs 必须为 1..2147483647 的整数');
      }
      if (checks.has(spec.id)) throw new Error(`doctor 探针重复注册：${spec.id}`);
      const owned = Object.freeze({ ...spec });
      checks.set(owned.id, owned);
      return () => { if (checks.get(owned.id) === owned) checks.delete(owned.id); };
    },
    /** @param {{offlineOnly?:boolean, timeouts?:Record<string,number>}} [options] @returns {Promise<DoctorReport[]>} */
    async runDoctorChecks({ offlineOnly = false, timeouts = {} } = {}) {
      const snapshot = [...checks.values()];
      return await Promise.all(snapshot.map(async (spec) => {
        if (offlineOnly && spec.network) return { id: spec.id, label: spec.label, ok: true, detail: '离线诊断：跳过网络探针', skipped: true, severity: /** @type {const} */ ('info') };
        const controller = new AbortController();
        const timeoutMs = (Object.hasOwn(timeouts, spec.id) ? timeouts[spec.id] : undefined) ?? spec.timeoutMs ?? 10000;
        /** @type {NodeJS.Timeout|undefined} */
        let timer;
        try {
          if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2147483647) throw new Error('doctor timeoutMs 必须为 1..2147483647 的整数');
          const timeout = new Promise((_, reject) => {
            timer = setTimeout(() => {
              const error = new Error(`探针超时（${timeoutMs}ms）`);
              reject(error);
              controller.abort(error);
            }, timeoutMs);
          });
          const result = await Promise.race([Promise.resolve().then(() => spec.run(controller.signal, timeoutMs)), timeout]);
          if (!validResult(result)) throw new Error('探针返回值无效');
          return { ...result, severity: result.severity ?? 'error', id: spec.id, label: spec.label };
        } catch (error) {
          return { id: spec.id, label: spec.label, ok: false, severity: /** @type {const} */ ('error'), detail: error instanceof Error ? error.message : String(error) };
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      }));
    }
  };
}

/** @param {unknown} result @returns {result is DoctorCheckResult} */
function validResult(result) {
  const value = /** @type {DoctorCheckResult|undefined} */ (result);
  return value !== undefined && value !== null && typeof value.ok === 'boolean' && typeof value.detail === 'string'
    && (value.severity === undefined || ['error', 'warn', 'info'].includes(value.severity))
    && (value.skipped === undefined || (typeof value.skipped === 'boolean' && (!value.skipped || value.ok)));
}
