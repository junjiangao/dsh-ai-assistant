import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { splitTextByBytes } from '../src/render.js';

describe('按字节分条', () => {
  it('单条不超过上限，中文按 3 字节算', () => {
    const chunks = splitTextByBytes('中'.repeat(2000), 2048);
    assert.ok(chunks.length >= 3);
    for (const chunk of chunks) assert.ok(Buffer.byteLength(chunk, 'utf8') <= 2048);
    assert.equal(chunks.join(''), '中'.repeat(2000));
  });

  it('优先在空行处断开', () => {
    const text = 'a'.repeat(600) + '\n\n' + 'b'.repeat(600);
    const chunks = splitTextByBytes(text, 900);
    assert.equal(chunks[0], 'a'.repeat(600));
    assert.equal(chunks[1], 'b'.repeat(600));
  });

  it('换行符也占预算，下一处换行越界时选前一个完整分隔符', () => {
    const first = '本次更新内容';
    const second = '进度正常';
    const body = first + '\n\n' + second;
    assert.deepEqual(splitTextByBytes(body + '\n\n完成', 32), [first, second + '\n\n完成']);
    const lines = first + '\n' + second;
    assert.deepEqual(splitTextByBytes(lines + '\n完成', 2048, lines.length), [first, second + '\n完成']);
  });

  it('短文本不切；不会把代理对切成两半', () => {
    assert.deepEqual(splitTextByBytes('短', 2048), ['短']);
    assert.deepEqual(splitTextByBytes('', 2048), []);
    const emoji = '😀'.repeat(500);
    for (const chunk of splitTextByBytes(emoji, 300)) {
      assert.ok(Buffer.byteLength(chunk, 'utf8') <= 300);
      assert.doesNotMatch(chunk, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u, '出现了孤立的高位代理');
    }
  });
});
