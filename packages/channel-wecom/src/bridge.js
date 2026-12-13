import { timingSafeEqual } from 'node:crypto';

/** The bridge consumes a temporary local path on file sends. Never send it to a
 * remote origin or follow redirects. One endpoint and key per Connector.
 * @param {string} raw @param {string | undefined} key */
export function bridgeOptions(raw, key) {
  const endpoint = URL.parse(raw);
  if (!endpoint || !['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password ||
      !['127.0.0.1','[::1]','localhost'].includes(endpoint.hostname)) throw Error('桥接地址必须是本机 HTTP(S) 地址');
  if (key !== undefined && typeof key !== 'string') throw Error('桥接密钥无效');
  return {endpoint, key:key?.trim() || ''};
}

/** @param {import('node:http').IncomingMessage} req @param {string} key */
export function acceptsBridge(req, key) {
  if (req.socket.remoteAddress !== '127.0.0.1') return false;
  if (!key) return true;
  const supplied = req.headers['x-bridge-key'] ?? req.headers.authorization?.replace(/^Bearer\s+/iu, '');
  if (typeof supplied !== 'string') return false;
  const expected = Buffer.from(key), actual = Buffer.from(supplied);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/** @param {any} input @returns {import('./normalize.js').WecomMessage | undefined} */
export function normalizeBridge(input) {
  if (typeof input?.userId !== 'string' || !input.userId || typeof input.id !== 'string' || !input.id) return;
  const chatId = typeof input.chatId === 'string' && input.chatId || input.userId;
  /** @type {import('./normalize.js').Resource[]} */
  const attachments = [];
  const transcribedAudio = [];
  const text = [typeof input.text === 'string' ? input.text : ''];
  for (const item of Array.isArray(input.attachments) ? input.attachments : []) {
    const kind = item?.kind === 'photo' ? 'img' : item?.kind === 'video' ? 'video' : item?.kind === 'document' ? 'file'
      : item?.kind === 'audio' || item?.kind === 'voice' ? 'audio' : undefined;
    if (!kind || typeof item.url !== 'string' || !item.url) continue;
    attachments.push({fileId:item.url, kind, name:typeof item.name === 'string' ? item.name : undefined});
    if (typeof item.transcript === 'string' && item.transcript.trim()) {
      text.push(item.transcript.trim());
      if (kind === 'audio') transcribedAudio.push(attachments.length);
    }
  }
  if (!attachments.length && !text[0].trim()) return;
  return {id:input.id, sender:{id:input.userId}, chat:{id:chatId,type:'direct'},
    ...(transcribedAudio.length ? {referrer:{transcribedAudio}} : {}),
    text:text.filter(Boolean).join('\n'), attachments, time:Date.now()};
}

/** @param {ReturnType<typeof bridgeOptions>} bridge @param {number} timeout
 * @param {typeof fetch} [request] */
export function createBridgeTransport({endpoint,key}, timeout, request = globalThis.fetch) {
  const lifetime = new AbortController();
  const headers = key ? {authorization:'Bearer ' + key} : {};
  const signal = () => AbortSignal.any([lifetime.signal, AbortSignal.timeout(timeout)]);
  /** @param {object} body */
  async function post(body) {
    const result = await request(endpoint, {method:'POST', body:JSON.stringify(body), signal:signal(),
      headers:{...headers, 'content-type':'application/json'}, redirect:'error'});
    if (!result.ok) {
      await result.body?.cancel();
      throw Object.assign(Error('桥接发送失败'), {published:result.status >= 400 && result.status < 500 ? 'no' : 'unknown'});
    }
    const receipt = /** @type {any} */ (await result.json());
    const id = receipt?.id;
    if (receipt?.ok === false || !(typeof id === 'string' && id.trim() || Number.isSafeInteger(id))) {
      throw Object.assign(Error('桥接送达未知'), {published:'unknown'});
    }
    return {message_id:String(id)};
  }
  return {
    stop() { lifetime.abort(); },
    /** @param {{chatId:string,text:string}} params */
    sendMessage({chatId,text}) { return post({kind:'text',chatId,text}); },
    /** @param {{chatId:string,path:string}} params */
    sendDocument({chatId,path}) { return post({kind:'file',chatId,path}); },
    /** @param {{fileId:string}} resource */
    async downloadFile({fileId}) {
      const url = new URL(fileId);
      if (url.origin !== endpoint.origin || url.username || url.password) throw Error('不支持跨站桥接附件');
      const response = await request(url, {headers, signal:signal(), redirect:'error'});
      if (!response.ok || !response.body) throw Error('桥接附件不可用');
      const chunks = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > 32 * 1024 * 1024) throw Error('桥接附件超过限制');
        chunks.push(chunk);
      }
      return {bytes:Buffer.concat(chunks), mime:response.headers.get('content-type') || undefined};
    }
  };
}
