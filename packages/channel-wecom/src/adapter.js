import { choiceFrom, renderOutgoing, splitTextByBytes } from './render.js';

/**
 * 企业微信/微信适配器（设计文档 §8）。
 *
 * 与 channel-telegram 的差别集中在三处，都源于平台能力：
 * 1. **不能编辑消息**：\`capabilities.edit = false\`，core 因此不走流式草稿，只在回合结束时发终稿；
 * 2. **没有 inline keyboard**：按钮翻成编号列表，用户回一个数字由本适配器还原成 callback；
 * 3. **文本上限 2048 字节**：超长终稿在这里再切一次（core 已按字符切过，这里按字节兜底）。
 *
 * 它同样不做去重、路由、账本、限速——那些在 core。
 *
 * @param {object} options
 * @param {string} [options.id]
 * @param {string} [options.account]
 * @param {import('./transport.js').WecomTransport} options.transport
 * @param {number} [options.maxTextBytes]
 * @param {number} [options.pollIntervalMs]
 * @param {{ now: () => number }} [options.clock]
 * @param {{ info?: (m: string) => void, warn?: (m: string) => void, error?: (m: string) => void }} [options.logger]
 * @param {(raw: any) => any} options.normalize 把原始载荷翻成 InboundEvent（wecom 字段或简化 JSON）
 * @returns {any} 满足 ChannelAdapter 契约的适配器
 */
export function createWecomAdapter({
  id = 'wecom',
  account = 'default',
  transport,
  maxTextBytes = 2048,
  pollIntervalMs = 500,
  clock = { now: () => Date.now() },
  logger,
  normalize
}) {
  /** @type {import('@junjiangao/channel-core').ChannelHost | undefined} */
  let host;
  let running = false;
  /** @type {Promise<void> | undefined} */
  let loop;
  /**
   * 每个聊天最后一次带选项的消息：\`chatId → { label, data }[]\`。
   * 只放内存：重启后旧编号就不再是按钮（core 侧的提问/审批本来也会过期）。
   * @type {Map<string, { label: string, data: string }[]>}
   */
  const choiceByChat = new Map();

  /**
   * 幂等地把一条归一化事件交给 core；失败重试两次再放弃。
   *
   * 企业微信回调**没有游标可回退**（不像 Telegram 的长轮询 offset），所以这里的重试
   * 是唯一的重投机会：第一次失败往往是会话刚被回收、瞬时不可用这类可恢复错误。
   * @param {import('@junjiangao/channel-core').InboundEvent} event
   * @returns {Promise<void>}
   */
  async function ingest(event) {
    if (host === undefined) return;
    const current = host;
    // 数字回复优先还原成按钮点击：审批只能通过 callback 结算（文本回复会被当成普通消息）。
    const options = choiceByChat.get(event.chatId) ?? [];
    const data = event.kind === 'message' ? choiceFrom(options, event.text) : undefined;
    const delivered = data === undefined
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
        callback: { id: 'wecom-' + event.rawId, data },
        nextCursor: event.nextCursor,
        receivedAt: event.receivedAt
      };

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const result = await current.ingest(delivered, { prepareAttachments: (/** @type {any} */ accepted) => attachFiles(current, accepted) });
      if (result.status !== 'failed') return;
      logger?.warn?.('channel-wecom: 入站提交失败（第 ' + String(attempt + 1) + ' 次）：' + String(result.error));
      // 最后一次失败后不再等：等了也没人会重投，只会让"放弃"晚一点被看见。
      if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 200 * (attempt + 1)));
    }
    current.reportError(new Error('channel-wecom: 入站提交连续失败，消息已丢弃（平台无回退游标）'));
  }

  /**
   * 附件下载与落盘。企业微信只给 MediaId，桥接给 URL——两者都通过 \`downloadFile({ fileId })\` 取。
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
   * 收到原始载荷（服务端或占位符轮询都可能调用）。
   * @param {any} raw
   * @returns {Promise<void>}
   */
  async function feed(raw) {
    if (host === undefined) return;
    const event = normalize(raw);
    if (event?.unsupported === true) {
      logger?.warn?.('channel-wecom: 忽略不支持的消息 ' + String(event.rawId));
      return;
    }
    await ingest(event);
  }

  /**
   * @param {{ chatId: string }} chat
   * @param {string} text
   * @param {{ buttons?: import('@junjiangao/channel-core').Button[][] }} [options]
   * @returns {Promise<{ messageId: string }>}
   */
  async function send(chat, text, options = {}) {
    const rendered = renderOutgoing(text, options.buttons);
    // 记住这一轮的选项：用户接下来回的数字要还原成哪次点击。
    choiceByChat.set(chat.chatId, rendered.options);
    // 不再给分条加 "（2/3）" 前缀：那会突破平台字节上限，也让"一条回复=一条消息"更难核对。
    // core 自己分条时已经带了编号，这里的切分纯粹是传输层的兜底。
    const chunks = splitTextByBytes(rendered.text, maxTextBytes);
    /** @type {string[]} */
    const ids = [];
    for (const chunk of chunks) {
      const sent = await transport.sendMessage({ chatId: chat.chatId, text: chunk });
      ids.push(String(sent.message_id));
    }
    return { messageId: ids.at(-1) ?? '' };
  }

  /**
   * 企业微信没有编辑消息的 API；core 通过 \`capabilities.edit = false\` 本来就不会调用这里。
   * 保留实现是为了让契约完整：万一被调用，就补发一条新消息，而不是静默吞掉内容。
   * @param {{ chatId: string }} chat
   * @param {string} _messageId 平台消息 id（企业微信没有编辑能力，这里忽略）
   * @param {string} text
   * @param {{ buttons?: import('@junjiangao/channel-core').Button[][] }} [options]
   * @returns {Promise<'ok' | 'unchanged'>}
   */
  async function edit(chat, _messageId, text, options = {}) {
    const rendered = renderOutgoing(text, options.buttons);
    if (rendered.text.trim() === '') return 'unchanged';
    const chunks = splitTextByBytes(rendered.text, maxTextBytes);
    for (const chunk of chunks) await transport.sendMessage({ chatId: chat.chatId, text: chunk });
    return 'ok';
  }

  /**
   * @param {{ chatId: string }} chat
   * @param {{ path: string, caption?: string }} input
   * @returns {Promise<{ messageId: string }>}
   */
  async function sendDocument(chat, { path, caption }) {
    const sent = await transport.sendDocument({ chatId: chat.chatId, path, ...(caption === undefined ? {} : { caption }) });
    return { messageId: String(sent.message_id) };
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
    running = true;
    void probe().then((result) => registered.reportHealth({ ok: result.ok, ...(result.detail === undefined ? {} : { detail: result.detail }) }));
    if (typeof transport.pull === 'function') loop = runPullLoop(transport.pull);
    await Promise.resolve();
  }

  /** @returns {Promise<void>} */
  async function stop() {
    running = false;
    await loop;
    loop = undefined;
  }

  /**
   * 占位符模式：轮询 inbox.jsonl。真实模式由 HTTP 服务推送（见 server.js）。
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
          await feed(item);
        }
        host?.reportPoll(clock.now());
      } catch (error) {
        host?.reportError(error);
        logger?.error?.('channel-wecom: 占位符轮询失败：' + messageOf(error));
      }
      if (!running) break;
      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    }
  }

  return {
    id,
    account,
    // core 据此决定"不流式编辑、只发终稿"，以及是否把按钮当键盘渲染。
    capabilities: { edit: false, buttons: false, typing: false },
    transport,
    start,
    stop,
    send,
    edit,
    sendDocument,
    probe,
    feed,
    /** 仅供测试/诊断：当前聊天记住的选项。 @returns {{ label: string, data: string }[]} */
    choicesFor: (/** @type {string} */ chatId) => choiceByChat.get(chatId) ?? []
  };
}

/** @param {unknown} error @returns {string} */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}
