import { resolveWecomConfig } from './config.js';
import { createBridgeTransport, createWecomTransport } from './transport.js';

/**
 * `--doctor` 用的探活：未配置时如实说明"未启用"，而不是报失败。
 * @param {{ env?: NodeJS.ProcessEnv, fetchImpl?: typeof fetch }} [options]
 * @returns {Promise<{ ok: boolean, detail?: string }>}
 */
export async function probeFromEnv({ env = process.env, fetchImpl } = {}) {
  /** @type {import('./config.js').WecomConfig} */
  let config;
  try {
    config = resolveWecomConfig({}, env);
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
  if (!config.enabled) return { ok: true, detail: '未配置 DSH_WECOM_MODE（通道未启用）' };
  if (config.mode === 'simulated') return { ok: true, detail: '占位符传输（未配置真实企业微信凭据）' };
  if (config.mode === 'bot') return { ok: true, detail: '智能机器人配置已加载；订阅状态由运行中的服务报告' };
  const transport = config.mode === 'wecom'
    ? createWecomTransport({ config, ...(fetchImpl === undefined ? {} : { fetchImpl }) })
    : createBridgeTransport({ config, ...(fetchImpl === undefined ? {} : { fetchImpl }) });
  return await transport.probe();
}
