/**
 * 通道契约（设计文档 §7.1）。
 *
 * core 不认识任何平台协议；适配器不认识路由、去重与账本。两边的唯一接缝就是这里的两个对象：
 * 适配器把平台事件归一化成 {@link InboundEvent} 交给 `host.ingest`，core 通过
 * {@link ChannelAdapter} 的 send/edit/probe 出站。
 *
 * 这是**唯一**需要实现的接口：接入 Telegram、企业微信或别处时，只需再给一个实现。
 */

/** @typedef {import('./stores.js').ChannelStores} ChannelStores */

/**
 * @typedef {object} AttachmentRef
 * @property {'photo'|'document'|'voice'|'audio'|'video'} kind
 * @property {string} [name] 原始文件名（可缺失）
 * @property {number} [size] 字节数
 * @property {string} [path] core 落盘后的本地绝对路径（由 core 填写）
 * @property {string} [fileId] 平台侧文件标识（适配器下载用，core 不解释）
 * @property {string} [transcript] 语音/音频的转写结果（由 core 的 STT 步骤填写，未启用时不存在）
 * @property {string} [transcriptError] 转写失败原因（附件仍然保留，用于向模型说明降级）
 */

/**
 * 归一化入站事件。`rawId` 是该平台事件流里的唯一标识（Telegram 用 `update_id`），
 * 收据去重与 `requestId` 幂等都靠它。
 * @typedef {object} InboundEvent
 * @property {string} [policyChatId] 只由核心在设备验证后填写，匹配部署中的物理入口策略，不用于投递
 * @property {string} channel 适配器 id，例如 `telegram`
 * @property {string} account 平台账号标识（每个适配器 ID 绑定一个账号；多账号使用不同 ID，单账号默认 `default`）
 * @property {string} rawId 平台事件唯一标识
 * @property {string} userId 发送者 id（用于白名单）
 * @property {string} chatId 会话位置
 * @property {string} [threadId] 话题/线程；General 归一化后**不设置**
 * @property {string[]} [groupMentions] 群消息前缀中的点名别名
 * @property {string} [groupMessageId] 平台消息 ID，排除连接特有的回执 ID
 * @property {string} [chatType] 平台聊天类型（private/group/supergroup/channel），仅用于诊断与门控
 * @property {boolean} [isForum] 是否 forum（Telegram 话题群），仅用于诊断与门控
 * @property {{ name?: string, preset?: string, cwd?: string, role?: string }} [topic] 话题级角色提示（适配器按平台配置填充）
 * @property {'message'|'callback'} kind
 * @property {string} text 纯文本；callback 事件为空串
 * @property {{ name: string, args: string }} [command] 若适配器已识别为命令
 * @property {boolean} [unrecognizedCommand] 平台明确标记的未知命令
 * @property {boolean} [otherBotCommand] 目标是其他机器人
 * @property {{ id: string, data: string }} [callback] 按钮回传
 * @property {AttachmentRef[]} [attachments]
 * @property {{messageId?:string, replyToBot?:string, mentions?:string[], mentionIds?:string[], senderBot?:boolean, quote?:string, forwardFrom?:string, topicName?:string, mediaGroupId?:string}} [telegram]
 * @property {string} [mediaKind] 适配器识别出的、无法转成文本或附件的消息类型（贴纸/位置/投票/服务消息…），仅用于诊断
 * @property {number | string} nextCursor 处理成功后应推进到的游标
 * @property {number} receivedAt 毫秒时间戳
 */

/**
 * 出站按钮。`data` 由适配器编码（Telegram 的 `callback_data` 上限 64 字节）。
 * @typedef {object} Button
 * @property {string} label
 * @property {string} data
 */

/**
 * @typedef {object} ChatRef
 * @property {string|null} [replyTo]
 * @property {string} chatId
 * @property {string} [threadId]
 */

/**
 * 原始入站请求对应的短期回复，只有精准关联 DSH 输入后才可投递正文。
 * @typedef {object} NativeReply
 * @property {'off'|'status'|'stream'} mode
 * @property {import('./entry-settings.js').EntryView} [presentation]
 * @property {(text:string,stage:string)=>void} update
 * @property {(text:string)=>Promise<{messageId:string}>} finish
 * @property {(text:string)=>Promise<void>} cancel
 */

/**
 * @typedef {object} ChannelAdapter
 * @property {readonly string[]} [deviceChats] 设备准入时部署指定的聊天白名单
 * @property {readonly string[]} [deviceGroups] 设备准入时部署指定的群聊白名单
 * @property {string} [connectionId] 由服务端配置确定的租户/应用或机器人标识，不能来自消息，设备模式必需
 * @property {string} id
 * @property {string} [account] 默认 default；host 只接受该账号的事件
 * @property {readonly string[]} [owners] 仅核心 owners 缺少该通道键时采纳
 * @property {(commands:Array<{name:string,description:string}>)=>Promise<number|void>} [setCommandMenu]
 * @property {{ edit?: boolean, buttons?: boolean, typing?: boolean, streaming?: boolean, documentRetry?: boolean }} [capabilities]
 *   平台能力声明；缺省视为全支持。`edit: false` 的通道（企业微信/微信）不会收到流式草稿编辑，
 *   core 只在回合结束时发一条终稿。
 * @property {(host: ChannelHost) => Promise<void>} start 开始收事件（长轮询/订阅/回调推送）
 * @property {()=>void|Promise<void>} [pause] 停止新入站并保留已受理发送
 * @property {() => Promise<void>} stop 停止收事件
 * @property {(chat: ChatRef, text: string, options?: { buttons?: Button[][], disablePreview?: boolean, markdown?: boolean, proactive?: boolean }) => Promise<{ messageId: string }>} send
 * @property {(chat: ChatRef, messageId: string, text: string, options?: { buttons?: Button[][], markdown?: boolean }) => Promise<'ok' | 'unchanged'>} edit
 * @property {(event: InboundEvent, queued:boolean, presentation?:import('./entry-settings.js').EntryView) => NativeReply | undefined | Promise<NativeReply | undefined>} [openReply]
 * @property {(chat: ChatRef, draftId: number, text: string, streamingOverride?:boolean) => Promise<boolean>} [preview] 临时预览没有终稿消息 ID，false 时回退到普通编辑
 * @property {(event:InboundEvent,view:import('./entry-settings.js').EntryView)=>Promise<boolean>} [admit]
 * @property {(event:InboundEvent)=>Promise<string|undefined>} [command]
 * @property {() => import('./entry-settings.js').EntryDefaults} [entryDefaults]
 * @property {(text: string, limit: number) => string[] | Promise<string[]>} [splitFinal] 在平台支持的边界内拆分终稿
 * @property {() => boolean} [showProgress] 每回合开始时读取，只控制临时预览中的工具进度，不进入聊天正文；「正在输入」由 typing 独立负责
 * @property {(chat: ChatRef) => Promise<void>} [typing] 回合进行中的“正在输入”（入站受理时先打一次，回合中按 typingIntervalMs 续期）；不支持时 core 跳过
 * @property {(callbackId: string, text?: string) => Promise<void>} [ackCallback]
 * @property {(chat: ChatRef, messageId: string, emoji: string|null) => Promise<void>} [react]
 *   给入站消息贴一次性表情回执（受理时贴 👀，终稿/取消时传 null 撤掉）；不支持或调用失败时 core 静默跳过
 * @property {(chat: ChatRef, input: { path: string, caption?: string, proactive?: boolean, sha256?: string }) => Promise<{ messageId: string }>} [sendDocument] 发送 `present` 产出的交付物；续发可携带原件摘要，不支持附件时 core 仅列文件名
 * @property {(chat:ChatRef,files:Array<{path:string,caption?:string}>)=>Promise<{messageId:string,messageIds:string[]}>} [sendAlbum]
 * @property {() => Promise<{ ok: boolean, detail?: string }>} probe
 */

/**
 * 入站结果。`status` 决定适配器是否需要退避重投：
 * - `accepted` / `duplicate` / `denied` / `command` / `answered`：本条已结算，继续下一事件；
 * - `failed`：**不推进游标**，适配器应退避后重投。
 * @typedef {{ status: 'accepted'|'duplicate'|'denied'|'command'|'answered'|'failed', sessionId?: string, detail?: string, error?: unknown }} IngestResult
 */

/**
 * core 交给适配器的宿主面。
 * @typedef {object} ChannelHost
 * @property {boolean} [deviceRequired] true 时不得缓存、下载或处理原始平台消息
 * @property {()=>import('@junjiangao/assistant-runtime/channel-lifecycle').ChannelSnapshot} lifecycle
 * @property {<T>(action:()=>T|Promise<T>)=>Promise<T>} withLease
 * @property {()=>Promise<void>} unregister 停收并停止适配器；幂等且不会注销同 ID 的后继注册
 * @property {(owners:readonly string[])=>Promise<void>} updateOwners 更新适配器自己的白名单；核心显式配置仍优先
 * @property {(event: InboundEvent, options?: { prepareAttachments?: (event: InboundEvent) => Promise<void> }) => Promise<IngestResult>} ingest
 * @property {{ get: () => number | string | null }} cursor 只读游标（core 负责推进）
 * @property {(next: number | string) => Promise<{ advanced: boolean }>} advanceCursor 仅用于"确定丢弃"的事件（未识别的 update 类型），不写收据
 * @property {(ts: number) => void} reportPoll 记录一次成功轮询
 * @property {(error: unknown) => void} reportError 记录最近错误（心跳/诊断可见）
 * @property {(detail: Record<string, unknown>) => void} reportHealth 适配器自报状态
 * @property {(input: { name?: string, bytes?: Uint8Array, sourcePath?: string }) => Promise<string>} saveAttachment 落盘到 `workspace/inbox/<date>/`
 * @property {string} inboxDir
 * @property {() => { inFlight: number, queueDepth: number }} stats
 * @property {{ info: (message: string) => void, warn: (message: string) => void }} log
 */

/**
 * 校验并补齐适配器给出的事件，越界内容在进入管线前就被拒绝。
 * @param {Partial<InboundEvent>} event
 * @returns {InboundEvent}
 * @throws {TypeError} 字段缺失或类型不对
 */
export function assertInboundEvent(event) {
  const required = ['channel', 'account', 'rawId', 'userId', 'chatId', 'nextCursor'];
  for (const key of required) {
    if (typeof (/** @type {Record<string, unknown>} */ (event)[key]) === 'undefined') {
      throw new TypeError(`inbound event 缺少字段 ${key}`);
    }
  }
  for (const key of ['channel', 'account', 'rawId', 'userId', 'chatId']) {
    const value = /** @type {Record<string, unknown>} */ (event)[key];
    if (typeof value !== 'string' || value.trim() === '') throw new TypeError(`inbound event 字段 ${key} 必须是非空字符串`);
  }
  if (event.threadId !== undefined && (typeof event.threadId !== 'string' || event.threadId === '')) {
    throw new TypeError('inbound event 字段 threadId 若存在必须是非空字符串');
  }
  if (event.chatType !== undefined && (typeof event.chatType !== 'string' || event.chatType === '')) {
    throw new TypeError('inbound event 字段 chatType 若存在必须是非空字符串');
  }
  if (event.isForum !== undefined && typeof event.isForum !== 'boolean') {
    throw new TypeError('inbound event 字段 isForum 若存在必须是布尔值');
  }
  if (event.mediaKind !== undefined && (typeof event.mediaKind !== 'string' || event.mediaKind === '')) {
    throw new TypeError('inbound event 字段 mediaKind 若存在必须是非空字符串');
  }
  if (event.topic !== undefined) {
    const topic = /** @type {any} */ (event.topic);
    if (topic === null || typeof topic !== 'object' || Array.isArray(topic)) {
      throw new TypeError('inbound event 字段 topic 若存在必须是对象');
    }
    for (const key of ['name', 'preset', 'cwd', 'role']) {
      if (topic[key] !== undefined && (typeof topic[key] !== 'string' || topic[key] === '')) {
        throw new TypeError(`inbound event 字段 topic.${key} 若存在必须是非空字符串`);
      }
    }
  }
  if (/** @type {string} */ (event.chatId).includes(':')) throw new TypeError('inbound event 的 chatId 不能包含 ":"（路由键用 ":" 分隔）');
  const kind = event.kind ?? 'message';
  if (kind !== 'message' && kind !== 'callback') throw new TypeError('inbound event 字段 kind 必须是 message 或 callback');
  const text = event.text ?? '';
  if (typeof text !== 'string') throw new TypeError('inbound event 字段 text 必须是字符串');
  const receivedAt = typeof event.receivedAt === 'number' ? event.receivedAt : Date.now();
  return {
    channel: /** @type {string} */ (event.channel),
    account: /** @type {string} */ (event.account),
    rawId: /** @type {string} */ (event.rawId),
    userId: /** @type {string} */ (event.userId),
    chatId: /** @type {string} */ (event.chatId),
    ...(event.threadId === undefined ? {} : { threadId: event.threadId }),
    ...(event.chatType === undefined ? {} : { chatType: event.chatType }),
    ...(event.otherBotCommand === true ? { otherBotCommand: true } : {}),
    ...(event.unrecognizedCommand === true ? { unrecognizedCommand: true } : {}),
    ...(Array.isArray(event.groupMentions) ? { groupMentions: event.groupMentions.filter((value) => typeof value === 'string').slice(0, 16) } : {}),
    ...(typeof event.groupMessageId === 'string' && event.groupMessageId.length > 0 ? { groupMessageId: event.groupMessageId } : {}),
    ...(event.isForum === true ? { isForum: true } : {}),
    ...(event.topic === undefined ? {} : { topic: { ...event.topic } }),
    ...(event.telegram === undefined ? {} : { telegram: { ...event.telegram } }),
    kind,
    text,
    ...(event.command === undefined ? {} : { command: event.command }),
    ...(event.callback === undefined ? {} : { callback: event.callback }),
    ...(event.attachments === undefined ? {} : { attachments: event.attachments }),
    ...(event.mediaKind === undefined ? {} : { mediaKind: event.mediaKind }),
    nextCursor: /** @type {number | string} */ (event.nextCursor),
    receivedAt
  };
}
