import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

/**
 * 单个记忆文件的默认字节上限：够写几十条跨会话事实，又不至于把上下文挤掉。
 * 上限按 **UTF-8 字节**计，中文按 3 字节算。
 */
export const DEFAULT_LIMIT_BYTES = 16384;

/**
 * @typedef {object} MemoryConfig
 * @property {string} dshHome 实例数据根
 * @property {string} dir 记忆目录（默认 `$DSH_HOME/memory`）
 * @property {number} limitBytes 单个文件的字节上限
 */

/**
 * 解析插件配置。数据根口径与 `assistant-startup` 一致：显式 `home` > `DSH_HOME` > `~/.dsh-assistant`，
 * 这样两个插件在同一进程里永远指向同一个数据根。
 * @param {Record<string, unknown>} [raw]
 * @param {NodeJS.ProcessEnv} [env]
 * @param {string} [home]
 * @returns {Readonly<MemoryConfig>}
 */
export function resolveMemoryConfig(raw = {}, env = process.env, home = homedir()) {
  const rawHome = typeof raw.home === 'string' && raw.home.trim() !== '' ? raw.home.trim() : undefined;
  const dshHome = resolve(rawHome ?? env.DSH_HOME ?? join(home, '.dsh-assistant'));
  const rawDir = typeof raw.dir === 'string' && raw.dir.trim() !== '' ? raw.dir.trim() : undefined;
  const limitBytes = raw.limitBytes ?? DEFAULT_LIMIT_BYTES;
  if (typeof limitBytes !== 'number' || !Number.isSafeInteger(limitBytes) || limitBytes <= 0) {
    throw new TypeError('assistant-memory: limitBytes 必须是正整数，收到 ' + JSON.stringify(raw.limitBytes));
  }
  return Object.freeze({
    dshHome,
    dir: rawDir === undefined ? join(dshHome, 'memory') : resolve(dshHome, rawDir),
    limitBytes
  });
}
