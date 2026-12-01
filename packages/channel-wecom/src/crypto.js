import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * 企业微信回调消息加解密（设计文档 §8.2）。纯 node:crypto 实现，不引第三方 SDK。
 *
 * 规格（企业微信「加密方案」）：
 * - `EncodingAESKey` 是 43 位 base64（无 padding），补一个 '=' 解出 32 字节 AESKey；
 * - AES-256-CBC，IV 取 AESKey 前 16 字节；
 * - 明文 = random(16) + msg_len(4 字节大端) + msg + receiveid；
 * - 补位用 PKCS#7，但**块长是 32**（不是 AES 的 16），因此必须关掉 OpenSSL 的自动补位；
 * - 签名 = sha1(sort([token, timestamp, nonce, encrypt]).join(''))。
 *
 * 这套规格最容易踩的两个坑：块长 32 的补位、以及解密后必须校验 receiveid
 * （否则同一对 token/key 在别的企业里发出的包也能被接受）。
 */

/** 企业微信的补位块长。 */
const PAD_BLOCK = 32;

/**
 * @param {string} encodingAESKey
 * @returns {Buffer} 32 字节 AESKey
 */
export function decodeEncodingKey(encodingAESKey) {
  const key = String(encodingAESKey ?? '').trim();
  if (!/^[A-Za-z0-9+/]{43}$/u.test(key)) {
    throw new Error('channel-wecom: EncodingAESKey 必须是 43 位 base64 字符');
  }
  const buffer = Buffer.from(key + '=', 'base64');
  if (buffer.length !== 32) throw new Error('channel-wecom: EncodingAESKey 解出的 AESKey 不是 32 字节');
  return buffer;
}

/**
 * @param {{ token: string, timestamp: string | number, nonce: string, encrypt: string }} input
 * @returns {string} 40 位十六进制签名
 */
export function computeSignature({ token, timestamp, nonce, encrypt }) {
  const parts = [String(token), String(timestamp), String(nonce), String(encrypt)].sort();
  return createHash('sha1').update(parts.join(''), 'utf8').digest('hex');
}

/**
 * 恒定时间比较签名，避免把"差一个字符"变成可测量的时间差。
 * @param {string} expected
 * @param {string} actual
 * @returns {boolean}
 */
export function signatureMatches(expected, actual) {
  const left = Buffer.from(String(expected).toLowerCase(), 'utf8');
  const right = Buffer.from(String(actual ?? '').toLowerCase(), 'utf8');
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/**
 * 去补位。**必须留在 Buffer 上**：明文里前 20 字节是随机数与长度，
 * 先转 utf8 字符串再转回来会把非法 UTF-8 的随机字节换成替换字符，长度字段就废了。
 * @param {Buffer} buffer
 * @returns {Buffer}
 */
function unpad(buffer) {
  if (buffer.length === 0) throw new Error('channel-wecom: 解密结果为空');
  const padLength = buffer[buffer.length - 1];
  if (padLength < 1 || padLength > PAD_BLOCK || padLength > buffer.length) {
    throw new Error('channel-wecom: 解密结果的补位不合法（key 或数据不匹配）');
  }
  for (let index = buffer.length - padLength; index < buffer.length; index += 1) {
    if (buffer[index] !== padLength) throw new Error('channel-wecom: 解密结果的补位不合法（key 或数据不匹配）');
  }
  return buffer.subarray(0, buffer.length - padLength);
}

/** @param {Buffer} ciphertext @param {string} encodedKey */
export function decryptBotMedia(ciphertext, encodedKey) {
  const key = decodeEncodingKey(encodedKey.replace(/=$/u, ''));
  const decipher = createDecipheriv('aes-256-cbc', key, key.subarray(0, 16));
  decipher.setAutoPadding(false);
  return unpad(Buffer.concat([decipher.update(ciphertext), decipher.final()]));
}

/**
 * 加密一条回调消息，返回可以直接放进 XML 的 `Encrypt` 字段。
 * @param {{ encodingAESKey: string, message: string, receiveId: string, random?: () => Buffer }} input
 * @returns {{ encrypt: string, msgSignature: (m: { token: string, timestamp: string | number, nonce: string }) => string }}
 */
export function encryptMessage({ encodingAESKey, message, receiveId, random = () => randomBytes(16) }) {
  const aesKey = decodeEncodingKey(encodingAESKey);
  if (String(receiveId).trim() === '') throw new Error('channel-wecom: receiveId（企业 CorpID）不能为空');
  const msg = Buffer.from(message, 'utf8');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(msg.length, 0);
  const plain = Buffer.concat([random(), length, msg, Buffer.from(receiveId, 'utf8')]);
  const cipher = createCipheriv('aes-256-cbc', aesKey, aesKey.subarray(0, 16));
  cipher.setAutoPadding(false);
  const encrypt = Buffer.concat([cipher.update(padBuffer(plain)), cipher.final()]).toString('base64');
  return {
    encrypt,
    msgSignature: ({ token, timestamp, nonce }) => computeSignature({ token, timestamp, nonce, encrypt })
  };
}

/**
 * @param {Buffer} plain
 * @returns {Buffer}
 */
function padBuffer(plain) {
  const padLength = PAD_BLOCK - (plain.length % PAD_BLOCK);
  return Buffer.concat([plain, Buffer.alloc(padLength, padLength)]);
}

/**
 * 解密并校验 receiveId。
 * @param {{ encodingAESKey: string, encrypt: string, receiveId?: string, token?: string, msgSignature?: string, timestamp?: string | number, nonce?: string }} input
 * @returns {{ message: string, receiveId: string }}
 * @throws 签名不匹配、补位非法、receiveId 不匹配
 */
export function decryptMessage({ encodingAESKey, encrypt, receiveId, token, msgSignature, timestamp, nonce }) {
  if (msgSignature !== undefined) {
    if (token === undefined || timestamp === undefined || nonce === undefined) {
      throw new Error('channel-wecom: 校验签名需要 token/timestamp/nonce');
    }
    const expected = computeSignature({ token, timestamp, nonce, encrypt });
    if (!signatureMatches(expected, msgSignature)) throw new Error('channel-wecom: 回调签名不匹配');
  }
  const aesKey = decodeEncodingKey(encodingAESKey);
  const decipher = createDecipheriv('aes-256-cbc', aesKey, aesKey.subarray(0, 16));
  decipher.setAutoPadding(false);
  const bytes = unpad(Buffer.concat([decipher.update(Buffer.from(String(encrypt), 'base64')), decipher.final()]));
  if (bytes.length < 20) throw new Error('channel-wecom: 解密后的消息长度不合法');
  const messageLength = bytes.readUInt32BE(16);
  if (messageLength <= 0 || 20 + messageLength > bytes.length) throw new Error('channel-wecom: 解密后的消息长度不合法');
  const message = bytes.subarray(20, 20 + messageLength).toString('utf8');
  const actualReceiveId = bytes.subarray(20 + messageLength).toString('utf8');
  if (receiveId !== undefined && actualReceiveId !== String(receiveId)) {
    throw new Error('channel-wecom: receiveId 不匹配（可能是别的企业/套件的回调）');
  }
  return { message, receiveId: actualReceiveId };
}

/**
 * 构造被动回复用的加密 XML（本项目默认不用被动回复，保留给验证回显与测试）。
 * @param {{ encodingAESKey: string, token: string, receiveId: string, message: string, timestamp: string | number, nonce: string, random?: () => Buffer }} input
 * @returns {string}
 */
export function encryptReplyXml({ encodingAESKey, token, receiveId, message, timestamp, nonce, random }) {
  const { encrypt, msgSignature } = encryptMessage({ encodingAESKey, message, receiveId, ...(random === undefined ? {} : { random }) });
  const signature = msgSignature({ token, timestamp, nonce });
  return '<xml>'
    + '<Encrypt><![CDATA[' + encrypt + ']]></Encrypt>'
    + '<MsgSignature><![CDATA[' + signature + ']]></MsgSignature>'
    + '<TimeStamp>' + String(timestamp) + '</TimeStamp>'
    + '<Nonce><![CDATA[' + nonce + ']]></Nonce>'
    + '</xml>';
}
