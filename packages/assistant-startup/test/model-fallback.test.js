import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFallbackMiddleware } from '../src/model-fallback.js';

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
