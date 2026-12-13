import { randomUUID } from 'node:crypto';
import { bumpEpoch } from './choice-epoch.js';
import { parseChoiceReply, renderOutgoing, requestPrefixFor, splitTextByBytes } from './render.js';

/** @param {{message_id:string}} sent */
function receiptId(sent) {
  if (!sent?.message_id) throw Object.assign(Error('企业微信消息回执未确认'), { published: 'unknown' });
  return String(sent.message_id);
}

/**
 * 企业微信/微信适配器（设计文档 §8）。
 *
 * 与 channel-telegram 的差别都源于平台能力：
 * 1. **不能编辑消息**：`capabilities.edit = false`，core 因此不走流式草稿，只在回合结束时发终稿；
 * 2. **没有 inline keyboard**：按钮翻成"请求短号 + 序号"的文本（`A1 · 1. 批准一次`），
 *    用户回 `A1 1` 才等价于点击（reviewer #3：单纯回 `1` 不再匹配，避免并发误批准）；
 * 3. **平台按字节限长**：预先向核心提供可逐段记账的终稿；短号按钮仍需在渲染后分条。
 *
 * 入站不直接处理：回调先落盘收件箱（`inbox-store.js`），后台循环再串行消费（reviewer #2），
 * 因此进程在 ACK 之后崩溃也不会丢消息，重启后从未结算处继续。
 *
 * @param {object} options
 * @param {string} [options.id]
 * @param {string} [options.account]
 * @param {import('./transport.js').WecomTransport} options.transport
 * @param {import('./inbox-store.js').WecomInbox} options.inbox 持久化收件箱
 * @param {number} [options.maxTextBytes]
 * @param {number} [options.pollIntervalMs] 收件箱消费轮询间隔
 * @param {number} [options.requestTtlMs] 请求短号有效期（与 core 的 600s 审批超时对齐）
 * @param {{ now: () => number }} [options.clock]
 * @param {{ info?: (m: string) => void, warn?: (m: string) => void, error?: (m: string) => void }} [options.logger]
 * @param {(raw: any) => any} options.normalize 把原始载荷翻成 InboundEvent（wecom 字段或简化 JSON）
 * @returns {any} 满足 ChannelAdapter 契约的适配器
 */
export function createWecomAdapter({
  id = 'wecom',
  account = 'default',
  transport,
  inbox,
  maxTextBytes = 2048,
  pollIntervalMs = 200,
  requestTtlMs = 600000,
  clock = { now: () => Date.now() },
  logger,
  normalize
}) {
  /** @type {import('@junjiangao/channel-core').ChannelHost | undefined} */
  let host;
  let running = false;
  /** @type {Promise<void> | undefined} */
  let consumerLoop;
  /** @type {Promise<void> | undefined} */
  let pullLoop;
  /** @type {NodeJS.Timeout | undefined} */
  let pruneTimer;
  /**
   * `messageId → 请求短号`（按聊天分）：多选题重绘时要复用同一个短号，
   * 否则用户刚记下的编号会在刷新后失效。
   * @type {Map<string, Map<string, string>>}
   */
  const codeByMessage = new Map();

  /**
   * 本进程的"代次"标识（reviewer #3 P1）：收件箱记录带上入队时的 bootId，
   * 消费时只有**同一代次**的记录才允许用当前内存待办表解析短号。
   * 这样即使重启后短号碰巧复用（随机码理论上也可能撞），旧收件箱里的迟到回复也不会误命中新审批。
   */
  const bootId = randomUUID();

  /**
   * 进程代次 epoch（reviewer #3 最终收口）：`start()` 时从
   * `<inbox 目录>/choice-epoch.json` 单调 +1 并落盘；短号形如 `A1-1` / `A2-1`。
   * 新进程的 epoch 永远更大 ⇒ 旧短号在新进程里**不可能**被分配出来（确定性，不靠概率）。
   * @type {number}
   */
  let epoch = 0;
  let seq = 0;
  /**
   * 是否已完成启动恢复（epoch 落盘 + 收件箱加载）。
   * 未就绪前 `accept()` 直接抛错 —— HTTP 回调因此回 5xx，绝不在恢复完成前回 200。
   */
  let ready = false;

  /**
   * 待办请求：`chatId → (请求短号 → { options, expiresAt, revision })`。
   *
   * 只在**发送成功后**登记；普通文本消息不会清空未过期的条目（reviewer #3）。
   * `revision` 每次 edit() 刷新选项时 +1：回调期间被刷新过就不删短号（多选还在进行中）。
   * 只在内存：重启后旧短号失效——core 侧的待办本来也会超时/失效，语义一致。
   * @type {Map<string, Map<string, { options: { label: string, data: string }[], expiresAt: number, revision: number }>>}
   */
  const pending = new Map();

  /**
   * 失败重试的退避状态：id → { attempts, nextAt }（内存态；重启后从 0 开始）。
   * @type {Map<string, { attempts: number, nextAt: number }>}
   */
  const retries = new Map();

  /**
   * 可被打断的等待：`stop()` 不该等满一个轮询周期（否则关服务要卡 pollIntervalMs）。
   * 用集合而不是单个变量：消费循环与占位符轮询循环各自在等，都要能一起叫醒。
   * @type {Set<() => void>}
   */
  const sleepers = new Set();

  /**
   * @param {number} ms
   * @returns {Promise<void>}
   */
  function nap(ms) {
    return new Promise((resolve) => {
      /** @returns {void} */
      const wake = () => {
        clearTimeout(timer);
        sleepers.delete(wake);
        resolve();
      };
      const timer = setTimeout(() => {
        sleepers.delete(wake);
        resolve();
      }, ms);
      timer.unref?.();
      sleepers.add(wake);
    });
  }

  /** @returns {void} */
  function wakeAll() {
    for (const wake of [...sleepers]) wake();
  }

  /** @param {string} chatId @returns {Map<string, { options: { label: string, data: string }[], expiresAt: number, revision: number }>} */
  function pendingOf(chatId) {
    const existing = pending.get(chatId);
    if (existing !== undefined) return existing;
    /** @type {Map<string, { options: { label: string, data: string }[], expiresAt: number, revision: number }>} */
    const created = new Map();
    pending.set(chatId, created);
    return created;
  }

  /** 清掉过期条目（每次交互 + 定时器都做一次，避免无界增长）。 @returns {number} */
  function pruneExpired() {
    const now = clock.now();
    let removed = 0;
    for (const [chatId, entries] of pending) {
      for (const [code, entry] of entries) {
        if (entry.expiresAt <= now) {
          entries.delete(code);
          removed += 1;
        }
      }
      if (entries.size === 0) pending.delete(chatId);
    }
    return removed;
  }

  /**
   * 分配请求短号：审批用 A、提问用 Q，形状是 `<prefix><epoch>-<seq>`（如 `A1-1`、`Q2-3`）。
   *
   * 不能用从 1 递增的 A1/A2：进程重启后计数器归零，迟到的旧回复会误命中新审批。
   * epoch 从持久计数器单调 +1（见 choice-epoch.js），新进程分配的短号与历史**永不重叠**；
   * seq 在同一进程内递增并查重。
   * @param {import('@junjiangao/channel-core').Button[][] | undefined} buttons
   * @returns {string}
   */
  function allocateCode(buttons) {
    if (epoch < 1) throw new Error('channel-wecom: 短号需要先分配进程代次（adapter.start() 未成功完成）');
    const prefix = requestPrefixFor(buttons);
    // seq 单调递增 + 进程内查重：`<prefix><epoch>-<seq>`，例如 A1-1、Q1-2、重启后 A2-1。
    for (let attempt = 0; attempt < 64; attempt += 1) {
      seq += 1;
      const code = prefix + String(epoch) + '-' + String(seq);
      if (!isCodeInUse(code)) return code;
    }
    throw new Error('channel-wecom: 无法分配不重复的请求短号');
  }

  /** @param {string} code @returns {boolean} */
  function isCodeInUse(code) {
    for (const entries of pending.values()) {
      if (entries.has(code)) return true;
    }
    return false;
  }

  /**
   * @param {string} chatId
   * @param {string} messageId
   * @returns {string | undefined}
   */
  function codeOfMessage(chatId, messageId) {
    return codeByMessage.get(chatId)?.get(messageId);
  }

  /**
   * @param {string} chatId
   * @param {string} messageId
   * @param {string} code
   * @returns {void}
   */
  function rememberMessage(chatId, messageId, code) {
    const existing = codeByMessage.get(chatId);
    const map = existing === undefined ? new Map() : existing;
    codeByMessage.set(chatId, map);
    // 只留最近 50 条映射：多选题刷新会不断产生新消息，旧消息已经无效了。
    if (map.size > 50) {
      const oldest = map.keys().next().value;
      if (typeof oldest === 'string') map.delete(oldest);
    }
    map.set(messageId, code);
  }

  /**
   * 幂等地把一条归一化事件交给 core（一次尝试；failed 由收件箱消费者退避重试）。
   * @param {import('@junjiangao/channel-core').InboundEvent} event
   * @param {string} [recordBootId] 这条收件箱记录的入队代次（缺省/不等 ⇒ 旧代次，不解析短号）
   * @returns {Promise<import('@junjiangao/channel-core').IngestResult['status']>}
   */
  async function deliverEvent(event, recordBootId) {
    if (host === undefined) return 'failed';
    const current = host;
    if (current.deviceRequired === true) return 'denied';
    // 显式短号回复优先还原成按钮点击：审批只能通过 callback 结算。
    // 但**只认本进程代次**的记录：重启前入队的"迟到回复"绝不能命中当前待办表。
    const sameGeneration = typeof recordBootId === 'string' && recordBootId === bootId;
    const choice = event.kind === 'message' && sameGeneration ? parseChoiceReply(event.text) : undefined;
    const entries = choice === undefined ? undefined : pendingOf(event.chatId).get(choice.code);
    const picked = entries === undefined || choice === undefined ? undefined : entries.options[choice.index - 1];
    const matchedRevision = entries?.revision;
    const delivered = picked === undefined
      ? event
      : {
        channel: event.channel,
        account: event.account,
        rawId: event.rawId,
        userId: event.userId,
        chatId: event.chatId,
        ...(event.chatType === undefined ? {} : { chatType: event.chatType }),
        kind: /** @type {'callback'} */ ('callback'),
        text: '',
        callback: { id: 'wecom-' + event.rawId, data: picked.data },
        nextCursor: event.nextCursor,
        receivedAt: event.receivedAt
      };
    const result = await current.ingest(delivered, { prepareAttachments: (/** @type {any} */ accepted) => attachFiles(current, accepted) });
    // 短号只在**确认受理之后**才消耗（reviewer #3 P2）：
    // - denied：非 owner 的回复，不该让别人把 owner 的审批点掉；
    // - failed：临时失败会重投，这一条回复还没被消费；
    // - 其它（accepted/answered/command/duplicate）：已被 core 处理，可以清理。
    // 另外，回调期间若 edit() 刷新过（revision 变了，多选还在进行），保留短号供继续选择。
    if (picked !== undefined && choice !== undefined && result.status !== 'denied' && result.status !== 'failed') {
      const entriesOfChat = pendingOf(event.chatId);
      const latest = entriesOfChat.get(choice.code);
      if (latest !== undefined && latest.revision === matchedRevision) {
        entriesOfChat.delete(choice.code);
        if (entriesOfChat.size === 0) pending.delete(event.chatId);
      }
    }
    return result.status;
  }

  /**
   * 附件下载与落盘。企业微信只给 MediaId，桥接给 URL——两者都走 `downloadFile({ fileId })`。
   * @param {import('@junjiangao/channel-core').ChannelHost} current
   * @param {any} event
   * @returns {Promise<void>}
   */
  async function attachFiles(current, event) {
    for (const attachment of event.attachments ?? []) {
      if (typeof attachment.fileId !== 'string') continue;
      try {
        const file = await transport.downloadFile({ fileId: attachment.fileId });
        attachment.path = await current.saveAttachment({ name: attachment.name ?? file.name ?? 'attachment', bytes: file.bytes });
      } catch (error) {
        current.reportError(error);
        logger?.warn?.('channel-wecom: 附件下载失败（' + String(attachment.kind) + '）：' + messageOf(error));
      }
    }
  }

  /**
   * 收件箱入口：归一化 → 落盘 → 唤醒消费者。**返回即表示已落盘**。
   * @param {any} raw
   * @returns {Promise<{ ok: true, duplicate?: boolean, skipped?: boolean }>}
   */
  async function accept(raw) {
    if (!ready) {
      throw new Error('channel-wecom: 通道尚未完成启动恢复（epoch/收件箱未就绪），拒绝接收回调');
    }
    // 平台回调只证明账号；严格模式只做传输确认，不归一化、不落盘正文。
    if (host?.deviceRequired === true) return { ok: true, skipped: true };
    pruneExpired();
    const event = normalize(raw);
    if (event?.unsupported === true) {
      logger?.warn?.('channel-wecom: 忽略不支持的消息 ' + String(event.rawId));
      return { ok: true, skipped: true };
    }
    const result = inbox.enqueue({ id: event.rawId, event, bootId });
    if (result.duplicate) logger?.info?.('channel-wecom: 重复事件 ' + event.rawId + ' 已忽略');
    return { ok: true, ...(result.duplicate ? { duplicate: true } : {}) };
  }

  /** 向后兼容的别名（占位符轮询与测试用）。 @param {any} raw */
  async function feed(raw) {
    await accept(raw);
  }

  /** 串行消费一轮收件箱。 @returns {Promise<void>} */
  async function drainInbox() {
    const now = clock.now();
    for (const record of inbox.records()) {
      if (!running) return;
      const retry = retries.get(record.id);
      if (retry !== undefined && retry.nextAt > now) continue;
      let outcome;
      try {
        outcome = await deliverEvent(record.event, record.bootId);
      } catch (error) {
        host?.reportError(error);
        outcome = 'failed';
      }
      // 只有 failed 需要留在收件箱里重试；denied 已由 core 结算（收据+游标），重投也不会变成受理。
      if (outcome !== 'failed') {
        inbox.settle(record.id);
        retries.delete(record.id);
        continue;
      }
      const attempts = (retry?.attempts ?? 0) + 1;
      // 指数退避，封顶 60s：临时故障会自己恢复，持久故障也不会把队列刷爆。
      const backoff = Math.min(60000, 1000 * 2 ** Math.min(attempts, 6));
      retries.set(record.id, { attempts, nextAt: clock.now() + backoff });
      logger?.warn?.('channel-wecom: 收件箱事件 ' + record.id + ' 提交失败（第 ' + String(attempts) + ' 次），' + String(backoff) + 'ms 后重试');
    }
  }

  /** @returns {Promise<void>} */
  async function runConsumer() {
    while (running) {
      try {
        await drainInbox();
      } catch (error) {
        host?.reportError(error);
        logger?.error?.('channel-wecom: 收件箱消费循环出错：' + messageOf(error));
      }
      if (!running) break;
      await nap(pollIntervalMs);
    }
  }

  /**
   * 占位符模式：轮询 inbox.jsonl，把每条都放进同一个持久化收件箱（与真实回调同一路径）。
   * @param {() => Promise<any[]>} pull
   * @returns {Promise<void>}
   */
  async function runPullLoop(pull) {
    while (running) {
      try {
        const batch = await pull();
        if (!running) break;
        for (const item of batch) {
          if (!running) break;
          await accept(item);
        }
        host?.reportPoll(clock.now());
      } catch (error) {
        host?.reportError(error);
        logger?.error?.('channel-wecom: 占位符轮询失败：' + messageOf(error));
      }
      if (!running) break;
      await nap(pollIntervalMs);
    }
  }

  const textBudget = Math.max(32, maxTextBytes);
  // 为核心追加的「（序号/总数）\n」预留空间；极小预算仍由发送端按平台上限兜底。
  /** @param {string} text @param {number} [limit] */
  function splitFinal(text, limit = Infinity) {
    const bytes = transport.openReply ? Math.min(20480, textBudget) : textBudget;
    if (text.length <= limit && Buffer.byteLength(text) <= bytes) return [text];
    return splitTextByBytes(text, bytes - 32, limit);
  }

  /** 非终稿（如带编号的交互）渲染后仍可能跨条；只要发出了部分内容，就不能整条重试。
   * @param {string} chatId @param {string} text @param {boolean} [proactive] */
  async function sendRendered(chatId, text, proactive) {
    let lastId = '';
    try {
      for (const chunk of splitTextByBytes(text, textBudget)) {
        lastId = receiptId(await transport.sendMessage({ chatId, text: chunk, ...(proactive ? { proactive: true } : {}) }));
      }
    } catch (error) {
      if (lastId) throw Object.assign(Error('企业微信长消息部分已送达，请核对'), { published: 'unknown' });
      throw error;
    }
    if (!lastId) throw Object.assign(Error('企业微信不接受空正文'), { published: 'no' });
    return lastId;
  }

  /**
   * @param {{ chatId: string }} chat
   * @param {string} text
   * @param {{ buttons?: import('@junjiangao/channel-core').Button[][], proactive?:boolean }} [options]
   * @returns {Promise<{ messageId: string }>}
   */
  async function send(chat, text, options = {}) {
    pruneExpired();
    const code = options.buttons === undefined || options.buttons.length === 0 ? undefined : allocateCode(options.buttons);
    const rendered = renderOutgoing(text, options.buttons, code === undefined ? {} : { code });
    const messageId = await sendRendered(chat.chatId, rendered.text, options.proactive);
    // 只有**送达之后**才登记短号：发送失败时用户根本没看到这条请求，登记会留下点不中的幽灵条目。
    if (code !== undefined && rendered.options.length > 0) {
      pendingOf(chat.chatId).set(code, { options: rendered.options, expiresAt: clock.now() + requestTtlMs, revision: 1 });
      rememberMessage(chat.chatId, messageId, code);
    }
    return { messageId };
  }

  /**
   * 企业微信没有编辑消息的 API；core 通过 `capabilities.edit = false` 本来就不会调用这里。
   * 万一被调用，就补发一条新消息而不是静默吞掉内容。
   * @param {{ chatId: string }} chat
   * @param {string} _messageId 平台消息 id（忽略）
   * @param {string} text
   * @param {{ buttons?: import('@junjiangao/channel-core').Button[][], proactive?:boolean }} [options]
   * @returns {Promise<'ok' | 'unchanged'>}
   */
  async function edit(chat, _messageId, text, options = {}) {
    pruneExpired();
    const buttons = options.buttons;
    if (buttons === undefined || buttons.length === 0) {
      const plain = renderOutgoing(text, undefined);
      if (plain.text.trim() === '') return 'unchanged';
      await sendRendered(chat.chatId, plain.text, options.proactive);
      return 'ok';
    }
    // 多选题重绘（core 的 questions.redrawQuestion 走这条路）：必须**沿用同一个短号**，
    // 否则用户刚记下的编号在刷新后就失效了。短号已过期/已被消费时重新分配。
    const remembered = codeOfMessage(chat.chatId, _messageId);
    const pendingEntries = pendingOf(chat.chatId);
    const code = remembered !== undefined && pendingEntries.has(remembered) ? remembered : allocateCode(buttons);
    const rendered = renderOutgoing(text, buttons, { code });
    const lastId = await sendRendered(chat.chatId, rendered.text, options.proactive);
    // 刷新选项与过期时间：用户接下来仍用同一个短号继续选/提交。
    // revision +1：正在处理的那次 ingest 返回后据此判断"回调期间被刷新过"，从而不删短号。
    const previous = pendingOf(chat.chatId).get(code);
    pendingOf(chat.chatId).set(code, {
      options: rendered.options,
      expiresAt: clock.now() + requestTtlMs,
      revision: (previous?.revision ?? 0) + 1
    });
    rememberMessage(chat.chatId, lastId, code);
    return 'ok';
  }

  /**
   * @param {{ chatId: string }} chat
   * @param {{ path: string, caption?: string, proactive?:boolean, sha256?:string }} input
   * @returns {Promise<{ messageId: string }>}
   */
  async function sendDocument(chat, { path, caption, proactive, sha256 }) {
    if (transport.sendDocument === undefined) throw new Error('channel-wecom: 此传输不支持发送文件');
    const sent = await transport.sendDocument({ chatId: chat.chatId, path, ...(sha256 ? { sha256 } : {}), ...(caption === undefined ? {} : { caption }), ...(proactive === true ? { proactive: true } : {}) });
    return { messageId: receiptId(sent) };
  }

  /** @returns {Promise<{ ok: boolean, detail?: string }>} */
  async function probe() {
    return await transport.probe();
  }

  /**
   * @param {import('@junjiangao/channel-core').ChannelHost} registered
   * @returns {Promise<void>}
   */
  async function start(registered) {
    host = registered;
    // 顺序刻意固定：先拿代次（失败即拒绝启动），再加载收件箱（失败同样拒绝启动）。
    // 两步都成功后才 `ready = true` —— 在此之前 accept() 一律抛错，回调入口不会回 200。
    epoch = bumpEpoch(inbox.dir);
    if (epoch > 1) logger?.info?.('channel-wecom: 进程代次 epoch=' + String(epoch) + '（短号形如 A' + String(epoch) + '-1）');
    const loaded = inbox.load();
    ready = true;
    running = true;
    if (loaded.pending > 0) {
      logger?.info?.('channel-wecom: 收件箱中有 ' + String(loaded.pending) + ' 条未结算事件，继续消费（进程重启恢复）');
    }
    void probe().then((result) => registered.reportHealth({ ok: result.ok, ...(result.detail === undefined ? {} : { detail: result.detail }) }));
    consumerLoop = runConsumer();
    if (registered.deviceRequired !== true && typeof transport.pull === 'function') pullLoop = runPullLoop(transport.pull);
    pruneTimer = setInterval(() => {
      const removed = pruneExpired();
      if (removed > 0) logger?.info?.('channel-wecom: 清理了 ' + String(removed) + ' 条过期的请求短号');
    }, 60000);
    pruneTimer.unref?.();
    await Promise.resolve();
  }

  function pause() {ready=false;running=false;if(pruneTimer)clearInterval(pruneTimer);wakeAll();}
  /** @returns {Promise<void>} */
  async function stop() {
    pause();
    transport.stop?.();
    if (pruneTimer !== undefined) clearInterval(pruneTimer);
    pruneTimer = undefined;
    wakeAll();
    await consumerLoop;
    await pullLoop;
    consumerLoop = undefined;
    pullLoop = undefined;
  }

  return {
    id,
    account,
    pause,
    prepareAttachments:attachFiles,
    // core 据此决定"不流式编辑、只发终稿"，以及按钮不当键盘渲染。
    capabilities: { edit: false, buttons: false, typing: false, documentRetry: transport.id === 'wecom' || transport.id === 'bot' },
    transport,
    splitFinal,
    ...(transport.openReply === undefined ? {} : { openReply: transport.openReply }),
    start,
    stop,
    send,
    edit,
    ...(transport.sendDocument === undefined ? {} : { sendDocument }),
    probe,
    accept,
    feed,
    /**
     * 仅供测试/诊断：该聊天当前待办的请求短号。
     * @param {string} chatId
     * @returns {{ code: string, options: { label: string, data: string }[], expiresAt: number }[]}
     */
    pendingFor(chatId) {
      const entries = pending.get(chatId);
      if (entries === undefined) return [];
      return [...entries.entries()].map(([code, entry]) => ({ code, options: entry.options, expiresAt: entry.expiresAt, revision: entry.revision }));
    },
    /** 本进程代次（测试/诊断用）。 @returns {string} */
    get bootId() {
      return bootId;
    },
    /** 启动恢复是否完成（epoch + 收件箱）；未完成前不接受入站。 @returns {boolean} */
    get ready() {
      return ready;
    },
    /** @returns {number} */
    pendingCount() {
      let total = 0;
      for (const entries of pending.values()) total += entries.size;
      return total;
    },
    /** 测试用：立即跑一轮收件箱消费。 @returns {Promise<void>} */
    async drain() {
      await drainInbox();
    }
  };
}

/** @param {unknown} error @returns {string} */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}
