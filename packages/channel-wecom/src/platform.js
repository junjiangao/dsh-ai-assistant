import { randomUUID } from 'node:crypto';
import { createWecomBotTransport } from './bot-transport.js';
import { resolveWecomConfig } from './config.js';
import { normalizeWecomMessage } from './normalize.js';
import { splitTextByBytes } from './render.js';
import { createInboundServer } from './server.js';
import { createWecomTransport } from './transport.js';

/**
 * One Satori adapter per native Connector identity. DSH owns admission,
 * conversations, durable intake and outbound retry policy.
 * @param {{appId:string,secret:string,options?:Parameters<typeof resolveWecomConfig>[2],
 *   emit:(message:any)=>Promise<unknown>,status:(state:'online'|'offline')=>void}} params
 * @param {{serverFactory?:typeof import('node:http').createServer,WebSocketImpl?:typeof WebSocket,fetchImpl?:typeof fetch}} [io]
 */
export function buildWecom({ appId, secret, options, emit, status }, { serverFactory, WebSocketImpl, fetchImpl } = {}) {
  const config = resolveWecomConfig(appId, secret, options);
  const bot = config.mode === 'bot' ? createWecomBotTransport({ config, WebSocketImpl, fetchImpl }) : undefined;
  const transport = bot ?? createWecomTransport({ config, fetchImpl });

  // Bot media includes a signed URL + decryption key. Only opaque handles
  // reach the DSH message, never those credentials or a request URL.
  /** @type {Map<string,import('./normalize.js').Resource>} */
  const resources = new Map();
  /** @param {import('./normalize.js').WecomMessage} event */
  async function post({ attachments, ...event }) {
    const media = attachments?.map(item => {
      const id = randomUUID();
      resources.set(id, item);
      const first = resources.keys().next().value;
      if (resources.size > 4096 && first) resources.delete(first);
      return { id, kind: item.kind, ...(item.name ? { name: item.name } : {}) };
    });
    await emit(media ? { ...event, attachments: media } : event);
  }

  const callback = bot ? undefined : createInboundServer({
    config, serverFactory,
    async accept(fields) {
      const event = normalizeWecomMessage(fields);
      if (event) await post(event);
    }
  });

  return {
    async start() {
      if (bot) bot.start(post, report => status(report.ok ? 'online' : 'offline'));
      else {
        await callback?.start();
        status('online');
      }
    },
    async stop() {
      transport.stop();
      resources.clear();
      await callback?.stop();
    },
    /** @param {string} id */
    async readResource(id) {
      const resource = resources.get(id);
      if (!resource) return;
      try {
        const file = await transport.downloadFile(resource);
        const mime = 'mime' in file ? file.mime : undefined;
        return { body: file.bytes, mime: mime || detectMediaType(file.bytes) };
      } catch { throw new Error('企业微信附件读取失败'); }
    },
    /**
     * @param {{chat:{id:string,type:string},thread?:unknown}} target
     * @param {{text?:string,file?:{path:string,name?:string,kind:string},quote?:unknown,signal?:AbortSignal}} payload
     */
    async send(target, { text = '', file, signal }) {
      const chatId = target.chat.id;
      const group = target.chat.type === 'group';
      // Application API "touser" supports broadcast and recipient lists;
      // a single Satori destination must not expand into either.
      if (!chatId || target.thread || (target.chat.type !== 'direct' && !(group && bot))
        || (!bot && (chatId.includes('|') || chatId === '@all'))) {
        throw Object.assign(new Error('企业微信不支持此目标'), { published: 'no' });
      }
      /** @type {{id:string}[]} */
      const parts = [];
      try {
        for (const chunk of splitTextByBytes(text, config.maxTextBytes)) {
          signal?.throwIfAborted();
          const result = await transport.sendMessage({ chatId, group, text: chunk });
          parts.push({ id: result.message_id });
        }
        if (file) {
          signal?.throwIfAborted();
          const result = await transport.sendDocument({ chatId, group, path: file.path, name: file.name });
          parts.push({ id: result.message_id });
        }
        return parts;
      } catch (error) {
        const failure = /** @type {any} */ (error);
        throw Object.assign(new Error('企业微信消息发送失败'), {
          published: !parts.length && failure?.published === 'no' ? 'no' : 'unknown',
          retryAfterMs: failure?.retryAfterMs, parts
        });
      }
    }
  };
}

/** @param {Buffer} bytes */
function detectMediaType(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return 'image/jpeg';
  if (bytes[0] === 0x89 && bytes.toString('ascii', 1, 4) === 'PNG') return 'image/png';
  if (bytes.toString('ascii', 0, 5) === '#!AMR') return 'audio/amr';
  return 'application/octet-stream';
}
