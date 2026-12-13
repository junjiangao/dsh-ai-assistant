import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseChoiceReply, renderOutgoing, requestPrefixFor, splitTextByBytes } from '../src/render.js';

const APPROVAL = [[{ label: '批准一次', data: 'ap:nonce:y' }, { label: '拒绝', data: 'ap:nonce:n' }]];

describe('带请求短号的按钮渲染', () => {
  it('审批用 A、提问用 Q 前缀；无按钮时原样返回', () => {
    assert.equal(requestPrefixFor(APPROVAL), 'A');
    assert.equal(requestPrefixFor([[{ label: '发布', data: 'v1|abcd|0|0|o' }]]), 'Q');
    assert.equal(requestPrefixFor(undefined), 'Q');
    assert.equal(renderOutgoing('纯文本', undefined).text, '纯文本');
    assert.deepEqual(renderOutgoing('纯文本', []).options, []);
  });

  it('每行都带同一个请求短号，并给出明确回复格式', () => {
    const rendered = renderOutgoing('要发布吗？', APPROVAL, { code: 'A1' });
    assert.equal(rendered.code, 'A1');
    assert.deepEqual(rendered.options.map((option) => option.data), ['ap:nonce:y', 'ap:nonce:n']);
    assert.match(rendered.text, /^要发布吗？/u);
    assert.match(rendered.text, /A1 · 1\. 批准一次/u);
    assert.match(rendered.text, /A1 · 2\. 拒绝/u);
    assert.match(rendered.text, /回复「A1 1」到「A1 2」/u);
  });

  it('没有短号时退化成纯序号（仅用于不登记待办的兼容路径）', () => {
    const rendered = renderOutgoing('x', [[{ label: '好', data: 'd' }]]);
    assert.match(rendered.text, /1\. 好/u);
    assert.equal(rendered.code, undefined);
  });

  it('解析「短号 + 序号」：大小写、全角、多余空格都兼容', () => {
    assert.deepEqual(parseChoiceReply('A1 1'), { code: 'A1', index: 1 });
    assert.deepEqual(parseChoiceReply('a1 2'), { code: 'A1', index: 2 });
    assert.deepEqual(parseChoiceReply('  A1   2  '), { code: 'A1', index: 2 });
    assert.deepEqual(parseChoiceReply('Ａ１　１'), { code: 'A1', index: 1 });
    // 带 epoch 的正式形状：A1-1 / Q2-3
    assert.deepEqual(parseChoiceReply('A1-1 1'), { code: 'A1-1', index: 1 });
    assert.deepEqual(parseChoiceReply('a2-1 2'), { code: 'A2-1', index: 2 });
    assert.deepEqual(parseChoiceReply(' Q2-3   12 '), { code: 'Q2-3', index: 12 });
    assert.deepEqual(parseChoiceReply('Ａ１－１　１'), { code: 'A1-1', index: 1 });
    // 兼容不带 epoch 的历史形状（只在同进程内有效）
    assert.deepEqual(parseChoiceReply('A1 1'), { code: 'A1', index: 1 });
  });

  it('纯数字、只有短号、普通文本都不算选择', () => {
    for (const text of ['1', '2', 'A1-1', '批准', '', 'A1-1 1 2', 'A 1', '1A2 1', 'A7K2 1', 'A1--1 1']) {
      assert.equal(parseChoiceReply(text), undefined, '不应解析 ' + JSON.stringify(text));
    }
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
