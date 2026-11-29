import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { DEFAULT_LIMIT_BYTES, resolveMemoryConfig } from '../src/config.js';

describe('记忆配置', () => {
  it('默认目录跟随 DSH_HOME，上限 16KiB', () => {
    const config = resolveMemoryConfig({}, /** @type {any} */ ({ DSH_HOME: '/srv/dsh' }), '/home/me');
    assert.equal(config.dir, '/srv/dsh/memory');
    assert.equal(config.limitBytes, DEFAULT_LIMIT_BYTES);
    assert.equal(DEFAULT_LIMIT_BYTES, 16384);
  });

  it('没有 DSH_HOME 时退回 ~/.dsh-assistant', () => {
    const config = resolveMemoryConfig({}, /** @type {any} */ ({}), '/home/me');
    assert.equal(config.dir, join('/home/me', '.dsh-assistant', 'memory'));
  });

  it('显式 home 优先于环境变量；dir 是相对路径时相对数据根解析', () => {
    const config = resolveMemoryConfig({ home: '/data/assistant', dir: 'notes' }, /** @type {any} */ ({ DSH_HOME: '/srv/dsh' }), '/home/me');
    assert.equal(config.dir, resolve('/data/assistant', 'notes'));
  });

  it('limitBytes 非法直接抛错（不静默回落）', () => {
    assert.throws(() => resolveMemoryConfig({ limitBytes: 0 }), /limitBytes 必须是正整数/u);
    assert.throws(() => resolveMemoryConfig({ limitBytes: 1.5 }), /limitBytes 必须是正整数/u);
    assert.throws(() => resolveMemoryConfig({ limitBytes: 'big' }), /limitBytes 必须是正整数/u);
  });
});
