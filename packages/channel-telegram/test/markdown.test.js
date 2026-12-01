import assert from 'node:assert/strict';
import { createServer as createHttpServer } from 'node:http';
import { test } from 'node:test';
import { renderMarkdown, splitMarkdown } from '../src/markdown.js';
import { createTelegramAdapter } from '../src/adapter.js';
import { resolveTelegramConfig } from '../src/config.js';
import { createHttpTransport } from '../src/transport.js';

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

test('GFM 2 列表格降级为结构化列表并保留单元格内行内实体', () => {
  const source = [
    '| 项目 | 说明 |',
    '| --- | :--- |',
    '| `pnpm` | 包管理器，见 [官网](https://pnpm.io) |',
    '| Node.js | **ESM** 运行时 |'
  ].join('\n');
  const result = renderMarkdown(source);
  assert.equal(result.text, [
    '• pnpm：包管理器，见 官网',
    '• Node.js：ESM 运行时'
  ].join('\n'));
  assert.deepEqual(
    result.entities.map(({ type, offset, length, url }) =>
      [type, result.text.slice(offset, offset + length), url]),
    [
      ['code', 'pnpm', undefined],
      ['text_link', '官网', 'https://pnpm.io'],
      ['bold', 'Node.js', undefined],
      ['bold', 'ESM', undefined]
    ]
  );
});

test('GFM 3+ 列表格按行展开，支持转义竖线与空单元格且保留前后文本', () => {
  const source = [
    '对比如下：',
    '',
    '| 语言 | 类型 | 备注 |',
    '| --- | :---: | ---: |',
    '| Python | 动态 | 适合 `AI` \\| 脚本 |',
    '| Rust | 静态 | |',
    '',
    '```sh',
    '| a | b |',
    '| --- | --- |',
    '| 1 | 2 |',
    '```'
  ].join('\n');
  const result = renderMarkdown(source);
  assert.equal(result.text, [
    '对比如下：',
    '',
    '• Python',
    '  类型：动态',
    '  备注：适合 AI | 脚本',
    '• Rust',
    '  类型：静态',
    '',
    '| a | b |',
    '| --- | --- |',
    '| 1 | 2 |\n'
  ].join('\n'));
  const pre = result.entities.find((entity) => entity.type === 'pre');
  assert.ok(pre);
  assert.equal(pre.language, 'sh');
  assert.equal(result.text.slice(pre.offset, pre.offset + pre.length), '| a | b |\n| --- | --- |\n| 1 | 2 |\n');
});

test('普通竖线文本或无数据行的表头不被误转换为表格', () => {
  const plain = 'a | b | c\n| 表头1 | 表头2 |\n| --- | --- |';
  const result = renderMarkdown(plain);
  assert.equal(result.text, plain);
  assert.deepEqual(result.entities, []);
});

test('adapter.send 在 markdown=true 时优先调用 sendRichMessage，400/404 回退到 sendMessage', async () => {
  const calls = [];
  const adapterRich = createTelegramAdapter({
    transport: {
      async sendRichMessage(args) { calls.push(['rich', args]); return { message_id: 11 }; },
      async sendMessage(args) { calls.push(['plain', args]); return { message_id: 12 }; }
    }
  });
  const first = await adapterRich.send({ chatId: '42', threadId: '5' }, '| A | B |\n|---|---|\n| 1 | 2 |', { markdown: true });
  assert.equal(first.messageId, '11');
  assert.deepEqual(calls, [['rich', { chatId: 42, threadId: 5, markdown: '| A | B |\n|---|---|\n| 1 | 2 |', keyboard: undefined }]]);

  const fallbackCalls = [];
  const adapterFallback = createTelegramAdapter({
    transport: {
      async sendRichMessage() {
        const err = new Error('Telegram sendRichMessage 失败（404）：Not Found');
        /** @type {any} */ (err).telegramCode = 404;
        throw err;
      },
      async sendMessage(args) { fallbackCalls.push(args); return { message_id: 13 }; }
    }
  });
  const second = await adapterFallback.send({ chatId: '42' }, '**粗体**', { markdown: true });
  assert.equal(second.messageId, '13');
  assert.deepEqual(fallbackCalls, [{
    chatId: 42,
    threadId: undefined,
    text: '粗体',
    entities: [{ type: 'bold', offset: 0, length: 2 }],
    keyboard: undefined
  }]);
});

test('DSH_TELEGRAM_PROXY 配置解析与 HTTP 代理转发', async () => {
  const cfgDefault = resolveTelegramConfig({}, { TELEGRAM_BOT_TOKEN: 'placeholder' });
  assert.equal(cfgDefault.proxy, undefined);
  assert.throws(() => resolveTelegramConfig({}, { DSH_TELEGRAM_PROXY: 'socks5://127.0.0.1:1080' }), /DSH_TELEGRAM_PROXY/);

  const proxy = createHttpServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: { message_id: 99, viaProxy: req.url, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) } }));
    });
  });
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', () => resolve(undefined)));
  try {
    const addr = /** @type {import('node:net').AddressInfo} */ (proxy.address());
    const proxyUrl = `http://127.0.0.1:${String(addr.port)}`;
    const cfg = resolveTelegramConfig({}, { TELEGRAM_BOT_TOKEN: '12345:real-token', DSH_TELEGRAM_PROXY: proxyUrl });
    assert.equal(cfg.proxy, `${proxyUrl}/`);
    const transport = createHttpTransport({ token: '12345:real-token', apiBase: 'http://telegram.test', proxy: cfg.proxy });
    const sent = await transport.sendRichMessage({ chatId: 42, markdown: '| A | B |\n|---|---|\n| 1 | 2 |' });
    assert.equal(sent.message_id, 99);
    assert.equal(sent.viaProxy, 'http://telegram.test/bot12345:real-token/sendRichMessage');
    assert.deepEqual(sent.body, { chat_id: 42, rich_message: { markdown: '| A | B |\n|---|---|\n| 1 | 2 |' } });
  } finally {
    proxy.close();
  }
});
