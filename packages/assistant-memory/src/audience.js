import { routeKey } from '@junjiangao/assistant-runtime/util';

/**
 * Role identity and destination are different boundaries. Keep the original DSH
 * role scope for Hindsight's already audience-specific banks. Only the local
 * Markdown mapping needs an extra boundary for groups and legacy/unknown routes.
 * @param {any} metadata @param {string|undefined} roleScope
 */
export function memoryAudience(metadata, roleScope) {
  if (metadata.task) {
    if (!roleScope) throw new Error('独立任务缺少记忆作用域');
    return { scope: roleScope, label: '独立任务', shared: false };
  }
  const routes = metadata.routes;
  if (routes.length > 1) throw new Error('会话有多条消息路由，不能确定记忆范围');
  const route = routes[0];
  const destinations = new Set(/** @type {string[]} */ ([]));
  if (route) destinations.add(route.key.split(':').slice(0, 4).join(':'));
  for (const row of metadata.schedules) {
    if (!row.channel || row.channel === 'web') continue;
    if (!row.account || !row.chatId) throw new Error('调度会话缺少记忆入口');
    destinations.add(routeKey(row));
  }
  if (destinations.size > 1) throw new Error('会话有多个消息入口，不能确定记忆范围');
  if (destinations.size && route?.entry?.chatType !== 'private') {
    return { scope: JSON.stringify(['audience', [...destinations][0], roleScope ?? null]),
      label: roleScope ? '仅当前入口和角色' : '仅当前入口', shared: true };
  }
  return { scope: roleScope, label: roleScope ? '当前角色' : '个人库', shared: false };
}
