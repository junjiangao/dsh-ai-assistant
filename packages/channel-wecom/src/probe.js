import { resolveInstances, verifyInstanceIdentity } from './instances.js';
import { createBridgeTransport, createWecomTransport } from './transport.js';

/**
 * @param {{ env?: NodeJS.ProcessEnv, fetchImpl?: typeof fetch }} [options]
 * @returns {Promise<{ ok: boolean, detail: string, skipped?: boolean }>}
 */
export async function probeFromEnv({ env = process.env, fetchImpl } = {}) {
  try {
    const instances = resolveInstances({}, env);
    const results = await Promise.all(instances.map(async ({ instance, config, modeSource, issue, notes }) => {
      const suffix = notes.length ? '；' + notes.join('；') : '';
      /** @param {{ok:boolean,detail?:string}} result */
      const report = (result) => ({ ok: result.ok, detail: instance + ' [' + modeSource + '] ' + (result.detail ?? '') + suffix });
      if (issue !== undefined) return report({ ok: false, detail: issue });
      if (config === undefined) return report({ ok: true, detail: '未启用' });
      try { verifyInstanceIdentity(config, false); }
      catch { return report({ ok: false, detail: '企微实例身份校验失败，请核对传输模式与实例名' }); }
      if (config.mode === 'simulated') return report({ ok: true, detail: '本地模拟传输' });
      if (config.mode === 'bot') return report({ ok: true, detail: '配置已校验，订阅状态由运行中的服务报告' });
      const transport = config.mode === 'wecom'
        ? createWecomTransport({ config, fetchImpl }) : createBridgeTransport({ config, fetchImpl });
      try { return report(await transport.probe()); }
      catch { return report({ ok: false, detail: '探测失败' }); }
    }));
    return { ok: results.every((item) => item.ok), skipped: instances.every((item) => item.config === undefined && item.issue === undefined), detail: results.map((item) => item.detail).join('；') };
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
}
