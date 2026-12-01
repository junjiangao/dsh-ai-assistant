import { join } from 'node:path';
import { createWecomAdapter } from './adapter.js';
import {
  DEFAULT_INSTANCE, envForInstance, resolveInstanceNames, resolveWecomConfig
} from './config.js';
import { WecomInbox } from './inbox-store.js';
import { normalizeBridgeMessage, normalizeWecomMessage } from './normalize.js';
import { createInboundServer } from './server.js';
import { createWecomBotTransport } from './bot-transport.js';
import { createBridgeTransport, createSimulatedTransport, createWecomTransport } from './transport.js';
import { registerWecomSettingsOverview } from './settings.js';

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
export { parseChoiceReply, renderOutgoing, requestPrefixFor, splitTextByBytes } from './render.js';
export { InboxFullError, WecomInbox } from './inbox-store.js';
export { probeFromEnv } from './probe.js';
export { registerWecomSettingsOverview } from './settings.js';

/**
 * 企业微信 / 微信通道（设计文档 §8）。
 *
 * 两种传输由 `DSH_WECOM_MODE` 选择；**没配置时整行被 patch 关掉**，这里再兜底一次：
 * 不注册适配器、不起 HTTP 服务、不占端口，纯 Telegram 部署完全不受影响。
 *
 * **多实例**：`DSH_WECOM_INSTANCES` 列出的每个实例各挂一个适配器（id = 实例名），
 * 凭据读 `DSH_WECOM_<NAME>_<KEY>`。未设置该变量时只有单个默认实例 `wecom`，行为与原来完全一致。
 *
 * @param {any} ctx
 * @param {Record<string, unknown>} [rawConfig]
 * @returns {void}
 */
export function apply(ctx, rawConfig = {}) {
  // 与 channel-telegram 同一条兜底：--once / --doctor / --help 不开通道。
  const startup = /** @type {any} */ (ctx.get('assistantStartup'));
  if (startup !== undefined && startup.mode !== 'daemon') return;

  const env = process.env;
  const instances = resolveInstanceNames(env);
  // 实例名只有一个来源（env）。patch 里手写 instance 会与它分叉，宁可在启动时喊出来。
  const declared = typeof rawConfig.instance === 'string' ? rawConfig.instance : undefined;
  if (declared !== undefined && declared !== '' && !instances.includes(declared)) {
    throw new Error('channel-wecom: patch 里的 instance=' + JSON.stringify(declared) + ' 与 env 不符；'
      + '实例名请用 DSH_WECOM_INSTANCE 或 DSH_WECOM_INSTANCES 设置（当前：' + instances.join(',') + '）');
  }
  /** @type {{ config: Readonly<import('./config.js').WecomConfig>, getHealth: () => import('./settings.js').WecomHealth }[]} */
  const mounted = [];
  for (const instance of instances) {
    // 只有默认实例接受 patch 里的配置：raw 里的 port/凭据是单份值，套到每个实例上会撞端口。
    // 其它实例一律来自 env 前缀，这样多实例不需要在 patch 里新增行（新增行本来也不生效）。
    const raw = instance === DEFAULT_INSTANCE
      ? { ...rawConfig, instance }
      : { ...(typeof rawConfig.home === 'string' ? { home: rawConfig.home } : {}), instance };
    const entry = mountInstance(ctx, raw, envForInstance(env, instance));
    if (entry !== undefined) mounted.push(entry);
  }
  // 状态接口只在实例全部挂好之后注册一次：控制台要一次看全所有实例，
  // 每个实例各注册一次同路径会互相覆盖，只剩最后一个。
  registerWecomSettingsOverview(ctx, mounted);
}

/**
 * 挂载单个实例：适配器、收件箱与入站服务各自独立。
 * 设置页不在这里注册——它要一次看到全部实例，由 `apply` 收齐后统一挂一次。
 * @param {any} ctx
 * @param {Record<string, unknown>} rawConfig
 * @param {NodeJS.ProcessEnv} env
 * @returns {{ config: Readonly<import('./config.js').WecomConfig>, getHealth: () => import('./settings.js').WecomHealth } | undefined}
 *   未启用时返回 undefined（该实例不参与控制台展示）
 */
function mountInstance(ctx, rawConfig, env) {
  const config = resolveWecomConfig(rawConfig, env);
  if (!config.enabled) {
    ctx.logger.info('channel-wecom: 实例 ' + config.instance + ' 未启用（未配置 DSH_WECOM_MODE），跳过');
    return undefined;
  }

  const logger = {
    info: (/** @type {string} */ message) => ctx.logger.info('[channel-wecom] ' + message),
    warn: (/** @type {string} */ message) => ctx.logger.warn('[channel-wecom] ' + message),
    error: (/** @type {string} */ message) => ctx.logger.error('[channel-wecom] ' + message)
  };

  const bot = config.mode === 'bot' ? createWecomBotTransport({ config }) : undefined;
  const transport = bot ?? (config.mode === 'wecom'
    ? createWecomTransport({ config, logger })
    : config.mode === 'bridge'
      ? createBridgeTransport({ config })
      : createSimulatedTransport({ dir: config.simulateDir }));

  // 持久化收件箱：回调先落盘再 ACK，进程重启后从未结算处继续（reviewer #2）。
  const inbox = new WecomInbox({
    dir: join(config.dshHome, 'channels', config.instance, config.account),
    logger
  });

  const adapter = createWecomAdapter({
    // 适配器 id = 实例名：core 的 registerAdapter 按 id 去重，多实例各占一个 id 才都能注册。
    id: config.instance,
    account: config.account,
    transport,
    inbox,
    maxTextBytes: config.maxTextBytes,
    pollIntervalMs: config.mode === 'simulated' ? 100 : 500,
    logger,
    // channel = 实例名：core 的 stores、owners、routeKey 全按它索引，写死 'wecom' 会让多实例互相串味。
    normalize: bot !== undefined ? (/** @type {any} */ event) => event : config.mode === 'wecom'
      ? (/** @type {any} */ fields) => normalizeWecomMessage(fields, { channel: config.instance, account: config.account })
      : (/** @type {any} */ json) => normalizeBridgeMessage(json, { channel: config.instance, account: config.account })
  });

  // 控制台展示用的健康状态：只维护 ok / state / detail 三项，接口原样转发。
  // 初始值是"正在启动"：apply 返回时适配器仍在异步启动，如实报告而不是假装就绪。
  /** @type {import('./settings.js').WecomHealth} */
  const health = { ok: false, state: 'starting', detail: '正在启动企业微信通道' };
  /** @param {import('./settings.js').WecomHealth} next */
  const setHealth = (next) => {
    health.ok = next.ok;
    health.state = next.state;
    health.detail = next.detail;
  };

  const channelCore = ctx.get('channelCore');
  const host = channelCore.registerAdapter(adapter);

  // 入站服务：只有真实模式才需要（占位符靠轮询 inbox.jsonl）。
  // 注意顺序（reviewer #2 最终收口）：这里只**创建**（不监听），监听放到启动恢复成功之后。
  // 如果 epoch 落盘或收件箱加载失败，HTTP 入口根本不会打开，也就不可能对回调回 200。
  const server = config.mode !== 'wecom' && config.mode !== 'bridge'
    ? undefined
    : createInboundServer({
      mode: /** @type {'wecom'|'bridge'} */ (config.mode),
      config,
      logger,
      // 返回即表示已落盘；未就绪/失败都会抛给 server 变成 5xx，让平台重试。
      accept: (payload) => adapter.accept(payload)
    });
  if (server !== undefined) {
    ctx.effect(() => async () => {
      await server.stop();
    }, 'channel-wecom: inbound server');
  }

  void (async () => {
    try {
      await adapter.start(host);
    } catch (error) {
      ctx.logger.error('channel-wecom: 通道启动失败（未开放入站回调）：' + (error instanceof Error ? error.message : String(error)));
      setHealth({ ok: false, state: 'error', detail: '通道启动失败' + wecomErrorDetail(error) });
      return;
    }
    if (bot !== undefined) {
      bot.start(adapter.accept, (status) => {
        host.reportHealth(status);
        setHealth({
          ok: status.ok === true,
          state: status.ok === true ? 'connected' : 'disconnected',
          detail: status.detail
        });
        if (status.ok) logger.info(status.detail);
        else logger.warn(status.detail);
      });
    }
    if (server === undefined) {
      // 占位符模式没有入站服务：适配器起来就算就绪（bot 模式的结论由长连接回调给出）。
      if (bot === undefined) setHealth({ ok: true, state: 'ready', detail: '本地模拟传输已就绪' });
      return;
    }
    try {
      const address = await server.start();
      setHealth({ ok: true, state: 'listening', detail: '入站回调服务已就绪' });
      ctx.logger.info('channel-wecom: 入站回调监听 http://' + address.host + ':' + String(address.port) + address.path + '（仅 loopback；公网入口由反代/隧道提供）');
    } catch (error) {
      ctx.logger.error('channel-wecom: 入站回调启动失败：' + (error instanceof Error ? error.message : String(error)));
      setHealth({ ok: false, state: 'error', detail: '入站回调启动失败' + wecomErrorDetail(error) });
    }
  })();

  ctx.logger.info('channel-wecom: 实例=' + config.instance + '；传输=' + config.mode
    + (config.mode === 'simulated' ? '（占位符，' + config.simulateDir + '）' : '')
    + '；owner 白名单 ' + String(config.allowedUsers.length) + ' 人'
    + '；收件箱 ' + inbox.dir);
  // 多实例最容易踩的坑：core 的 owner 白名单按**适配器 id**索引，非默认实例若没在
  // channel-core 的 owners 里登记同名键，这里会静默拒收所有人的消息。
  if (config.allowedUsers.length === 0) {
    logger.warn('owner 白名单为空（owners[' + config.instance + ']），该实例会拒绝所有入站消息');
  }

  ctx.effect(() => async () => {
    await adapter.stop();
  }, 'channel-wecom: adapter');

  // 交给 apply 聚合到控制台状态接口：每个实例把自己的配置与实时健康状态报上去。
  return { config, getHealth: () => health };
}

/**
 * 把启动异常收敛成一段可对外展示的说明。
 *
 * 异常的 message 常带本机路径（数据根、收件箱目录），而这段文字会出现在控制台接口里，
 * 所以只保留 errno 代码；完整消息仍写进本地日志。
 *
 * @param {unknown} error
 * @returns {string}
 */
function wecomErrorDetail(error) {
  const code = /** @type {{code?: unknown}} */ (error)?.code;
  return typeof code === 'string' && code !== '' ? '（' + code + '）' : '';
}
