#!/usr/bin/env node
/**
 * Q9.1 / Q2.2 standard→ptc 机器人 dispatch 一次性迁移。
 *
 * 仅在程序升级事务已提交、确认健康并取得单独授权后运行。写入与逆向恢复只走
 * 目标 DSH 公开的原生 ImConnector 接口（list/get/update）：默认直接在当前进程
 * 内挂载目标 DSH 的原生 Storage/StorageDomain/ImConnector（不注册平台插件、
 * 不启动或重连真实机器人、不读写凭据存储），也支持通过可选 --connector 注入
 * 测试替身或 daemon 内部维护钩子。绝不直接读写 storages/im_connector.json。
 *
 * apply 与 revert 都必须绑定已授权的预览（affected 每项含
 * botId/satoriId/from/to/beforeUpdatedAt）。写入前逐机器人核对 botId、身份、
 * 原值与变更依据；新增、被用户修改或无法确认的记录跳过。写入前先把意图落盘到
 * run/bot-preset-migration.json，写后回读确认；未知结果不标记 confirmed。上次
 * 写入或恢复中断留下的 writing/unknown/reverting/revert-unknown 记录只经原生
 * get() 回读核对并报告，不误认、不重放。
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const RECORD = 'run/bot-preset-migration.json';
const FROM = 'standard';
const TO = 'ptc';
const PENDING_WRITE_STATES = new Set(['writing', 'unknown']);
const PENDING_REVERT_STATES = new Set(['reverting', 'revert-unknown']);

/** 原生 ImConnector 必须提供的公开方法。 @param {any} connector */
function requireConnector(connector) {
  if (!connector || typeof connector.list !== 'function' ||
      typeof connector.get !== 'function' || typeof connector.update !== 'function')
    throw Error('需要目标 DSH 原生 ImConnector 服务（list/get/update）；不要直接改写 storages/im_connector.json');
  return connector;
}

/** @param {any} bot */
function presetOf(bot) {
  return bot?.access?.dispatch?.agentPreset;
}

/** @param {any} value @returns {string} */
function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).filter(key => value[key] !== undefined).sort()
      .map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
  }
  return JSON.stringify(value) ?? 'null';
}

/** @param {any} file @param {any} value */
function writeJsonAtomic(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  const temp = file + '.tmp-' + process.pid + '-' + Date.now();
  try {
    writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
    renameSync(temp, file);
  } finally {
    if (existsSync(temp)) rmSync(temp, { force: true });
  }
}

/** @param {string} home */
function readRecord(home) {
  const file = join(home, RECORD);
  if (!existsSync(file)) return { schemaVersion: 1, entries: [] };
  const data = JSON.parse(readFileSync(file, 'utf8'));
  if (!data || data.schemaVersion !== 1 || !Array.isArray(data.entries)) throw Error('迁移记录格式不支持：' + file);
  return data;
}

/** @param {string} home @param {any} record */
function writeRecord(home, record) {
  writeJsonAtomic(join(home, RECORD), record);
}

/** @param {any[]} entries @param {any} entry */
function upsertEntry(entries, entry) {
  const index = entries.findIndex(/** @param {any} row */ row => row?.botId === entry.botId);
  if (index < 0) entries.push(entry);
  else entries[index] = entry;
}

/** 检查实例 run/host.pid 是否被存活进程持有；禁止与运行中 daemon 并发写入。 @param {string} home */
function assertDaemonStopped(home) {
  const pidFile = join(home, 'run', 'host.pid');
  if (!existsSync(pidFile)) return;
  let text = '';
  try { text = readFileSync(pidFile, 'utf8').trim(); }
  catch (error) {
    throw Error('无法核实实例运行锁 ' + pidFile + '：' + (error instanceof Error ? error.message : String(error)));
  }
  const match = /^(\d+)/u.exec(text) ?? /"pid"\s*:\s*(\d+)/u.exec(text);
  const pid = match ? Number(match[1]) : NaN;
  if (!Number.isInteger(pid) || pid <= 0) return;
  let alive = false;
  try {
    process.kill(pid, 0);
    alive = true;
  } catch (error) {
    if (/** @type {any} */ (error)?.code === 'EPERM') alive = true;
  }
  if (alive) {
    throw Error(`检测到实例 daemon 正在运行（host.pid=${pid}）；请先停服执行离线原生迁移，或在 daemon 单进程维护入口注入 --connector`);
  }
}

/**
 * 核对处于 writing/unknown/reverting/revert-unknown 的中断记录：
 * 只经原生 connector.get() 回读当前实际状态，不误认 confirmed、不自动重放。
 * @param {any} connector
 * @param {any} entry
 */
function inspectPendingEntry(connector, entry) {
  const bot = connector.get(entry.botId);
  const isRevert = PENDING_REVERT_STATES.has(entry.state);
  const observed = {
    present: Boolean(bot),
    satoriId: bot?.satoriId ?? null,
    preset: bot ? (presetOf(bot) ?? null) : null,
    updatedAt: typeof bot?.updatedAt === 'number' ? bot.updatedAt : null
  };
  /** @type {string} */
  let reason;
  if (!bot || bot.id !== entry.botId) {
    reason = isRevert ? 'interrupted-revert-bot-missing' : 'interrupted-write-bot-missing';
  } else if (entry.satoriId !== undefined && bot.satoriId !== entry.satoriId) {
    reason = isRevert ? 'interrupted-revert-modified' : 'interrupted-write-modified';
  } else if (isRevert) {
    if (observed.preset === FROM && observed.updatedAt !== entry.afterUpdatedAt) {
      reason = 'interrupted-revert-observed-source';
    } else if (observed.preset === TO && observed.updatedAt === entry.afterUpdatedAt) {
      reason = 'interrupted-revert-unchanged';
    } else {
      reason = 'interrupted-revert-modified';
    }
  } else {
    if (observed.preset === TO && observed.updatedAt !== entry.beforeUpdatedAt) {
      reason = 'interrupted-write-observed-target';
    } else if (observed.preset === FROM && observed.updatedAt === entry.beforeUpdatedAt) {
      reason = 'interrupted-write-unchanged';
    } else {
      reason = 'interrupted-write-modified';
    }
  }
  return {
    botId: entry.botId,
    previousState: entry.state,
    nextState: isRevert ? 'revert-unknown' : 'unknown',
    reason,
    observed
  };
}

/**
 * 批量核对选中条目的中断/未知记录。persist=true 时更新记录（保持 confirmed=false），绝不重放。
 * @param {{ connector: any, record: any, selected: (id: string) => boolean, persist: boolean, root: string }} args
 */
function reconcilePendingEntries({ connector, record, selected, persist, root }) {
  const reconciled = [];
  const pendingIds = new Set();
  let dirty = false;
  const now = new Date().toISOString();
  for (const entry of record.entries) {
    if (!entry || typeof entry.botId !== 'string' || !selected(entry.botId)) continue;
    if (!PENDING_WRITE_STATES.has(entry.state) && !PENDING_REVERT_STATES.has(entry.state)) continue;
    const report = inspectPendingEntry(connector, entry);
    pendingIds.add(entry.botId);
    reconciled.push(report);
    if (persist) {
      entry.confirmed = false;
      entry.state = report.nextState;
      entry.reason = report.reason;
      entry.reconciledAt = now;
      entry.observedPreset = report.observed.preset;
      entry.observedUpdatedAt = report.observed.updatedAt;
      if (report.nextState === 'unknown' && report.observed.updatedAt !== null) {
        entry.afterUpdatedAt = report.observed.updatedAt;
      }
      if (report.nextState === 'revert-unknown' && report.observed.updatedAt !== null) {
        entry.revertUpdatedAt = report.observed.updatedAt;
      }
      dirty = true;
    }
  }
  if (persist && dirty) writeRecord(root, record);
  return { reconciled, pendingIds };
}

/**
 * 只读预览；通过原生 list() 读取机器人记录，不触碰存储文件与密钥。
 * 传入 home 时同时以只读方式核对已有的 writing/unknown 中断记录（不写盘）。
 * @param {any} connector 目标 DSH 的原生 ImConnector 服务
 * @param {string} [home] 可选实例根目录，用于只读核对中断记录
 */
export function previewBotPresetMigration(connector, home) {
  requireConnector(connector);
  const affected = [];
  const skipped = [];
  for (const bot of connector.list()) {
    if (!bot || typeof bot !== 'object' || typeof bot.id !== 'string' || typeof bot.satoriId !== 'string') continue;
    const preset = presetOf(bot);
    if (preset === FROM) {
      affected.push({ botId: bot.id, platform: bot.platform, label: bot.label, satoriId: bot.satoriId,
        from: FROM, to: TO, beforeUpdatedAt: bot.updatedAt ?? null });
    } else {
      skipped.push({ botId: bot.id, platform: bot.platform, label: bot.label, satoriId: bot.satoriId,
        reason: preset === undefined ? 'no-dispatch' : 'other-mode', agentPreset: preset ?? null });
    }
  }
  /** @type {any} */
  const result = { schema: 1, source: 'imConnector', affected, skipped };
  if (typeof home === 'string' && home.trim()) {
    const record = readRecord(resolve(home));
    const { reconciled } = reconcilePendingEntries({
      connector, record, selected: () => true, persist: false, root: resolve(home)
    });
    if (reconciled.length > 0) result.pendingReconciliation = reconciled;
  }
  return result;
}

/**
 * 解析并校验已授权的预览。apply 与 revert 都必须绑定它，测试不享受例外。
 * @param {any} expected 已授权预览对象（{affected:[...]}）或其 affected 数组
 */
function authorizedRows(expected) {
  const rows = Array.isArray(expected) ? expected : expected?.affected;
  if (!Array.isArray(rows))
    throw Error('缺少已授权的预览：--apply/--revert 必须绑定授权预览（--expect）');
  const map = new Map();
  for (const row of rows) {
    if (!row || typeof row.botId !== 'string' || !row.botId || typeof row.satoriId !== 'string' || !row.satoriId ||
        row.from !== FROM || row.to !== TO ||
        !(row.beforeUpdatedAt === null || typeof row.beforeUpdatedAt === 'number'))
      throw Error('授权预览条目格式不支持：需要 botId/satoriId/from=standard/to=ptc/beforeUpdatedAt');
    if (map.has(row.botId)) throw Error('授权预览含重复机器人：' + row.botId);
    map.set(row.botId, row);
  }
  return map;
}

/**
 * 原生 update 的 access 整段替换：只改 dispatch.agentPreset，其余原样保留。
 * 无法确认记录完整时返回 undefined，交由调用方跳过。
 * @param {any} bot @param {string} preset
 */
function patchedAccess(bot, preset) {
  const access = bot?.access;
  const dispatch = access?.dispatch;
  if (!access || typeof access !== 'object' || !dispatch || typeof dispatch !== 'object' ||
      typeof dispatch.agentPreset !== 'string') return;
  return { ...access, dispatch: { ...dispatch, agentPreset: preset } };
}

/** 回读确认：身份不变，access 除 agentPreset 外完全一致。 @param {any} before @param {any} after @param {string} preset */
function sameAccessExceptPreset(before, after, preset) {
  const beforeAccess = before?.access;
  const afterAccess = after?.access;
  if (!afterAccess || typeof afterAccess !== 'object' || !afterAccess.dispatch || typeof afterAccess.dispatch !== 'object')
    return false;
  const expected = { ...beforeAccess, dispatch: { ...beforeAccess.dispatch, agentPreset: preset } };
  return canonical(expected) === canonical(afterAccess);
}

/** 写入前的身份与原值核对（botId、身份、原值、变更依据）。 @param {any} bot @param {any} item @param {any} row */
function matchesAuthorizedStandard(bot, item, row) {
  return Boolean(bot) && bot.id === item.botId && bot.id === row.botId &&
    bot.satoriId === item.satoriId && bot.satoriId === row.satoriId &&
    presetOf(bot) === FROM && row.from === FROM && row.to === TO &&
    (bot.updatedAt ?? null) === row.beforeUpdatedAt && item.beforeUpdatedAt === row.beforeUpdatedAt;
}

/** 原生 list() 快照备份（不含密钥）；已存在的备份绝不覆盖。 @param {string} root @param {any[]} bots @param {string} [backup] */
function backupSnapshot(root, bots, backup) {
  const destination = resolve(backup ?? join(root, 'backups',
    'im-connector-before-bot-preset-migration-' +
    new Date().toISOString().replace(/[:.]/gu, '-') + '-' + randomBytes(4).toString('hex') + '.json'));
  mkdirSync(dirname(destination), { recursive: true });
  writeFileSync(destination, JSON.stringify({ schema: 1, source: 'imConnector.list', bots }, null, 2) + '\n',
    { flag: 'wx', mode: 0o600 });
  return destination;
}

/**
 * 通过原生接口执行一次迁移或逆向恢复。
 * connector 是目标 DSH 原生 ImConnector（list/get/update）；home 用于迁移记录、核对与备份；
 * expected 是已授权预览，apply/revert 必需，不能省略；only 只处理指定 botId；
 * backup 是原生快照备份文件，已存在时拒绝覆盖。
 */
export async function migrateBotPresets(
  /** @type {any} */ { connector, home, apply = false, revert = false, expected, only, backup }) {
  if (apply && revert) throw Error('--apply 与 --revert 不能同时使用');
  requireConnector(connector);
  if (typeof home !== 'string' || !home.trim()) throw Error('需要实例根目录');
  const root = resolve(home);
  const selected = (/** @type {string} */ id) => !only || only.includes(id);
  const preview = previewBotPresetMigration(connector, root);
  if (!revert && !apply) return { ...preview, mode: 'preview', wrote: false, results: [] };
  const authorized = authorizedRows(expected);
  const record = readRecord(root);
  return revert
    ? await revertPresets({ connector, root, record, authorized, selected })
    : await applyPresets({ connector, root, record, preview, authorized, selected, backup });
}

/** 应用一次迁移：先核对中断/未知记录（不重放），再逐项核对授权预览、写前记意图、写后回读确认。 */
async function applyPresets(/** @type {any} */ { connector, root, record, preview, authorized, selected, backup }) {
  const results = [];
  const skipped = [...preview.skipped];
  const { reconciled, pendingIds } = reconcilePendingEntries({
    connector, record, selected, persist: true, root
  });
  for (const item of reconciled) {
    results.push({
      botId: item.botId, status: 'unknown', reason: item.reason,
      previousState: item.previousState, observed: item.observed
    });
  }
  const candidates = preview.affected.filter(/** @param {any} item */ item =>
    selected(item.botId) && !pendingIds.has(item.botId));
  let wrote = false;
  const backupPath = candidates.length ? backupSnapshot(root, connector.list(), backup) : undefined;
  for (const item of candidates) {
    const row = authorized.get(item.botId);
    if (!row) {
      skipped.push({ botId: item.botId, platform: item.platform, label: item.label, satoriId: item.satoriId,
        reason: 'not-in-authorized-preview' });
      continue;
    }
    // 执行前重新读取原生记录：新增、身份不符、用户已改或原值不符都不覆盖。
    const bot = connector.get(item.botId);
    if (!matchesAuthorizedStandard(bot, item, row)) {
      results.push({ botId: item.botId, status: 'skipped', reason: 'modified-before-write' });
      continue;
    }
    const access = patchedAccess(bot, TO);
    if (!access) {
      results.push({ botId: item.botId, status: 'skipped', reason: 'incomplete-record' });
      continue;
    }
    // 写前记录意图，避免已写入却丢失迁移依据；回读确认前不计为 confirmed。
    upsertEntry(record.entries, {
      botId: item.botId, satoriId: item.satoriId, from: FROM, to: TO,
      beforeUpdatedAt: row.beforeUpdatedAt, afterUpdatedAt: null, confirmed: false,
      state: 'writing', requestedAt: new Date().toISOString()
    });
    writeRecord(root, record);
    let updated;
    let failure;
    try { updated = await connector.update(item.botId, { access }); }
    catch (error) { failure = error; }
    wrote = true;
    const after = connector.get(item.botId);
    const entry = record.entries.find(/** @param {any} value */ value => value?.botId === item.botId);
    const unchanged = after && after.id === item.botId && after.satoriId === item.satoriId &&
      presetOf(after) === FROM && (after.updatedAt ?? null) === row.beforeUpdatedAt;
    if (failure && unchanged) {
      // 原生调用报错且回读证明未写入：可重试，不保留为迁移依据。
      entry.afterUpdatedAt = null;
      entry.confirmed = false;
      entry.state = 'failed';
      entry.reason = 'update-failed';
      results.push({ botId: item.botId, status: 'failed', reason: 'update-failed' });
      writeRecord(root, record);
      continue;
    }
    const confirmed = !failure && Boolean(after) && after.id === item.botId && after.satoriId === item.satoriId &&
      presetOf(after) === TO && sameAccessExceptPreset(bot, after, TO) &&
      typeof after.updatedAt === 'number' && after.updatedAt !== row.beforeUpdatedAt &&
      after.updatedAt === updated?.updatedAt;
    entry.afterUpdatedAt = typeof after?.updatedAt === 'number' ? after.updatedAt : null;
    entry.confirmed = confirmed;
    entry.state = confirmed ? 'confirmed' : 'unknown';
    if (confirmed) {
      entry.confirmedAt = new Date().toISOString();
      results.push({ botId: item.botId, status: 'confirmed', from: FROM, to: TO, updatedAt: after.updatedAt });
    } else {
      entry.reason = 'readback-mismatch';
      results.push({ botId: item.botId, status: 'unknown', reason: 'readback-mismatch' });
    }
    writeRecord(root, record);
  }
  return { schema: 1, mode: 'apply', wrote, ...(backupPath === undefined ? {} : { backup: backupPath }),
    results, skipped };
}

/** 逆向恢复：先核对中断/未知记录，只撤销可证明仍是本次写入的字段。 */
async function revertPresets(/** @type {any} */ { connector, root, record, authorized, selected }) {
  const results = [];
  let wrote = false;
  const { reconciled, pendingIds } = reconcilePendingEntries({
    connector, record, selected, persist: true, root
  });
  for (const item of reconciled) {
    results.push({
      botId: item.botId, status: 'unknown', reason: item.reason,
      previousState: item.previousState, observed: item.observed
    });
  }
  for (const entry of record.entries) {
    if (!entry || typeof entry.botId !== 'string' || !selected(entry.botId) || pendingIds.has(entry.botId)) continue;
    if (typeof entry.revertedAt === 'string') {
      results.push({ botId: entry.botId, status: 'skipped', reason: 'already-reverted' });
      continue;
    }
    // 只撤销可证明的本次写入：未确认（未知/失败）的条目不可作为恢复依据。
    if (entry.confirmed !== true || typeof entry.afterUpdatedAt !== 'number') {
      results.push({ botId: entry.botId, status: 'skipped', reason: 'not-confirmed' });
      continue;
    }
    const row = authorized.get(entry.botId);
    if (!row || row.satoriId !== entry.satoriId || row.from !== entry.from || row.to !== entry.to) {
      results.push({ botId: entry.botId, status: 'skipped', reason: 'not-in-authorized-preview' });
      continue;
    }
    const bot = connector.get(entry.botId);
    if (!bot || bot.id !== entry.botId) {
      results.push({ botId: entry.botId, status: 'skipped', reason: 'bot-missing' });
      continue;
    }
    // 只恢复 dispatch.agentPreset；存在后续修改时保留并报告。
    if (bot.satoriId !== entry.satoriId || presetOf(bot) !== TO || bot.updatedAt !== entry.afterUpdatedAt) {
      results.push({ botId: entry.botId, status: 'skipped', reason: 'modified-after-migration' });
      continue;
    }
    const access = patchedAccess(bot, FROM);
    if (!access) {
      results.push({ botId: entry.botId, status: 'skipped', reason: 'incomplete-record' });
      continue;
    }
    entry.state = 'reverting';
    entry.revertRequestedAt = new Date().toISOString();
    writeRecord(root, record);
    let updated;
    let failure;
    try { updated = await connector.update(entry.botId, { access }); }
    catch (error) { failure = error; }
    wrote = true;
    const after = connector.get(entry.botId);
    const unchanged = after && after.id === entry.botId && after.satoriId === entry.satoriId &&
      presetOf(after) === TO && after.updatedAt === entry.afterUpdatedAt;
    if (failure && unchanged) {
      // 未恢复：原生配置与迁移依据仍一致，保留 confirmed 供核对与重试。
      entry.state = 'confirmed';
      delete entry.revertRequestedAt;
      results.push({ botId: entry.botId, status: 'failed', reason: 'update-failed' });
      writeRecord(root, record);
      continue;
    }
    const reverted = !failure && Boolean(after) && after.id === entry.botId && after.satoriId === entry.satoriId &&
      presetOf(after) === FROM && sameAccessExceptPreset(bot, after, FROM) &&
      typeof after.updatedAt === 'number' && after.updatedAt !== entry.afterUpdatedAt &&
      after.updatedAt === updated?.updatedAt;
    // 反向恢复或结果未知都不得再认作已确认的迁移。
    entry.confirmed = false;
    entry.revertUpdatedAt = typeof after?.updatedAt === 'number' ? after.updatedAt : null;
    if (reverted) {
      entry.state = 'reverted';
      entry.revertedAt = new Date().toISOString();
      results.push({ botId: entry.botId, status: 'reverted', from: TO, to: FROM, updatedAt: after.updatedAt });
    } else {
      entry.state = 'revert-unknown';
      entry.reason = 'readback-mismatch';
      results.push({ botId: entry.botId, status: 'unknown', reason: 'readback-mismatch' });
    }
    writeRecord(root, record);
  }
  return { schema: 1, mode: 'revert', wrote, results };
}

/**
 * 解析 CLI 参数；apply/revert 必须用 --expect 绑定已授权的预览文件。
 * 默认直接挂载目标 DSH 原生 ImConnector；--connector 与 --runtime-root 可选。
 * @param {string[]} args
 */
export function parseMigrationArgs(args) {
  let home;
  let expect;
  let only;
  let backup;
  let connector;
  let runtimeRoot;
  let apply = false;
  let revert = false;
  const value = (/** @type {number} */ index, /** @type {string} */ flag) => {
    const next = args[index + 1];
    if (typeof next !== 'string' || !next || next.startsWith('--')) throw Error(flag + ' 需要参数值');
    return next;
  };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--apply') apply = true;
    else if (arg === '--revert') revert = true;
    else if (arg === '--expect') { expect = value(index, arg); index += 1; }
    else if (arg === '--only') { only = value(index, arg); index += 1; }
    else if (arg === '--backup') { backup = value(index, arg); index += 1; }
    else if (arg === '--connector') { connector = value(index, arg); index += 1; }
    else if (arg === '--runtime-root') { runtimeRoot = value(index, arg); index += 1; }
    else if (arg.startsWith('--')) throw Error('未知选项：' + arg);
    else if (home === undefined) home = arg;
    else throw Error('多余参数：' + arg);
  }
  if (!home) throw Error('用法：node deploy/migrate-bot-presets.mjs <实例根> [--apply|--revert] --expect <授权预览文件> [--only <botId>] [--backup <文件>] [--runtime-root <目录>] [--connector <模块>]');
  if (apply && revert) throw Error('--apply 与 --revert 不能同时使用');
  if ((apply || revert) && !expect) throw Error('正式迁移/逆向恢复必须用 --expect 绑定已授权的预览文件');
  return {
    home, apply, revert,
    ...(expect === undefined ? {} : { expect }),
    only, backup, connector, runtimeRoot
  };
}

/** 从实例 active.json 解析受管私有运行时根目录（若存在）。 @param {string} home */
function managedRuntimeRoot(home) {
  try {
    const active = JSON.parse(readFileSync(join(home, 'run', 'active.json'), 'utf8'));
    const genId = typeof active?.generationId === 'string' ? active.generationId : '';
    if (!genId) return undefined;
    const manifest = JSON.parse(readFileSync(join(home, 'deployments', genId, 'manifest.json'), 'utf8'));
    const rtId = typeof manifest?.runtime?.id === 'string' ? manifest.runtime.id : '';
    if (!rtId) return undefined;
    const dir = join(home, 'runtimes', rtId);
    return existsSync(dir) ? dir : undefined;
  } catch {
    return undefined;
  }
}

/** 在候选根目录中解析目标 DSH 公开包入口。 @param {string} home @param {string | undefined} runtimeRoot */
function resolveNativePackages(home, runtimeRoot) {
  const roots = [
    runtimeRoot,
    process.env.DSH_RUNTIME_ROOT,
    managedRuntimeRoot(home),
    process.env.DSH_SOURCE_DIR,
    join(home, 'profiles', 'assistant'),
    resolve(import.meta.dirname, '..')
  ].filter(/** @type {(v: unknown) => v is string} */ (v => typeof v === 'string' && v.trim() !== '')).map(v => resolve(v));

  /** @param {string} root @param {string} pkg @param {string} sourceRel */
  const locate = (root, pkg, sourceRel) => {
    const sourceEntry = join(root, sourceRel, 'lib', 'index.js');
    if (existsSync(sourceEntry)) return sourceEntry;
    const req = createRequire(join(root, 'package.json'));
    try { return req.resolve(pkg); } catch { /* try next layout */ }
    const direct = join(root, 'node_modules', pkg, 'lib', 'index.js');
    if (existsSync(direct)) return direct;
    const nested = join(root, 'node_modules', '@deepseek-ai', 'dsh', 'node_modules', pkg, 'lib', 'index.js');
    if (existsSync(nested)) return nested;
    return undefined;
  };

  for (const root of roots) {
    const connectorPath = locate(root, '@deepseek-ai/dsh-im-connector', 'packages/experimental/im-connector');
    if (!connectorPath) continue;
    const storagePath = locate(root, '@deepseek-ai/dsh-storage', 'packages/storage/storage');
    const storageJsonPath = locate(root, '@deepseek-ai/dsh-storage-json', 'packages/storage/storage-json');
    const storageDomainPath = locate(root, '@deepseek-ai/dsh-storage-domain', 'packages/storage/storage-domain');
    const connReq = createRequire(connectorPath);
    let cordisPath;
    try { cordisPath = connReq.resolve('@deepseek-ai/cordis'); } catch {
      cordisPath = locate(root, '@deepseek-ai/cordis', 'vendor/cordis');
    }
    if (cordisPath && storagePath && storageJsonPath && storageDomainPath) {
      return { root, cordisPath, storagePath, storageJsonPath, storageDomainPath, connectorPath };
    }
  }
  throw Error('无法解析目标 DSH 原生包（@deepseek-ai/dsh-im-connector 与 storage-*）；请传 --runtime-root 或设置 DSH_SOURCE_DIR / DSH_RUNTIME_ROOT');
}

/**
 * 内置原生 ImConnector 入口：在当前进程内挂载目标 DSH 的真实 Storage、
 * storage-json、storage-domain 与 ImConnector。不注册任何平台插件，不启动或
 * 重连真实机器人，禁读禁写凭据存储，不打开 im_sessions 等无关存储域。
 * @param {{ home: string, runtimeRoot?: string, writeMode?: boolean }} options
 */
export async function openNativeConnector({ home, runtimeRoot, writeMode = false }) {
  const root = resolve(home);
  if (writeMode) assertDaemonStopped(root);
  const paths = resolveNativePackages(root, runtimeRoot);
  const [cordisMod, storageMod, storageJsonMod, storageDomainMod, connectorMod] = await Promise.all([
    import(pathToFileURL(paths.cordisPath).href),
    import(pathToFileURL(paths.storagePath).href),
    import(pathToFileURL(paths.storageJsonPath).href),
    import(pathToFileURL(paths.storageDomainPath).href),
    import(pathToFileURL(paths.connectorPath).href)
  ]);
  const Context = cordisMod.Context;
  const Storage = storageMod.Storage ?? storageMod.default;
  const ImConnector = connectorMod.ImConnector ?? connectorMod.default;
  if (typeof Context !== 'function' || typeof Storage !== 'function' || typeof ImConnector !== 'function') {
    throw Error('目标 DSH 原生包导出结构不支持：' + paths.root);
  }
  const ctx = new Context();
  /** 仅在本地内存验证接入规则形状，绝不启动或重连任何机器人。 @param {any} source */
  const validateSource = (source) => {
    if (!source || typeof source.id !== 'string' || !source.id.trim() || typeof source.bot !== 'string' || !source.bot.trim()) {
      throw Error('IM source id 或 bot 不能为空');
    }
    const cwd = source.dispatch?.cwd;
    if (cwd !== undefined && (typeof cwd !== 'string' || !isAbsolute(cwd))) {
      throw Error('IM dispatch.cwd 必须是绝对路径');
    }
  };
  ctx.provide('bots', []);
  ctx.provide('satori', {});
  ctx.provide('credentials', {
    readRecord: async () => { throw Error('bot preset migration never reads credentials'); },
    modifyRecord: async () => { throw Error('bot preset migration never modifies credentials'); },
    deleteRecord: async () => { throw Error('bot preset migration never deletes credentials'); }
  });
  ctx.provide('im', {
    sources: {
      check: validateSource,
      provide(/** @type {any} */ source) {
        validateSource(source);
        return () => {};
      }
    }
  });
  await ctx.use(Storage);
  await ctx.use(storageJsonMod, { root: join(root, 'storages') });
  await ctx.use(storageDomainMod, { backend: 'json' });
  await ctx.use(ImConnector);
  const connector = ctx.imConnector;
  requireConnector(connector);
  return {
    connector,
    dispose: async () => { await ctx.fiber.dispose(); }
  };
}

/** 取得原生 ImConnector：显式 --connector 时按模块加载，否则直接走内置原生入口。 */
async function connectNative(/** @type {string|undefined} */ specifier, /** @type {string} */ home,
  /** @type {string|undefined} */ runtimeRoot, /** @type {boolean} */ writeMode) {
  if (!specifier) {
    return await openNativeConnector({ home, runtimeRoot, writeMode });
  }
  const loaded = await import(/^[./]/u.test(specifier) || specifier.startsWith('/') || specifier.endsWith('.mjs') || specifier.endsWith('.js')
    ? pathToFileURL(resolve(specifier)).href : specifier);
  const factory = loaded.default ?? loaded.connectNativeConnector;
  if (typeof factory !== 'function') throw Error('connector 模块必须默认导出返回原生 ImConnector 的工厂函数');
  const opened = await factory({ home, runtimeRoot, writeMode });
  const connector = opened?.connector ?? opened;
  requireConnector(connector);
  return { connector, dispose: opened?.dispose };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const options = parseMigrationArgs(process.argv.slice(2));
    const resolvedHome = resolve(options.home);
    const { connector, dispose } = await connectNative(
      options.connector, resolvedHome, options.runtimeRoot, options.apply || options.revert
    );
    const expected = options.expect === undefined
      ? undefined : JSON.parse(readFileSync(resolve(options.expect), 'utf8'));
    try {
      const result = await migrateBotPresets({
        connector, home: resolvedHome, apply: options.apply, revert: options.revert,
        ...(expected === undefined ? {} : { expected }),
        ...(options.only === undefined ? {} : { only: [options.only] }),
        ...(options.backup === undefined ? {} : { backup: options.backup })
      });
      console.log(JSON.stringify(result, null, 2));
      const outcome = /** @type {any} */ (result);
      if (outcome.skipped?.some((/** @type {any} */ row) => ['modified-before-write', 'not-in-authorized-preview'].includes(row.reason)) ||
          outcome.results?.some((/** @type {any} */ row) => ['unknown', 'failed'].includes(row.status))) process.exitCode = 1;
    } finally {
      if (typeof dispose === 'function') await dispose();
    }
  } catch (error) {
    process.stderr.write(String(error instanceof Error ? error.message : error) + '\n');
    process.exitCode = 1;
  }
}
