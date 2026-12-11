import { join } from 'node:path';
import { createUpgradeManager } from '../packages/assistant-ops-bridge/src/manager.js';

/**
 * 共享入口醒着时，终态不依赖业务进程能否恢复。复用同一原请求关联、格式和重试，
 * 不为 Telegram、企业微信或 Discord 单独建立通知账本。
 * @param {{home:string, readyChannels:()=>readonly string[],
 *   sendDirect:import('../packages/assistant-ops-bridge/src/manager.js').UpgradeManagerOptions['sendDirect'],
 *   logger:import('../packages/assistant-ops-bridge/src/manager.js').UpgradeManagerOptions['logger'],
 *   intervalMs?:number}} config
 */
export function startGatewayUpgradeReporting({home, readyChannels, sendDirect, logger, intervalMs = 2000}) {
  const manager = createUpgradeManager({
    dshHome: home,
    runDir: join(home, 'run'),
    clock: { now: () => Date.now() },
    logger,
    // 不向服务日志暴露消息正文或聊天标识。
    audit: { record: kind => logger.info('共享消息入口：' + kind) },
    sendDirect
  });
  const tick = () => {
    for (const channel of readyChannels()) void manager.reportPostRestart(channel);
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  tick();
  return () => { clearInterval(timer); manager.dispose(); };
}
