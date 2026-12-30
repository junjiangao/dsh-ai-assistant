/**
 * Q2.4: derive the IM-selectable preset options from the host roster.
 * Only ptc plus legacy-marked presets are exposed when legacy mode is on.
 * @param {any} ctx
 */
export async function presetOptions(ctx) {
  const presets = ctx.get?.('agentPresets') ?? ctx.agentPresets;
  if (!presets) return { available: false, reason: 'no-service', options: [] };
  if (typeof presets.remoteExportList !== 'function') {
    return { available: false, reason: 'unexported', options: [] };
  }
  let roster;
  try { roster = await presets.remoteExportList(); }
  catch { return { available: false, reason: 'unavailable', options: [] }; }
  if (!roster || roster.legacyEnabled !== true) {
    return { available: false, reason: 'legacy-off', options: [] };
  }
  const legacy = new Set(Array.isArray(roster.legacyIds) ? roster.legacyIds : []);
  const rows = Array.isArray(roster.presets) ? roster.presets : [];
  const seen = new Set();
  const options = [];
  for (const row of rows) {
    if (!row || typeof row.id !== 'string' || row.broken !== undefined || seen.has(row.id)) continue;
    if (row.id !== 'ptc' && !legacy.has(row.id)) continue;
    seen.add(row.id);
    options.push({ id: row.id, name: typeof row.name === 'string' && row.name ? row.name : row.id,
      isDefault: row.isDefault === true });
  }
  if (options.length <= 1) {
    return { available: false, reason: 'single', options };
  }
  return { available: true, reason: null, options };
}

/**
 * Explicit new-session preset validation (Q2.4): ptc when offered; other ids
 * only when legacy mode is enabled and the id is a real legacy preset row
 * (never an alias present only in legacyIds/unavailable, broken, chat/custom).
 * @param {any} ctx @param {string} id
 */
export async function presetAvailableForNew(ctx, id) {
  const presets = ctx.get?.('agentPresets') ?? ctx.agentPresets;
  if (!presets || typeof presets.remoteExportList !== 'function') return false;
  let roster;
  try { roster = await presets.remoteExportList(); }
  catch { return false; }
  if (!roster) return false;
  const legacy = new Set(Array.isArray(roster.legacyIds) ? roster.legacyIds : []);
  const rows = Array.isArray(roster.presets) ? roster.presets : [];
  const row = rows.find((/** @type {any} */ item) => item && item.id === id && item.broken === undefined);
  if (!row) return false;
  if (id === 'ptc') return true;
  return roster.legacyEnabled === true && legacy.has(id);
}
