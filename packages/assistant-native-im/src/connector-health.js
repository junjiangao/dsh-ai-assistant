import { Status } from '@deepseek-ai/cordis-plugin-im-core';

/** 心跳只记录平台及枚举状态，不写入账号标识、地址、平台错误正文或凭据。
 * @param {any} connector @param {any[]} [bots] */
export function connectorSnapshot(connector,bots=connector.list()) {
  const rows = [];
  for (const bot of bots) {
    if (!bot.enabled) continue;
    const platform = ['telegram','wecom','discord','qq','lark','feishu'].includes(bot.platform) ? bot.platform : 'other';
    let state = 'unknown';
    try {
      const live = connector.state(bot.id);
      if (live.kind==='running') {
        switch (live.status) {
          case Status.ONLINE: state='online'; break;
          case Status.CONNECT: state='connecting'; break;
          case Status.RECONNECT: state='reconnecting'; break;
          case Status.DISCONNECT: case Status.OFFLINE: state='offline'; break;
        }
      } else if (['starting','stopped','conflict','failed','unavailable'].includes(live.kind)) state=live.kind;
    } catch { /* 单个连接器不可读时保留其他平台的状态。 */ }
    rows.push({platform,state});
  }
  return rows;
}
