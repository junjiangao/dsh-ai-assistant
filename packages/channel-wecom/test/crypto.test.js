import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  computeSignature,
  decodeEncodingKey,
  decryptMessage,
  encryptMessage,
  encryptReplyXml,
  signatureMatches
} from '../src/crypto.js';

/** 企业微信常见的 EncodingAESKey：43 位 base64。 */
const AES_KEY = 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG';
const TOKEN = 'callback-token';
const CORP_ID = 'ww1234567890abcdef';

/**
 * @param {Partial<{ encodingAESKey: string, token: string, corpId: string, timestamp: string, nonce: string }>} [overrides]
 */
function ctx(overrides = {}) {
  return {
    encodingAESKey: AES_KEY,
    token: TOKEN,
    corpId: CORP_ID,
    timestamp: '1700000000',
    nonce: '1234567890',
    ...overrides
  };
}

/** @param {string} message @param {Partial<{ encodingAESKey: string, token: string, corpId: string, timestamp: string, nonce: string }>} [overrides] */
function encrypted(message, overrides = {}) {
  const options = ctx(overrides);
  const { encrypt, msgSignature } = encryptMessage({
    encodingAESKey: options.encodingAESKey,
    message,
    receiveId: options.corpId
  });
  return {
    encrypt,
    signature: msgSignature({ token: options.token, timestamp: options.timestamp, nonce: options.nonce }),
    ...options
  };
}

describe('回调加解密', () => {
  it('EncodingAESKey 必须是 43 位 base64，并且解出 32 字节', () => {
    assert.equal(decodeEncodingKey(AES_KEY).length, 32);
    assert.throws(() => decodeEncodingKey('short'), /43 位 base64/u);
    assert.throws(() => decodeEncodingKey(AES_KEY.slice(0, 42) + '!'), /43 位 base64/u);
  });

  it('加解密可往返，且 receiveId 被校验', () => {
    const message = '<xml><MsgType><![CDATA[text]]></MsgType><Content><![CDATA[你好]]></Content></xml>';
    const item = encrypted(message);
    const plain = decryptMessage({
      encodingAESKey: item.encodingAESKey,
      encrypt: item.encrypt,
      receiveId: CORP_ID,
      token: TOKEN,
      msgSignature: item.signature,
      timestamp: item.timestamp,
      nonce: item.nonce
    });
    assert.equal(plain.message, message);
    assert.equal(plain.receiveId, CORP_ID);

    assert.throws(
      () => decryptMessage({ encodingAESKey: item.encodingAESKey, encrypt: item.encrypt, receiveId: 'ww-other' }),
      /receiveId 不匹配/u
    );
  });

  it('各种长度的消息都能正确补位/去补位（32 字节块）', () => {
    for (const size of [1, 15, 16, 17, 31, 32, 33, 100]) {
      const message = 'x'.repeat(size);
      const item = encrypted(message);
      const plain = decryptMessage({ encodingAESKey: item.encodingAESKey, encrypt: item.encrypt, receiveId: CORP_ID });
      assert.equal(plain.message, message, '长度 ' + String(size) + ' 往返失败');
    }
  });

  it('签名按字典序拼接后 sha1；篡改密文会让验签失败', () => {
    const signature = computeSignature({ token: 'b', timestamp: '2', nonce: '1', encrypt: 'c' });
    assert.equal(signature, computeSignature({ token: 'b', timestamp: '2', nonce: '1', encrypt: 'c' }));
    assert.match(signature, /^[0-9a-f]{40}$/u);
    assert.equal(signatureMatches(signature.toUpperCase(), signature), true);
    assert.equal(signatureMatches(signature, signature.slice(0, 39) + '0'), false);
    assert.equal(signatureMatches(signature, ''), false);

    const item = encrypted('<xml>1</xml>');
    const tampered = Buffer.from(item.encrypt, 'base64');
    tampered[0] = /** @type {number} */ (tampered[0]) ^ 0xff;
    assert.throws(
      () => decryptMessage({
        encodingAESKey: item.encodingAESKey,
        encrypt: tampered.toString('base64'),
        receiveId: CORP_ID,
        token: TOKEN,
        msgSignature: item.signature,
        timestamp: item.timestamp,
        nonce: item.nonce
      }),
      /签名不匹配|补位不合法/u
    );
  });

  it('验签缺少 token/timestamp/nonce 时直接报错（不静默跳过校验）', () => {
    const item = encrypted('<xml>1</xml>');
    assert.throws(() => decryptMessage({ encodingAESKey: item.encodingAESKey, encrypt: item.encrypt, msgSignature: item.signature }), /需要 token/u);
  });

  it('被动回复 XML 带 Encrypt / MsgSignature / TimeStamp / Nonce', () => {
    const xml = encryptReplyXml({
      encodingAESKey: AES_KEY,
      token: TOKEN,
      receiveId: CORP_ID,
      message: '<xml>ok</xml>',
      timestamp: '1700000000',
      nonce: 'nonce-1'
    });
    assert.match(xml, /<Encrypt><!\[CDATA\[[A-Za-z0-9+/=]+\]\]><\/Encrypt>/u);
    assert.match(xml, /<MsgSignature><!\[CDATA\[[0-9a-f]{40}\]\]><\/MsgSignature>/u);
    assert.match(xml, /<TimeStamp>1700000000<\/TimeStamp>/u);
    const encrypt = /<Encrypt><!\[CDATA\[([^\]]+)\]\]><\/Encrypt>/u.exec(xml)?.[1];
    const plain = decryptMessage({ encodingAESKey: AES_KEY, encrypt: /** @type {string} */ (encrypt), receiveId: CORP_ID });
    assert.equal(plain.message, '<xml>ok</xml>');
  });
});
