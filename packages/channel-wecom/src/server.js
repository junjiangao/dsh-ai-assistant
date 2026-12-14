import { acceptsBridge } from './bridge.js';
import { createServer } from 'node:http';
import { computeSignature, decryptMessage, signatureMatches } from './crypto.js';
import { parseXml } from './xml.js';

/** 单次回调的请求体上限：企业微信回调是小 XML，1 MiB 已经非常宽松。 */
const MAX_BODY_BYTES = 1024 * 1024;

/**
 * Loopback-only callback: verify and decrypt, await DSH durable intake, then
 * acknowledge. A failed intake must remain retryable on the platform.
 * @param {object} options
 * @param {import('./config.js').WecomConfig} options.config
 * @param {(payload:Record<string,string>)=>Promise<void>} options.accept
 * @param {typeof createServer} [options.serverFactory]
 */
export function createInboundServer({ config, accept, serverFactory = createServer }) {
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
    } catch (error) {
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
      reply(req, res, 413, 'too large');
      return;
    }
    /** @type {Record<string, string>} */
    let outer;
    try {
      outer = parseXml(body);
    } catch (error) {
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
        reply(req, res, 200, 'success');
        return;
      }
      // 先落盘再 ACK：落盘失败要 5xx，让企业微信重试（它会重发同一 MsgId，由 DSH 判断是否重复）。
      try {
        await accept(fields);
      } catch (error) {
        reply(req, res, 500, 'persist failed');
        return;
      }
      reply(req, res, 200, 'success');
    } catch (error) {
      reply(req, res, 403, 'invalid message');
    }
  }

  /** @param {import('node:http').IncomingMessage} req @param {import('node:http').ServerResponse} res */
  async function handleBridge(req, res) {
    const headers = {'content-type':'application/json; charset=utf-8'};
    if (req.method === 'GET') return reply(req, res, 200, '{"ok":true,"mode":"bridge"}', headers);
    if (req.method !== 'POST') return reply(req, res, 405, 'method not allowed');
    if (!config.bridge || !acceptsBridge(req, config.bridge.key)) return reply(req, res, 401, 'unauthorized');
    let body;
    try { body = await readBody(req); } catch { return reply(req, res, 413, 'too large'); }
    let json;
    try { json = JSON.parse(body); } catch { return reply(req, res, 400, 'bad json'); }
    try { await accept(json); } catch { return reply(req, res, 500, 'persist failed'); }
    reply(req, res, 200, '{"ok":true}', headers);
  }

  server = serverFactory((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname !== config.path) {
      reply(req, res, 404, 'not found');
      return;
    }
    if (config.bridge) {
      void handleBridge(req, res);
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
