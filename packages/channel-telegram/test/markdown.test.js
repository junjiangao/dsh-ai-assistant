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

test('连续 > 行合并成一个 blockquote 实体，||剧透|| 输出 spoiler', () => {
  const result = renderMarkdown('开头\n> 第一行\n> 第二行 **重点**\n> ||秘密||\n结尾');
  assert.equal(result.text, '开头\n第一行\n第二行 重点\n秘密\n结尾');
  const quote = result.entities.find((entity) => entity.type === 'blockquote');
  assert.ok(quote, '必须合成一个引用块');
  assert.equal(result.text.slice(quote.offset, quote.offset + quote.length), '第一行\n第二行 重点\n秘密');
  assert.deepEqual(result.entities.filter((entity) => entity.type !== 'blockquote').map(({ type }) => type), ['bold', 'spoiler']);
  const inner = result.entities.find((entity) => entity.type === 'bold');
  assert.equal(result.text.slice(inner.offset, inner.offset + inner.length), '重点');
  assert.equal(result.entities.find((entity) => entity.type === 'spoiler').type, 'spoiler');
});


test('引用行内的长 spoiler 跨段后仍是"引用 + spoiler"，不留孤立前缀', () => {
  const secret = '机密内容'.repeat(75);
  const source = '> ||' + secret + '||';
  const chunks = splitMarkdown(source, 200);
  assert.ok(chunks.length > 1, '需要分段');
  for (const text of chunks) {
    assert.doesNotMatch(text.trim(), /^>\s*$/u, '不能产生孤立的引用前缀：' + JSON.stringify(text));
    const result = renderMarkdown(text);
    assert.ok(!result.text.includes('||'), '不能残留未成对定界符：' + text);
    const quote = result.entities.find((entity) => entity.type === 'blockquote');
    const spoiler = result.entities.find((entity) => entity.type === 'spoiler');
    assert.ok(quote !== undefined, '每段都要有引用块：' + text);
    assert.ok(spoiler !== undefined, '每段都要有 spoiler：' + text);
    assert.ok(spoiler.offset >= quote.offset);
  }
  assert.equal(chunks.map((text) => renderMarkdown(text).text).join('').replace(/\s+/gu, ''),
    renderMarkdown(source).text.replace(/\s+/gu, ''), '拼接内容必须完整');
});

test('嵌套实体按外层上下文降级：spoiler 内行内代码、引用内链接都只保留文字', () => {
  const spoiler = renderMarkdown('||`npm test`||');
  assert.equal(spoiler.text, 'npm test');
  assert.deepEqual(spoiler.entities.map((entity) => entity.type), ['spoiler'], 'code 不能嵌在 spoiler 里');

  const quoted = renderMarkdown('> 见 [文档](https://example.com) 与 `npm test`');
  assert.equal(quoted.text, '见 文档 与 npm test');
  assert.deepEqual(quoted.entities.map((entity) => entity.type), ['blockquote'], '链接与行内代码都不能嵌进引用块');
  // 引用外两者都照常保留实体。
  assert.deepEqual(renderMarkdown('[文档](https://example.com)').entities.map((entity) => entity.type), ['text_link']);
});
test('引用块被分段切开时每段都是独立合法的引用块', () => {
  const source = Array.from({ length: 40 }, (_, index) => '> 第' + String(index) + '行引用内容').join('\n');
  const chunks = splitMarkdown(source, 80);
  assert.ok(chunks.length > 1, '需要产生分段才有意义');
  for (const text of chunks) {
    const result = renderMarkdown(text);
    assert.ok(text.length <= 80);
    for (const entity of result.entities) {
      assert.ok(entity.offset >= 0 && entity.offset + entity.length <= result.text.length, '实体不能越界');
      if (entity.type === 'blockquote') assert.ok(entity.length > 0);
    }
  }
});


test('长 spoiler 分段后每段都带 || 定界符，任何一段都不会明文露出', () => {
  const secret = '机密内容'.repeat(30);
  const source = '前言 ' + '||' + secret + '||' + ' 结尾';
  const chunks = splitMarkdown(source, 60);
  assert.ok(chunks.length > 2, '需要产生多段');
  for (const text of chunks) {
    assert.ok(text.length <= 60, '每段都在上限内');
    const result = renderMarkdown(text);
    assert.ok(!result.text.includes('||'), '不能残留未成对的定界符：' + text);
    if (result.text.includes('机密')) assert.ok(result.entities.some((entity) => entity.type === 'spoiler'), '含隐藏内容的分段必须有 spoiler 实体');
  }
  // 拼起来仍是原文（切块只加定界符，不改字）
  const joined = chunks.map((text) => renderMarkdown(text).text).join('');
  assert.equal(joined.replace(/\s+/gu, ''), renderMarkdown(source).text.replace(/\s+/gu, ''));
});

test('长引用行分段后每段都保留 blockquote', () => {
  const source = '> ' + '引用内容'.repeat(30);
  const chunks = splitMarkdown(source, 50);
  assert.ok(chunks.length > 2);
  for (const text of chunks) {
    assert.ok(text.length <= 50);
    const result = renderMarkdown(text);
    assert.ok(result.entities.some((entity) => entity.type === 'blockquote'), '每段都要有引用块：' + text);
    assert.ok(!result.text.startsWith('>'), '引用前缀必须被解析掉：' + text);
  }
  assert.equal(chunks.map((text) => renderMarkdown(text).text).join('').replace(/\s+/gu, ''),
    renderMarkdown(source).text.replace(/\s+/gu, ''), '分段不得吞字');
});

test('spoiler 内的行内样式不留字面星号，引用内的行内代码降级为纯文本', () => {
  const spoiler = renderMarkdown('||**机密**||');
  assert.equal(spoiler.text, '机密', '不得出现字面星号');
  assert.deepEqual(spoiler.entities.map((entity) => entity.type), ['bold', 'spoiler']);
  assert.equal(spoiler.entities[1].length, 2);

  const quoted = renderMarkdown('> 跑 `npm test` 校验');
  assert.equal(quoted.text, '跑 npm test 校验');
  assert.deepEqual(quoted.entities.map((entity) => entity.type), ['blockquote'], '引用内不再叠 code 实体');
  // 引用外的行内代码照常保留实体。
  assert.deepEqual(renderMarkdown('跑 `npm test` 校验').entities.map((entity) => entity.type), ['code']);
});

test('超长单行行内代码分段后每段都在上限内，且不丢尾部内容', () => {
  const source = '`' + 'x'.repeat(4292) + 'END' + '`';
  const chunks = splitMarkdown(source, 4080);
  for (const text of chunks) {
    assert.ok(text.length <= 4080, '每段都必须在上限内（超限会被 clampText 静默截断）：实际 ' + String(text.length));
  }
  assert.ok(chunks.length > 1, '需要分段');
  for (const text of chunks) {
    const result = renderMarkdown(text);
    assert.ok(!result.text.includes('`'), '不能残留失衡的反引号：' + text.slice(0, 20) + '…');
  }
  assert.ok(chunks.map((text) => renderMarkdown(text).text).join('').includes('END'), '尾部内容不得丢失');
});

test('长行内代码里的字面 || 不被当成 spoiler，内容逐字保留', () => {
  const body = 'if(a || ' + 'x'.repeat(4150) + ' || b) END';
  const source = '`' + body + '`';
  const chunks = splitMarkdown(source, 4080);
  for (const text of chunks) {
    assert.ok(text.length <= 4080, '每段都必须在上限内：实际 ' + String(text.length));
  }
  assert.ok(chunks.length > 1, '需要分段');
  const rendered = chunks.map((text) => renderMarkdown(text));
  assert.equal(rendered.map((result) => result.text).join(''), body, '正文必须与原代码逐字相等');
  for (const result of rendered) {
    assert.deepEqual([...new Set(result.entities.map((entity) => entity.type))], ['code'], '只能有 code 实体，不能出现 spoiler');
    assert.ok(!result.text.includes('`'), '不能残留反引号');
  }
  assert.equal((body.match(/\|\|/gu) ?? []).length, 2);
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
