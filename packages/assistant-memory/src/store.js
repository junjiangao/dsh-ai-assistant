import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** @typedef {'memory'|'user'} MemoryTarget */

/** 工具与诊断共用的目标名。 */
export const TARGETS = /** @type {MemoryTarget[]} */ (['memory', 'user']);

/** 每个目标对应的文件名。 */
export const TARGET_FILES = { memory: 'MEMORY.md', user: 'USER.md' };

/** 注入提示词时用的标题（说清"这是什么"，避免模型把记忆当指令）。 */
export const TARGET_LABELS = { memory: 'MEMORY.md（环境、项目与约定）', user: 'USER.md（用户偏好与沟通习惯）' };

/**
 * 超过上限时抛出：让模型自己精简，而不是静默截断用户看得见的记忆。
 */
export class MemoryLimitError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'MemoryLimitError';
    /** @type {string} */
    this.code = 'MEMORY_LIMIT';
  }
}

/**
 * @typedef {object} FileStat
 * @property {MemoryTarget} target
 * @property {string} path
 * @property {number} bytes
 * @property {number} limit_bytes
 * @property {boolean} empty
 * @property {string} source 文件来源，非模型推断的作者
 * @property {string} scope 仅展示范围类别，不泄露路由原值
 * @property {string} [updated_at] 本地文件修改时间
 */

/**
 * @typedef {object} PromptFile
 * @property {MemoryTarget} target
 * @property {string} label
 * @property {string} text
 * @property {boolean} truncated
 */

let tmpCounter = 0;

/**
 * 原子写盘：同目录临时文件 + rename。临时文件与目标在同一个文件系统上，rename 才是原子的；
 * 权限随临时文件一起带过去（0o600），所以已存在的 0644 文件也会被替换成 0600。
 * @param {string} path
 * @param {string} text
 * @returns {void}
 */
function writeAtomic(path, text) {
  tmpCounter += 1;
  const tmp = path + '.tmp-' + String(process.pid) + '-' + String(tmpCounter);
  try {
    writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    renameSync(tmp, path);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

/** @param {string} text @returns {string} */
function stripTrailing(text) {
  return text.replace(/[ \t\r\n]+$/u, '');
}

/**
 * 把文本裁到 UTF-8 字节上限内。手改过的大文件不该让一轮对话直接爆上下文，
 * 也不该被写操作之外的路径绕过上限。
 * @param {string} text
 * @param {number} limitBytes
 * @returns {{ text: string, truncated: boolean }}
 */
function clampUtf8(text, limitBytes) {
  if (Buffer.byteLength(text, 'utf8') <= limitBytes) return { text, truncated: false };
  const sliced = Buffer.from(text, 'utf8').subarray(0, limitBytes).toString('utf8');
  // 截断点可能落在多字节字符中间，尾部会解出替换字符：去掉它们再收尾。
  return { text: sliced.replace(/\uFFFD+$/u, '').trimEnd(), truncated: true };
}

/**
 * @param {unknown} target
 * @returns {MemoryTarget} 校验过的目标名
 */
export function assertTarget(target) {
  if (target !== 'memory' && target !== 'user') {
    throw new TypeError('assistant-memory: target 必须是 memory 或 user，收到 ' + JSON.stringify(target));
  }
  return target;
}

/**
 * 两个记忆文件的读写门面。
 *
 * 取舍：全同步 IO。这两个文件各有字节上限，读写都是回合级而不是 token 级，
 * 同步版本没有跨调用的并发窗口，也就不必为它引入队列或锁。
 */
export class MemoryStore {
  /** @param {{ dir: string, limitBytes: number, label?:string }} config */
  constructor({ dir, limitBytes, label = '个人库' }) {
    this.label = label;
    this.dir = dir;
    this.limitBytes = limitBytes;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  /** @param {MemoryTarget} target @returns {string} */
  pathFor(target) {
    return join(this.dir, TARGET_FILES[assertTarget(target)]);
  }

  /** @param {MemoryTarget} target @returns {FileStat} */
  statFor(target) {
    const path = this.pathFor(target);
    const info = existsSync(path) ? statSync(path) : undefined;
    return {
      target,
      path,
      bytes: info?.size ?? 0,
      limit_bytes: this.limitBytes,
      empty: !info?.size,
      source: 'Markdown/' + TARGET_FILES[target],
      scope: this.label,
      ...(info ? { updated_at: info.mtime.toISOString() } : {})
    };
  }

  /**
   * 读给工具用：原文 + 统计。
   * @param {MemoryTarget} target
   * @returns {FileStat & { content: string, revision: string, entries:number[] }}
   */
  readForTool(target) {
    const stat = this.statFor(target);
    const content = stat.empty ? '' : readFileSync(stat.path, 'utf8');
    const revision = createHash('sha256').update(stat.path).update('\0').update(content).digest('hex');
    const entries = content.split('\n').flatMap((line, index) => line.trim() ? [index + 1] : []);
    return { ...stat, content, revision, entries };
  }

  /** 单条编辑按原文件的物理行号定位，空字符串仅删除该行；不保存被遗忘的内容。
   * @param {MemoryTarget} target @param {string} revision @param {number} entry @param {string} content */
  editEntry(target, revision, entry, content) {
    const current = this.readForTool(target);
    if (revision !== current.revision) throw new Error('记忆版本或范围已变化，请重新 memory_read');
    if (!current.entries.includes(entry)) throw new Error('记忆条目不存在，请核对 memory_read 中的非空行号');
    if (/[\r\n]/u.test(content) || (content !== '' && !content.trim())) throw new Error('纠正内容只能是一行；删除请传空字符串');
    const lines = current.content.split('\n');
    if (content === '') lines.splice(entry - 1, 1);
    else lines[entry - 1] = content + (lines[entry - 1]?.endsWith('\r') ? '\r' : '');
    const next = lines.join('\n');
    this.#commit(target, next.trim() ? next : '');
    const verified = this.readForTool(target);
    if (verified.content !== (next.trim() ? next : '')) throw new Error('记忆写入后核对失败，请重新 memory_read');
    const { content: _content, entries: _entries, ...receipt } = verified;
    return { ...receipt, entry, operation: content === '' ? 'forgotten' : 'corrected' };
  }

  /**
   * 读给提示词用：按上限裁剪，并去掉运维注释。
   * @param {MemoryTarget} target
   * @returns {PromptFile}
   */
  readForPrompt(target) {
    const stat = this.statFor(target);
    const raw = stat.empty ? '' : readFileSync(stat.path, 'utf8');
    const clamped = clampUtf8(raw, this.limitBytes);
    return {
      target,
      label: TARGET_LABELS[target],
      text: clamped.text,
      truncated: clamped.truncated
    };
  }

  /**
   * 追加或整体替换一个文件。
   *
   * - `append`：空文件直接写；否则空行分隔。`replace`：整文件替换，空内容即清空。
   * - 结果超过上限直接抛 `MemoryLimitError`，文件保持原样（原子写的 临时文件还没 rename）。
   * @param {MemoryTarget} target
   * @param {'append'|'replace'} mode
   * @param {string} content
   * @returns {FileStat}
   */
  update(target, mode, content) {
    if (mode !== 'append' && mode !== 'replace') {
      throw new TypeError('assistant-memory: mode 必须是 append 或 replace，收到 ' + JSON.stringify(mode));
    }
    if (typeof content !== 'string') {
      throw new TypeError('assistant-memory: content 必须是字符串');
    }
    const path = this.pathFor(assertTarget(target));
    const current = existsSync(path) ? readFileSync(path, 'utf8') : '';
    const body = stripTrailing(content);
    if (mode === 'append' && body === '') {
      throw new TypeError('assistant-memory: append 需要非空 content；要清空请用 replace 加空内容');
    }
    const base = stripTrailing(current);
    const next = mode === 'replace'
      ? (body === '' ? '' : body + '\n')
      : (base === '' ? body + '\n' : base + '\n\n' + body + '\n');
    return this.#commit(target, next);
  }

  /** @param {MemoryTarget} target @param {string} next */
  #commit(target, next) {
    const path = this.pathFor(target);
    const bytes = Buffer.byteLength(next, 'utf8');
    if (bytes > this.limitBytes) {
      throw new MemoryLimitError(
        '记忆写入被拒绝：' + TARGET_FILES[target] + ' 会变成 ' + String(bytes) + ' 字节，超过上限 '
        + String(this.limitBytes) + ' 字节。请先 memory_read 再精简；`replace` 可以整体重写。'
      );
    }
    writeAtomic(path, next);
    return this.statFor(target);
  }

  /**
   * 诊断用状态：路径、字节数、上限。
   * @returns {{ dir: string, limit_bytes: number, files: FileStat[] }}
   */
  status() {
    return { dir: this.dir, limit_bytes: this.limitBytes, files: TARGETS.map((target) => this.statFor(target)) };
  }
}
