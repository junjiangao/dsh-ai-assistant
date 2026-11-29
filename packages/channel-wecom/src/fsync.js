import { closeSync, fsyncSync, openSync } from 'node:fs';

/**
 * 目录 fsync 的错误策略（reviewer #3 最终收口）：
 * - `EINVAL` / `EBADF`：表示这个平台/文件系统不支持对目录 fsync，属于"加固项做不到"，容忍；
 * - `EPERM` / `EISDIR`：部分平台（Windows）不允许按只读方式打开目录，同样不是持久化失败；
 * - **其它错误（EIO / ENOSPC / EACCES …）一律抛出**：那说明 rename 之后的元数据可能没落盘，
 *   吞掉会让"已经落盘"变成一句空话。
 */

/** @type {ReadonlySet<string>} */
const TOLERATED = new Set(['EINVAL', 'EBADF']);

/** @type {ReadonlySet<string>} */
const TOLERATED_OPEN = new Set(['EINVAL', 'EBADF', 'EPERM', 'EISDIR']);

/**
 * @typedef {object} FsyncDeps
 * @property {typeof openSync} [open]
 * @property {typeof fsyncSync} [fsync]
 * @property {typeof closeSync} [close]
 */

/**
 * 尽力 fsync 目录项；不支持目录 fsync 的平台容忍，真实的持久化错误向上抛。
 * @param {string} dir
 * @param {FsyncDeps} [deps] 测试注入
 * @returns {void}
 */
export function fsyncDirBestEffort(dir, deps = {}) {
  const open = deps.open ?? openSync;
  const fsync = deps.fsync ?? fsyncSync;
  const close = deps.close ?? closeSync;
  let fd;
  try {
    fd = open(dir, 'r');
  } catch (error) {
    if (tolerated(error, TOLERATED_OPEN)) return;
    throw fsyncFailure(dir, error, 'open');
  }
  try {
    fsync(fd);
  } catch (error) {
    if (tolerated(error, TOLERATED)) return;
    throw fsyncFailure(dir, error, 'fsync');
  } finally {
    try {
      close(fd);
    } catch {
      /* 关闭失败不改变"已经 fsync 过"的结论 */
    }
  }
}

/**
 * @param {unknown} error
 * @param {ReadonlySet<string>} set
 * @returns {boolean}
 */
function tolerated(error, set) {
  const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : '';
  return set.has(code);
}

/**
 * @param {string} dir
 * @param {unknown} error
 * @param {'open' | 'fsync'} stage
 * @returns {Error}
 */
function fsyncFailure(dir, error, stage) {
  const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : 'UNKNOWN';
  const message = error instanceof Error ? error.message : String(error);
  const wrapped = new Error('channel-wecom: 目录 fsync 失败（' + stage + ' ' + dir + '，' + code + '）：' + message);
  /** @type {any} */ (wrapped).code = code;
  /** @type {any} */ (wrapped).cause = error;
  return wrapped;
}
