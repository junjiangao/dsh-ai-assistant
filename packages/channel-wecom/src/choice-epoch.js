import { accessSync, closeSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fsyncDirBestEffort } from './fsync.js';

/**
 * 请求短号的"进程代次"（epoch）持久计数器（reviewer #3 最终收口）。
 *
 * 为什么需要它：随机码只能把碰撞概率压到很低，不是数学保证；而 DSH 重启是常态，
 * 重启后才**首次送达**的旧回复（不在收件箱里，bootId 拦不住）只要短号碰巧复用就会误批。
 * 把 epoch 单调持久化后，短号形如 `A1-1` / `A2-1`：每个新进程的 epoch 都严格更大，
 * 旧短号在新进程里**永远不可能**被分配出来——这是确定性的。
 *
 * 文件（都在 `<inbox 目录>`，0o600）：
 * - `choice-epoch.json`：`{ "version": 1, "epoch": N }`；
 * - `.initialized`：初始化标记。**只要它还在，就说明这个目录曾经被本通道使用过**，
 *   于是"epoch 文件丢了"会被判成状态丢失并拒绝启动，而不是当成首次初始化重新发 `A1-1`。
 */

/** 初始化标记文件名。 */
export const MARKER_FILE = '.initialized';

/**
 * 孤儿临时文件：`writeFileAtomicSync` 的临时名是 `<path>.tmp-<pid>`（也允许再带一段序号）。
 * `choice-epoch.json.tmp-12345` 说明上一次首次初始化在 rename 前被强杀（SIGKILL/断电）——
 * 那种情况下 `.initialized` 还没写、epoch 也没生效，重启应当按"首次初始化未完成"继续，而不是误判成历史状态。
 */
const ORPHAN_EPOCH_TMP = /^choice-epoch\.json\.tmp-\d+(?:-\d+)?$/u;

/** @param {string} dir @returns {string} */
export function epochPathFor(dir) {
  return join(dir, 'choice-epoch.json');
}

/**
 * @typedef {object} EpochDeps
 * @property {typeof readdirSync} [readdir] 测试注入
 * @property {typeof renameSync} [rename] 测试注入（首次初始化写盘失败的回归用例）
 * @property {typeof fsyncSync} [fsync] 测试注入
 * @property {typeof unlinkSync} [unlink] 测试注入
 */

/**
 * 严格列目录：目录不存在返回 undefined；其它错误（EIO/EACCES…）**一律抛出**。
 * @param {string} dir
 * @param {EpochDeps} deps
 * @returns {string[] | undefined}
 */
function listDirStrict(dir, deps) {
  const readdir = deps.readdir ?? readdirSync;
  try {
    return readdir(dir);
  } catch (error) {
    const code = codeOf(error);
    if (code === 'ENOENT') return undefined;
    throw stateFailure('无法读取状态目录 ' + dir + '（' + code + '）——拒绝启动，不能确认这是首次初始化', error);
  }
}

/**
 * 读当前 epoch。
 *
 * **严格 fail-closed**：
 * 1. `choice-epoch.json` 不存在时，用 `readdir` 判断"是不是真首次初始化"：
 *    - 目录不存在或**完全为空** ⇒ 返回 0（首次初始化）；
 *    - 目录存在且非空（`.initialized`、收件箱文件或任何其它状态）⇒ `WECOM_EPOCH_MISSING` 拒启；
 *    - `readdir` 抛 EIO/EACCES 等 ⇒ 直接抛出拒启（绝不吞错当成 0）。
 *    只看固定文件名（旧的 `existsSync` 做法）会漏掉"只发过出站审批、还没有收件箱文件"的账号。
 * 2. 读盘错误、JSON 损坏、epoch 不是 number 或不是正整数 ⇒ `WECOM_EPOCH_INVALID` 拒启。
 * @param {string} dir
 * @param {EpochDeps} [deps]
 * @returns {number}
 */
export function readEpoch(dir, deps = {}) {
  const path = epochPathFor(dir);
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    const code = codeOf(error);
    if (code !== 'ENOENT') {
      throw epochFailure('读取失败（' + code + '）：' + messageOf(error), error, 'WECOM_EPOCH_INVALID');
    }
    const entries = listDirStrict(dir, deps);
    if (entries === undefined) return 0;
    // 只剩孤儿 `choice-epoch.json.tmp-*`（上次首次初始化在 rename 前被强杀）不算历史状态：
    // 那些临时文件从未生效，按"首次初始化未完成"继续即可（bumpEpoch 会顺手清理它们）。
    const meaningful = entries.filter((name) => !ORPHAN_EPOCH_TMP.test(name));
    if (meaningful.length === 0) return 0;
    throw epochFailure(
      '缺失，但状态目录 ' + dir + ' 非空（' + meaningful.slice(0, 4).join('、') + (meaningful.length > 4 ? ' 等' : '') + '）—'
      + '—拒绝启动，避免重新分配 A1-1 复用历史短号。若确认要重新开始，请清空该账号的状态目录；'
      + '否则请恢复/补写 {"version":1,"epoch":<上次的序号>}',
      error,
      'WECOM_EPOCH_MISSING'
    );
  }
  /** @type {any} */
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw epochFailure('内容不是合法 JSON（拒绝启动，避免复用历史短号）', error, 'WECOM_EPOCH_INVALID');
  }
  // 严格类型校验：Number(true) === 1、Number('1') === 1，放过它们等于放过"看起来合法的假 epoch"。
  const value = parsed?.epoch;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw epochFailure('epoch 必须是正整数（number），实际是 ' + JSON.stringify(value) + '（拒绝启动）', undefined, 'WECOM_EPOCH_INVALID');
  }
  return value;
}

/**
 * epoch + 1 并**原子落盘**，返回新值。
 *
 * 落盘顺序（reviewer 最终收口，首次写盘中断必须可安全重试）：
 * 1. 先原子写 `choice-epoch.json`（临时文件写满 + fsync + rename，失败清理临时文件）；
 * 2. 再原子写 `.initialized`（已存在则跳过；同样临时文件 + fsync + rename，失败清理临时文件）；
 * 3. 最后 `fsyncDir(dir)`。
 *
 * 这样两类中断都安全：
 * - epoch 写失败：标记还没创建、临时文件被清理，目录保持干净，磁盘恢复后重试仍是 `epoch = 1`；
 * - epoch 成功但标记失败：重启读到 `epoch = 1` 并推进到 `epoch = 2`，同时补写标记。
 * 而 \`start()\` 只有在两步都成功且 fsyncDir 之后才放行出站 ⇒ **任何发过短号的账号必有 `.initialized`**，
 * 之后丢失 epoch 文件依然会严格触发 `WECOM_EPOCH_MISSING` 拒启。
 * @param {string} dir
 * @param {EpochDeps} [deps]
 * @returns {number}
 */
export function bumpEpoch(dir, deps = {}) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // 顺手清理上一次"写到一半被强杀"留下的孤儿临时文件：它们从未生效，留着只会误判目录非空。
  cleanupOrphanTemps(dir, deps);
  const next = readEpoch(dir, deps) + 1;
  writeEpochFile(dir, next, deps);
  ensureMarker(dir, deps);
  fsyncDirBestEffort(dir);
  return next;
}

/**
 * 删除孤儿 `choice-epoch.json.tmp-*`（不存在就跳过；其它错误向上抛）。
 * @param {string} dir
 * @param {EpochDeps} deps
 * @returns {void}
 */
function cleanupOrphanTemps(dir, deps) {
  const readdir = deps.readdir ?? readdirSync;
  const unlink = deps.unlink ?? unlinkSync;
  let entries;
  try {
    entries = readdir(dir);
  } catch (error) {
    if (codeOf(error) === 'ENOENT') return;
    throw stateFailure('无法读取状态目录 ' + dir + '（' + codeOf(error) + '）——拒绝启动', error);
  }
  for (const name of entries) {
    if (!ORPHAN_EPOCH_TMP.test(name)) continue;
    try {
      unlink(join(dir, name));
    } catch (error) {
      if (codeOf(error) === 'ENOENT') continue;
      throw stateFailure('无法清理孤儿临时文件 ' + join(dir, name) + '（' + codeOf(error) + '）——拒绝启动', error);
    }
  }
}

/**
 * 写初始化标记（已存在则跳过；存在性检查不能吞 EACCES 之类的真实错误）。
 * 原子写：临时文件写满 + fsync + rename；任何一步失败都清理临时文件，绝不留下半截标记。
 * @param {string} dir
 * @param {EpochDeps} deps
 * @returns {void}
 */
function ensureMarker(dir, deps) {
  const path = join(dir, MARKER_FILE);
  try {
    accessSync(path);
    return;
  } catch (error) {
    if (codeOf(error) !== 'ENOENT') throw stateFailure('无法确认初始化标记 ' + path + '（' + codeOf(error) + '）——拒绝启动', error);
  }
  writeFileAtomicSync(path, new Date().toISOString() + '\n', '初始化标记', deps);
}

/**
 * @param {string} dir
 * @param {number} epoch
 * @param {EpochDeps} deps
 * @returns {void}
 */
function writeEpochFile(dir, epoch, deps) {
  writeFileAtomicSync(epochPathFor(dir), JSON.stringify({ version: 1, epoch }) + '\n', 'choice-epoch.json', deps);
}

/**
 * 原子写一个小文件：临时文件（写满 + fsync）→ rename；失败清理临时文件并抛错。
 * @param {string} path
 * @param {string} text
 * @param {string} label
 * @param {EpochDeps} deps
 * @returns {void}
 */
function writeFileAtomicSync(path, text, label, deps) {
  const rename = deps.rename ?? renameSync;
  const fsync = deps.fsync ?? fsyncSync;
  const unlink = deps.unlink ?? unlinkSync;
  const tmp = path + '.tmp-' + String(process.pid);
  const cleanup = () => {
    try {
      unlink(tmp);
    } catch {
      /* 清理失败不掩盖原始错误 */
    }
  };
  let fd;
  try {
    fd = openSync(tmp, 'w', 0o600);
    writeAllSync(fd, text);
    fsync(fd);
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* 关闭失败不掩盖原始错误 */
      }
    }
    cleanup();
    throw stateFailure('无法写入' + label + ' ' + path + '（' + codeOf(error) + '）——拒绝启动', error);
  }
  closeSync(fd);
  try {
    rename(tmp, path);
  } catch (error) {
    cleanup();
    throw stateFailure('无法落盘' + label + ' ' + path + '（' + codeOf(error) + '）——拒绝启动', error);
  }
}

/**
 * 循环写满（`writeSync` 允许短写）。
 * @param {number} fd
 * @param {string} text
 * @returns {void}
 */
function writeAllSync(fd, text) {
  const buffer = Buffer.from(text, 'utf8');
  let offset = 0;
  while (offset < buffer.length) {
    const written = writeSync(fd, buffer, offset, buffer.length - offset);
    if (!(written > 0)) throw new Error('channel-wecom: epoch 写入没有进展');
    offset += written;
  }
}

/**
 * @param {string} detail
 * @param {unknown} [cause]
 * @param {'WECOM_EPOCH_INVALID'|'WECOM_EPOCH_MISSING'} [code]
 * @returns {Error}
 */
function epochFailure(detail, cause, code = 'WECOM_EPOCH_INVALID') {
  const error = new Error('channel-wecom: choice-epoch.json ' + detail);
  /** @type {any} */ (error).code = code;
  if (cause !== undefined) /** @type {any} */ (error).cause = cause;
  return error;
}

/**
 * @param {string} detail
 * @param {unknown} [cause]
 * @returns {Error}
 */
function stateFailure(detail, cause) {
  const error = new Error('channel-wecom: ' + detail);
  /** @type {any} */ (error).code = 'WECOM_EPOCH_INVALID';
  if (cause !== undefined) /** @type {any} */ (error).cause = cause;
  return error;
}

/** @param {unknown} error @returns {string} */
function codeOf(error) {
  return typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : 'UNKNOWN';
}

/** @param {unknown} error @returns {string} */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}
