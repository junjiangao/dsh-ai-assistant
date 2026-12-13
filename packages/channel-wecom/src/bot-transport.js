import { randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { bindUpgradeHandler, createProxyFetch, createProxyUpgradeDispatcher } from '@junjiangao/channel-core';
import { createBotReply } from './bot-reply.js';
import { botAttachment, downloadBotFile, uploadBotFile } from './bot-media.js';

const CALLBACKS = new Set(['aibot_msg_callback', 'aibot_callback']);

// 企业微信接受 RFC 6455 的基本握手。Node 的默认 Fetch 握手附带一组浏览器请求头，
// 会被该端点拒绝。只定制 HTTP 升级，帧解析和 Accept 校验仍由 Node WebSocket 完成。
const botDispatcher = {
  dispatch(/** @type {any} */ options, /** @type {any} */ handler) {
    const url = new URL(options.path, options.origin);
    const request = url.protocol === 'https:' ? httpsRequest : httpRequest;
    const req = request(url, { method: 'GET', headers: {
      Connection: 'Upgrade',
      Upgrade: 'websocket',
      'Sec-WebSocket-Key': options.headers['sec-websocket-key'],
      'Sec-WebSocket-Version': '13'
    } });
    const bridge = bindUpgradeHandler(handler, (error) => req.destroy(error));
    req.once('upgrade', (response, socket, head) => {
      if (head.length > 0) socket.unshift(head);
      bridge.upgrade(response, socket);
    });
    req.once('response', (response) => {
      response.destroy();
      bridge.error(new Error('WebSocket upgrade HTTP ' + String(response.statusCode)));
    });
    req.once('error', (error) => bridge.error(error));
    req.end();
    return true;
  }
};

/**
 * @param {any} frame
 * @param {string} account
 * @param {string} [channel] 适配器 id（即实例名）。core 按它索引 stores 与 owners，
 *   多实例下必须区分，否则所有实例会共用 `wecom` 这一个命名空间。
 * @returns {import('@junjiangao/channel-core').InboundEvent | undefined}
 */
export function normalizeWecomBotMessage(frame, account, channel = 'wecom') {
  const body = frame?.body;
  const userId = typeof body?.from?.userid === 'string' ? body.from.userid : '';
  const messageId = body?.msgid;
  const rawId = messageId ?? frame?.headers?.req_id;
  const group = body?.chattype === 'group';
  const chatId = typeof body?.chatid === 'string' && body.chatid !== '' ? body.chatid : group ? '' : userId;
  const plain = body?.text?.content ?? body?.voice?.content;
  const mixed = body?.mixed?.msg_item;
  const text = Array.isArray(mixed)
    ? mixed.map((item) => typeof item?.text?.content === 'string' ? item.text.content : '').filter(Boolean).join('\n')
    : typeof plain === 'string' ? plain : '';
  const attachments = (Array.isArray(mixed) ? mixed.slice(0, 16) : [body]).map(botAttachment).filter((item) => item !== undefined);
  if (!userId || !chatId || typeof rawId !== 'string' || !rawId || (!text.trim() && attachments.length === 0)) return undefined;
  const prefix = group ? /^(?:@[^\s@]+\s+){1,16}/u.exec(text)?.[0] : undefined;
  const groupMentions = prefix?.trim().split(/\s+/u).map((name) => name.slice(1));
  const receivedAt = Date.now();
  return { channel, account, rawId, userId, chatId, chatType: group ? 'group' : 'private',
    kind: 'message', text: prefix === undefined ? text : text.slice(prefix.length), nextCursor: receivedAt, receivedAt,
    ...(groupMentions === undefined ? {} : { groupMentions }),
    ...(group && typeof messageId === 'string' ? { groupMessageId: messageId } : {}),
    ...(attachments.length === 0 ? {} : { attachments }) };
}

/**
 * 智能机器人通过订阅回执确认连接，出站消息也以对应 req_id 的回执为准。
 * @param {object} options
 * @param {import('./config.js').WecomConfig} options.config
 * @param {typeof WebSocket} [options.WebSocketImpl]
 * @param {number} [options.heartbeatMs]
 * @param {typeof fetch} [options.fetchImpl]
 * @param {()=>import('@junjiangao/channel-core').NativeReply['mode']} [options.replyMode]
 * @param {()=>boolean} [options.showThinking]
 * @param {import('./bot-reply.js').Timing} [options.replyTiming]
 */
export function createWecomBotTransport({
  config, WebSocketImpl = WebSocket, heartbeatMs = 30000, fetchImpl,
  replyMode = () => config.streaming ?? 'off', showThinking = () => config.showThinking ?? true, replyTiming
}) {
  // 长连接走 CONNECT 隧道（dispatcher），媒体下载走 HTTP 代理（fetch）；
  // 未配置代理时两者都退回原实现，行为与改造前一致。
  const doFetch = fetchImpl ?? createProxyFetch(config.proxy);
  const dispatcher = createProxyUpgradeDispatcher(config.proxy, botDispatcher);
  /** @type {WebSocket | undefined} */
  let socket;
  let subscribed = false;
  let running = false;
  let backoff = 1000;
  /** @type {NodeJS.Timeout | undefined} */
  let reconnect;
  /** @type {NodeJS.Timeout | undefined} */
  let heartbeat;
  /** @type {NodeJS.Timeout | undefined} */
  let deadline;
  /** @type {(event: import('@junjiangao/channel-core').InboundEvent) => Promise<unknown>} */
  let accept;
  /** @type {(health: {ok: boolean, detail: string}) => void} */
  let report;
  /** @type {Map<string, { resolve: (value: {id:string,body?:any}) => void, reject: (error: Error) => void, timer: NodeJS.Timeout }>} */
  const awaiting = new Map();
  /** @type {Map<string, string>} */
  const groupReplies = new Map();
  /** @type {Map<string,{ws:WebSocket,reqId:string,event:import('@junjiangao/channel-core').InboundEvent}>} */
  const requests = new Map();
  /** @type {Map<string,Promise<string>>} */
  const responses = new Map();
  // 同一 req_id 的超时回执可能迟到，禁止把旧回执分配给下一帧。
  /** @type {Set<string>} */
  const uncertain = new Set();
  /** @type {Map<string, Promise<unknown>>} */
  const sends = new Map();
  const allowed = new Set(config.allowedUsers);

  /** @param {string} detail */
  function disconnect(detail) {
    clearTimeout(deadline);
    clearInterval(heartbeat);
    const old = socket;
    socket = undefined;
    subscribed = false;
    groupReplies.clear();
    requests.clear();
    responses.clear();
    uncertain.clear();
    for (const item of awaiting.values()) {
      clearTimeout(item.timer);
      item.reject(unknownAck('channel-wecom: ' + detail));
    }
    awaiting.clear();
    old?.close();
    report?.({ ok: false, detail });
    if (!running || reconnect !== undefined) return;
    reconnect = setTimeout(() => {
      reconnect = undefined;
      connect();
    }, backoff);
    reconnect.unref();
    backoff = Math.min(backoff * 2, 30000);
  }

  /** @param {WebSocket} ws @param {string} cmd @param {object} body @param {string} [id] @param {number} [timeout] @returns {Promise<{id:string,body?:any}>} */
  function request(ws, cmd, body, id = randomUUID(), timeout = config.timeoutMs) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        awaiting.delete(id);
        reject(unknownAck('channel-wecom: 等待 ' + cmd + ' 回执超时'));
      }, timeout);
      timer.unref();
      awaiting.set(id, { resolve, reject, timer });
      try {
        ws.send(JSON.stringify({ cmd, headers: { req_id: id }, body }));
      } catch (error) {
        clearTimeout(timer);
        awaiting.delete(id);
        reject(error);
      }
    });
  }

  /** @param {unknown} data */
  function receive(data) {
    const text = typeof data === 'string' ? data : data instanceof ArrayBuffer ? Buffer.from(data).toString('utf8') : '';
    let frame;
    try { frame = JSON.parse(text); } catch { return; }
    const cmd = frame?.cmd;
    const id = frame?.headers?.req_id;
    if (CALLBACKS.has(cmd)) {
      const event = subscribed ? normalizeWecomBotMessage(frame, config.account, config.instance) : undefined;
      if (event === undefined || !allowed.has(event.userId)) return;
      if (socket !== undefined && typeof id === 'string' && id !== '' && !requests.has(event.rawId)) {
        requests.set(event.rawId, { ws: socket, reqId: id, event });
        const oldest = requests.keys().next().value;
        if (requests.size > 2048 && oldest !== undefined) requests.delete(oldest);
      }
      if (event.chatType === 'group' && typeof id === 'string') {
        groupReplies.delete(event.chatId);
        groupReplies.set(event.chatId, id);
        const oldest = groupReplies.keys().next().value;
        if (groupReplies.size > 512 && oldest !== undefined) groupReplies.delete(oldest);
      }
      void accept(event).catch(() => report({ ok: false, detail: '智能机器人消息写入收件箱失败' }));
      return;
    }
    if (cmd === 'aibot_event_callback') {
      if ((frame?.body?.event?.eventtype ?? frame?.body?.event_type) === 'disconnected_event') {
        running = false;
        disconnect('智能机器人连接被替换，请检查是否运行了另一实例');
      }
      return;
    }
    const item = awaiting.get(id);
    if (item === undefined || typeof frame?.errcode !== 'number') return;
    awaiting.delete(id);
    clearTimeout(item.timer);
    if (frame.errcode === 0) item.resolve({ id, body: frame.body });
    else {
      const error = new Error('channel-wecom: 智能机器人接口错误 ' + String(frame.errcode));
      // 平台用错误码明确回了"没做成"：这条消息没有发出去，core 可以安全重发。
      // 限流（846607）另带 retryAfterMs，交给限速器重排队。
      Object.assign(error, { published: /** @type {const} */ ('no') });
      if (frame.errcode === 846607) Object.assign(error, { code: 'WECOM_RATE_LIMITED', retryAfterMs: 2000 });
      item.reject(error);
    }
  }

  function connect() {
    let ws;
    try { ws = new WebSocketImpl(config.bot.url, /** @type {any} */ ({ dispatcher })); }
    catch { disconnect('智能机器人连接建立失败'); return; }
    socket = ws;
    ws.binaryType = 'arraybuffer';
    deadline = setTimeout(() => disconnect('智能机器人连接超时'), config.timeoutMs);
    deadline.unref();
    ws.addEventListener('message', (event) => { if (socket === ws) receive(event.data); });
    ws.addEventListener('error', () => { if (socket === ws) disconnect('智能机器人连接错误'); });
    ws.addEventListener('close', () => { if (socket === ws) disconnect('智能机器人连接关闭'); });
    ws.addEventListener('open', () => {
      if (socket !== ws) return;
      clearTimeout(deadline);
      void request(ws, 'aibot_subscribe', { bot_id: config.bot.id, secret: config.bot.secret }).then(() => {
        if (socket !== ws) return;
        subscribed = true;
        backoff = 1000;
        report({ ok: true, detail: '智能机器人长连接已订阅' });
        heartbeat = setInterval(() => {
          void request(ws, 'ping', {}).catch(() => { if (socket === ws) disconnect('智能机器人心跳失败'); });
        }, heartbeatMs);
        heartbeat.unref();
      }).catch((error) => { if (socket === ws) disconnect(error.message); });
    });
  }

  /** @param {WebSocket} ws @param {string} reqId @param {object} body @param {number} [limit] */
  async function respond(ws, reqId, body, limit) {
    const end = limit === undefined ? undefined : Date.now() + limit;
    const current = (responses.get(reqId) ?? Promise.resolve()).catch(() => undefined).then(async () => {
      if (socket !== ws || !subscribed) throw new Error('企微原始连接已关闭');
      if (uncertain.has(reqId)) throw unknownAck('企微原始请求仍有待核对回执');
      const remaining = end === undefined ? config.timeoutMs : end - Date.now();
      if (remaining <= 0) throw new Error('企微首帧窗口已到期');
      try { return (await request(ws, 'aibot_respond_msg', body, reqId, Math.min(remaining, config.timeoutMs))).id; }
      catch (error) {
        if (socket === ws && /** @type {any} */ (error)?.code === 'WECOM_ACK_UNKNOWN') {
          uncertain.add(reqId);
          if (uncertain.size > 4096) disconnect('过多企微回复回执待核对');
        }
        throw error;
      }
    });
    responses.set(reqId, current);
    try { return await current; }
    finally { if (responses.get(reqId) === current) responses.delete(reqId); }
  }

  /** @param {string} chatId @param {(ws:WebSocket)=>Promise<object>} build @param {boolean} [proactive] @param {boolean} [group] */
  async function send(chatId, build, proactive = false, group = groupReplies.has(chatId)) {
    const previous = sends.get(chatId);
    const operation = (previous ?? Promise.resolve()).catch(() => {}).then(async () => {
      if (socket === undefined || !subscribed) throw new Error('channel-wecom: 智能机器人长连接未就绪');
      const reply = proactive ? undefined : groupReplies.get(chatId);
      const ws = socket;
      const body = await build(ws);
      if (socket !== ws || !subscribed) throw new Error('channel-wecom: 智能机器人连接已更换');
      const message_id = reply === undefined
        ? (await request(ws, 'aibot_send_msg', { chatid: chatId, ...(group ? { chat_type: 2 } : {}), ...body })).id
        : await respond(ws, reply, body);
      return { message_id };
    });
    sends.set(chatId, operation);
    try { return await operation; }
    finally { if (sends.get(chatId) === operation) sends.delete(chatId); }
  }

  return {
    id: 'bot',
     /** @param {import('@junjiangao/channel-core').InboundEvent} event @param {boolean} queued
     * @param {Parameters<NonNullable<import('@junjiangao/channel-core').ChannelAdapter['openReply']>>[2]} [presentation] */
    openReply(event, queued, presentation) {
      const original = requests.get(event.rawId);
      if (original === undefined || original.event.chatId !== event.chatId || original.event.userId !== event.userId ||
          original.event.account !== event.account || original.event.channel !== event.channel) return undefined;
      requests.delete(event.rawId);
      return createBotReply({
        mode: presentation === undefined ? replyMode() : presentation.effectiveReply === 'final' ? 'off' : presentation.effectiveReply,
        showThinking: presentation === undefined ? showThinking() : presentation.policy.progress === 'on',
        receivedAt: original.event.receivedAt, maxBytes: config.maxTextBytes, queued, timing: replyTiming,
        active: () => socket === original.ws && subscribed,
        respond: (body, limit) => respond(original.ws, original.reqId, body, limit),
        proactive: async (text) => (await send(event.chatId, async () =>
          ({ msgtype: 'markdown', markdown: { content: text } }), true, event.chatType === 'group')).message_id
      });
    },
    /** @param {typeof accept} onInbound @param {typeof report} onHealth */
    start(onInbound, onHealth) {
      if (running || socket !== undefined) return;
      accept = onInbound;
      report = onHealth;
      running = true;
      connect();
    },
    stop() {
      running = false;
      clearTimeout(reconnect);
      reconnect = undefined;
      disconnect('智能机器人长连接已停止');
    },
    /** @param {{chatId:string,text:string,proactive?:boolean}} input */
    sendMessage({ chatId, text, proactive }) {
      return send(chatId, async () => ({ msgtype: 'markdown', markdown: { content: text } }), proactive);
    },
    /** @param {{chatId:string,path:string,proactive?:boolean,sha256?:string}} input */
    sendDocument({ chatId, path, proactive, sha256 }) {
      return send(chatId, async (ws) => {
        const mediaId = await uploadBotFile(path, (cmd, body) => {
          if (socket !== ws || !subscribed) throw new Error('channel-wecom: 上传期间智能机器人连接已更换');
          return request(ws, cmd, body);
        }, sha256);
        return { msgtype: 'file', file: { media_id: mediaId } };
      }, proactive);
    },
    /** @param {{fileId:string}} input */
    async downloadFile({ fileId }) {
      // 上传走控制通道（aibot_upload_media_*），不经过 fetch，因此代理只在下载侧生效。
      return await downloadBotFile(fileId, config.timeoutMs, doFetch);
    },
    async probe() { return { ok: subscribed, detail: subscribed ? '智能机器人长连接已订阅' : '智能机器人长连接未订阅' }; }
  };
}

/** @param {string} message */
function unknownAck(message) {
  return Object.assign(new Error(message), { code: 'WECOM_ACK_UNKNOWN', published: 'unknown' });
}
