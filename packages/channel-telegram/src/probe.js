import { parseProxyUrl } from '@junjiangao/assistant-runtime/proxy';
import { createHttpTransport } from './transport.js';
import { isPlaceholderToken } from './config.js';

/**
 * `--doctor` 用的探活。默认 Profile 仅为已配置真实 token 的 Telegram 调用 getMe。
 *
 * @param {{ env?: NodeJS.ProcessEnv, timeoutMs?: number, fetchImpl?: typeof fetch, signal?: AbortSignal }} [options]
 * @returns {Promise<{ ok: boolean, detail: string, skipped?: boolean }>}
 */
export async function probeFromEnv({ env = process.env, timeoutMs = 5000, fetchImpl, signal } = {}) {
  const token = (env.TELEGRAM_BOT_TOKEN ?? '').trim();
  if (isPlaceholderToken(token)) {
    return { ok: true, skipped: true, detail: '未配置真实 TELEGRAM_BOT_TOKEN，跳过 Telegram Bot API 探活' };
  }
  let proxy;
  try {
    proxy = parseProxyUrl(env.DSH_TELEGRAM_PROXY, 'DSH_TELEGRAM_PROXY');
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
  const transport = createHttpTransport({
    token,
    timeoutMs,
    ...(proxy === undefined ? {} : { proxy }),
    ...(fetchImpl === undefined ? {} : { fetchImpl })
  });
  try {
    const me = await transport.getMe({ signal });
    return { ok: true, detail: `@${me.username ?? 'unknown'}` };
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
}
