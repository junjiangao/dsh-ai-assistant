import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { writeJsonAtomicSync } from './json-store.js';

// The upgrade preflight checks this capability before installing a new worker.
export const DEVICE_GATE_VERSION = 1;

/**
 * The installer writes the strict setting only for a new env file. An existing
 * instance can migrate locally with the same setting. Once migrated neither a
 * missing environment nor a damaged marker is permission to use raw chat.
 * @param {string} home @param {unknown} [setting]
 */
export function requireDevice(home, setting = process.env.DSH_IM_DEVICE_MODE) {
  const file = join(home, 'channels', 'device-required.json');
  if (lstatSync(file, {throwIfNoEntry:false})) return true;
  if (setting === undefined && process.env.DSH_IM_DEVICE_MODE === undefined) return false;
  if (setting !== 'strict' || (process.env.DSH_IM_DEVICE_MODE ?? 'strict') !== 'strict')
    throw Error('DSH_IM_DEVICE_MODE 仅支持 strict；不会回退到账号准入。');
  writeJsonAtomicSync(file, {version:DEVICE_GATE_VERSION});
  return true;
}
