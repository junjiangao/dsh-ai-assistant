import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { computeSignature, decryptMessage, signatureMatches } from './crypto.js';
import { parseXml } from './xml.js';

/** 单次回调的请求体上限：企业微信回调是小 XML，1 MiB 已经非常宽松。 */
const MAX_BODY_BYTES = 1024 * 1024;

/**
 * 入站 HTTP 服务（设计文档 §8.2）。
 *
 * 两种模式共用一个只监听 loopback 的服务器：
 * - `wecom`：GET 处理回调 URL 验证，POST 处理加密消息（解密 + 验签 + receiveId 校验）；
 * - `bridge`：POST 收本机桥接进程推来的 JSON（可选共享密钥）。
 *
 * 为什么不直接暴露公网：DSH 主进程不带 TLS、也不做边缘防护，反代/隧道属于部署层。
 *
 * **ACK 顺序**（reviewer #2）：验签解密 → `accept()` 持久化 → 才回 `success` / 200。
 * 企业微信只等 5 秒且没有游标可回退，先 ACK 再处理等于"崩在中间就丢消息"；
 * 落盘失败返回 5xx，让平台/桥接自己重试。
 *
 * @param {object} options
 * @param {'wecom'|'bridge'} options.mode
 * @param {import('./config.js').WecomConfig} options.config
 * @param {(payload: any) => Promise<{ duplicate?: boolean }>} options.accept
 *   已解密的 XML 字段（wecom）或简化 JSON（bridge）：**返回即表示已落盘**
 * @param {{ info?: (m: string) => void, warn?: (m: string) => void, error?: (m: string) => void }} [options.logger]
 * @returns {{ start: () => Promise<{ host: string, port: number, path: string }>, stop: () => Promise<void>, url: () => string }}
 */
export function createInboundServer({ mode, config, accept, logger }) {
  /** @type {import('node:http').Server | undefined} */
  let server;
  let boundPort = config.port;

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {number} status
   * @param {string} body
   * @param {Record<string, string>} [headers]
   * @returns {void}
   */
  const reply = (req, res, status, body, headers = {}) => {
    res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', ...headers });
    res.end(body);
    void req;
  };

  /**
   * @param {import('node:http').IncomingMessage} req
   * @returns {Promise<string>}
   */
  async function readBody(req) {
    return await new Promise((resolve, reject) => {
      /** @type {Buffer[]} */
      const chunks = [];
      let size = 0;
      req.on('data', (/** @type {Buffer} */ chunk) => {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          reject(new Error('请求体超过 ' + String(MAX_BODY_BYTES) + ' 字节'));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      req.on('error', reject);
    });
  }

  /** @param {import('node:http').IncomingMessage} req @returns {boolean} */
  function isLoopback(req) {
    const address = req.socket.remoteAddress ?? '';
    return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
  }

  /**
   * @param {URLSearchParams} query
   * @param {import('node:http').ServerResponse} res
   * @param {import('node:http').IncomingMessage} req
   * @returns {void}
   */
  function verifyUrl(query, res, req) {
    const msgSignature = query.get('msg_signature') ?? '';
    const timestamp = query.get('timestamp') ?? '';
    const nonce = query.get('nonce') ?? '';
    const echostr = query.get('echostr') ?? '';
    try {
      const expected = signatureOf({ timestamp, nonce, echostr });
      if (!signatureMatches(expected, msgSignature)) throw new Error('回调 URL 验证签名不匹配');
      const { message } = decryptMessage({
        encodingAESKey: config.encodingAESKey,
        encrypt: echostr,
        receiveId: config.corpId
      });
      // 企业微信要求把解密出来的原文**原样**返回。
      reply(req, res, 200, message);
      logger?.info?.('channel-wecom: 回调 URL 验证通过');
    } catch (error) {
      logger?.warn?.('channel-wecom: 回调 URL 验证失败：' + messageOf(error));
      reply(req, res, 403, 'invalid signature');
    }
  }

  /**
   * 回调 URL 验证的签名：与企业微信一致，(token,timestamp,nonce,echostr) 四段字典序拼接后 sha1。
   * @param {{ timestamp: string, nonce: string, echostr: string }} input
   * @returns {string}
   */
  function signatureOf({ timestamp, nonce, echostr }) {
    return computeSignature({ token: config.token, timestamp, nonce, encrypt: echostr });
  }

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {URLSearchParams} query
   * @returns {Promise<void>}
   */
  async function handleWecomPost(req, res, query) {
    let body;
    try {
      body = await readBody(req);
    } catch (error) {
      logger?.warn?.('channel-wecom: 回调体读取失败：' + messageOf(error));
      reply(req, res, 413, 'too large');
      return;
    }
    /** @type {Record<string, string>} */
    let outer;
    try {
      outer = parseXml(body);
    } catch (error) {
      logger?.warn?.('channel-wecom: 回调体不是可解析的 XML：' + messageOf(error));
      reply(req, res, 400, 'bad xml');
      return;
    }
    const encrypt = outer.Encrypt ?? '';
    if (encrypt === '') {
      reply(req, res, 400, 'missing Encrypt');
      return;
    }
    const timestamp = query.get('timestamp') ?? outer.TimeStamp ?? '';
    const nonce = query.get('nonce') ?? outer.Nonce ?? '';
    const msgSignature = query.get('msg_signature') ?? outer.MsgSignature ?? '';
    try {
      const { message } = decryptMessage({
        encodingAESKey: config.encodingAESKey,
        encrypt,
        receiveId: config.corpId,
        token: config.token,
        timestamp,
        nonce,
        msgSignature
      });
      const fields = parseXml(message);
      if (config.agentId !== undefined && fields.AgentID !== undefined && Number(fields.AgentID) !== config.agentId) {
        logger?.warn?.('channel-wecom: 忽略发往其它应用的消息（AgentID=' + fields.AgentID + '）');
        reply(req, res, 200, 'success');
        return;
      }
      // 先落盘再 ACK：落盘失败要 5xx，让企业微信重试（它会重发同一 MsgId，判重由收件箱负责）。
      try {
        await accept(fields);
      } catch (error) {
        logger?.warn?.('channel-wecom: 收件箱写入失败，返回 500 让平台重试：' + messageOf(error));
        reply(req, res, 500, 'persist failed');
        return;
      }
      reply(req, res, 200, 'success');
    } catch (error) {
      logger?.warn?.('channel-wecom: 回调解密/验签失败：' + messageOf(error));
      reply(req, res, 403, 'invalid message');
    }
  }

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @returns {Promise<void>}
   */
  async function handleBridgePost(req, res) {
    if (config.bridge.key !== '') {
      const provided = req.headers['x-bridge-key'] ?? (req.headers.authorization ?? '').replace(/^Bearer\s+/iu, '');
      const expected = Buffer.from(config.bridge.key, 'utf8');
      const actual = Buffer.from(String(provided), 'utf8');
      if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
        logger?.warn?.('channel-wecom: 桥接请求密钥不匹配');
        reply(req, res, 401, 'unauthorized');
        return;
      }
    } else if (!isLoopback(req)) {
      // 没配密钥时只接受 loopback：服务器本来就绑 127.0.0.1，这里是第二道闸。
      logger?.warn?.('channel-wecom: 拒绝来自非 loopback 的桥接请求');
      reply(req, res, 403, 'loopback only');
      return;
    }
    let body;
    try {
      body = await readBody(req);
    } catch (error) {
      logger?.warn?.('channel-wecom: 桥接请求体读取失败：' + messageOf(error));
      reply(req, res, 413, 'too large');
      return;
    }
    /** @type {any} */
    let json;
    try {
      json = body.trim() === '' ? {} : JSON.parse(body);
    } catch {
      reply(req, res, 400, 'bad json');
      return;
    }
    /** @type {{ duplicate?: boolean }} */
    let accepted;
    try {
      accepted = await accept(json);
    } catch (error) {
      logger?.warn?.('channel-wecom: 收件箱写入失败，返回 500 让桥接重试：' + messageOf(error));
      reply(req, res, 500, 'persist failed');
      return;
    }
    reply(req, res, 200, JSON.stringify({ ok: true, ...(accepted?.duplicate === true ? { duplicate: true } : {}) }), {
      'content-type': 'application/json; charset=utf-8'
    });
  }

  server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname !== config.path) {
      reply(req, res, 404, 'not found');
      return;
    }
    if (mode === 'bridge') {
      if (req.method === 'GET') {
        reply(req, res, 200, '{"ok":true,"mode":"bridge"}', { 'content-type': 'application/json; charset=utf-8' });
        return;
      }
      if (req.method !== 'POST') {
        reply(req, res, 405, 'method not allowed');
        return;
      }
      void handleBridgePost(req, res);
      return;
    }
    if (req.method === 'GET') {
      verifyUrl(url.searchParams, res, req);
      return;
    }
    if (req.method !== 'POST') {
      reply(req, res, 405, 'method not allowed');
      return;
    }
    void handleWecomPost(req, res, url.searchParams);
  });

  /** @type {Promise<{host:string,port:number,path:string}>|undefined} */
  let starting;
  /** @type {Promise<void>|undefined} */
  let closing;
  let stopped=false;
  return {
    async start() {
      if(stopped)throw new Error('入站回调监听已停止');
      return starting ??= (async()=>{
        const listener=server;
        if(!listener)throw new Error('入站回调监听不可用');
        await new Promise((resolve,reject)=>{
          listener.once('error',reject);
          listener.listen(config.port,config.host,()=>{listener.off('error',reject);const address=listener.address();if(address && typeof address==='object')boundPort=address.port;resolve(undefined);});
        });
        return {host:config.host,port:boundPort,path:config.path};
      })();
    },
    stop() {
      stopped=true;
      return closing ??= (async()=>{
        await starting?.catch(()=>{});
        const listener=server;if(!listener)return;
        if(listener.listening)await new Promise(resolve=>{listener.close(()=>resolve(undefined));listener.closeAllConnections?.();});
        server=undefined;
      })();
    },
    url() {
      return 'http://' + config.host + ':' + String(boundPort) + config.path;
    }
  };
}

/** @param {unknown} error @returns {string} */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}
