import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { normalizeBridgeMessage, normalizeWecomMessage } from '../src/normalize.js';

const context = { channel: 'wecom', account: 'default', receivedAt: 1000 };

/** @param {Record<string, string>} fields */
const wecom = (fields) => normalizeWecomMessage({ FromUserName: 'zhangsan', CreateTime: '1700000000', MsgId: 'm-1', ...fields }, context);

describe('企业微信消息归一化', () => {
  it('文本消息：聊天标识就是成员 UserID', () => {
    const event = wecom({ MsgType: 'text', Content: '你好' });
    assert.equal(event.userId, 'zhangsan');
    assert.equal(event.chatId, 'zhangsan');
    assert.equal(event.kind, 'message');
    assert.equal(event.text, '你好');
    assert.equal(event.rawId, 'm-1');
    assert.equal(event.nextCursor, 1700000000000);
    assert.equal(event.attachments, undefined);
  });

  it('图片/语音/视频/文件都变成附件；语音带 Recognition 时直接作为转写', () => {
    assert.deepEqual(wecom({ MsgType: 'image', MediaId: 'img-1', PicUrl: 'http://x/y' }).attachments, [
      { kind: 'photo', fileId: 'img-1' }
    ]);
    const voice = wecom({ MsgType: 'voice', MediaId: 'v-1', Format: 'amr', Recognition: '明天的会改到三点' });
    assert.deepEqual(voice.attachments, [{ kind: 'voice', fileId: 'v-1', name: 'voice.amr', transcript: '明天的会改到三点' }]);
    assert.equal(voice.text, '', '转写走附件字段，正文保持为空，避免与 STT 重复');
    const file = wecom({ MsgType: 'file', MediaId: 'f-1', FileName: 'report.pdf' });
    assert.deepEqual(file.attachments, [{ kind: 'document', fileId: 'f-1', name: 'report.pdf' }]);
    assert.equal(wecom({ MsgType: 'video', MediaId: 'vid-1' }).attachments?.[0].kind, 'video');
  });

  it('事件、未知类型、缺 MediaId 都返回 unsupported', () => {
    assert.deepEqual(wecom({ MsgType: 'event', Event: 'subscribe' }), { unsupported: true, rawId: 'm-1' });
    assert.deepEqual(wecom({ MsgType: 'location' }), { unsupported: true, rawId: 'm-1' });
    assert.deepEqual(wecom({ MsgType: 'image' }), { unsupported: true, rawId: 'm-1' });
    assert.equal(normalizeWecomMessage({ FromUserName: '' }, context).unsupported, true);
  });
});

describe('桥接/占位符 JSON 归一化', () => {
  it('文本与附件 URL；chatId 缺省等于 userId', () => {
    const event = normalizeBridgeMessage({ id: 'b-1', userId: 'zhangsan', text: '在吗' }, context);
    assert.equal(event.chatId, 'zhangsan');
    assert.equal(event.text, '在吗');
    assert.equal(event.rawId, 'b-1');
    assert.equal(event.kind, 'message');
  });

  it('附件 URL 作为 fileId 交给下载阶段；带 transcript 时不重复转写', () => {
    const event = normalizeBridgeMessage({
      id: 'b-2',
      userId: 'zhangsan',
      text: '',
      attachments: [
        { kind: 'voice', url: 'http://127.0.0.1:9000/a.amr', transcript: '已识别' },
        { kind: 'document', url: 'http://127.0.0.1:9000/a.pdf', name: 'a.pdf' },
        { kind: 'sticker' }
      ]
    }, context);
    assert.deepEqual(event.attachments, [
      { kind: 'voice', fileId: 'http://127.0.0.1:9000/a.amr', transcript: '已识别' },
      { kind: 'document', fileId: 'http://127.0.0.1:9000/a.pdf', name: 'a.pdf' }
    ]);
  });

  it('缺 id 或 userId 时 unsupported', () => {
    assert.deepEqual(normalizeBridgeMessage({ userId: 'a' }, context), { unsupported: true, rawId: 'unknown' });
    assert.deepEqual(normalizeBridgeMessage({ id: 'x' }, context), { unsupported: true, rawId: 'x' });
  });
});
