import assert from 'node:assert/strict';
import { existsSync, fsyncSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { bumpEpoch, epochPathFor, readEpoch } from '../src/choice-epoch.js';

describe('短号进程代次（epoch）', () => {
  it('单调递增并原子落盘：1 → 2 → 3，文件 0600', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wecom-epoch-'));
    assert.equal(readEpoch(dir), 0, '没有文件时按 0');
    assert.equal(bumpEpoch(dir), 1);
    assert.equal(bumpEpoch(dir), 2);
    assert.equal(bumpEpoch(dir), 3);
    assert.equal(readEpoch(dir), 3);
    assert.equal(statSync(epochPathFor(dir)).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(readFileSync(epochPathFor(dir), 'utf8')), { version: 1, epoch: 3 });
  });

  it('文件损坏/内容非法时**抛错拒绝启动**（绝不静默回退到 0 复用历史短号）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wecom-epoch-bad-'));
    mkdirSync(dir, { recursive: true });
    writeFileSync(epochPathFor(dir), '{oops', { mode: 0o600 });
    assert.throws(() => readEpoch(dir), (error) => {
      assert.equal(/** @type {any} */ (error).code, 'WECOM_EPOCH_INVALID');
      assert.match(error.message, /不是合法 JSON/u);
      return true;
    });
    assert.throws(() => bumpEpoch(dir), /不是合法 JSON/u);

    for (const bad of [-5, 0, 1.5, 'abc', null, true, false, '1', [], {}]) {
      writeFileSync(epochPathFor(dir), JSON.stringify({ version: 1, epoch: bad }), { mode: 0o600 });
      assert.throws(() => readEpoch(dir), (error) => {
        assert.equal(/** @type {any} */ (error).code, 'WECOM_EPOCH_INVALID');
        assert.match(error.message, /epoch 必须是正整数/u);
        return true;
      }, 'epoch=' + JSON.stringify(bad));
    }
    // 严格类型：boolean / 字符串数字都不能被 Number() 悄悄转成 1
    assert.throws(() => {
      writeFileSync(epochPathFor(dir), JSON.stringify({ version: 1, epoch: true }), { mode: 0o600 });
      return readEpoch(dir);
    }, /epoch 必须是正整数/u);

    // 读盘错误（这里是 EISDIR）同样抛错，不按 0 处理
    const dirAsFile = mkdtempSync(join(tmpdir(), 'wecom-epoch-dir-'));
    mkdirSync(epochPathFor(dirAsFile), { recursive: true });
    assert.throws(() => readEpoch(dirAsFile), /读取失败/u);
    assert.throws(() => bumpEpoch(dirAsFile), /读取失败/u);
  });

  it('缺代次文件但状态目录非空：抛 WECOM_EPOCH_MISSING 拒启（绝不静默归零）', () => {
    for (const leftover of ['inbox-done.json', 'inbox-queue.jsonl', '.initialized', 'anything-else']) {
      const dir = mkdtempSync(join(tmpdir(), 'wecom-epoch-lost-'));
      writeFileSync(join(dir, leftover), '', { mode: 0o600 });
      assert.equal(existsSync(epochPathFor(dir)), false);
      assert.throws(() => readEpoch(dir), (error) => {
        assert.equal(/** @type {any} */ (error).code, 'WECOM_EPOCH_MISSING');
        assert.match(error.message, /状态目录 .* 非空/u);
        assert.match(error.message, new RegExp(leftover.replace('.', '\\.'), 'u'));
        return true;
      }, '残留文件=' + leftover);
      assert.throws(() => bumpEpoch(dir), /非空/u, 'bump 同样必须拒启');
    }

    // 真正的首次初始化：目录不存在或完全为空 → 0，bump 得到 1
    const fresh = mkdtempSync(join(tmpdir(), 'wecom-epoch-fresh-'));
    assert.equal(readEpoch(fresh), 0);
    assert.equal(bumpEpoch(fresh), 1);
    assert.equal(readEpoch(join(tmpdir(), 'does-not-exist-' + String(Date.now()))), 0);
  });

  it('只发过出站审批（没有任何 inbox 文件）后 epoch 文件丢失：靠 .initialized 拒启', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wecom-epoch-marker-'));
    assert.equal(bumpEpoch(dir), 1);
    assert.equal(existsSync(join(dir, '.initialized')), true, 'bump 必须留下初始化标记');
    assert.equal(statSync(join(dir, '.initialized')).mode & 0o777, 0o600);
    // 这个账号从没收过入站消息，只发过出站审批 —— 目录里只有标记与 epoch
    assert.deepEqual(readdirSync(dir).sort(), ['.initialized', 'choice-epoch.json']);
    rmSync(epochPathFor(dir));

    assert.throws(() => readEpoch(dir), (error) => {
      assert.equal(/** @type {any} */ (error).code, 'WECOM_EPOCH_MISSING');
      assert.match(error.message, /\.initialized/u, '拒启消息要点出残留的初始化标记');
      return true;
    });
    assert.throws(() => bumpEpoch(dir), /非空/u);
  });

  it('readdir 抛 EACCES / EIO 时直接拒启（不静默返回 0）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wecom-epoch-readdir-'));
    for (const code of ['EACCES', 'EIO']) {
      const readdir = () => { throw Object.assign(new Error(code + ': boom'), { code }); };
      assert.throws(() => readEpoch(dir, { readdir }), (error) => {
        assert.equal(/** @type {any} */ (error).code, 'WECOM_EPOCH_INVALID');
        assert.match(error.message, new RegExp('无法读取状态目录 .*' + code, 'u'));
        return true;
      }, 'readEpoch ' + code);
      assert.throws(() => bumpEpoch(dir, { readdir }), /无法读取状态目录/u, 'bumpEpoch ' + code);
    }
    // 目录不存在（readdir ENOENT）才算首次初始化
    assert.equal(readEpoch(dir, { readdir: () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); } }), 0);
  });



  it('rename 前被 SIGKILL 留下的孤儿临时文件：按首次初始化继续，bump 时清理', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wecom-epoch-orphan-'));
    // 模拟：首次初始化写到临时文件后、rename 前被强杀
    writeFileSync(join(dir, 'choice-epoch.json.tmp-99999'), '{"version":1,"epoch":1}\n', { mode: 0o600 });
    assert.equal(readEpoch(dir), 0, '只剩孤儿临时文件 ⇒ 视为首次初始化未完成');

    assert.equal(bumpEpoch(dir), 1);
    assert.equal(readEpoch(dir), 1);
    assert.deepEqual(readdirSync(dir).sort(), ['.initialized', 'choice-epoch.json'], 'bump 必须清理孤儿临时文件');
    assert.equal(existsSync(join(dir, 'choice-epoch.json.tmp-99999')), false);

    // 对照：孤儿临时文件 + 任何其它真实状态（.initialized）→ 仍按历史状态拒启
    const mixed = mkdtempSync(join(tmpdir(), 'wecom-epoch-orphan-mixed-'));
    writeFileSync(join(mixed, '.initialized'), '', { mode: 0o600 });
    writeFileSync(join(mixed, 'choice-epoch.json.tmp-99999'), '', { mode: 0o600 });
    assert.throws(() => readEpoch(mixed), (error) => {
      assert.equal(/** @type {any} */ (error).code, 'WECOM_EPOCH_MISSING');
      assert.match(error.message, /\.initialized/u);
      return true;
    });
    assert.throws(() => bumpEpoch(mixed), /非空/u);
  });

  it('首次初始化时 epoch 落盘失败（rename EIO）：目录保持干净，恢复后重试得到 epoch = 1', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wecom-epoch-firstfail-'));
    let fail = true;
    const deps = {
      rename: (/** @type {string} */ from, /** @type {string} */ to) => {
        if (fail) {
          fail = false;
          throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
        }
        renameSync(from, to);
      }
    };
    assert.throws(() => bumpEpoch(dir, deps), (error) => {
      assert.equal(/** @type {any} */ (error).code, 'WECOM_EPOCH_INVALID');
      assert.match(error.message, /EIO/u);
      return true;
    });
    // 第一次写入失败：没有 .initialized、没有临时文件残留，目录是干净的
    assert.deepEqual(readdirSync(dir), [], '失败后目录必须保持干净：' + readdirSync(dir).join('、'));

    // 磁盘恢复后重试：正常初始化为 epoch = 1，并留下标记
    assert.equal(bumpEpoch(dir), 1);
    assert.equal(readEpoch(dir), 1);
    assert.equal(existsSync(join(dir, '.initialized')), true);
    assert.deepEqual(readdirSync(dir).sort(), ['.initialized', 'choice-epoch.json']);
  });

  it('epoch 已落盘但 .initialized 失败（fsync EIO）：不留半截标记，恢复后推进并补写', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wecom-epoch-markerfail-'));
    let calls = 0;
    const deps = {
      fsync: (/** @type {number} */ fd) => {
        calls += 1;
        // 第 1 次是 epoch 的临时文件（成功），第 2 次是标记的临时文件（失败）
        if (calls === 2) throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
        fsyncSync(fd);
      }
    };
    assert.throws(() => bumpEpoch(dir, deps), /EIO/u);
    // epoch 已经落盘；标记没有落下，也没有临时文件残留
    assert.equal(readEpoch(dir), 1);
    assert.deepEqual(readdirSync(dir), ['choice-epoch.json'], '不能留下半截标记或临时文件');

    // 恢复后重试：读到 epoch = 1 并推进到 2，同时补写标记
    assert.equal(bumpEpoch(dir), 2);
    assert.equal(readEpoch(dir), 2);
    assert.equal(existsSync(join(dir, '.initialized')), true);
  });

  it('写盘失败时抛错（调用方据此拒绝启动）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wecom-epoch-fail-'));
    mkdirSync(epochPathFor(dir), { recursive: true }); // 让 rename 落到目录上
    assert.throws(() => bumpEpoch(dir), /EISDIR|ENOTEMPTY|EEXIST|EPERM/u);
  });
});
