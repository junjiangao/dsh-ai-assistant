import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const name = 'assistant-im-provision';
export const inject = ['assistantStartup', 'assistantNativeIm', 'imConnector'];

/** The rc.1 manual Web form cannot set every Connector option. Seed the native store
 * once with the caller's native access and options; never reconcile or update a bot.
 * @param {any} ctx */
export function apply(ctx) {
  const file = join(ctx.assistantStartup.config.dshHome, 'im-provision.json');
  if (!existsSync(file)) return;
  let rows;
  try {
    rows = JSON.parse(readFileSync(file, 'utf8'));
    if (!Array.isArray(rows)) throw new Error();
  } catch {
    ctx.logger.warn('im-provision.json 应为机器人配置数组，未执行初始化。');
    return;
  }
  ctx.effect(() => {
    const connector = ctx.imConnector;
    const pending = new Map();
    const secrets = new Map();
    for (const [i, row] of rows.entries()) {
      const {platform, appId, secretEnv, access} = row ?? {};
      const {users, chats, writable} = access ?? {};
      if (!nonempty(platform) || !nonempty(appId) || !nonempty(secretEnv) ||
          !/^DSH_IM_SECRET_[A-Z0-9_]+$/u.test(secretEnv) || row.secret !== undefined ||
          (row.enabled !== undefined && typeof row.enabled !== 'boolean') ||
          !Array.isArray(users) || !Array.isArray(chats) ||
          ![...users, ...chats].every(nonempty) || typeof writable !== 'boolean') {
        ctx.logger.warn('im-provision.json 第 %d 项无效，需明确指定原生准入字段及密钥变量。', i + 1);
        continue;
      }
      // Bootstrap secrets belong only to Connector. Do not leave them in the daemon's child-process environment.
      if (!secrets.has(secretEnv)) {
        secrets.set(secretEnv, process.env[secretEnv]);
        delete process.env[secretEnv];
      }
      if (connector.list().some((/** @type {any} */ bot) => bot.platform === platform && bot.appId === appId)) continue;
      const key = JSON.stringify([platform, appId]);
      if (!pending.has(key)) pending.set(key, {row, number:i + 1});
    }
    // Platforms register independently; the connector observer also fires on
    // writes, so remove work before create. Never log provider errors/secrets.
    const start = () => {
      for (const [key, {row, number}] of pending) {
        const {platform, appId, label, options, secretEnv, access} = row;
        if (!connector.platforms().includes(platform)) continue;
        pending.delete(key);
        const secret = secrets.get(secretEnv);
        if (!secret?.trim()) {
          ctx.logger.warn('im-provision.json 第 %d 项缺少密钥，未创建。', number);
          continue;
        }
        void connector.create({platform, appId, label:label ?? platform, options, secret, access, enabled:row.enabled})
          .then(() => ctx.logger.info('im-provision.json 第 %d 项已写入 DSH。请移除初始化配置与临时密钥变量。', number))
          .catch(() => ctx.logger.warn('im-provision.json 第 %d 项创建失败，请核对原生平台配置。', number));
      }
      if (!pending.size) { secrets.clear(); off(); }
    };
    const off = connector.observe(start);
    start();
    return () => { secrets.clear(); off(); };
  }, name);
}

/** @param {unknown} value */
function nonempty(value) {
  return typeof value === 'string' && !!value.trim() && value.trim() === value;
}
