import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { writeJsonAtomicSync } from './json-store.js';

// Pre-1.4 queued inputs keep their RPC tag across recovery. Never replay them
// under the session's current permissions. No temporary grants are created.
const PREFIX = ':assistant-im-permission:v1:';
export const TEMP_RETIRED = '单轮临时权限已停用，任务未执行。请先用 /permission 核对会话权限，再单独发送任务。';
/** @param {unknown} id */
export const isTemporaryRequestId = id => typeof id === 'string' && id.startsWith(PREFIX);

const SCHEDULE_BLOCKED = '配对设备会话已启用 Full access，未执行定时输入。请先切回 workspace-write 或使用独立任务会话。';

/** @param {any} ctx @param {string} channelsDir @param {(id:string)=>boolean} hasDeviceRoute */
export function mountPermissionInputGuard(ctx, channelsDir, hasDeviceRoute) {
  // Provenance only, never an authorization or permission value. A disabled
  // adapter or an aged-out route must not erase the origin of a live session.
  const marker = (/** @type {string} */ id) =>
    join(channelsDir, 'device-session-origins', createHash('sha256').update(id).digest('hex') + '.json');
  function isDeviceSession(/** @type {string} */ id) {
    try { return !!lstatSync(marker(id), { throwIfNoEntry:false }) || hasDeviceRoute(id); }
    catch { return true; } // Unable to exclude a device origin: refuse inheritance.
  }
  const full = (/** @type {any} */ session) =>
    ctx.get('permissionPresets')?.current?.(session) === 'danger-full-access' ||
    ctx.get('sandboxPolicy')?.resolve?.({ session })?.mode === 'danger-full-access';

  // RC.1 seeds delegated policy in setup, before serial agent/created and
  // before the child loop starts. Cover spawn, fork, team and workflow
  // children at this common boundary; allow isolated assistant_delegate.
  ctx.on('agent/created', (/** @type {any} */ { agent }) => {
    const session = agent?.session;
    const parent = session?.header?.parentSession;
    if (session?.header?.origin === 'subagent' && parent && isDeviceSession(parent) && full(session)) {
      throw new Error('配对设备会话不能将 Full access 传给子代理。请先用 /permission workspace-write 切回，或改用 assistant_delegate 隔离委派。');
    }
  }, { global:true });
  /** @type {WeakMap<object,{turn:number,message:string}>} */
  const blocked = new WeakMap();
  ctx.on('agent/pre-step', (/** @type {any} */ { agent, turn, messages },
    /** @type {()=>Promise<any>} */ next) => {
    if (!Array.isArray(messages)) return next();
    const session = agent?.session;
    let message;
    if (messages.some(item => item?.source?.kind === 'user' && isTemporaryRequestId(item.source.rpcId))) {
      message = TEMP_RETIRED;
    } else if (session && messages.some(item => item?.source?.kind === 'schedule') &&
        isDeviceSession(session.id) && full(session)) {
      // A schedule can be created or retargeted after the permission change.
      // Only reject the offered input; never mutate the native schedule.
      message = SCHEDULE_BLOCKED;
    } else return next();
    if (session) blocked.set(session, { turn, message });
    return { kind: 'reject' };
  }, { global: true, prepend: true });
  return {
    /** Record origin before native dispatch, even if persistence is interrupted. @param {string} id */
    markDeviceSession(id) { writeJsonAtomicSync(marker(id), { version:1 }); },
    /** @param {object} session @param {number} turn */
    takeBlock(session, turn) {
      const notice = blocked.get(session);
      if (!notice || notice.turn !== turn) return undefined;
      blocked.delete(session);
      return notice.message;
    }
  };
}
