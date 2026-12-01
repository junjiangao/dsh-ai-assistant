import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderMarkdown, splitMarkdown } from '../src/markdown.js';
import { createTelegramAdapter } from '../src/adapter.js';

test('Markdown 终稿使用 UTF-16 entities，原样保留未知标签及未闭合标记', () => {
  const result = renderMarkdown('😀 **粗体** 与 `code`、[文档](https://example.org) <literal> *未闭合');
  assert.equal(result.text, '😀 粗体 与 code、文档 <literal> *未闭合');
  assert.deepEqual(result.entities.map(({ type, offset, length }) =>
    [type, result.text.slice(offset, offset + length)]), [['bold', '粗体'], ['code', 'code'], ['text_link', '文档']]);
  assert.equal(result.entities[0].offset, 3);
});

test('长代码块分段后每段都带语言与代码实体', () => {
  const fence = '`'.repeat(3);
  const source = fence + 'rust\n' + '😀println!("hello");\n'.repeat(60) + fence;
  const chunks = splitMarkdown(source, 200);
  assert.ok(chunks.length > 1);
  for (const text of chunks) {
    const result = renderMarkdown(text);
    assert.ok(text.length <= 200);
    assert.equal(result.entities[0].type, 'pre');
    assert.equal(result.entities[0].language, 'rust');
  }
  assert.equal(chunks.map((text) => renderMarkdown(text).text).join(''), renderMarkdown(source).text);
});

test('私聊原生草稿、群话题回退与 Markdown 终稿的适配器请求', async () => {
  const requests = [];
  const transport = {
    async sendMessageDraft(args) { requests.push(args); return true; },
    async sendMessage(args) { requests.push(args); return { message_id: 7 }; }
  };
  const adapter = createTelegramAdapter({ transport });
  assert.equal(await adapter.preview({ chatId: '42', threadId: '5' }, 123, '**草稿**'), true);
  assert.equal(await adapter.preview({ chatId: '-10042', threadId: '9' }, 123, '群草稿'), false);
  await adapter.send({ chatId: '42', threadId: '5' }, '**终稿**', { markdown: true });
  assert.deepEqual(requests, [
    { chatId: 42, threadId: 5, draftId: 123, text: '**草稿**' },
    { chatId: 42, threadId: 5, text: '终稿', entities: [{ type: 'bold', offset: 0, length: 2 }], keyboard: undefined }
  ]);
});
