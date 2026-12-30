import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** Read the one-time bot standard→ptc migration record (Q9.1). Never infer from configuration alone. */
export function botMigrationEntries(/** @type {string} */ home) {
  if (typeof home !== 'string' || !home) return [];
  let data;
  try { data = JSON.parse(readFileSync(join(home, 'run', 'bot-preset-migration.json'), 'utf8')); }
  catch { return []; }
  const entries = Array.isArray(data) ? data : Array.isArray(data?.entries) ? data.entries
    : data?.entries && typeof data.entries === 'object' ? Object.values(data.entries) : [];
  return entries.filter((/** @type {any} */ entry) => entry && typeof entry === 'object');
}

/**
 * Find the confirmed, still-current bot migration entry (standard→ptc).
 * Unconfirmed or reverted records never qualify.
 * @param {any} ctx @param {any} message @param {any} dispatch
 */
function confirmedMigration(ctx, message, dispatch) {
  if (dispatch?.agentPreset !== 'ptc') return;
  const source = message?.chat?.source;
  if (typeof source !== 'string' || !source.startsWith('im-connector:')) return;
  const botId = source.slice('im-connector:'.length);
  const connector = ctx.get?.('imConnector') ?? ctx.imConnector;
  const bot = connector?.list?.().find((/** @type {any} */ entry) => entry.id === botId);
  if (!bot || typeof bot.updatedAt !== 'number') return;
  const home = ctx.assistantStartup?.config?.dshHome ?? ctx.get?.('assistantStartup')?.config?.dshHome ??
    ctx.get?.('assistantRuntime')?.dshHome;
  return botMigrationEntries(home).find((/** @type {any} */ row) =>
    row.botId === botId && row.from === 'standard' && row.to === 'ptc' && row.confirmed === true &&
    !row.revertedAt && row.afterUpdatedAt === bot.updatedAt &&
    (row.satoriId === undefined || row.satoriId === bot.satoriId));
}

/**
 * Only the exact single-field strategy change from a recorded, still-unmodified
 * bot migration (standard→ptc) is compatible with an existing standard session.
 * @param {any} ctx @param {any} message @param {any} record @param {any} dispatch
 * @param {(data:unknown)=>string} digest
 */
export function migratedStandardToPtc(ctx, message, record, dispatch, digest) {
  if (record?.composition?.agentPreset !== 'standard') return false;
  if (typeof digest !== 'function' || !confirmedMigration(ctx, message, dispatch)) return false;
  // sourcePolicy is digested by routing; compare the recorded standard policy
  // against the current dispatch with only agentPreset changed back.
  const oldPolicy = digest([dispatch.cwd, 'standard', dispatch.provider, dispatch.model, dispatch.restrict]);
  return record.meta?.sourcePolicy === oldPolicy;
}

/**
 * Pair a pre-migration standard session with a post-migration ptc session from
 * the same confirmed migration. Both sides must match the two policies that
 * differ only by agentPreset; a single matching side is not enough.
 * @param {any} ctx @param {any} message @param {any} left @param {any} right
 * @param {any} dispatch @param {(data:unknown)=>string} digest
 */
export function migratedPresetPair(ctx, message, left, right, dispatch, digest) {
  if (!left || !right || typeof digest !== 'function' || !confirmedMigration(ctx, message, dispatch)) return false;
  const oldPolicy = digest([dispatch.cwd, 'standard', dispatch.provider, dispatch.model, dispatch.restrict]);
  const newPolicy = digest([dispatch.cwd, 'ptc', dispatch.provider, dispatch.model, dispatch.restrict]);
  const legacy = (/** @type {any} */ record) => record.composition?.agentPreset === 'standard' &&
    record.meta?.sourcePolicy === oldPolicy;
  const current = (/** @type {any} */ record) => record.composition?.agentPreset === 'ptc' &&
    record.meta?.sourcePolicy === newPolicy;
  return (legacy(left) && current(right)) || (current(left) && legacy(right));
}
