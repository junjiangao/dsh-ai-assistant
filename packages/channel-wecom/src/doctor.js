import { probeFromEnv } from './probe.js';

export const name = 'channel-wecom-doctor';
export const inject = ['assistantRuntime'];

/** @param {any} ctx @param {{timeoutMs?:number}} [config] */
export function apply(ctx, { timeoutMs = 10000 } = {}) {
  const runtime = /** @type {ReturnType<import('@junjiangao/assistant-runtime').createAssistantRuntime>} */ (ctx.get('assistantRuntime'));
  if (runtime.mode !== 'doctor') return;
  ctx.effect(() => runtime.registerDoctorCheck({
    id: 'channel.wecom', label: '通道 wecom', network: true, timeoutMs,
    run: () => probeFromEnv()
  }), 'wecom doctor');
}
