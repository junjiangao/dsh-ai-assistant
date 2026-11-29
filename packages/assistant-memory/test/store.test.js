import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { MemoryLimitError, MemoryStore, TARGET_FILES } from '../src/store.js';

/** @param {{ limitBytes?: number }} [options] */
function makeStore(options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'memory-store-'));
  return { dir, store: new MemoryStore({ dir: join(dir, 'memory'), limitBytes: options.limitBytes ?? 16384 }) };
}

/** @param {string} path */
function mode(path) {
  return statSync(path).mode & 0o777;
}

describe('记忆存储', () => {
  it('首次读取：目录被创建（0700），两个文件都报告为空', () => {
    const { dir, store } = makeStore();
    assert.equal(mode(store.dir), 0o700);
    assert.equal(store.readForTool('memory').content, '');
    assert.equal(store.readForTool('memory').empty, true);
    assert.equal(store.readForTool('memory').path, join(dir, 'memory', TARGET_FILES.memory));
    const status = store.status();
    assert.equal(status.limit_bytes, 16384);
    assert.deepEqual(status.files.map((file) => file.target), ['memory', 'user']);
  });

  it('append 写入：0600 权限、尾部单个换行、无残留临时文件', () => {
    const { store } = makeStore();
    const stat = store.update('memory', 'append', '主机是 Ubuntu 24.04');
    assert.equal(readFileSync(stat.path, 'utf8'), '主机是 Ubuntu 24.04\n');
    assert.equal(mode(stat.path), 0o600);
    assert.equal(stat.bytes, Buffer.byteLength('主机是 Ubuntu 24.04\n', 'utf8'));
    assert.equal(stat.empty, false);
    assert.deepEqual(readdirSync(store.dir), [TARGET_FILES.memory]);
  });

  it('连续 append 用空行分隔；已有换行不会累积空行', () => {
    const { store } = makeStore();
    store.update('memory', 'append', '第一条');
    store.update('memory', 'append', '第二条\n\n');
    store.update('memory', 'append', '第三条');
    assert.equal(store.readForTool('memory').content, '第一条\n\n第二条\n\n第三条\n');
  });

  it('replace 整体覆盖；空内容即清空文件', () => {
    const { store } = makeStore();
    store.update('user', 'append', '喜欢直接给结论');
    store.update('user', 'replace', '只保留这一条');
    assert.equal(store.readForTool('user').content, '只保留这一条\n');
    const cleared = store.update('user', 'replace', '   ');
    assert.equal(cleared.bytes, 0);
    assert.equal(store.readForTool('user').content, '');
  });

  it('超出字节上限时抛 MemoryLimitError，文件保持原样', () => {
    const { store } = makeStore({ limitBytes: 32 });
    store.update('memory', 'append', 'ok');
    const before = store.readForTool('memory').content;
    assert.throws(
      () => store.update('memory', 'append', 'x'.repeat(40)),
      (error) => {
        assert.ok(error instanceof MemoryLimitError);
        assert.equal(/** @type {any} */ (error).code, 'MEMORY_LIMIT');
        assert.match(error.message, /超过上限 32 字节/u);
        return true;
      }
    );
    assert.equal(store.readForTool('memory').content, before);
  });

  it('append 空内容与非法 mode 直接报错', () => {
    const { store } = makeStore();
    assert.throws(() => store.update('memory', 'append', '   '), /非空 content/u);
    // @ts-expect-error 故意传非法 mode
    assert.throws(() => store.update('memory', 'merge', 'x'), /append 或 replace/u);
    assert.throws(() => store.pathFor(/** @type {any} */ ('both')), /memory 或 user/u);
  });

  it('手改超限的大文件：提示词路径按字节截断且不产生替换字符', () => {
    const { store } = makeStore({ limitBytes: 24 });
    writeFileSync(join(store.dir, TARGET_FILES.memory), '中文记忆'.repeat(10), 'utf8');
    const file = store.readForPrompt('memory');
    assert.equal(file.truncated, true);
    assert.ok(Buffer.byteLength(file.text, 'utf8') <= 24);
    assert.doesNotMatch(file.text, /\uFFFD/u);
    // 工具路径读原文，不做截断：让模型自己看到真实体积并决定怎么精简。
    assert.equal(store.readForTool('memory').bytes, Buffer.byteLength('中文记忆'.repeat(10), 'utf8'));
  });
});
