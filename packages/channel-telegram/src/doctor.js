import { probeFromEnv } from './probe.js';

export const name = 'channel-telegram-doctor';
export const inject = ['assistantRuntime'];

/** @param {any} ctx @param {{timeoutMs?:number}} [config] */
export function apply(ctx, { timeoutMs = 5000 } = {}) {
  const runtime = /** @type {ReturnType<import('@junjiangao/assistant-runtime').createAssistantRuntime>} */ (ctx.get('assistantRuntime'));
  if (runtime.mode !== 'doctor') return;
  ctx.effect(() => runtime.registerDoctorCheck({
    id: 'channel.telegram', label: '通道 telegram', network: true, timeoutMs,
    run: (signal, deadlineMs) => probeFromEnv({ timeoutMs: deadlineMs, signal })
  }), 'telegram doctor');
}
