import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { fsyncDirBestEffort } from '../src/fsync.js';

/** @param {string} code */
const fsError = (code) => Object.assign(new Error(code + ': boom'), { code });

describe('目录 fsync 的错误策略', () => {
  it('EIO / ENOSPC 等真实持久化错误一律抛出（不吞）', () => {
    for (const code of ['EIO', 'ENOSPC', 'EACCES']) {
      assert.throws(
        () => fsyncDirBestEffort('/tmp/x', {
          open: () => 3,
          fsync: () => { throw fsError(code); },
          close: () => {}
        }),
        (error) => {
          assert.equal(/** @type {any} */ (error).code, code);
          assert.match(error.message, new RegExp('目录 fsync 失败（fsync .*，' + code + '）', 'u'));
          return true;
        }
      );
    }
    // open 阶段同样的错误也抛出
    assert.throws(() => fsyncDirBestEffort('/tmp/x', {
      open: () => { throw fsError('EIO'); },
      fsync: () => {},
      close: () => {}
    }), /目录 fsync 失败（open/u);
  });

  it('只对"平台不支持目录 fsync"的 EINVAL / EBADF 宽容', () => {
    for (const code of ['EINVAL', 'EBADF']) {
      assert.doesNotThrow(() => fsyncDirBestEffort('/tmp/x', {
        open: () => 3,
        fsync: () => { throw fsError(code); },
        close: () => {}
      }));
      assert.doesNotThrow(() => fsyncDirBestEffort('/tmp/x', {
        open: () => { throw fsError(code); },
        fsync: () => {},
        close: () => {}
      }));
    }
  });

  it('无论成败都会关闭 fd；关闭失败不影响结论', () => {
    let closed = 0;
    fsyncDirBestEffort('/tmp/x', { open: () => 7, fsync: () => {}, close: () => { closed += 1; } });
    assert.equal(closed, 1);
    fsyncDirBestEffort('/tmp/x', { open: () => 7, fsync: () => {}, close: () => { closed += 1; throw fsError('EIO'); } });
    assert.equal(closed, 2);
  });
});
