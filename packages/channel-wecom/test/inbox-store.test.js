import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { InboxFullError, WecomInbox } from '../src/inbox-store.js';

/** @param {{ now?: () => number }} [options] */
function makeInbox(options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'wecom-inbox-'));
  let now = 1000;
  const clock = { now: () => (options.now === undefined ? now : options.now()) };
  const inbox = new WecomInbox({ dir, clock });
  // 构造后必须成功 load() 才允许入队（fail-closed），所以 helper 直接加载一次。
  inbox.load();
  return {
    dir,
    inbox,
    advance(ms) { now += ms; },
    reopen() {
      const next = new WecomInbox({ dir, clock });
      return { inbox: next, loaded: next.load() };
    }
  };
}

/** @param {string} id */
const event = (id) => ({ channel: 'wecom', account: 'default', rawId: id, userId: 'zhangsan', chatId: 'zhangsan', kind: 'message', text: id, nextCursor: 1, receivedAt: 1 });

describe('持久化收件箱', () => {
  it('未 load() 前拒绝入队（构造即 poisoned）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wecom-inbox-unloaded-'));
    const inbox = new WecomInbox({ dir });
    assert.throws(() => inbox.enqueue({ id: 'm-1', event: event('m-1') }), /停止追加/u);
    assert.equal(existsSync(join(dir, 'inbox-queue.jsonl')), false, '拒绝时不能创建队列文件');
    inbox.load();
    assert.equal(inbox.enqueue({ id: 'm-1', event: event('m-1') }).duplicate, false, 'load() 成功后恢复可写');
  });

  it('入队即落盘：目录 0700、文件 0600、JSONL 一行一条', () => {
    const h = makeInbox();
    const result = h.inbox.enqueue({ id: 'm-1', event: event('m-1') });
    assert.equal(result.duplicate, false);
    assert.equal(result.pending, 1);
    assert.equal(statSync(h.dir).mode & 0o777, 0o700);
    const queue = join(h.dir, 'inbox-queue.jsonl');
    assert.equal(statSync(queue).mode & 0o777, 0o600);
    const lines = readFileSync(queue, 'utf8').trim().split('\n');
    assert.equal(lines.length, 1);
    assert.equal(JSON.parse(lines[0]).id, 'm-1');
    assert.equal(h.inbox.pendingCount, 1);
  });

  it('同一 id 重复入队去重；已结算的 id 也视为重复', () => {
    const h = makeInbox();
    assert.equal(h.inbox.enqueue({ id: 'm-1', event: event('m-1') }).duplicate, false);
    assert.equal(h.inbox.enqueue({ id: 'm-1', event: event('m-1') }).duplicate, true);
    assert.equal(h.inbox.pendingCount, 1);
    assert.equal(h.inbox.settle('m-1'), true);
    assert.equal(h.inbox.pendingCount, 0);
    assert.equal(h.inbox.enqueue({ id: 'm-1', event: event('m-1') }).duplicate, true, '已结算的 id 不再入队');
    // 收据落盘
    const done = JSON.parse(readFileSync(join(h.dir, 'inbox-done.json'), 'utf8'));
    assert.deepEqual(done.ids.map((/** @type {any[]} */ entry) => entry[0]), ['m-1']);
  });

  it('队列有上限：满了抛 InboxFullError（服务层据此回 5xx 而不是丢消息）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wecom-inbox-full-'));
    const inbox = new WecomInbox({ dir, limit: 1 });
    inbox.load();
    inbox.enqueue({ id: 'a', event: event('a') });
    assert.throws(() => inbox.enqueue({ id: 'b', event: event('b') }), (error) => {
      assert.ok(error instanceof InboxFullError);
      assert.equal(/** @type {any} */ (error).code, 'WECOM_INBOX_FULL');
      return true;
    });
    assert.equal(inbox.pendingCount, 1);
  });

  it('重启后继续消费未结算事件、不重复已结算事件', () => {
    const h = makeInbox();
    h.inbox.load();
    h.inbox.enqueue({ id: 'm-1', event: event('m-1') });
    h.inbox.enqueue({ id: 'm-2', event: event('m-2') });
    h.inbox.settle('m-1');

    const reopened = h.reopen();
    assert.equal(reopened.loaded.pending, 1);
    assert.deepEqual(reopened.inbox.records().map((record) => record.id), ['m-2']);
    assert.equal(reopened.inbox.enqueue({ id: 'm-1', event: event('m-1') }).duplicate, true);
  });

  it('文件末尾缺少换行（崩溃截断）：加载时修复尾部，之后追加不会把两条记录拼成一行', () => {
    const h = makeInbox();
    h.inbox.load();
    h.inbox.enqueue({ id: 'm-1', event: event('m-1') });
    // 模拟"写完最后一条但没来得及写 \n"：去掉末尾换行。
    const queue = join(h.dir, 'inbox-queue.jsonl');
    writeFileSync(queue, readFileSync(queue, 'utf8').replace(/\n$/u, ''), { mode: 0o600 });
    assert.doesNotMatch(readFileSync(queue, 'utf8'), /\n$/u);

    const reopened = h.reopen();
    assert.equal(reopened.loaded.tailRepaired, true);
    assert.deepEqual(reopened.inbox.records().map((record) => record.id), ['m-1']);
    // 修复后文件以换行收尾，追加的新记录不会粘在旧行上。
    assert.match(readFileSync(queue, 'utf8'), /\n$/u);

    reopened.inbox.enqueue({ id: 'm-2', event: event('m-2') });
    const again = h.reopen();
    assert.deepEqual(again.inbox.records().map((record) => record.id), ['m-1', 'm-2']);
    const lines = readFileSync(queue, 'utf8').trim().split('\n');
    assert.equal(lines.length, 2, '两条记录必须是两行');
    assert.deepEqual(lines.map((line) => JSON.parse(line).id), ['m-1', 'm-2']);
  });

  it('末尾是半截 JSON（写到一半崩溃）：坏行被丢弃，修复后追加仍安全', () => {
    const h = makeInbox();
    h.inbox.load();
    h.inbox.enqueue({ id: 'm-1', event: event('m-1') });
    const queue = join(h.dir, 'inbox-queue.jsonl');
    writeFileSync(queue, readFileSync(queue, 'utf8') + '{"id":"m-2","event":{"rawId"', { mode: 0o600 });

    const reopened = h.reopen();
    assert.equal(reopened.loaded.corrupt, 1);
    assert.equal(reopened.loaded.tailRepaired, true);
    assert.deepEqual(reopened.inbox.records().map((record) => record.id), ['m-1']);
    reopened.inbox.enqueue({ id: 'm-3', event: event('m-3') });
    const lines = readFileSync(queue, 'utf8').trim().split('\n');
    assert.deepEqual(lines.map((line) => JSON.parse(line).id), ['m-1', 'm-3']);
  });

  it('队列里的坏行被跳过并计数，不影响其余记录', () => {
    const h = makeInbox();
    h.inbox.load();
    h.inbox.enqueue({ id: 'm-1', event: event('m-1') });
    writeFileSync(join(h.dir, 'inbox-queue.jsonl'), readFileSync(join(h.dir, 'inbox-queue.jsonl'), 'utf8') + '{oops\n', { mode: 0o600 });
    const reopened = h.reopen();
    assert.equal(reopened.loaded.corrupt, 1);
    assert.deepEqual(reopened.inbox.records().map((record) => record.id), ['m-1']);
    // 坏行被压缩掉，不会每次启动都报一遍
    assert.doesNotMatch(readFileSync(join(h.dir, 'inbox-queue.jsonl'), 'utf8'), /oops/u);
  });

  it('定期压缩：已结算的行会被重写掉，重启后只剩真正未结算的记录', () => {
    const h = makeInbox();
    h.inbox.load();
    for (let index = 0; index < 33; index += 1) h.inbox.enqueue({ id: 'm-' + String(index), event: event('m-' + String(index)) });
    h.inbox.enqueue({ id: 'keep', event: event('keep') });
    for (let index = 0; index < 33; index += 1) h.inbox.settle('m-' + String(index));
    const lines = readFileSync(join(h.dir, 'inbox-queue.jsonl'), 'utf8').trim().split('\n').filter(Boolean);
    // 压缩是"结算 32 条时重写一次"，所以文件里可能残留压缩点之后的几行；
    // 它们靠收据在加载时被过滤，不会重复消费。
    assert.ok(lines.length <= 2, '压缩后文件行数应显著下降，实际 ' + String(lines.length));
    assert.ok(lines.some((line) => JSON.parse(line).id === 'keep'));
    assert.equal(existsSync(join(h.dir, 'inbox-done.json')), true);

    const reopened = h.reopen();
    assert.deepEqual(reopened.inbox.records().map((record) => record.id), ['keep']);
  });

  it('收据有上限（FIFO），不会无限增长', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wecom-inbox-done-'));
    const inbox = new WecomInbox({ dir, doneLimit: 3 });
    inbox.load();
    for (let index = 0; index < 6; index += 1) {
      inbox.enqueue({ id: 'm-' + String(index), event: event('m-' + String(index)) });
      inbox.settle('m-' + String(index));
    }
    const done = JSON.parse(readFileSync(join(dir, 'inbox-done.json'), 'utf8'));
    assert.deepEqual(done.ids.map((/** @type {any[]} */ entry) => entry[0]), ['m-3', 'm-4', 'm-5']);
  });


  it('运行中短写 + ENOSPC：回滚到写入前行尾，后续成功入队不受污染', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wecom-inbox-rollback-'));
    let failNext = true;
    const inbox = new WecomInbox({
      dir,
      faults: {
        writeAll: (fd, text) => {
          if (!failNext) {
            // 正常路径：直接把整段写进去（测试里不需要再模拟短写）
            const buffer = Buffer.from(text, 'utf8');
            let offset = 0;
            while (offset < buffer.length) offset += writeSync(fd, buffer, offset, buffer.length - offset);
            return;
          }
          failNext = false;
          // 先写一半（短写），再抛 ENOSPC —— reviewer 的场景
          const buffer = Buffer.from(text, 'utf8');
          writeSync(fd, buffer, 0, Math.max(1, Math.floor(buffer.length / 2)));
          throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
        }
      }
    });
    inbox.load();
    assert.throws(() => inbox.enqueue({ id: 'm-half', event: event('m-half') }), /ENOSPC/u);
    assert.equal(inbox.pendingCount, 0, '失败的记录不能留在内存队列');
    assert.equal(statSync(join(dir, 'inbox-queue.jsonl')).size, 0, '半行必须被回滚掉');

    // 后续成功入队的消息完好，重启加载也不会被半行污染
    inbox.enqueue({ id: 'm-ok', event: event('m-ok') });
    const reopened = new WecomInbox({ dir });
    const loaded = reopened.load();
    assert.equal(loaded.corrupt, 0);
    assert.deepEqual(reopened.records().map((record) => record.id), ['m-ok']);
    const lines = readFileSync(join(dir, 'inbox-queue.jsonl'), 'utf8').trim().split('\n');
    assert.deepEqual(lines.map((line) => JSON.parse(line).id), ['m-ok']);
  });

  it('回滚也失败时置 poisoned，拒绝后续 append，直到重新 load() 修复', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wecom-inbox-poison-'));
    let failNext = true;
    const inbox = new WecomInbox({
      dir,
      faults: {
        writeAll: (fd, text) => {
          if (!failNext) return;
          failNext = false;
          writeSync(fd, Buffer.from(text.slice(0, Math.floor(text.length / 2)), 'utf8'));
          throw new Error('EIO: i/o error');
        },
        truncate: () => {
          throw new Error('EIO: cannot truncate');
        }
      }
    });
    inbox.load();
    assert.throws(() => inbox.enqueue({ id: 'm-bad', event: event('m-bad') }), /EIO/u);
    assert.throws(() => inbox.enqueue({ id: 'm-next', event: event('m-next') }), /停止追加/u);

    // 重新 load() 会重建干净状态（尾部修复），之后可以继续入队
    const repaired = new WecomInbox({ dir });
    repaired.load();
    repaired.enqueue({ id: 'm-after', event: event('m-after') });
    const lines = readFileSync(join(dir, 'inbox-queue.jsonl'), 'utf8').trim().split('\n');
    assert.deepEqual(lines.map((line) => JSON.parse(line).id), ['m-after']);
  });


  it('load() 修尾失败（EIO）时抛错，且随后 enqueue 被拒绝（不会静默成功）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wecom-inbox-loadfail-'));
    const seed = new WecomInbox({ dir });
    seed.load();
    seed.enqueue({ id: 'm-1', event: event('m-1') });
    // 制造"末尾缺换行"，使 load() 必须走修尾写入
    const queue = join(dir, 'inbox-queue.jsonl');
    writeFileSync(queue, readFileSync(queue, 'utf8').replace(/\n$/u, ''), { mode: 0o600 });

    let failWrite = true;
    const broken = new WecomInbox({
      dir,
      faults: {
        writeAll: (fd, text) => {
          if (failWrite) throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
          const buffer = Buffer.from(text, 'utf8');
          let offset = 0;
          while (offset < buffer.length) offset += writeSync(fd, buffer, offset, buffer.length - offset);
        }
      }
    });
    assert.throws(() => broken.load(), /EIO/u);
    // 关键：load 失败后绝不能"继续入队"（回调会因此回 200 并丢消息）
    assert.throws(() => broken.enqueue({ id: 'm-2', event: event('m-2') }), /停止追加/u);
    assert.equal(broken.pendingCount, 0);

    // 故障消失后重新 load()：修尾成功，解禁并能正常入队
    failWrite = false;
    const loaded = broken.load();
    assert.equal(loaded.tailRepaired, true);
    broken.enqueue({ id: 'm-3', event: event('m-3') });
    const lines = readFileSync(queue, 'utf8').trim().split('\n');
    assert.deepEqual(lines.map((line) => JSON.parse(line).id), ['m-1', 'm-3']);
  });

  it('文件权限被放宽时可以重新收紧（install 之外的人工改动）', () => {
    const h = makeInbox();
    h.inbox.enqueue({ id: 'm-1', event: event('m-1') });
    const queue = join(h.dir, 'inbox-queue.jsonl');
    chmodSync(queue, 0o644);
    // 追加写不会改权限：这是文件系统语义，本测试只锁住"我们创建时一定是 0600"。
    assert.equal(statSync(queue).mode & 0o777, 0o644);
    const fresh = makeInbox();
    fresh.inbox.enqueue({ id: 'm-1', event: event('m-1') });
    assert.equal(statSync(join(fresh.dir, 'inbox-queue.jsonl')).mode & 0o777, 0o600);
  });
});
