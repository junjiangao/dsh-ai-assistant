import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { choiceFrom, renderOutgoing, splitTextByBytes } from '../src/render.js';

describe('文本化按钮', () => {
  it('按钮翻成编号列表（多行按钮展平），没有按钮时原样返回', () => {
    const rendered = renderOutgoing('要发布吗？', [
      [{ label: '批准一次', data: 'ap:1:y' }],
      [{ label: '拒绝', data: 'ap:1:n' }, { label: '总是允许', data: 'ap:1:a' }]
    ]);
    assert.deepEqual(rendered.options.map((option) => option.data), ['ap:1:y', 'ap:1:n', 'ap:1:a']);
    assert.match(rendered.text, /^要发布吗？/u);
    assert.match(rendered.text, /1\. 批准一次/u);
    assert.match(rendered.text, /3\. 总是允许/u);
    assert.match(rendered.text, /回复序号即可/u);
    assert.equal(renderOutgoing('纯文本', undefined).text, '纯文本');
    assert.deepEqual(renderOutgoing('纯文本', []).options, []);
  });

  it('数字回复还原成按钮 data；全角数字也认，越界与文本都不认', () => {
    const options = [{ label: 'A', data: 'a' }, { label: 'B', data: 'b' }];
    assert.equal(choiceFrom(options, '1'), 'a');
    assert.equal(choiceFrom(options, ' 2 '), 'b');
    assert.equal(choiceFrom(options, '２'), 'b');
    assert.equal(choiceFrom(options, '3'), undefined);
    assert.equal(choiceFrom(options, '好的'), undefined);
    assert.equal(choiceFrom([], '1'), undefined);
  });
});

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

  it('短文本不切；不会把代理对切成两半', () => {
    assert.deepEqual(splitTextByBytes('短', 2048), ['短']);
    assert.deepEqual(splitTextByBytes('', 2048), []);
    const emoji = '😀'.repeat(500);
    const chunks = splitTextByBytes(emoji, 300);
    for (const chunk of chunks) {
      assert.ok(Buffer.byteLength(chunk, 'utf8') <= 300);
      assert.doesNotMatch(chunk, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u, '出现了孤立的高位代理');
    }
  });
});
