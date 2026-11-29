import { closeSync, existsSync, fstatSync, fsyncSync, ftruncateSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fsyncDirBestEffort } from './fsync.js';

/**
 * 企业微信 / 桥接通道的持久化收件箱（reviewer #2）。
 *
 * 为什么要有它：企业微信回调只等 5 秒、而且**没有游标可回退**；一旦"先 ACK 再处理"，
 * 进程在 ACK 之后崩溃就等于消息蒸发。因此顺序必须是
 * **验签解密 → 落盘收件箱 → ACK → 后台消费**。
 *
 * 文件（目录 0o700、文件 0o600）：
 * - `inbox-queue.jsonl`：未结算事件，一行一条（追加写 + fsync）；
 * - `inbox-done.json`：已结算 id 的收据（有界 FIFO，用于跨重启去重）。
 *
 * 去重键就是事件 id（企业微信 MsgId、桥接 JSON 的 id）：同一 id 不会重复入队，
 * 已结算的 id 再入队会被判成 duplicate 而忽略。
 */

/** 收件箱写满时抛这个：服务层应回 5xx，让平台/桥接重试，而不是静默丢消息。 */
export class InboxFullError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'InboxFullError';
    /** @type {string} */
    this.code = 'WECOM_INBOX_FULL';
  }
}

/**
 * @typedef {object} InboxRecord
 * @property {string} id 去重键（MsgId / 桥接 id）
 * @property {any} event 已归一化的入站事件（消费时直接交给 core）
 * @property {number} receivedAt
 * @property {string} [bootId] 入队时所属的进程代次；旧文件没有这个字段（视为旧代次）
 */

/**
 * 把整段文本写满：`fs.writeSync` 允许短写（返回小于请求长度，极端情况下甚至返回 0），
 * 只写一次会把记录截断——那样下次加载时整行 JSON 都解析不了。必须循环到 offset === length。
 * @param {number} fd
 * @param {string} text
 * @returns {void}
 */
function writeAllSync(fd, text) {
  const buffer = Buffer.from(text, 'utf8');
  let offset = 0;
  while (offset < buffer.length) {
    const written = writeSync(fd, buffer, offset, buffer.length - offset);
    if (!(written > 0)) throw new Error('channel-wecom: 收件箱写入没有进展（writeSync 返回 ' + String(written) + '）');
    offset += written;
  }
}

/**
 * @typedef {object} InboxFaults
 * @property {(fd: number, text: string) => void} [writeAll] 测试注入：默认"循环写满"
 * @property {(fd: number, size: number) => void} [truncate] 测试注入：默认 `ftruncateSync`
 */

/**
 * 原子写整个文件：同目录临时文件 → fsync → rename → fsync 目录。
 * @param {string} path
 * @param {string} text
 * @param {(fd: number, text: string) => void} [writeAll] 写入实现（测试注入；默认"循环写满"）
 * @returns {void}
 */
function writeAtomicSync(path, text, writeAll = writeAllSync) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = path + '.tmp-' + String(process.pid);
  const fd = openSync(tmp, 'w', 0o600);
  try {
    writeAll(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
  fsyncDirBestEffort(dirname(path));
}

/**
 * @typedef {object} InboxOptions
 * @property {string} dir 数据目录（`$DSH_HOME/channels/wecom/<account>`）
 * @property {number} [limit] 队列里最多保留多少条未结算事件
 * @property {number} [doneLimit] 收据最多保留多少条
 * @property {{ warn?: (m: string) => void }} [logger]
 * @property {{ now: () => number }} [clock]
 * @property {InboxFaults} [faults] 故障注入（只用于测试）
 */

export class WecomInbox {
  /** @type {string} */
  dir;
  /** @type {string} */
  queuePath;
  /** @type {string} */
  donePath;
  /** @type {number} */
  #limit;
  /** @type {number} */
  #doneLimit;
  /** @type {{ warn?: (m: string) => void } | undefined} */
  #logger;
  /** @type {{ now: () => number }} */
  #clock;
  /** @type {InboxRecord[]} */
  #records = [];
  /** @type {Map<string, number>} id → 结算时间 */
  #done = new Map();
  /** @type {Set<string>} */
  #queued = new Set();
  /** @type {number} */
  #compacted = 0;
  /** @type {number} */
  #corrupt = 0;
  /** @type {boolean} */
  #tailRepaired = false;
  /**
   * 上次追加失败（短写/ENOSPC）且回滚也失败：文件里可能残留半行。
   * 这时必须拒绝后续 append —— 否则下一次写入会接在半行后面，把两条消息一起弄坏。
   * 只有重新 `load()`（会在必要时修复尾部）才会解除。
   * **初始值就是 true**：没有成功完成 `load()` 之前，实例不允许入队（reviewer #2 最终收口）——
   * 未恢复完就开机收消息，等于把新记录写到未知状态的文件尾部。
   * @type {boolean}
   */
  #poisoned = true;
  /** @type {(fd: number, text: string) => void} */
  #writeAll;
  /** @type {(fd: number, size: number) => void} */
  #truncate;

  /** @param {InboxOptions} options */
  constructor({ dir, limit = 2000, doneLimit = 5000, logger, clock = { now: () => Date.now() }, faults = {} }) {
    this.dir = dir;
    this.queuePath = join(dir, 'inbox-queue.jsonl');
    this.donePath = join(dir, 'inbox-done.json');
    this.#limit = limit;
    this.#doneLimit = doneLimit;
    this.#logger = logger;
    this.#clock = clock;
    this.#writeAll = faults.writeAll ?? writeAllSync;
    this.#truncate = faults.truncate ?? ((fd, size) => ftruncateSync(fd, size));
  }

  /**
   * 读盘：队列与收据都容忍损坏（队列里坏行跳过并计数，收据坏了就当空）。
   *
   * 末尾修复：崩溃可能让 `inbox-queue.jsonl` 的最后一行缺少换行（半截 JSON 或完整但未收尾）。
   * 若不在**首次追加前**修好，新记录会和旧尾巴拼成同一行，下次加载时整行作废 —— 丢两条。
   * 因此这里检测"非空且不以 \n 结尾"时直接用已恢复的有效记录原子重写文件（每条都带换行）。
   * @returns {{ pending: number, recovered: number, corrupt: number, tailRepaired: boolean }}
   */
  load() {
    // 加载期间**默认拒绝入队**：只有读盘 + 末尾换行修复 + fsync 全部成功完成后才解禁
    // （reviewer 最终收口）。否则 load() 中途抛错时，后续 enqueue 会接在半行后面写出
    // 一条永远解析不了的记录 —— 而 HTTP 回调还会回 200，等于静默丢消息。
    this.#poisoned = true;
    try {
      const result = this.#loadUnsafe();
      this.#poisoned = false;
      return result;
    } catch (error) {
      // 失败时清掉半加载状态：实例保持有毒（enqueue 一律拒绝），直到再次 load() 成功。
      this.#records = [];
      this.#queued.clear();
      this.#done.clear();
      throw error;
    }
  }

  /**
   * load() 的实际读盘与修尾；任何一步抛错都会由 load() 兜住并保持 poisoned。
   * @returns {{ pending: number, recovered: number, corrupt: number, tailRepaired: boolean }}
   */
  #loadUnsafe() {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.#records = [];
    this.#queued = new Set();
    this.#done = new Map();
    this.#compacted = 0;
    this.#corrupt = 0;
    if (existsSync(this.donePath)) {
      try {
        const parsed = JSON.parse(readFileSync(this.donePath, 'utf8'));
        const ids = Array.isArray(parsed?.ids) ? parsed.ids : [];
        for (const entry of ids) {
          if (!Array.isArray(entry) || typeof entry[0] !== 'string') continue;
          this.#done.set(entry[0], typeof entry[1] === 'number' ? entry[1] : 0);
        }
      } catch {
        this.#logger?.warn?.('channel-wecom: 收件箱收据文件损坏，按空收据继续（可能重复消费一次）');
      }
    }
    if (existsSync(this.queuePath)) {
      const lines = readFileSync(this.queuePath, 'utf8').split('\n');
      for (const line of lines) {
        if (line.trim() === '') continue;
        /** @type {any} */
        let record;
        try {
          record = JSON.parse(line);
        } catch {
          this.#corrupt += 1;
          continue;
        }
        const id = record?.id;
        const event = record?.event;
        if (typeof id !== 'string' || id === '' || event === undefined) {
          this.#corrupt += 1;
          continue;
        }
        if (this.#done.has(id) || this.#queued.has(id)) continue;
        this.#queued.add(id);
        this.#records.push({
          id,
          event,
          receivedAt: typeof record.receivedAt === 'number' ? record.receivedAt : 0,
          // 旧版本文件没有 bootId：保留"缺失"语义，消费时会被当成旧代次。
          ...(typeof record.bootId === 'string' && record.bootId !== '' ? { bootId: record.bootId } : {})
        });
      }
    }
    this.#tailRepaired = false;
    if (existsSync(this.queuePath)) {
      const raw = readFileSync(this.queuePath, 'utf8');
      if (raw !== '' && !raw.endsWith('\n')) {
        // 先把"已经解析出来的有效记录"重写回去（同时补上换行），后续追加才是安全的。
        this.#compact();
        this.#tailRepaired = true;
        this.#logger?.warn?.('channel-wecom: 收件箱文件末尾缺少换行（上次写入可能被截断），已修复为 ' + String(this.#records.length) + ' 条完整记录');
      }
    }
    if (this.#corrupt > 0) {
      this.#logger?.warn?.('channel-wecom: 收件箱里有 ' + String(this.#corrupt) + ' 行无法解析，已跳过（建议检查磁盘）');
      if (!this.#tailRepaired) this.#compact();
    }
    return { pending: this.#records.length, recovered: this.#records.length, corrupt: this.#corrupt, tailRepaired: this.#tailRepaired };
  }

  /**
   * 入队并**落盘**。重复 id（已在队列或已结算）返回 duplicate，不写了。
   * @param {{ id: string, event: any, bootId?: string }} input
   * @returns {{ duplicate: boolean, pending: number }}
   * @throws {InboxFullError} 队列已满
   * @throws 落盘失败（写盘错误会先尝试回滚到写入前的干净行尾）
   */
  enqueue({ id, event, bootId }) {
    if (typeof id !== 'string' || id.trim() === '') throw new TypeError('channel-wecom: 收件箱记录缺少 id');
    if (this.#queued.has(id) || this.#done.has(id)) return { duplicate: true, pending: this.#records.length };
    if (this.#records.length >= this.#limit) {
      throw new InboxFullError('channel-wecom: 收件箱已满（' + String(this.#records.length) + ' 条未结算），拒绝新事件让平台重试');
    }
    const record = {
      id,
      event,
      receivedAt: this.#clock.now(),
      ...(typeof bootId === 'string' && bootId !== '' ? { bootId } : {})
    };
    this.#append(JSON.stringify(record) + '\n');
    this.#records.push({ id, event, receivedAt: record.receivedAt, ...(record.bootId === undefined ? {} : { bootId: record.bootId }) });
    this.#queued.add(id);
    return { duplicate: false, pending: this.#records.length };
  }

  /**
   * 追加一行并 fsync。失败时把文件**回滚到写入前的行尾**（reviewer #2 运行期边界）：
   *
   * 短写/ENOSPC 之后文件里可能留着半行；如果不管它，下一次成功的 append 会接在半行后面，
   * 重启加载时整行（两条消息）一起解析失败。因此记录 `prevSize`，catch 里 `ftruncate` 回去；
   * 回滚也失败就置 `poisoned`，之后拒绝追加，直到重新 load() 修复尾部。
   * @param {string} line
   * @returns {void}
   */
  #append(line) {
    if (this.#poisoned) {
      throw new Error('channel-wecom: 收件箱上次写入失败且未能回滚，已停止追加；请重启（load 会修复尾部）后再试');
    }
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const fd = openSync(this.queuePath, 'a', 0o600);
    try {
      const prevSize = fstatSync(fd).size;
      try {
        this.#writeAll(fd, line);
        fsyncSync(fd);
      } catch (error) {
        try {
          this.#truncate(fd, prevSize);
          fsyncSync(fd);
        } catch (rollbackError) {
          this.#poisoned = true;
          this.#logger?.warn?.('channel-wecom: 收件箱回滚失败，已停止追加（需重启修复尾部）：' + String(rollbackError));
        }
        throw error;
      }
    } finally {
      closeSync(fd);
    }
  }

  /** @returns {InboxRecord[]} 未结算事件（按入队顺序） */
  records() {
    return [...this.#records];
  }

  /** @returns {number} */
  get pendingCount() {
    return this.#records.length;
  }

  /** @param {string} id @returns {boolean} */
  has(id) {
    return this.#queued.has(id) || this.#done.has(id);
  }

  /**
   * 结算一条：写收据、从队列移除；必要时压缩队列文件。
   * @param {string} id
   * @returns {boolean}
   */
  settle(id) {
    const index = this.#records.findIndex((record) => record.id === id);
    if (index < 0) return false;
    this.#records.splice(index, 1);
    this.#queued.delete(id);
    this.#done.set(id, this.#clock.now());
    while (this.#done.size > this.#doneLimit) {
      const oldest = this.#done.keys().next().value;
      if (typeof oldest !== 'string') break;
      this.#done.delete(oldest);
    }
    writeAtomicSync(this.donePath, JSON.stringify({ version: 1, ids: [...this.#done.entries()] }) + '\n', this.#writeAll);
    this.#compacted += 1;
    // 定期压缩：不让"已结算但还在文件里"的行无限增长。压缩成功即修复了文件，可以解禁。
    if (this.#compacted >= 32) {
      this.#compact();
      this.#poisoned = false;
    }
    return true;
  }

  /**
   * 用未结算记录重写队列文件（原子替换）。
   * @returns {void}
   */
  #compact() {
    const text = this.#records.map((record) => JSON.stringify(record) + '\n').join('');
    writeAtomicSync(this.queuePath, text, this.#writeAll);
    this.#compacted = 0;
  }

  /** 强制压缩（诊断/测试用）。成功即视为一次修复，解除 poison。 @returns {void} */
  compact() {
    this.#compact();
    this.#poisoned = false;
  }
}
