import { createBridgeTransport, normalizeBridge } from './bridge.js';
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
 *   previews?:ReturnType<typeof import('./preview.js').createPreviews>,
 *   emit:(message:any)=>Promise<unknown>,status:(state:'online'|'offline')=>void}} params
 * @param {{serverFactory?:typeof import('node:http').createServer,WebSocketImpl?:typeof WebSocket,fetchImpl?:typeof fetch}} [io]
 */
export function buildWecom({ appId, secret, options, emit, status, previews }, { serverFactory, WebSocketImpl, fetchImpl } = {}) {
  const config = resolveWecomConfig(appId, secret, options);
  const bot = config.mode === 'bot' ? createWecomBotTransport({ config, WebSocketImpl, fetchImpl }) : undefined;
  const transport = bot ?? (config.bridge ? createBridgeTransport(config.bridge, config.timeoutMs, fetchImpl)
    : createWecomTransport({ config, fetchImpl }));

  const remove = bot && previews?.connect(appId, bot, config);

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
      const event = config.bridge ? normalizeBridge(fields) : normalizeWecomMessage(fields);
      if (event) await post(event);
    }
  });

  return {
    // Only these transports consume the file locally. Bridge would
    // forward a resident-owned temporary path to a different process.
    residentFileUpload:config.mode==='bot' || config.mode==='wecom',
    async start() {
      if (bot) bot.start(post, report => status(report.ok ? 'online' : 'offline'));
      else {
        await callback?.start();
        status('online');
      }
    },
    async stop() {
      remove?.();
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
     * @param {{chat:{id:string,type:string,ref?:{id:string,type:string}},referrer?:{wecomEdit?:string}}} target
     * @param {{text?:string,file?:{path:string,name?:string,kind:string},quote?:unknown,signal?:AbortSignal}} payload
     */
    async send(target, { text = '', file, signal }) {
      const chatId = target.chat.id;
      const group = target.chat.type === 'group';
      // Application API "touser" supports broadcast and recipient lists;
      // a single Satori destination must not expand into either.
      if (!chatId || target.chat.type==='thread' || (target.chat.type !== 'direct' && !(group && bot))
        || (!bot && (chatId.includes('|') || chatId === '@all'))) {
        throw Object.assign(new Error('企业微信不支持此目标'), { published: 'no' });
      }
      const token = target.referrer?.wecomEdit;
      const edit = token && bot && previews?.consume(token, bot, chatId);
      if (token && (!edit || file || !text)) {
        throw Object.assign(new Error('企微预览引用已失效'), {published:'no'});
      }
      // rc.1 retains part.referrer ?? target.referrer ?? quoted.referrer.
      // A passive edit is a one-shot capability, not a future reply address.
      const safe = token ? {referrer:{}} : {};
      /** @type {{id:string,referrer?:object}[]} */
      const parts = [];
      let acceptedWithoutId = false;
      /** ACK-only responses may advance to the next chunk, but cannot
       * confirm delivery or make any chunk replayable. @param {string|undefined} id */
      function record(id) {
        if (id) parts.push({id,...safe});
        else acceptedWithoutId = true;
      }
      try {
        for (const chunk of splitTextByBytes(text, config.maxTextBytes)) {
          signal?.throwIfAborted();
          // Only the native final sender can close a live preview. Never
          // retry an uncertain final ACK through another publication route.
          const passive = edit && !parts.length && !acceptedWithoutId ? await edit.finish(chunk) : undefined;
          if (!passive) signal?.throwIfAborted();
          const result = passive ?? await transport.sendMessage({ chatId, group, text: chunk });
          record(result.message_id);
        }
        if (file) {
          signal?.throwIfAborted();
          const result = await transport.sendDocument({ chatId, group, path: file.path, name: file.name });
          record(result.message_id);
        }
      } catch (error) {
        const failure = /** @type {any} */ (error);
        const refused = !parts.length && !acceptedWithoutId && failure?.published === 'no';
        if (edit && refused && Number.isFinite(failure.retryAfterMs)) {
          edit.restoreOnRateLimit();
        }
        throw Object.assign(new Error('企业微信消息发送失败'), {
          published: refused ? 'no' : 'unknown',
          ...(failure?.acceptedWithoutId===true ? {acceptedWithoutId:true} : {}),
          retryAfterMs: refused ? failure?.retryAfterMs : undefined, parts
        });
      }
      if (acceptedWithoutId) throw Object.assign(new Error('企业微信已受理，未返回消息编号，送达待核对'), {
        published:'unknown',acceptedWithoutId:true,parts
      });
      return parts;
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
