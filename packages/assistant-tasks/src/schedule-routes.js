import { join } from 'node:path';
import { JsonStore } from '@junjiangao/assistant-runtime/json-store';
import { routeKey } from '@junjiangao/assistant-runtime/util';

/**
 * 定时任务的物理投递入口（设计文档 §7.6、接口契约 §13）。
 *
 * 为什么需要它：宿主的 `schedule` 只认识**会话**，不认识聊天。`new_once` / `new` 目标由宿主
 * 新建会话，这些会话没有通道路由；`this_session` 任务在 `/new` 之后原会话退入 `routes.json`
 * 的 `history`。所以通道层必须自己维护「定时任务 → 物理聊天入口」的映射，
 * 否则调度产出要么投错聊天，要么落到全局默认通知路由。
 *
 * 状态文件：`$DSH_HOME/channels/schedule-routes.json`。
 *
 * @typedef {object} ScheduleRoute
 * @property {string} [channel]
 * @property {string} [account]
 * @property {string} [chatId]
 * @property {string} [threadId]
 * @property {string} [owner] 建档时该入口的 userId
 * @property {string} [roleId]
 * @property {string} [preset] 建档时会话实际使用的 agent preset（归档迁移据此保留工具面）
 * @property {string} [cwd] 建档时会话实际的工作目录
 * @property {string} targetKind `session` / `new_once` / `new`
 * @property {string} [targetSessionId]
 * @property {number} createdAt
 * @property {'created'|'migrated'} source `created` = 建任务时实时捕获；`migrated` = 启动/变更对账补建
 * @property {'active'|'ambiguous'} [status]
 *
 * @typedef {{ routeKey: string, route: { channel: string, account: string, chatId: string, threadId?: string }, entry: { userId?: string } }} Origin
 */

/**
 * 从宿主 `renderReminderFraming` / `renderRecurringReminderBatchFraming` 的正文里取 schedule id。
 *
 * 单次投递写 `schedule_id_json: "<id>"`，同目标会话的周期合批写
 * `reminders_json: [{"schedule_id":"…",…}]`。解析失败一律按空集合降级——投递路径不能因为
 * 宿主改了一行文案就抛错。
 *
 * @param {string} text
 * @returns {string[]}
 */
export { parseReminderScheduleIds } from '@junjiangao/assistant-runtime/schedule-source';

/**
 * RC1 的 catalog() 一次返回同一快照中的全部条目，无需激活会话。只有缺少该接口才走旧版 list。
 *
 * 只读第一页会把页外任务当成"已被删除"，进而清掉它们的路由记录——任务一多就静默丢投递目标。
 * 这里按 limit/offset 翻到底：覆盖 total、遇到空页或不足一页就停。
 *
 * `complete === false` 只会在两种情况下出现：宿主分页契约异常（total 缺失且永远满页）或任务数
 * 超过安全上限。调用方**必须**据此放弃"没读到就是已删除"的推断，否则一次截断就会删掉页外路由。
 * @param {{ catalog?: () => Promise<any[]>, list?: (request: any) => Promise<any> }} service
 * @param {{ active?: boolean }} [request]
 * @param {{ pageSize?: number, maxItems?: number }} [options]
 * @returns {Promise<{ tasks: any[], complete: boolean }>}
 */
export async function listAllSchedules(service, request = {}, { pageSize = 100, maxItems = 10000 } = {}) {
  if (service.catalog) {
    const entries = await service.catalog();
    if (!Array.isArray(entries)) throw new Error('宿主定时任务目录不可用');
    const tasks = request.active === undefined ? entries : entries.filter(item => (item.status === 'active') === request.active);
    return { tasks, complete: true };
  }
  if (!service.list) throw new Error('宿主定时任务列表不可用');
  /** @type {any[]} */
  const tasks = [];
  let offset = 0;
  const limit = pageSize;
  for (;;) {
    const page = await service.list({ ...request, limit, offset });
    const rows = Array.isArray(page?.items) ? page.items : [];
    tasks.push(...rows);
    const total = typeof page?.total === 'number' ? page.total : undefined;
    if (rows.length === 0) return { tasks, complete: true };
    if (total !== undefined && tasks.length >= total) return { tasks, complete: true };
    if (rows.length < limit) return { tasks, complete: true };
    // 防御：宿主分页契约异常（total 缺失且永远满页）或任务过多时不死循环，但要如实报告"没拉全"。
    if (tasks.length >= maxItems) return { tasks, complete: false };
    offset += rows.length;
  }
}

/** @param {any} item @returns {string | undefined} */
function scheduleIdOf(item) {
  const id = item?.id ?? item?.record?.id;
  return typeof id === 'string' && id !== '' ? id : undefined;
}

/** @param {any} item @returns {{ targetKind: string, targetSessionId?: string }} */
function targetOfItem(item) {
  const target = item?.target;
  const kind = typeof target?.kind === 'string' ? target.kind : 'session';
  const sessionId = kind === 'session' || kind === 'new_once'
    ? target?.sessionId
    : item?.lastDelivery?.targetSessionId;
  return { targetKind: kind, ...(typeof sessionId === 'string' && sessionId !== '' ? { targetSessionId: sessionId } : {}) };
}

/** @param {unknown} error @returns {string} */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * @typedef {object} ScheduleRoutes
 * @property {(scheduleId: string) => ScheduleRoute | undefined} get
 * @property {() => Record<string, ScheduleRoute>} all
 * @property {(scheduleId: string) => ScheduleRoute | undefined} routeOf
 * @property {(sessionId: string, ids: readonly string[]) => (ScheduleRoute & { id: string }) | undefined} deliveryOf
 * @property {(sessionId: string) => (ScheduleRoute & { id: string }) | undefined} forSession
 * @property {(sessionId: string, scheduleIds: readonly string[]) => void} noteDelivery
 * @property {(route: Origin['route'], owner:string, roleId?:string) => number} reviewCount
 * @property {(scheduleId: string, patch: Partial<ScheduleRoute> & { targetKind: string }, options: { source: 'created' | 'migrated' }) => Promise<void>} bind
 * @property {(scheduleId: string, target: { targetKind: string, targetSessionId?: string }) => Promise<void>} syncTarget
 * @property {(scheduleId: string) => Promise<void>} remove
 * @property {(list: () => Promise<any>) => Promise<{ bound: number, ambiguous: number, removed: number }>} reconcile
 * @property {(input?: { sessionId?: string }) => Promise<number>} migrateArchived
 * @property {() => Promise<void>} settled
 */

/**
 * @param {object} deps
 * @param {string} deps.dir `$DSH_HOME/channels`
 * @param {{ now: () => number }} deps.clock
 * @param {{ warn: (message: string) => void, info?: (message: string) => void }} deps.logger
 * @param {(sessionId: string) => Origin | undefined} deps.resolveOrigin 活跃路由 + history 的来源回溯
 * @param {Readonly<Record<string, readonly string[]>>} deps.owners
 * @param {() => any} [deps.schedule] `ctx.schedule`
 * @param {() => readonly string[]} [deps.archivedSessionIds]
 * @param {(sessionId: string) => string | undefined} [deps.cwdOf]
 * @param {(sessionId: string) => string | undefined} [deps.workspaceRoleId]
 * @param {(sessionId: string) => { cwd?: string, agentPreset?: string } | Promise<{ cwd?: string, agentPreset?: string }>} [deps.sessionMeta]
 *   原会话的实际元数据（header 里的 cwd / agentPreset），归档迁移优先用它
 * @param {(roleId: string) => { cwd?: string, preset?: string } | undefined} [deps.roleOf]
 * @param {(chat: { channel: string, chatId: string, threadId?: string }, text: string, owner?:string) => Promise<unknown>} [deps.send]
 * @returns {ScheduleRoutes}
 */
export function createScheduleRoutes({
  dir, clock, logger, resolveOrigin, owners, schedule, archivedSessionIds, cwdOf, workspaceRoleId, sessionMeta, roleOf, send
}) {
  const store = new JsonStore({ path: join(dir, 'schedule-routes.json'), initial: () => ({ version: 1, routes: {} }), logger });
  if (store.load().recovered) logger.warn('channel-core: 定时任务路由状态文件损坏，已隔离并从空状态继续');
  /**
   * `new` 目标的会话 id 只在投递时才由宿主分配，无法从任务记录里读到。
   * 这张表只记内存：本轮投递的会话 → 任务 id，用于「这一回合是谁发的」与角色恢复。
   * @type {Map<string, string[]>}
   */
  const seenDeliveries = new Map();

  /** @returns {Record<string, ScheduleRoute>} */
  function all() {
    return /** @type {any} */ (store.data).routes ?? {};
  }

  /** @param {string} scheduleId @returns {ScheduleRoute | undefined} */
  function get(scheduleId) {
    return Object.hasOwn(all(), scheduleId) ? all()[scheduleId] : undefined;
  }

  /**
   * 可投递的物理入口：`ambiguous` 与残缺记录一律返回 undefined（待核对，不能回退）。
   * @param {string} scheduleId
   * @returns {ScheduleRoute | undefined}
   */
  function routeOf(scheduleId) {
    const row = get(scheduleId);
    if (row === undefined || row.status === 'ambiguous') return undefined;
    if (typeof row.channel !== 'string' || typeof row.account !== 'string' || typeof row.chatId !== 'string') return undefined;
    return row;
  }

  /**
   * 一个宿主回合只有一份正文。所有任务必须共同证明同一个出口，不能挑第一条或拆分正文。
   * new 每次创建新会话，记录中的 targetSessionId 可能仍是上次投递，不能参加同会话批次。
   * new_once 在建任务时就预留了会话 ID，与 session 一样必须精确匹配。
   * @param {string} sessionId
   * @param {readonly string[]} ids
   * @returns {(ScheduleRoute & {id:string}) | undefined}
   */
  function deliveryOf(sessionId, ids) {
    if (!sessionId || !ids.length) return undefined;
    const first = routeOf(ids[0]);
    if (!first?.channel || !first.account || !first.chatId || !first.owner) return undefined;
    for (const id of ids) {
      const row = routeOf(id);
      if (!row || row.channel !== first.channel || row.account !== first.account ||
          row.chatId !== first.chatId || row.threadId !== first.threadId ||
          row.owner !== first.owner || row.roleId !== first.roleId) return undefined;
      if (row.targetKind === 'new' && ids.length === 1) continue;
      if ((row.targetKind !== 'session' && row.targetKind !== 'new_once') ||
          row.targetSessionId !== sessionId) return undefined;
    }
    return { ...first, id: ids[0] };
  }

  /** @param {string} sessionId */
  function forSession(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return undefined;
    const ids = seenDeliveries.get(sessionId) ??
      Object.keys(all()).filter(id => all()[id].targetSessionId === sessionId);
    return deliveryOf(sessionId, ids);
  }

  // Only a count is shown in /task list, scoped to the original owner, role and
  // topic. The durable audit holds message IDs and occurrence times, not prompts.
  /** @type {Map<string, ScheduleRoute>} */
  const review = new Map();

  /** @param {Origin['route']} route @param {string} owner @param {string} [roleId] */
  function reviewCount(route, owner, roleId) {
    let count = 0;
    for (const row of review.values()) {
      if (row.owner === owner && row.roleId === roleId && row.channel === route.channel &&
          row.account === route.account && row.chatId === route.chatId && row.threadId === route.threadId) count++;
    }
    return count;
  }

  /**
   * 记下本轮投递命中的调度会话（`new` 目标每次都是新会话）。
   * @param {string} sessionId
   * @param {readonly string[]} scheduleIds
   * @returns {void}
   */
  function noteDelivery(sessionId, scheduleIds) {
    if (typeof sessionId !== 'string' || sessionId === '') return;
    if (!seenDeliveries.has(sessionId) && seenDeliveries.size >= 500) seenDeliveries.clear();
    seenDeliveries.set(sessionId, [...new Set(scheduleIds)]);
    const matched = deliveryOf(sessionId, scheduleIds);
    for (const id of scheduleIds) {
      review.delete(id);
      const row = routeOf(id);
      if (matched || !row?.owner || row.channel === 'web') continue;
      if (review.size >= 500) review.delete(review.keys().next().value ?? '');
      review.set(id, row);
    }
  }

  /**
   * 写一条路由记录。
   *
   * `created`（建任务时实时捕获）的物理入口一旦写下就不再被后续编辑覆盖——
   * 否则同一个任务在别的聊天里改一次，投递目标就会漂到那个聊天。
   * @param {string} scheduleId
   * @param {Partial<ScheduleRoute> & { targetKind: string }} patch
   * @param {{ source: 'created' | 'migrated' }} options
   * @returns {Promise<void>}
   */
  async function bind(scheduleId, patch, { source }) {
    await store.update((data) => {
      const routes = /** @type {Record<string, ScheduleRoute>} */ ((data.routes ??= {}));
      const existing = routes[scheduleId];
      if (existing !== undefined) {
        routes[scheduleId] = {
          ...existing,
          targetKind: patch.targetKind,
          ...(patch.targetSessionId === undefined ? {} : { targetSessionId: patch.targetSessionId }),
          ...(existing.roleId === undefined && patch.roleId !== undefined ? { roleId: patch.roleId } : {}),
          ...(existing.preset === undefined && patch.preset !== undefined ? { preset: patch.preset } : {}),
          ...(existing.cwd === undefined && patch.cwd !== undefined ? { cwd: patch.cwd } : {})
        };
        return;
      }
      routes[scheduleId] = {
        ...(patch.channel === undefined ? {} : { channel: patch.channel }),
        ...(patch.account === undefined ? {} : { account: patch.account }),
        ...(patch.chatId === undefined ? {} : { chatId: patch.chatId }),
        ...(patch.threadId === undefined ? {} : { threadId: patch.threadId }),
        ...(patch.owner === undefined ? {} : { owner: patch.owner }),
        ...(patch.roleId === undefined ? {} : { roleId: patch.roleId }),
        ...(patch.preset === undefined ? {} : { preset: patch.preset }),
        ...(patch.cwd === undefined ? {} : { cwd: patch.cwd }),
        targetKind: patch.targetKind,
        ...(patch.targetSessionId === undefined ? {} : { targetSessionId: patch.targetSessionId }),
        createdAt: clock.now(),
        source,
        status: patch.status ?? 'active'
      };
    });
  }

  /**
   * 同步目标形态（任务被编辑/迁移后 `targetKind` 与预算会话会变）。
   * @param {string} scheduleId
   * @param {{ targetKind: string, targetSessionId?: string }} target
   * @returns {Promise<void>}
   */
  async function syncTarget(scheduleId, target) {
    if (get(scheduleId) === undefined) return;
    await store.update((data) => {
      const routes = /** @type {Record<string, ScheduleRoute>} */ ((data.routes ??= {}));
      const row = routes[scheduleId];
      if (row === undefined) return;
      row.targetKind = target.targetKind;
      if (target.targetSessionId === undefined) delete row.targetSessionId;
      else row.targetSessionId = target.targetSessionId;
    });
  }

  /** @param {string} scheduleId @returns {Promise<void>} */
  async function remove(scheduleId) {
    review.delete(scheduleId);
    if (get(scheduleId) === undefined) return;
    await store.update((data) => {
      delete /** @type {Record<string, ScheduleRoute>} */ ((data.routes ??= {}))[scheduleId];
    });
  }

  /**
   * 迁移时用的原会话元数据：优先读会话本身记录的 `cwd` / `agentPreset`，
   * 读不到再由调用方回退角色配置。
   * @param {string} sessionId
   * @returns {Promise<{ cwd?: string, agentPreset?: string }>}
   */
  async function metaOf(sessionId) {
    if (typeof sessionMeta !== 'function') return {};
    try {
      const meta = await sessionMeta(sessionId);
      if (meta === undefined || meta === null) return {};
      return {
        ...(typeof meta.cwd === 'string' && meta.cwd !== '' ? { cwd: meta.cwd } : {}),
        ...(typeof meta.agentPreset === 'string' && meta.agentPreset !== '' ? { agentPreset: meta.agentPreset } : {})
      };
    } catch (error) {
      logger.warn('channel-core: 读取会话 ' + sessionId + ' 的元数据失败：' + messageOf(error));
      return {};
    }
  }

  /**
   * 目标任务的候选入口：聊天相同但 owner 或角色不同也不能合为一个来源。
   * @param {any} item
   * @returns {Array<{ origin: Origin, sessionId: string }>}
   */
  function candidatesOf(item) {
    /** @type {Map<string, { origin: Origin, sessionId: string }>} */
    const found = new Map();
    for (const sessionId of item?.involvedSessionIds ?? []) {
      if (typeof sessionId !== 'string') continue;
      const origin = resolveOrigin(sessionId);
      if (origin === undefined) continue;
      const key = JSON.stringify([routeKey(origin.route), origin.entry.userId, workspaceRoleId?.(sessionId)]);
      if (!found.has(key)) found.set(key, { origin, sessionId });
    }
    return [...found.values()];
  }

  /**
   * 启动对账与 `schedule/changed` 共用的收敛逻辑。
   *
   * 三条规则：已删任务清记录；`created` 绑定保持物理入口不动，只同步目标形态；
   * 没有记录的任务按 `involvedSessionIds` 反查——唯一命中建档，零命中不绑定（待核对），
   * 多命中标 `ambiguous` 并告警，绝不猜一个。
   *
   * @param {() => Promise<{ items?: any[], complete?: boolean }>} list 拉全量任务；`complete === false` 表示没拉全
   * @returns {Promise<{ bound: number, ambiguous: number, removed: number }>}
   */
  async function reconcile(list) {
    let items;
    let complete = true;
    try {
      const page = await list();
      items = page?.items ?? [];
      complete = page?.complete !== false;
    } catch (error) {
      logger.warn('channel-core: 读取定时任务失败，跳过路由对账：' + messageOf(error));
      return { bound: 0, ambiguous: 0, removed: 0 };
    }
    const present = new Set(items.map(scheduleIdOf).filter((/** @type {any} */ id) => typeof id === 'string'));
    // 没拉全时"没读到"不等于"已删除"：跳过清理，只对读到的任务做补建/同步。
    const stale = complete ? Object.keys(all()).filter((id) => !present.has(id)) : [];
    if (!complete) {
      logger.warn('channel-core: 定时任务列表未拉全（可能超过分页上限），本次跳过陈旧路由清理，避免误删页外记录');
    }
    for (const id of stale) await remove(id);

    let bound = 0;
    let ambiguous = 0;
    for (const item of items) {
      const id = scheduleIdOf(item);
      if (id === undefined) continue;
      const target = targetOfItem(item);
      const existing = get(id);
      if (existing !== undefined) {
        if (existing.targetKind !== target.targetKind || existing.targetSessionId !== target.targetSessionId) {
          await syncTarget(id, target);
        }
        continue;
      }
      const candidates = candidatesOf(item);
      if (candidates.length === 0) continue;
      if (candidates.length > 1) {
        await bind(id, { ...target, status: 'ambiguous' }, { source: 'migrated' });
        logger.warn('channel-core: 定时任务 ' + id + ' 关联了 ' + String(candidates.length) +
          ' 个聊天入口，无法确定投递目标，已标记 ambiguous（待核对，不外发）');
        ambiguous += 1;
        continue;
      }
      const [{ origin, sessionId }] = candidates;
      // 与新建时一致，优先读源会话的工作区角色；源本身是调度会话时保留原回溯。
      const roleId = workspaceRoleId?.(sessionId) ?? forSession(sessionId)?.roleId;
      const meta = await metaOf(sessionId);
      await bind(id, {
        channel: origin.route.channel,
        account: origin.route.account,
        chatId: origin.route.chatId,
        ...(origin.route.threadId === undefined ? {} : { threadId: origin.route.threadId }),
        ...(origin.entry?.userId === undefined ? {} : { owner: origin.entry.userId }),
        ...(roleId === undefined ? {} : { roleId }),
        ...(meta.agentPreset === undefined ? {} : { preset: meta.agentPreset }),
        ...(meta.cwd === undefined ? {} : { cwd: meta.cwd }),
        ...target
      }, { source: 'migrated' });
      bound += 1;
    }
    await store.settled();
    return { bound, ambiguous, removed: stale.length };
  }

  /**
   * 归档会话的 `this_session` 定时任务自动迁移成独立调度会话（`new_once`）。
   *
   * 触发点：启动对账与 `workspace/session-archived`。迁移前必须能解析出物理入口且 owner 仍在
   * 白名单内——否则宁可不动，也不要让提醒漂到一个没人认领的聊天。
   *
   * @param {{ sessionId?: string }} [input] `sessionId` 为刚归档的会话（启动时为 undefined）
   * @returns {Promise<number>} 迁移成功的任务数
   */
  async function migrateArchived(input = {}) {
    const service = schedule?.();
    if ((!service?.catalog && !service?.list) || typeof service?.edit !== 'function') return 0;
    const archived = new Set(archivedSessionIds?.() ?? []);
    if (typeof input.sessionId === 'string') archived.add(input.sessionId);
    if (archived.size === 0) return 0;
    let items;
    try {
      const page = await listAllSchedules(service, { active: true });
      items = page.tasks;
      if (!page.complete) {
        logger.warn('channel-core: 定时任务列表未拉全，本次只迁移已读到的任务');
      }
    } catch (error) {
      logger.warn('channel-core: 读取定时任务失败，跳过归档迁移：' + messageOf(error));
      return 0;
    }
    let migrated = 0;
    for (const item of items) {
      const id = scheduleIdOf(item);
      const target = item?.target;
      if (id === undefined || target?.kind !== 'session' || typeof target.sessionId !== 'string') continue;
      if (!archived.has(target.sessionId)) continue;
      const record = get(id);
      // 有记录时只认既有归属，不能用当前会话覆盖已标记的歧义。
      const chat = record === undefined ? chatOfOrigin(target.sessionId) : chatOf(record);
      if (chat === undefined) continue;
      const owner = chat.owner;
      if (typeof owner !== 'string' || !(owners?.[chat.route.channel] ?? []).includes(owner)) continue;
      const role = record?.roleId === undefined ? undefined : roleOf?.(record.roleId);
      // preset 与 cwd 必须先取原会话的实际值：话题或创建请求可能指定了角色配置里没有的 preset，
      // 迁移后换成角色默认值会丢工具面。
      const meta = await metaOf(target.sessionId);
      const cwd = meta.cwd ?? record?.cwd ?? role?.cwd ?? cwdOf?.(target.sessionId);
      const preset = meta.agentPreset ?? record?.preset ?? role?.preset;
      const create = {
        ...(cwd === undefined ? {} : { cwd }),
        ...(preset === undefined ? {} : { agentPreset: preset })
      };
      let result;
      try {
        result = await service.edit({
          id, action: 'update', patch: { target: { kind: 'new_once', create } },
          expectedUpdatedAt: item.updatedAt ?? null
        });
      } catch (error) {
        logger.warn('channel-core: 定时任务 ' + id + ' 归档迁移失败：' + messageOf(error));
        continue;
      }
      if (result?.code !== undefined || result?.target?.kind !== 'new_once') {
        logger.warn('channel-core: 定时任务 ' + id + ' 归档迁移未生效（' + String(result?.code ?? 'unexpected') + '）');
        continue;
      }
      await syncTarget(id, { targetKind: 'new_once',
        ...(typeof result.target.sessionId === 'string' ? { targetSessionId: result.target.sessionId } : {}) });
      migrated += 1;
      logger.info?.('channel-core: 定时任务 ' + id + ' 的原日常会话已归档，已迁移为独立调度会话');
      const deliver = send;
      if (typeof deliver === 'function') {
        const text = '⏰ 定时任务「' + String(item.title ?? id) + '」原所在的日常会话已归档，'
          + '已自动迁移到独立调度会话；后续提醒仍会发到本聊天。';
        try {
          await deliver(chat.route, text, chat.owner);
        } catch (error) {
          logger.warn('channel-core: 归档迁移通知发送失败：' + messageOf(error));
        }
      }
    }
    return migrated;
  }

  /** @param {ScheduleRoute | undefined} record @returns {{ route: { channel: string, account: string, chatId: string, threadId?: string }, owner?: string } | undefined} */
  function chatOf(record) {
    if (record === undefined || record.status === 'ambiguous') return undefined;
    if (typeof record.channel !== 'string' || typeof record.account !== 'string' || typeof record.chatId !== 'string') return undefined;
    return { route: { channel: record.channel, account: record.account, chatId: record.chatId,
      ...(record.threadId === undefined ? {} : { threadId: record.threadId }) },
      ...(record.owner === undefined ? {} : { owner: record.owner }) };
  }

  /** @param {string} sessionId @returns {{ route: { channel: string, account: string, chatId: string, threadId?: string }, owner?: string } | undefined} */
  function chatOfOrigin(sessionId) {
    const origin = resolveOrigin(sessionId);
    if (origin === undefined) return undefined;
    return { route: origin.route, ...(origin.entry?.userId === undefined ? {} : { owner: origin.entry.userId }) };
  }

  return {
    get,
    all,
    routeOf,
    deliveryOf,
    forSession,
    noteDelivery,
    reviewCount,
    bind,
    syncTarget,
    remove,
    reconcile,
    migrateArchived,
    /** @returns {Promise<void>} */
    async settled() {
      await store.settled();
    }
  };
}
