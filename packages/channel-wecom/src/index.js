import { createWecomAdapter } from './adapter.js';
import { resolveWecomConfig } from './config.js';
import { normalizeBridgeMessage, normalizeWecomMessage } from './normalize.js';
import { createInboundServer } from './server.js';
import { createBridgeTransport, createSimulatedTransport, createWecomTransport } from './transport.js';

/** 稳定插件名。 */
export const name = 'channel-wecom';

/** 通道核心必须先就绪（它拥有路由、收据与账本）。 */
export const inject = ['channelCore'];

export { createWecomAdapter } from './adapter.js';
export { resolveWecomConfig, parseUsers, DEFAULT_MAX_TEXT_BYTES } from './config.js';
export { normalizeBridgeMessage, normalizeWecomMessage } from './normalize.js';
export { createInboundServer } from './server.js';
export { createBridgeTransport, createSimulatedTransport, createWecomTransport } from './transport.js';
export { computeSignature, decryptMessage, encryptMessage } from './crypto.js';
export { buildXml, parseXml } from './xml.js';
export { choiceFrom, renderOutgoing, splitTextByBytes } from './render.js';
export { probeFromEnv } from './probe.js';

/**
 * 企业微信 / 微信通道（设计文档 §8）。
 *
 * 三种传输由 \`DSH_WECOM_MODE\` 选择；**没配置时整行被 patch 关掉**，这里再兜底一次：
 * 不注册适配器、不起 HTTP 服务、不占端口，纯 Telegram 部署完全不受影响。
 *
 * @param {any} ctx
 * @param {Record<string, unknown>} [rawConfig]
 * @returns {void}
 */
export function apply(ctx, rawConfig = {}) {
  // 与 channel-telegram 同一条兜底：--once / --doctor / --help 不开通道。
  const startup = /** @type {any} */ (ctx.get('assistantStartup'));
  if (startup !== undefined && startup.mode !== 'daemon') return;

  const config = resolveWecomConfig(rawConfig);
  if (!config.enabled) {
    ctx.logger.info('channel-wecom: 未设置 DSH_WECOM_MODE，通道未启用');
    return;
  }

  const logger = {
    info: (/** @type {string} */ message) => ctx.logger.info('[channel-wecom] ' + message),
    warn: (/** @type {string} */ message) => ctx.logger.warn('[channel-wecom] ' + message),
    error: (/** @type {string} */ message) => ctx.logger.error('[channel-wecom] ' + message)
  };

  const transport = config.mode === 'wecom'
    ? createWecomTransport({ config, logger })
    : config.mode === 'bridge'
      ? createBridgeTransport({ config })
      : createSimulatedTransport({ dir: config.simulateDir });

  const adapter = createWecomAdapter({
    id: 'wecom',
    account: config.account,
    transport,
    maxTextBytes: config.maxTextBytes,
    pollIntervalMs: config.mode === 'simulated' ? 100 : 500,
    logger,
    normalize: config.mode === 'wecom'
      ? (/** @type {any} */ fields) => normalizeWecomMessage(fields, { channel: 'wecom', account: config.account })
      : (/** @type {any} */ json) => normalizeBridgeMessage(json, { channel: 'wecom', account: config.account })
  });

  const channelCore = ctx.get('channelCore');
  const host = channelCore.registerAdapter(adapter);

  // 入站服务：只有真实模式才需要（占位符靠轮询 inbox.jsonl）。
  if (config.mode !== 'simulated') {
    const server = createInboundServer({
      mode: /** @type {'wecom'|'bridge'} */ (config.mode),
      config,
      logger,
      onMessage: (payload) => adapter.feed(payload)
    });
    void server.start().then((address) => {
      ctx.logger.info('channel-wecom: 入站回调监听 http://' + address.host + ':' + String(address.port) + address.path + '（仅 loopback；公网入口由反代/隧道提供）');
    }).catch((/** @type {unknown} */ error) => {
      ctx.logger.error('channel-wecom: 入站回调启动失败：' + (error instanceof Error ? error.message : String(error)));
    });
    ctx.effect(() => async () => {
      await server.stop();
    }, 'channel-wecom: inbound server');
  }

  adapter.start(host).catch((/** @type {unknown} */ error) => {
    ctx.logger.error('channel-wecom: 通道启动失败：' + (error instanceof Error ? error.message : String(error)));
  });

  ctx.logger.info('channel-wecom: 传输=' + config.mode
    + (config.mode === 'simulated' ? '（占位符，' + config.simulateDir + '）' : '')
    + '；owner 白名单 ' + String(config.allowedUsers.length) + ' 人');

  ctx.effect(() => async () => {
    await adapter.stop();
  }, 'channel-wecom: adapter');
}
