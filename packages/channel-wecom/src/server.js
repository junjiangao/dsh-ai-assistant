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
 * - \`wecom\`：GET 处理回调 URL 验证，POST 处理加密消息（解密 + 验签 + receiveId 校验）；
 * - \`bridge\`：POST 收本机桥接进程推来的 JSON（可选共享密钥）。
 *
 * 为什么不直接暴露公网：DSH 主进程不带 TLS、也不做边缘防护，反代/隧道属于部署层。
 * 服务器**只负责收**：拿到消息立刻回 \`success\`，真正的处理（模型回合、审批）异步进行。
 *
 * @param {object} options
 * @param {'wecom'|'bridge'} options.mode
 * @param {import('./config.js').WecomConfig} options.config
 * @param {(payload: any) => Promise<void> | void} options.onMessage 已解密的 XML 字段（wecom）或简化 JSON（bridge）
 * @param {{ info?: (m: string) => void, warn?: (m: string) => void, error?: (m: string) => void }} [options.logger]
 * @returns {{ start: () => Promise<{ host: string, port: number, path: string }>, stop: () => Promise<void>, url: () => string }}
 */
export function createInboundServer({ mode, config, onMessage, logger }) {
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
      // 先回 success：企业微信只等 5 秒，模型回合远不止 5 秒。
      reply(req, res, 200, 'success');
      void Promise.resolve(onMessage(fields)).catch((error) => {
        logger?.warn?.('channel-wecom: 入站处理失败：' + messageOf(error));
      });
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
    reply(req, res, 200, '{"ok":true}');
    void Promise.resolve(onMessage(json)).catch((error) => {
      logger?.warn?.('channel-wecom: 桥接入站处理失败：' + messageOf(error));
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

  return {
    async start() {
      await new Promise((resolve, reject) => {
        server?.once('error', reject);
        server?.listen(config.port, config.host, () => {
          server?.off('error', reject);
          const address = server?.address();
          if (address !== null && typeof address === 'object') boundPort = address.port;
          resolve(undefined);
        });
      });
      return { host: config.host, port: boundPort, path: config.path };
    },
    async stop() {
      if (server === undefined) return;
      await new Promise((resolve) => {
        server?.close(() => resolve(undefined));
        // 客户端（包括本机反代/桥接）可能保持 keep-alive：不等它们自己超时，
        // 否则"退出进程"会被一条空闲连接卡住。
        server?.closeAllConnections?.();
      });
      server = undefined;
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
