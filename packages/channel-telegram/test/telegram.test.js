import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { attachmentsOf, threadForAction, threadForSend, threadIdOf } from '../src/normalize.js';
import { createHttpTransport } from '../src/transport.js';
describe('归一化', () => {
  it('General 话题归一为 "1"，发送时转回 None', () => {
    assert.equal(threadIdOf({ is_topic_message: true }), '1');
    assert.equal(threadIdOf({ is_topic_message: true, message_thread_id: 7 }), '7');
    assert.equal(threadIdOf({}), undefined);
    assert.equal(threadForSend('1'), undefined);
    assert.equal(threadForSend('7'), 7);
    assert.equal(threadForSend(undefined), undefined);
    // typing 方向相反：General 的 1 必须保留
    assert.equal(threadForAction('1'), 1);
    assert.equal(threadForAction('7'), 7);
    assert.equal(threadForAction(undefined), undefined);
  });

  it('照片/文档/语音都提取成附件描述', () => {
    const attachments = attachmentsOf({
      photo: [{ file_id: 'small', file_size: 10 }, { file_id: 'big', file_size: 99 }],
      document: { file_id: 'doc', file_name: '报告.pdf', file_size: 12 },
      voice: { file_id: 'voice', file_size: 3 }
    });
    assert.deepEqual(attachments, [
      { kind: 'photo', mime:'image/jpeg', size: 99, fileId: 'big' },
      { kind: 'document', mime:undefined, name: '报告.pdf', size: 12, fileId: 'doc' },
      { kind: 'voice', mime:undefined, size: 3, fileId: 'voice' }
    ]);
  });

});

describe('HTTP 传输（stub fetch）', () => {
  /** @param {(url: string, init: any) => any} handler */
  function stubFetch(handler) {
    /** @type {Array<{ url: string, body: any }>} */
    const calls = [];
    /** @type {any} */
    const impl = async (url, init) => {
      calls.push({ url: String(url), body: init?.body === undefined ? undefined : JSON.parse(init.body) });
      const payload = await handler(String(url), init);
      return { ok: true, status: 200, json: async () => payload };
    };
    return { impl, calls };
  }


  it('setMessageReaction：emoji 传 emoji reaction，空值传空数组撤掉', async () => {
    const { impl, calls } = stubFetch(async () => ({ ok: true, result: true }));
    const transport = createHttpTransport({ token: '123:abc', fetchImpl: impl });
    await transport.setMessageReaction({ chatId: 42, messageId: 7, emoji: '👀' });
    assert.match(calls[0].url, /\/setMessageReaction$/u);
    assert.equal(calls[0].body.chat_id, 42);
    assert.equal(calls[0].body.message_id, 7);
    assert.deepEqual(calls[0].body.reaction, [{ type: 'emoji', emoji: '👀' }]);

    await transport.setMessageReaction({ chatId: 42, messageId: 7, emoji: null });
    assert.deepEqual(calls[1].body.reaction, []);
    await transport.setMessageReaction({ chatId: 42, messageId: 7, emoji: '' });
    assert.deepEqual(calls[2].body.reaction, []);
  });

  it('getUpdates 带上 offset/timeout，sendMessage 带 chat_id 与 reply_markup', async () => {
    const { impl, calls } = stubFetch(async (url) => {
      if (url.endsWith('/getUpdates')) return { ok: true, result: [{ update_id: 1 }] };
      return { ok: true, result: { message_id: 5 } };
    });
    const transport = createHttpTransport({ token: '123:abc', fetchImpl: impl });
    const updates = await transport.getUpdates({ offset: 3, timeoutSeconds: 0 });
    assert.deepEqual(updates, [{ update_id: 1 }]);
    assert.match(calls[0].url, /\/bot123:abc\/getUpdates$/u);
    assert.equal(calls[0].body.offset, 3);

    const sent = await transport.sendMessage({ chatId: 42, threadId: 7, text: 'hi', keyboard: { inline_keyboard: [] } });
    assert.deepEqual(sent, { message_id: 5 });
    assert.equal(calls[1].body.chat_id, 42);
    assert.equal(calls[1].body.message_thread_id, 7);
    assert.deepEqual(calls[1].body.reply_markup, { inline_keyboard: [] });
  });

  it('setMyCommands 带 scope，sendChatAction 原样传 message_thread_id=1，getChat 透传', async () => {
    const { impl, calls } = stubFetch(async (url) => {
      if (url.endsWith('/getChat')) return { ok: true, result: { id: -100, type: 'supergroup', is_forum: true } };
      return { ok: true, result: true };
    });
    const transport = createHttpTransport({ token: '123:abc', fetchImpl: impl });
    await transport.setMyCommands({ commands: [{ command: 'new', description: '开新会话' }], scope: { type: 'all_group_chats' } });
    assert.deepEqual(calls[0].body.scope, { type: 'all_group_chats' });
    assert.deepEqual(calls[0].body.commands, [{ command: 'new', description: '开新会话' }]);

    await transport.sendChatAction({ chatId: 42, threadId: 1 });
    assert.equal(calls[1].body.message_thread_id, 1, 'General 必须带 1，不能用 threadForSend 抹掉');
    assert.equal(calls[1].body.action, 'typing');

    const chat = await transport.getChat({ chatId: -100 });
    assert.equal(chat.type, 'supergroup');
    assert.equal(calls[2].body.chat_id, -100);
  });

  it('自定义 API 地址下的 JSON、上传与下载请求都禁止重定向', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tg-http-'));
    const file = join(dir, 'report.txt');
    writeFileSync(file, 'hello');
    /** @type {Array<{ url: string, init: any }>} */
    const calls = [];
    /** @type {any} */
    const impl = async (url, init) => {
      calls.push({ url: String(url), init });
      const result = String(url).endsWith('/getFile') ? { file_path: 'documents/report.txt' } : { message_id: 9 };
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, result }),
        arrayBuffer: async () => Buffer.from('downloaded')
      };
    };
    const apiBase = 'https://telegram.example/api';
    const transport = createHttpTransport({ token: '123:abc', apiBase, fetchImpl: impl });
    await transport.getMe();
    await transport.sendDocument({ chatId: 42, path: file });
    const downloaded = await transport.downloadFile({ fileId: 'file-id' });
    assert.equal(downloaded.bytes.toString(), 'downloaded');
    assert.equal(calls.length, 4);
    assert.ok(calls.every(({ init }) => init.redirect === 'error'));
    assert.ok(calls.every(({ url }) => url.startsWith(apiBase)));
  });

  it('429 抛带 retryAfterMs 的错误，供 core 的限速器重排队', async () => {
    const { impl } = stubFetch(async () => ({ ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: 3 } }));
    const transport = createHttpTransport({ token: '123:abc', fetchImpl: impl });
    await assert.rejects(async () => await transport.getUpdates({ offset: 0 }), (error) => {
      assert.equal(/** @type {any} */ (error).retryAfterMs, 3000);
      return true;
    });
  });


  it('5xx 与读不懂的响应标 published=unknown，4xx 才标 published=no', async () => {
    const gateway = createHttpTransport({ token: '123:abc', fetchImpl: async () => ({ ok: false, status: 502, json: async () => ({ ok: false, error_code: 502, description: 'Bad Gateway' }) }) });
    await assert.rejects(async () => await gateway.sendMessage({ chatId: 42, text: 'hi' }), (error) => {
      assert.equal(/** @type {any} */ (error).published, 'unknown');
      assert.equal(/** @type {any} */ (error).telegramCode, undefined, '5xx 不能给 telegramCode，否则会被当成明确拒绝而重发');
      return true;
    });

    // 网关直接回 HTML：解析失败也要给出明确判定，而不是 SyntaxError。
    const html = createHttpTransport({ token: '123:abc', fetchImpl: async () => new Response('<html>502 Bad Gateway</html>', { status: 502 }) });
    await assert.rejects(async () => await html.sendMessage({ chatId: 42, text: 'hi' }), (error) => {
      assert.equal(/** @type {any} */ (error).published, 'unknown');
      return true;
    });

    const rejected = createHttpTransport({ token: '123:abc', fetchImpl: async () => ({ ok: false, status: 400, json: async () => ({ ok: false, error_code: 400, description: 'Bad Request: chat not found' }) }) });
    await assert.rejects(async () => await rejected.sendMessage({ chatId: 42, text: 'hi' }), (error) => {
      assert.equal(/** @type {any} */ (error).published, 'no');
      assert.equal(/** @type {any} */ (error).telegramCode, 400);
      return true;
    });

    const limited = createHttpTransport({ token: '123:abc', fetchImpl: async () => ({ ok: false, status: 429, json: async () => ({ ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: 2 } }) }) });
    await assert.rejects(async () => await limited.sendMessage({ chatId: 42, text: 'hi' }), (error) => {
      assert.equal(/** @type {any} */ (error).published, 'no');
      assert.equal(/** @type {any} */ (error).retryAfterMs, 2000);
      return true;
    });
  });


  it('读不懂的响应与 HTTP 5xx 一律按回执未确认，都不给可信 telegramCode', async () => {
    // 网关用 HTML 回 400：没有 JSON 就没有平台回执，不能当成"明确拒收"。
    const html400 = createHttpTransport({ token: '123:abc', fetchImpl: async () => new Response('<html>bad request</html>', { status: 400 }) });
    await assert.rejects(async () => await html400.sendMessage({ chatId: 42, text: 'x' }), (error) => {
      assert.equal(/** @type {any} */ (error).published, 'unknown');
      assert.equal(/** @type {any} */ (error).telegramCode, undefined);
      return true;
    });

    // 网关用 502 包了一个 error_code:400 的 body：HTTP 5xx 优先，仍是未确认。
    const wrapped = createHttpTransport({ token: '123:abc', fetchImpl: async () => ({ ok: false, status: 502, json: async () => ({ ok: false, error_code: 400, description: 'Bad Request: chat not found' }) }) });
    await assert.rejects(async () => await wrapped.sendMessage({ chatId: 42, text: 'x' }), (error) => {
      assert.equal(/** @type {any} */ (error).published, 'unknown');
      assert.equal(/** @type {any} */ (error).telegramCode, undefined);
      assert.match(/** @type {any} */ (error).message, /HTTP 502/u, 'HTTP 状态要留在错误信息里');
      return true;
    });

    // 相册同理。
    const dir = mkdtempSync(join(tmpdir(), 'tg-album-html-'));
    try {
      const a = join(dir, 'a.png');
      const b = join(dir, 'b.png');
      writeFileSync(a, 'x');
      writeFileSync(b, 'x');
      const album = createHttpTransport({ token: '123:abc', fetchImpl: async () => new Response('<html>bad request</html>', { status: 400 }) });
      await assert.rejects(async () => await album.sendAlbum({ chatId: 42, files: [{ path: a }, { path: b }] }), (error) => {
        assert.equal(/** @type {any} */ (error).published, 'unknown');
        assert.equal(/** @type {any} */ (error).telegramCode, undefined);
        return true;
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });


  it('HTTP 5xx 里的 ok:true 与 "message is not modified" 都不是成功回执', async () => {
    const okTrue = createHttpTransport({ token: '123:abc', fetchImpl: async () => ({ ok: false, status: 502, json: async () => ({ ok: true, result: { message_id: 1 } }) }) });
    await assert.rejects(async () => await okTrue.sendMessage({ chatId: 42, text: 'x' }), (error) => {
      assert.equal(/** @type {any} */ (error).published, 'unknown', 'HTTP 5xx 的 ok:true 不可信');
      return true;
    });

    const notModified = createHttpTransport({ token: '123:abc', fetchImpl: async () => ({ ok: false, status: 502, json: async () => ({ ok: false, error_code: 400, description: 'Bad Request: message is not modified' }) }) });
    await assert.rejects(async () => await notModified.editMessageText({ chatId: 42, messageId: 1, text: 'x' }), (error) => {
      assert.equal(/** @type {any} */ (error).published, 'unknown', '网关 502 不能当成编辑成功');
      return true;
    });

    // 真正的 4xx + not modified 仍然是 unchanged。
    const realUnchanged = createHttpTransport({ token: '123:abc', fetchImpl: async () => ({ ok: false, status: 400, json: async () => ({ ok: false, error_code: 400, description: 'Bad Request: message is not modified' }) }) });
    assert.deepEqual(await realUnchanged.editMessageText({ chatId: 42, messageId: 1, text: 'x' }), { unchanged: true });
  });

  it('上传前的本地文件准备失败标 published=no，保留原系统错误', async () => {
    const transport = createHttpTransport({ token: '123:abc', fetchImpl: async () => { throw new Error('不该发出请求'); } });
    await assert.rejects(async () => await transport.sendMedia('photo', { chatId: 42, path: '/definitely/missing/a.png' }), (error) => {
      assert.equal(/** @type {any} */ (error).published, 'no');
      assert.match(/** @type {any} */ (error).message, /ENOENT/u);
      return true;
    });
    await assert.rejects(async () => await transport.sendAlbum({ chatId: 42, files: [{ path: '/definitely/missing/a.png' }, { path: '/definitely/missing/b.png' }] }), (error) => {
      assert.equal(/** @type {any} */ (error).published, 'no');
      assert.match(/** @type {any} */ (error).message, /ENOENT/u);
      return true;
    });
  });
  it('网络错误按"未发出也不确定"处理：published=unknown', async () => {
    const transport = createHttpTransport({ token: '123:abc', fetchImpl: async () => { throw new TypeError('fetch failed'); } });
    await assert.rejects(async () => await transport.sendMessage({ chatId: 42, text: 'hi' }), (error) => {
      assert.equal(/** @type {any} */ (error).published, 'unknown');
      assert.equal(/** @type {any} */ (error).kind, undefined);
      return true;
    });
  });

  it('明确带有 beforeRequestWrite 标记的握手前断连归类为 published=no + kind=retryable，且脱敏凭据', async () => {
    const proxy = 'http://proxyUser:s3cr3tPass@127.0.0.1:7890';
    const token = '123456:SuperSecretBotToken';
    const transport = createHttpTransport({
      token,
      proxy,
      fetchImpl: async () => {
        const err = Object.assign(new Error(`connect ${proxy} for https://api.telegram.org/bot${token}/sendMessage failed`), {
          code: 'ECONNRESET'
        });
        Object.defineProperty(err, 'beforeRequestWrite', { value: true, enumerable: true, writable: false });
        throw err;
      }
    });
    await assert.rejects(async () => await transport.sendMessage({ chatId: 42, text: 'hi' }), (error) => {
      assert.equal(/** @type {any} */ (error).published, 'no');
      assert.equal(/** @type {any} */ (error).kind, 'retryable');
      assert.match(/** @type {any} */ (error).message, /ECONNRESET/u);
      assert.ok(!/** @type {any} */ (error).message.includes(token));
      assert.ok(!/** @type {any} */ (error).message.includes('SuperSecretBotToken'));
      assert.ok(!/** @type {any} */ (error).message.includes('s3cr3tPass'));
      assert.ok(!/** @type {any} */ (error).message.includes('proxyUser:s3cr3tPass'));
      return true;
    });
  });

  it('相册按后缀区分图片与视频，混排与超限都在本地拦下（published=no）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tg-album-'));
    try {
      const videoA = join(dir, 'a.mp4');
      const videoB = join(dir, 'b.mov');
      writeFileSync(videoA, 'video-bytes');
      writeFileSync(videoB, 'video-bytes');
      /** @type {any[]} */
      const calls = [];
      const impl = async (/** @type {any} */ url, /** @type {any} */ init) => {
        calls.push({ url: String(url), body: init?.body });
        return { ok: true, status: 200, json: async () => ({ ok: true, result: [{ message_id: 1 }, { message_id: 2 }] }) };
      };
      const transport = createHttpTransport({ token: '123:abc', fetchImpl: impl });
      const result = await transport.sendAlbum({ chatId: 42, files: [{ path: videoA }, { path: videoB, caption: '成片' }] });
      assert.equal(result.length, 2);
      const media = JSON.parse(String(calls[0].body.get('media')));
      assert.deepEqual(media.map((/** @type {any} */ item) => item.type), ['video', 'video']);
      assert.equal(media[0].media, 'attach://video0');
      assert.equal(media[1].caption, '成片');
      assert.ok(calls[0].body.get('video0') instanceof Blob);

      const photo = join(dir, 'c.png');
      writeFileSync(photo, 'png-bytes');
      await assert.rejects(async () => await transport.sendAlbum({ chatId: 42, files: [{ path: videoA }, { path: photo }] }), (error) => {
        assert.equal(/** @type {any} */ (error).telegramCode, 400);
        assert.equal(/** @type {any} */ (error).published, 'no');
        return true;
      });

      const huge = join(dir, 'd.png');
      writeFileSync(huge, Buffer.alloc(11 * 1024 * 1024));
      await assert.rejects(async () => await transport.sendAlbum({ chatId: 42, files: [huge, photo].map((path) => ({ path })) }), /10 MB/u);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('相册收到网关的 HTML 502 时不当成 400 拒绝，也不抛 SyntaxError', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tg-album-502-'));
    try {
      const a = join(dir, 'a.png');
      const b = join(dir, 'b.png');
      writeFileSync(a, 'x');
      writeFileSync(b, 'x');
      const transport = createHttpTransport({ token: '123:abc', fetchImpl: async () => new Response('<html>bad gateway</html>', { status: 502 }) });
      await assert.rejects(async () => await transport.sendAlbum({ chatId: 42, files: [{ path: a }, { path: b }] }), (error) => {
        assert.equal(/** @type {any} */ (error).published, 'unknown');
        assert.equal(/** @type {any} */ (error).telegramCode, undefined);
        return true;
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('sendDocument 走 multipart，并复用 429 语义', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tg-http-'));
    const file = join(dir, 'report.txt');
    writeFileSync(file, 'hello');
    const calls = [];
    /** @type {any} */
    const impl = async (url, init) => {
      calls.push({ url: String(url), body: init?.body });
      return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 9 } }) };
    };
    const transport = createHttpTransport({ token: '123:abc', fetchImpl: impl });
    const sent = await transport.sendDocument({ chatId: 42, path: file, caption: '报告' });
    assert.deepEqual(sent, { message_id: 9 });
    assert.match(calls[0].url, /\/sendDocument$/u);
    assert.ok(calls[0].body instanceof FormData, 'multipart body');
    assert.equal(calls[0].body.get('caption'), '报告');
  });

  it('"message is not modified" 视为成功（unchanged）', async () => {
    const { impl } = stubFetch(async () => ({ ok: false, error_code: 400, description: 'Bad Request: message is not modified' }));
    const transport = createHttpTransport({ token: '123:abc', fetchImpl: impl });
    assert.deepEqual(await transport.editMessageText({ chatId: 42, messageId: 1, text: 'same' }), { unchanged: true });
  });

  it('其它错误带上方法名与描述，便于诊断', async () => {
    const { impl } = stubFetch(async () => ({ ok: false, error_code: 401, description: 'Unauthorized' }));
    const transport = createHttpTransport({ token: '123:abc', fetchImpl: impl });
    await assert.rejects(async () => await transport.getMe(), /getMe 失败（401）：Unauthorized/u);
  });
});
