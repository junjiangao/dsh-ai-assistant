import assert from 'node:assert/strict';
import { test } from 'node:test';
import { apply, createFallbackMiddleware } from '../src/model-fallback.js';

const primary = { provider: 'primary', model: 'p' };
const secondary = { provider: 'secondary', model: 's' };
const failed = (code) => ({ type: 'finish', reason: { kind: 'error', failure: { code } } });
const completed = { type: 'finish', reason: { kind: 'stop' }, replayState: { opaque: true } };
const delta = { type: 'block-delta', delta: '答复' };

function fixture(scripts, routes = [primary, secondary]) {
  const attempts = [];
  const requests = [];
  const llm = {
    async prepareCall(config) {
      return { config, stream: (request) => middleware(request, () => dispatch(request)) };
    }
  };
  const middleware = createFallbackMiddleware({ llm, routes, timeoutMs: 10000, attemptMs: 5000, logger: { info() {}, warn() {} } });
  async function* dispatch(request) {
    attempts.push(request.provider);
    requests.push(request);
    yield* scripts[request.provider];
  }
  const signal = new AbortController().signal;
  async function run(extra = {}) {
    const request = { ...primary, sessionId: 'session', signal, ...extra };
    return await Array.fromAsync(middleware(request, () => dispatch(request)));
  }
  return { run, attempts, requests };
}

test('主路由保持原始调用和回放状态，链里的同名路由只请求一次', async () => {
  const { run, attempts } = fixture({ primary: [delta, completed], secondary: [completed] });
  assert.deepEqual(await run(), [delta, completed]);
  assert.deepEqual(await run(), [delta, completed]);
  assert.deepEqual(attempts, ['primary', 'primary']);
});

test('主模型限流后按顺序回退，同一回合使用备用路由并清除供应商回放状态', async () => {
  const { run, attempts, requests } = fixture({
    primary: [{ type: 'block-start' }, failed('RATE_LIMIT')], secondary: [delta, completed]
  });
  const messages = [{ role: 'assistant', source: { ...primary, replayState: { opaque: true } }, content: [] }];
  assert.deepEqual(await run({ messages }), [delta, { type: 'finish', reason: { kind: 'stop' } }]);
  assert.deepEqual(await run(), [delta, { type: 'finish', reason: { kind: 'stop' } }]);
  assert.deepEqual(attempts, ['primary', 'secondary', 'secondary']);
  assert.equal(requests[0].messages[0].source.replayState.opaque, true);
  assert.deepEqual(requests[1].messages[0].source, primary);
});

test('已经输出或明确指定其他调用用途时保留原失败', async () => {
  const error = failed('RATE_LIMIT');
  const { run, attempts } = fixture({ primary: [delta, error], secondary: [completed] });
  assert.deepEqual(await run(), [delta, error]);
  assert.deepEqual(await run({ purpose: 'compaction' }), [delta, error]);
  assert.deepEqual(attempts, ['primary', 'primary']);
});

test('上下文超限回退，而请求体被 413 拒绝时不重试', async () => {
  // alpha.4 的 mapStopReason 先用溢出判定：请求文本/用量判定为上下文超限时给 CONTEXT_WINDOW_EXCEEDED，
  // 因此"提示词过长"这类 413/400 仍按可回退处理；纯粹的请求体量拒绝是 INVALID_REQUEST，重发不会成功。
  const overflow = fixture({
    primary: [failed('CONTEXT_WINDOW_EXCEEDED')], secondary: [delta, completed]
  });
  assert.deepEqual(await overflow.run(), [delta, { type: 'finish', reason: { kind: 'stop' } }]);
  assert.deepEqual(overflow.attempts, ['primary', 'secondary']);

  const rejected = fixture({
    primary: [failed('INVALID_REQUEST')], secondary: [completed]
  });
  assert.deepEqual(await rejected.run(), [failed('INVALID_REQUEST')]);
  assert.deepEqual(rejected.attempts, ['primary']);
});

test('回退状态只记录对应会话和主模型的成功请求，主模型恢复后清除记录', async () => {
  let middleware;
  let service;
  apply({
    on(_event, handler) { middleware = handler; },
    provide(_key, value) { service = value; },
    get() { return { async prepareCall(config) { return { config, stream: async function* () { yield completed; } }; } }; },
    logger: { info() {}, warn() {} }
  }, { fallback_providers: [secondary] });
  await Array.fromAsync(middleware({ ...primary, sessionId: 'first' }, async function* () { yield failed('TIMEOUT'); }));
  assert.deepEqual(service.observed('first', primary), secondary);
  assert.equal(service.observed('other', primary), undefined);
  assert.equal(service.observed('first', secondary), undefined);
  await Array.fromAsync(middleware({ ...primary, sessionId: 'first' }, async function* () { yield completed; }));
  assert.equal(service.observed('first', primary), undefined);
});

test('备用链耗尽保留主模型错误和等待提示，DSH 同步骤重试不重复计费备用链', async () => {
  const primaryError = failed('SERVER');
  primaryError.reason.failure.providerRetryAfterMs = 500;
  const scripts = { primary: [primaryError], secondary: [failed('TIMEOUT')] };
  const { run, attempts } = fixture(scripts);
  assert.deepEqual(await run(), [primaryError]);
  assert.deepEqual(await run(), [primaryError]);
  scripts.primary = [completed];
  assert.deepEqual(await run(), [completed]);
  assert.deepEqual(attempts, ['primary', 'secondary', 'primary', 'primary']);
  // The next step on the same turn can use backups again.
  scripts.primary = [primaryError];
  scripts.secondary = [delta, completed];
  assert.deepEqual(await run(), [delta, { type: 'finish', reason: { kind: 'stop' } }]);
  assert.deepEqual(attempts.slice(-2), ['primary', 'secondary']);
});
