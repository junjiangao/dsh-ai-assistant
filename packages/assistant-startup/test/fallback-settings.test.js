import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { createFallbackSettingsHandler } from '../src/fallback-settings.js';

test('Web 保存备用顺序后更新 profile，过期草稿保留已保存内容', async (t) => {
  const first = { provider: 'provider-a', model: 'model-a' };
  const second = { provider: 'provider-b', model: 'model-b' };
  const entry = {
    options: { id: 'assistant-model-fallback', config: { timeout_ms: 5000, fallback_providers: [first] } }
  };
  const configEditor = {
    entries: () => [entry],
    async edit(target, update) {
      assert.equal(target, entry);
      entry.options.config = update(entry.options.config);
    }
  };
  const handler = createFallbackSettingsHandler({
    webServer: { protocol: 'http:' },
    configEditor,
    sessionController: {
      async modelCatalog() {
        return { default: first, groups: [first, second].map(({ provider, model }) => ({ id: provider, models: [{ id: model }] })) };
      }
    },
    logger: { warn() {} }
  });
  const server = createServer((request, response) => {
    void handler(request, response, { principal: { kind: 'owner' } });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const endpoint = origin + '/assistant-settings/model-fallback';
  const before = await (await fetch(endpoint)).json();
  const headers = { Origin: origin, 'Content-Type': 'application/json' };
  const response = await fetch(endpoint, {
    method: 'PUT', headers, body: JSON.stringify({ revision: before.revision, routes: [second, first] })
  });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).routes, [second, first]);
  assert.deepEqual(entry.options.config, { timeout_ms: 5000, fallback_providers: [second, first] });
  const stale = await fetch(endpoint, {
    method: 'PUT', headers, body: JSON.stringify({ revision: before.revision, routes: [first] })
  });
  assert.equal(stale.status, 409);
  assert.deepEqual(entry.options.config.fallback_providers, [second, first]);
  await stale.json();
});
