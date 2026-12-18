import { mkdirSync, readFileSync, renameSync, writeFileSync, openSync, fsyncSync, closeSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';

const connectorLabels = {online:'在线',connecting:'连接中',reconnecting:'重连中',offline:'离线',
  starting:'启动中',stopped:'已停止',conflict:'账号冲突',failed:'启动失败',unavailable:'适配器不可用'};
/** @param {unknown} state */
export function connectorLabel(state) {
  return typeof state==='string' && Object.hasOwn(connectorLabels,state)
    ? connectorLabels[/** @type {keyof typeof connectorLabels} */ (state)] : '未知';
}

/**
 * 尽力把目录项落盘：打开目录 fsync，失败不致命（部分文件系统不支持）。
 * @param {string} dir
 * @returns {void}
 */
export function fsyncDir(dir) {
  let fd;
  try {
    fd = openSync(dir, 'r');
    fsyncSync(fd);
  } catch {
    /* 目录 fsync 是加固项，不是正确性前提 */
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * 原子写一个 JSON 文件：同目录临时文件 → fsync → rename → fsync 目录。
 * @param {string} path
 * @param {unknown} value
 * @returns {void}
 */
export function writeJsonAtomicSync(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`;
  const payload = `${JSON.stringify(value, null, 2)}\n`;
  const fd = openSync(tmp, 'w', 0o600);
  try {
    writeFileSync(fd, payload);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
  fsyncDir(dirname(path));
}

/**
 * 读取一个可能不存在的 JSON 文件（只读快照，不参与写入）。
 * @param {string} path
 * @returns {unknown | undefined}
 */
export function readJsonIfExists(path) {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
}
/**
 * 只读读取心跳（doctor 用；不启动插件）。
 * @param {string} path
 * @returns {{ ts?: number, pid?: number, adapters?:Record<string,unknown>, runtime?:Record<string,any>, lastPoll?: number | null, lastGetMeOk?: boolean | null, inFlight?: number, queueDepth?: number, lastError?: string | null } | undefined}
 */
export function readHeartbeat(path) {
  const value = readJsonIfExists(path);
  if (typeof value !== 'object' || value === null) return undefined;
  return /** @type {any} */ (value);
}

/**
 * 探活：只有 ESRCH 才判定"不存在"。
 * @param {number} pid
 * @returns {boolean}
 */
export function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ESRCH') return false;
    // EPERM：存在但属于别的用户 —— 对"是否存活"而言仍是存在。
    return true;
  }
}
/** @param {string} path @returns {{pid:number}|undefined} */
export function readPidLock(path) {
  try {
    const text = readFileSync(path, 'utf8').trim();
    const pid = Number.parseInt(text, 10);
    return Number.isSafeInteger(pid) && pid > 0 ? { pid } : undefined;
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') return undefined;
    throw error;
  }
}
