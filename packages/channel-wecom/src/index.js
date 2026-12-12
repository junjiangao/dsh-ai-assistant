import { skipDirectTransport } from '@junjiangao/channel-core';
import { join } from 'node:path';
import { createWecomAdapter } from './adapter.js';
import { resolveInstances, verifyInstanceIdentity } from './instances.js';
import { WecomInbox } from './inbox-store.js';
import { normalizeBridgeMessage, normalizeWecomMessage } from './normalize.js';
import { createInboundServer } from './server.js';
import { createWecomBotTransport } from './bot-transport.js';
import { createBridgeTransport, createSimulatedTransport, createWecomTransport } from './transport.js';
import { createReplySettings, registerWecomSettingsOverview } from './settings.js';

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
 * 模式由实例配置选择；无启用实例时：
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
  if (skipDirectTransport(ctx)) return;
  // 与 channel-telegram 同一条兜底：--once / --doctor / --help 不开通道。
  const startup = /** @type {any} */ (ctx.get('assistantStartup'));
  if (startup !== undefined && startup.mode !== 'daemon') return;

  const entries = resolveInstances(rawConfig, process.env);
  /** @type {import('./settings.js').MountedInstance[]} */
  const mounted = [];
  const core = ctx.get('channelCore');
  const settings = new Map();
  for (const row of entries) {
    const { config, instance } = row;
    const metadata = { modeSource: row.modeSource, notes: [...row.notes] };
    if (config === undefined && row.issue === undefined && !(process.env.DSH_WECOM_INSTANCES ?? '').trim()) {
      ctx.logger.info('channel-wecom: 未启用企业微信实例');
      continue;
    }
    try {
      if (row.issue !== undefined) throw new Error(row.issue);
      if (config === undefined) {
        mounted.push({ ...metadata, config: { instance, account: 'default', mode: '', allowedUsers: [] },
          getHealth: () => ({ ok: false, state: 'disabled', detail: '配置已停用' }) });
        continue;
      }
      verifyInstanceIdentity(config, true);
      if (core.config?.owners !== undefined) {
        const owners = core.config.owners[instance] ?? [];
        if (!config.allowedUsers.some((user) => owners.includes(user))) {
          metadata.notes.push(owners.length === 0 ? 'channel-core 缺少本实例的 owner 白名单' : '传输与核心白名单没有共同成员');
        }
      }
      const profile = ctx.get('profileContext')?.dir ?? join(config.dshHome, 'profiles', 'assistant');
      let replies = settings.get(profile);
      if (replies === undefined) {
        replies = createReplySettings(join(profile, 'assistant-wecom-replies.json'));
        settings.set(profile, replies);
      }
      const streaming = () => config.mode === 'bot'
        ? replies.read(config.instance, config.streaming, row.replySource ?? '默认', config.showThinking)
        : { mode: /** @type {'off'} */ ('off'), source: '传输模式', revision: 0, override: false,
          showThinking: false, thinkingOverride: false };
      // 出站消息格式只对自建应用有意义：默认 text 兼容微信插件，可在控制台在线切到 markdown。
      const msgFormat = config.mode === 'wecom'
        ? () => replies.readFormat(config.instance, config.msgFormat, row.formatSource ?? '默认')
        : undefined;
      /** @type {import('./settings.js').MountedInstance['edit']} */
      const edit = config.mode === 'bot' || config.mode === 'wecom'
        ? (revision, patch) => replies.save(config.instance, revision, patch)
        : undefined;
      mounted.push({ ...metadata, ...mountInstance(ctx, config, streaming, msgFormat), streaming, edit,
        ...(msgFormat === undefined ? {} : { msgFormat }) });
    } catch (error) {
      const detail = row.issue ?? (error instanceof Error && !('syscall' in error) ? error.message : '实例启动失败');
      ctx.logger.warn('channel-wecom: ' + instance + ' · ' + detail);
      mounted.push({ ...metadata, config: config ?? { instance, account: 'default', mode: /** @type {import('./config.js').WecomConfig['mode']} */ (row.mode), allowedUsers: [] },
        getHealth: () => ({ ok: false, state: 'error', detail }) });
    }
  }
  registerWecomSettingsOverview(ctx, mounted);
}

/**
 * @param {any} ctx
 * @param {Readonly<import('./config.js').WecomConfig>} config
 * @param {() => import('./settings.js').ReplySetting} streaming
 * @param {(() => import('./settings.js').FormatSetting) | undefined} msgFormat
 */
function mountInstance(ctx, config, streaming, msgFormat) {
  const logger = {
    info: (/** @type {string} */ message) => ctx.logger.info('[channel-wecom] ' + message),
    warn: (/** @type {string} */ message) => ctx.logger.warn('[channel-wecom] ' + message),
    error: (/** @type {string} */ message) => ctx.logger.error('[channel-wecom] ' + message)
  };

  const bot = config.mode === 'bot' ? createWecomBotTransport({
    config, replyMode: () => streaming().mode, showThinking: () => streaming().showThinking
  }) : undefined;
  const transport = bot ?? (config.mode === 'wecom'
    ? createWecomTransport({ config, logger, msgFormat: () => msgFormat?.().value ?? config.msgFormat })
    : config.mode === 'bridge'
      ? createBridgeTransport({ config })
      : createSimulatedTransport({ dir: config.simulateDir }));

  // 持久化收件箱：回调先落盘再 ACK，进程重启后从未结算处继续（reviewer #2）。
  const inbox = new WecomInbox({
    dir: join(config.dshHome, 'channels', config.instance, config.account),
    logger
  });

  const transportAdapter = createWecomAdapter({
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

  let closing=false;
  /** @type {ReturnType<typeof createInboundServer>|undefined} */
  let server;
  /** @type {Promise<any>} */
  let initialization=Promise.resolve();
  /** @type {import('@junjiangao/channel-core').ChannelAdapter} */
  const adapter = { ...transportAdapter,
    ...(config.mode === 'bot' && config.bot.id ? {connectionId:'wecom-bot:'+config.bot.id} :
      config.mode === 'wecom' && config.corpId && config.agentId !== undefined
        ? {connectionId:'wecom:'+config.corpId+':'+config.agentId} : {}),
    pause:()=>{closing=true;transportAdapter.pause();return server?.stop();},
    stop:async()=>{closing=true;transportAdapter.pause();await initialization.catch(()=>{});await server?.stop();await transportAdapter.stop();},
    owners:config.allowedUsers, entryDefaults: () => {
    const current = streaming();
    return { streaming: bot !== undefined, status: bot !== undefined,
      selected: { reply: current.mode === 'off' ? 'final' : current.mode, progress: current.showThinking ? 'on' : 'off' },
      source: { reply: current.source, progress: current.thinkingOverride ? 'Web' : '部署' } };
  } };

  // 控制台展示用的健康状态：只维护 ok / state / detail 三项，接口原样转发。
  // 初始值是"正在启动"：apply 返回时适配器仍在异步启动，如实报告而不是假装就绪。
  /** @type {import('./settings.js').WecomHealth} */
  const health = { ok: false, state: 'starting', detail: '正在启动企业微信通道' };
  /** @param {import('./settings.js').WecomHealth} next */
  const setHealth = (next) => {
    health.ok = next.ok;
    health.state = next.state;
    health.detail = next.detail;
    if (ctx.get('channelGatewayOwner') === true) host.reportHealth({ok:next.ok,state:next.state});
  };

  const channelCore = ctx.get('channelCore');
  const host = channelCore.registerAdapter(adapter);
  ctx.effect(()=>async()=>{if(host.unregister)await host.unregister();else await adapter.stop();},'channel-wecom: lifecycle');
  try {

  // 入站服务：只有真实模式才需要（占位符靠轮询 inbox.jsonl）。
  // 注意顺序（reviewer #2 最终收口）：这里只**创建**（不监听），监听放到启动恢复成功之后。
  // 如果 epoch 落盘或收件箱加载失败，HTTP 入口根本不会打开，也就不可能对回调回 200。
  server = config.mode !== 'wecom' && config.mode !== 'bridge'
    ? undefined
    : createInboundServer({
      mode: /** @type {'wecom'|'bridge'} */ (config.mode),
      config,
      logger,
      // 返回即表示已落盘；未就绪/失败都会抛给 server 变成 5xx，让平台重试。
      accept: (payload) => transportAdapter.accept(payload)
    });
  let stage='通道';
  const initialize=async()=>{
    await adapter.start(host);
    if(closing)return;
    if(bot)bot.start(transportAdapter.accept,status=>{
      if(closing)return;
      host.reportHealth(status);setHealth({ok:status.ok===true,state:status.ok ? 'connected':'disconnected',detail:status.detail});
    });
    if(!server){if(!bot)setHealth({ok:true,state:'ready',detail:'本地模拟传输已就绪'});return;}
    stage='入站回调';
    const address=await server.start();
    if(closing){await server.stop();return;}
    setHealth({ok:true,state:'listening',detail:'入站回调服务已就绪'});
    ctx.logger.info('channel-wecom: 入站回调监听 http://'+address.host+':'+address.port+address.path);
  };
  initialization=host.withLease ? host.withLease(initialize):initialize();
  void initialization.catch(error=>{
    if(!closing){ctx.logger.error('channel-wecom: 通道启动失败：'+String(error));setHealth({ok:false,state:'error',detail:stage+'启动失败'+wecomErrorDetail(error)});}
    void host.unregister?.().catch((/** @type {unknown} */ failure)=>logger.warn('注销失败：'+String(failure)));
  });

  ctx.logger.info('channel-wecom: 实例=' + config.instance + '；传输=' + config.mode
    + (config.mode === 'simulated' ? '（占位符，' + config.simulateDir + '）' : '')
    + '；owner 白名单 ' + String(config.allowedUsers.length) + ' 人'
    + '；收件箱 ' + inbox.dir);
  // 核心缺少实例键时采纳适配器的 allowedUsers；显式 [] 仍然拒绝所有人。
  if (config.allowedUsers.length === 0) {
    logger.warn('owner 白名单为空（owners[' + config.instance + ']），该实例会拒绝所有入站消息');
  }

  // 交给 apply 聚合到控制台状态接口：每个实例把自己的配置与实时健康状态报上去。
  return { config, getHealth: () => health };
  } catch(error){void host.unregister?.().catch(()=>{});throw error;}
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
