import { randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { bindUpgradeHandler, createProxyFetch, createProxyUpgradeDispatcher } from '@junjiangao/assistant-runtime/proxy';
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

/** @param {any} frame @param {import('./config.js').WecomConfig['bot']} bot
 * @returns {import('./normalize.js').WecomMessage | undefined} */
export function normalizeWecomBotMessage(frame, bot) {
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
  const prefix = group ? /^@([^\s@]+)\s+/u.exec(text) : undefined;
  const aliases = group ? /^(?:@[^\s@]+\s+){1,16}/u.exec(text)?.[0] : undefined;
  const mentions = aliases?.trim().split(/\s+/u).map(alias => alias.slice(1)) ?? [];
  const recognized = !Array.isArray(mixed) && body?.msgtype === 'voice' && text.trim() && attachments[0]?.kind === 'audio';
  const mentionsSelf = !!prefix && (prefix[1] === bot.id || prefix[1] === bot.name);
  return {
    id: rawId, ...(!messageId ? {unstableId:true} : {}), sender: { id: userId }, chat: { id: chatId, type: group ? 'group' : 'direct' },
    text: mentionsSelf ? text.slice(prefix[0].length) : text, mentionsSelf,
    ...(group || recognized ? {referrer:{
      ...(group ? {groupRouting:{mentions, ...(typeof messageId === 'string' && messageId ? {messageId} : {})}} : {}),
      ...(recognized ? {transcribedAudio:[1]} : {})
    }} : {}),
    time: Date.now(), ...(attachments.length ? { attachments } : {})
  };
}

/**
 * 智能机器人通过订阅回执确认连接，出站消息也以对应 req_id 的回执为准。
 * @param {object} options
 * @param {import('./config.js').WecomConfig} options.config
 * @param {typeof WebSocket} [options.WebSocketImpl]
 * @param {number} [options.heartbeatMs]
 * @param {typeof fetch} [options.fetchImpl]
 */
export function createWecomBotTransport({
  config, WebSocketImpl = WebSocket, heartbeatMs = 30000, fetchImpl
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
  /** @type {(event: import('./normalize.js').WecomMessage) => Promise<unknown>} */
  let accept;
  /** @type {(health: {ok: boolean, detail: string}) => void} */
  let report;
  /** @type {Map<string, { resolve: (value: {messageId?:string,body?:any}) => void, reject: (error: Error) => void, timer: NodeJS.Timeout }>} */
  const awaiting = new Map();
  // Ephemeral, per connection. A new inbound message must never redirect a
  // running turn to the most recent callback of its chat.
  /** @type {Map<string,{reqId:string,chat:string,user:string,receivedAt:number}>} */
  const callbacks = new Map();
  /** @type {Set<string>} */
  const uncertain = new Set();
  /** @param {string} detail */
  function disconnect(detail) {
    clearTimeout(deadline);
    clearInterval(heartbeat);
    const old = socket;
    socket = undefined;
    subscribed = false;
    for (const item of awaiting.values()) {
      clearTimeout(item.timer);
      item.reject(unknownAck('channel-wecom: ' + detail));
    }
    awaiting.clear();
    callbacks.clear();
    uncertain.clear();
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

  /** @param {WebSocket} ws @param {string} cmd @param {object} body @param {string} [id] @param {number} [timeout] @returns {Promise<{messageId?:string,body?:any}>} */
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
      const event = subscribed ? normalizeWecomBotMessage(frame, config.bot) : undefined;
      if (!event) return;
      const ws = socket;
      if (typeof id === 'string' && id) {
        callbacks.set('wecom:' + config.bot.id + '|' + event.id, {
          reqId:id, chat:event.chat.id, user:event.sender.id, receivedAt:event.time
        });
        if (callbacks.size > 4096) callbacks.delete(callbacks.keys().next().value ?? '');
      }
      // WS callbacks carry no HTTP-style ACK. A rejected native intake must
      // not be reported as success or reused as another chat's reply address.
      void accept(event).catch(() => {
        if (socket === ws) disconnect('原生 IM 未接收入站消息');
      });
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
    if (frame.errcode === 0) {
      // WecomTeam/aibot-node-sdk@80615b9 resolves the ACK frame by req_id.
      // It does not guarantee a message ID: the same req_id may identify an
      // entire stream and is not a receipt for any physical message.
      const value = frame.body?.msgid;
      const messageId = typeof value === 'string' && value.trim() && value !== id ? value : undefined;
      item.resolve({messageId,body:frame.body});
    } else {
      const error = new Error('channel-wecom: 智能机器人接口错误 ' + String(frame.errcode));
      // 平台用错误码明确回了"没做成"：这条消息没有发出去。
      // 限流（846607）另带 retryAfterMs。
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

  /** DSH supplies the explicit target, never reply through the last callback
   * in that chat. Only a matching platform ACK settles a write.
   * @param {string} chatId @param {boolean} group @param {(ws:WebSocket)=>Promise<object>} build */
  async function send(chatId, group, build) {
    const ws = socket;
    if (!ws || !subscribed) throw Object.assign(new Error('智能机器人长连接未就绪'), { published: 'no' });
    const body = await build(ws);
    if (socket !== ws || !subscribed) throw Object.assign(new Error('智能机器人连接已更换'), { published: 'no' });
    const ack = await request(ws, 'aibot_send_msg', { chatid: chatId, ...(group ? { chat_type: 2 } : {}), ...body });
    return { message_id: ack.messageId };
  }

  return {
    /** One original callback only; a passive reply cannot outlive its socket.
     * @param {{key:string, chat:{ref:{id:string}}, sender:{id:string}}} trigger */
    claim(trigger) {
      const ws = socket, original = callbacks.get(trigger.key);
      if (!ws || !subscribed || !original || original.chat !== trigger.chat.ref.id || original.user !== trigger.sender.id) return;
      callbacks.delete(trigger.key);
      const {reqId, receivedAt} = original;
      const id = randomUUID();
      let deadline = receivedAt + 5000;
      let started = false;
      const current = () => ws === socket && subscribed && !uncertain.has(reqId);
      const active = () => current() && Date.now() < deadline;
      return {
        active,current,
        /** @param {string} content @param {boolean} finish */
        async frame(content, finish) {
          if (!active() || awaiting.has(reqId)) throw Object.assign(Error('企微被动回复窗口不可用'), {published:'no'});
          const remaining = Math.max(1, deadline - Date.now());
          // With progress hidden, a quick final can use the original 5 s
          // callback as plain Markdown. Only a real first frame opens a stream.
          const body = !started && finish ? {msgtype:'markdown',markdown:{content}}
            : {msgtype:'stream',stream:{id,content,finish}};
          if (!started && !finish) { started = true; deadline = Date.now() + 360000; }
          try {
            const ack = await request(ws, 'aibot_respond_msg', body, reqId, Math.min(remaining, config.timeoutMs));
            return {message_id:ack.messageId};
          } catch (error) {
            if (socket === ws && /** @type {any} */ (error)?.published !== 'no') {
              uncertain.add(reqId);
              if (uncertain.size > 4096) disconnect('企微回执待核对');
            }
            throw error;
          }
        }
      };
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
    /** @param {{chatId:string,text:string,group:boolean}} input */
    sendMessage({ chatId, text, group }) {
      return send(chatId, group, async () => ({ msgtype: 'markdown', markdown: { content: text } }));
    },
    /** @param {{chatId:string,path:string,group:boolean,name?:string}} input */
    sendDocument({ chatId, path, group, name }) {
      return send(chatId, group, async (ws) => {
        const mediaId = await uploadBotFile(path, (cmd, body) => {
          if (socket !== ws || !subscribed) throw new Error('channel-wecom: 上传期间智能机器人连接已更换');
          return request(ws, cmd, body);
        }, undefined, name);
        return { msgtype: 'file', file: { media_id: mediaId } };
      });
    },
    /** @param {{fileId:string}} input */
    async downloadFile({ fileId }) {
      // 上传走控制通道（aibot_upload_media_*），不经过 fetch，因此代理只在下载侧生效。
      return await downloadBotFile(fileId, config.timeoutMs, doFetch);
    },
  };
}

/** @param {string} message */
function unknownAck(message) {
  return Object.assign(new Error(message), { code: 'WECOM_ACK_UNKNOWN', published: 'unknown' });
}
