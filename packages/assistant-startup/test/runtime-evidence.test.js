import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createAssistantRuntime } from '@junjiangao/assistant-runtime';
import { Heartbeat } from '@junjiangao/assistant-runtime/heartbeat';
import { runDoctor } from '../src/doctor.js';
import { apply, internals } from '../src/index.js';
import { computePackageDigest, createRuntimeEvidenceSampler, samplePlugins, sampleWebListening } from '../src/runtime-evidence.js';
import { capture, createStartupHost } from './support/fake.js';
import { eventually } from './support/wait.js';

/**
 * Create a fake private runtime + deployment + profile layout inside a temp dir.
 * @param {string} home
 * @param {object} [opts]
 * @param {string} [opts.runtimeId]
 * @param {string} [opts.dshVersion]
 * @param {string} [opts.generationId]
 * @param {string} [opts.imBundleVersion]
 * @param {string} [opts.startupBody]
 */
function seedPrivateInstance(home, {
  runtimeId = 'dsh-0.3.0-rc.4-linux-x64-abi137-0123456789abcdef',
  dshVersion = '0.3.0-rc.4',
  generationId = 'gen-abcdef0123456789',
  imBundleVersion = '0.3.0-rc.4',
  startupBody = 'export const v = 1;\n'
} = {}) {
  const runtimeDir = join(home, 'runtimes', runtimeId);
  const dshPkgDir = join(runtimeDir, 'node_modules', '@deepseek-ai', 'dsh');
  const dshEntry = join(dshPkgDir, 'bin', 'dsh.js');
  mkdirSync(join(dshPkgDir, 'bin'), { recursive: true });
  writeFileSync(join(dshPkgDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: dshVersion }));
  writeFileSync(dshEntry, '#!/usr/bin/env node\n');
  writeFileSync(join(runtimeDir, 'runtime.json'), JSON.stringify({
    schemaVersion: 1,
    status: 'verified',
    runtimeId,
    package: '@deepseek-ai/dsh',
    version: dshVersion,
    entry: 'node_modules/@deepseek-ai/dsh/bin/dsh.js'
  }));

  const imBundleDir = join(home, 'profiles', 'assistant', 'node_modules', '@deepseek-ai', 'dsh-im-bundle');
  mkdirSync(imBundleDir, { recursive: true });
  writeFileSync(join(imBundleDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-im-bundle', version: imBundleVersion }));

  const startupDir = join(home, 'profiles', 'assistant', 'node_modules', '@junjiangao', 'assistant-startup');
  mkdirSync(join(startupDir, 'src'), { recursive: true });
  writeFileSync(join(startupDir, 'package.json'), JSON.stringify({
    name: '@junjiangao/assistant-startup',
    version: '0.1.0',
    main: './src/index.js'
  }));
  writeFileSync(join(startupDir, 'src', 'index.js'), startupBody);

  mkdirSync(join(home, 'deployments', generationId), { recursive: true });
  writeFileSync(join(home, 'deployments', generationId, 'manifest.json'), JSON.stringify({
    schemaVersion: 1,
    generationId,
    runtime: {
      id: runtimeId,
      package: '@deepseek-ai/dsh',
      version: dshVersion,
      entry: 'node_modules/@deepseek-ai/dsh/bin/dsh.js'
    },
    profile: {
      name: 'assistant',
      bundle: 'full',
      imBundle: imBundleVersion
    }
  }));

  mkdirSync(join(home, 'run'), { recursive: true });
  writeFileSync(join(home, 'run', 'active.json'), JSON.stringify({
    schemaVersion: 1,
    generationId,
    transactionId: 'txn-1'
  }));

  return { runtimeDir, dshEntry, startupDir, runtimeId, generationId };
}

describe('runtime evidence heartbeat', () => {
  it('只采集宿主 webServer 已绑定的端口，区分未挂载、尚未绑定和已就绪', () => {
    const services = { http: { listening: true }, webStartup: { port: 18080 } };
    const ctx = { get: name => services[name] };
    assert.equal(sampleWebListening(ctx), null);
    services.webServer = { port: undefined };
    assert.equal(sampleWebListening(ctx), false);
    services.webServer.port = 0;
    assert.equal(sampleWebListening(ctx), false);
    services.webServer.port = 39123;
    assert.equal(sampleWebListening(ctx), true);
  });

  it('collects verified generation, runtime, IM bundle, assistant package digests, plugins, and webListening', (t) => {
    const home = mkdtempSync(join(tmpdir(), 'rt-evidence-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const seeded = seedPrivateInstance(home);

    const ctx = {
      get(name) {
        if (name === 'loader') {
          return {
            entries: () => [
              { options: { name: '@junjiangao/assistant-startup' }, fiber: { uid: 1 } },
              { options: { name: '@junjiangao/assistant-broken' }, fiber: { error: new Error('init boom') } },
              { options: { name: '@junjiangao/assistant-disabled', disabled: true }, fiber: {} }
            ]
          };
        }
        if (name === 'webServer') return { port: 18080 };
        return undefined;
      }
    };

    const sample = createRuntimeEvidenceSampler({
      ctx,
      dshHome: home,
      argv1: seeded.dshEntry,
      versions: { node: '24.22.3', modules: '137' },
      env: {
        DSH_ASSISTANT_MANAGED: '1',
        DSH_ASSISTANT_LAUNCH_MODE: 'active',
        DSH_ASSISTANT_GENERATION_ID: seeded.generationId,
        DSH_ASSISTANT_RUNTIME_ID: seeded.runtimeId
      }
    });

    const evidence = sample();
    assert.equal(evidence.schemaVersion, 1);
    assert.equal(evidence.generationId, seeded.generationId);
    assert.equal(evidence.launchedGenerationId, seeded.generationId);
    assert.equal(evidence.launchMode, 'active');
    assert.equal(evidence.runtimeId, seeded.runtimeId);
    assert.equal(evidence.dshVersion, '0.3.0-rc.4');
    assert.equal(evidence.dshEntry, seeded.dshEntry);
    assert.equal(evidence.nodeVersion, '24.22.3');
    assert.equal(evidence.nodeAbi, '137');
    assert.equal(evidence.imBundleVersion, '0.3.0-rc.4');
    assert.equal(evidence.webListening, true);

    const pkg = evidence.assistantPackages['@junjiangao/assistant-startup'];
    assert.ok(pkg);
    assert.equal(pkg.version, '0.1.0');
    assert.match(pkg.digest, /^[a-f0-9]{64}$/u);

    assert.deepEqual(evidence.plugins, [
      { name: '@junjiangao/assistant-broken', status: 'failed', error: 'init boom' },
      { name: '@junjiangao/assistant-disabled', status: 'disabled', error: null },
      { name: '@junjiangao/assistant-startup', status: 'loaded', error: null }
    ]);
  });

  it('detects byte changes in assistant packages even when version string stays identical', (t) => {
    const home = mkdtempSync(join(tmpdir(), 'rt-digest-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const seeded = seedPrivateInstance(home, { startupBody: 'export const v = 1;\n' });
    const digest1 = computePackageDigest(seeded.startupDir);
    writeFileSync(join(seeded.startupDir, 'src', 'index.js'), 'export const v = 2;\n');
    const digest2 = computePackageDigest(seeded.startupDir);
    assert.notEqual(digest1, digest2);
  });

  it('never blindly trusts controller-injected env vars when actual loaded runtime or IM bundle mismatches', (t) => {
    const home = mkdtempSync(join(tmpdir(), 'rt-mismatch-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const seeded = seedPrivateInstance(home, {
      runtimeId: 'dsh-0.3.0-rc.4-linux-x64-abi137-0123456789abcdef',
      dshVersion: '0.3.0-rc.4',
      generationId: 'gen-new-1234567890ab',
      imBundleVersion: '0.3.0-rc.4'
    });

    // Simulate a legacy/global entry outside <home>/runtimes/ while env claims a managed generation.
    const fakeGlobalDsh = join(home, 'external-global', 'node_modules', '@deepseek-ai', 'dsh');
    const fakeGlobalEntry = join(fakeGlobalDsh, 'bin', 'dsh.js');
    mkdirSync(join(fakeGlobalDsh, 'bin'), { recursive: true });
    writeFileSync(join(fakeGlobalDsh, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.3.0-rc.2' }));
    writeFileSync(fakeGlobalEntry, '#!/usr/bin/env node\n');

    const mismatchedRuntime = createRuntimeEvidenceSampler({
      ctx: { get: () => undefined },
      dshHome: home,
      argv1: fakeGlobalEntry,
      versions: { node: '24.22.3', modules: '137' },
      env: {
        DSH_ASSISTANT_MANAGED: '1',
        DSH_ASSISTANT_LAUNCH_MODE: 'candidate',
        DSH_ASSISTANT_GENERATION_ID: seeded.generationId,
        DSH_ASSISTANT_RUNTIME_ID: seeded.runtimeId
      }
    })();

    assert.equal(mismatchedRuntime.launchMode, 'candidate');
    assert.equal(mismatchedRuntime.launchedGenerationId, seeded.generationId);
    assert.equal(mismatchedRuntime.generationId, null, 'must not claim verified generation when entry is external');
    assert.equal(mismatchedRuntime.runtimeId, null, 'must not echo env runtimeId when entry is outside runtimes/');
    assert.equal(mismatchedRuntime.dshVersion, '0.3.0-rc.2');

    // Now entry matches runtime, but installed IM bundle in profile is stale (rc.2 vs manifest rc.4).
    const imPkgPath = join(home, 'profiles', 'assistant', 'node_modules', '@deepseek-ai', 'dsh-im-bundle', 'package.json');
    writeFileSync(imPkgPath, JSON.stringify({ name: '@deepseek-ai/dsh-im-bundle', version: '0.3.0-rc.2' }));
    const mismatchedBundle = createRuntimeEvidenceSampler({
      ctx: { get: () => undefined },
      dshHome: home,
      argv1: seeded.dshEntry,
      versions: { node: '24.22.3', modules: '137' },
      env: {
        DSH_ASSISTANT_MANAGED: '1',
        DSH_ASSISTANT_LAUNCH_MODE: 'candidate',
        DSH_ASSISTANT_GENERATION_ID: seeded.generationId
      }
    })();
    assert.equal(mismatchedBundle.runtimeId, seeded.runtimeId);
    assert.equal(mismatchedBundle.imBundleVersion, '0.3.0-rc.2');
    assert.equal(mismatchedBundle.generationId, null, 'must reject generation when IM bundle mismatches manifest');

    // Also reject when manifest requires imBundle but @deepseek-ai/dsh-im-bundle is missing altogether.
    rmSync(join(home, 'profiles', 'assistant', 'node_modules', '@deepseek-ai', 'dsh-im-bundle'), { recursive: true, force: true });
    const missingBundle = createRuntimeEvidenceSampler({
      ctx: { get: () => undefined },
      dshHome: home,
      argv1: seeded.dshEntry,
      versions: { node: '24.22.3', modules: '137' },
      env: {
        DSH_ASSISTANT_MANAGED: '1',
        DSH_ASSISTANT_LAUNCH_MODE: 'candidate',
        DSH_ASSISTANT_GENERATION_ID: seeded.generationId
      }
    })();
    assert.equal(missingBundle.imBundleVersion, null);
    assert.equal(missingBundle.generationId, null, 'must reject generation when required IM bundle is missing');
  });

  it('writes top-level runtime into heartbeat.json while preserving backward-compatible fields', (t) => {
    const home = mkdtempSync(join(tmpdir(), 'rt-hb-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const seeded = seedPrivateInstance(home);
    const hbPath = join(home, 'run', 'heartbeat.json');
    const hb = new Heartbeat({ path: hbPath, intervalMs: 60000, pid: process.pid });
    const stop = hb.start();
    const disposeRuntime = hb.observeRuntime(createRuntimeEvidenceSampler({
      ctx: { get: () => undefined },
      dshHome: home,
      argv1: seeded.dshEntry,
      versions: { node: '24.22.3', modules: '137' },
      env: { DSH_ASSISTANT_MANAGED: '1', DSH_ASSISTANT_GENERATION_ID: seeded.generationId }
    }));

    const onDisk = JSON.parse(readFileSync(hbPath, 'utf8'));
    assert.equal(onDisk.pid, process.pid);
    assert.equal(typeof onDisk.ts, 'number');
    assert.equal(onDisk.inFlight, 0);
    assert.equal(onDisk.queueDepth, 0);
    assert.deepEqual(onDisk.adapters, {});
    assert.equal(onDisk.runtime.schemaVersion, 1);
    assert.equal(onDisk.runtime.generationId, seeded.generationId);
    assert.equal(onDisk.runtime.runtimeId, seeded.runtimeId);

    disposeRuntime();
    const afterDispose = JSON.parse(readFileSync(hbPath, 'utf8'));
    assert.equal(afterDispose.runtime, undefined);
    stop();
  });

  it('one-shot (--once) and diagnostic (--doctor) modes never start heartbeat or write heartbeat.json', async (t) => {
    const origOut = internals.stdout, origErr = internals.stderr;
    t.after(() => { internals.stdout = origOut; internals.stderr = origErr; });
    for (const args of [['--once', 'hello'], ['--doctor']]) {
      const home = mkdtempSync(join(tmpdir(), 'rt-mode-'));
      t.after(() => rmSync(home, { recursive: true, force: true }));
      const host = createStartupHost({ dshHome: home });
      internals.stdout = capture();
      internals.stderr = capture();
      host.services.set('cmdlineArgs', { get: () => args });
      host.services.set('assistantRuntime', createAssistantRuntime({ args, home, env: {} }));
      apply(host.ctx, { home, onceTimeoutMs: 50 });
      if (args[0] === '--once') {
        const sessionId = await eventually(() => host.prompts.at(0)?.sessionId, { label: 'once prompt' });
        host.append(/** @type {string} */ (sessionId), { type: 'turn/start', data: { turn: 0 } });
        host.append(/** @type {string} */ (sessionId), { type: 'turn/end', data: { turn: 0, reason: { kind: 'completed' } } });
      }
      await eventually(() => host.exits.length > 0, { label: args[0] });
      assert.equal(existsSync(join(home, 'run', 'heartbeat.json')), false);
    }
  });

  it('doctor surfaces runtime evidence from live fresh heartbeat and warns on mismatch or failed plugins', async (t) => {
    const home = mkdtempSync(join(tmpdir(), 'rt-doc-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    mkdirSync(join(home, 'run'), { recursive: true });
    mkdirSync(join(home, 'identity'), { recursive: true });
    writeFileSync(join(home, 'identity', 'SOUL.md'), 'soul\n');
    const now = Date.now();
    writeFileSync(join(home, 'run', 'host.pid'), `${process.pid}\n`);
    writeFileSync(join(home, 'run', 'heartbeat.json'), JSON.stringify({
      ts: now - 1000,
      pid: process.pid,
      runtime: {
        schemaVersion: 1,
        launchMode: 'candidate',
        generationId: null,
        launchedGenerationId: 'gen-expected',
        dshVersion: '0.3.0-rc.4',
        imBundleVersion: '0.3.0-rc.4',
        plugins: [{ name: 'broken', status: 'failed', error: 'err' }]
      }
    }));

    const report = await runDoctor({ ctx: { get: () => undefined }, config: { dshHome: home }, now, env: {} });
    const evCheck = report.checks.find((c) => c.name === '运行证据');
    assert.ok(evCheck);
    assert.equal(evCheck.status, 'warn');
    assert.match(evCheck.detail, /期望代 gen-expected 与实际不符/u);
    assert.match(evCheck.detail, /1 个插件失败/u);
  });

  it('samplePlugins distinguishes isReady/isLive/isDisposed, failure reasons, and legacy uid/state', () => {
    const ctx = {
      get(name) {
        if (name !== 'loader') return undefined;
        return {
          entries: () => [
            { options: { name: 'ready' }, fiber: { isReady: true, isLive: true } },
            { options: { name: 'pending' }, fiber: { isReady: false, isLive: true, inject: { im: {} }, ctx: { get: () => undefined } } },
            { options: { name: 'disposed' }, fiber: { isDisposed: true, isLive: false } },
            { options: { name: 'dead' }, fiber: { isReady: false, isLive: false } },
            { options: { name: 'errored' }, fiber: { isReady: true, error: new Error('boom') } },
            { options: { name: 'legacy-uid' }, fiber: { uid: 9 } },
            { options: { name: 'legacy-state' }, fiber: { state: 3 } }
          ]
        };
      }
    };
    assert.deepEqual(samplePlugins(ctx), [
      { name: 'dead', status: 'failed', error: 'fiber not live' },
      { name: 'disposed', status: 'failed', error: 'fiber disposed' },
      { name: 'errored', status: 'failed', error: 'boom' },
      { name: 'legacy-state', status: 'failed', error: 'fiber state 3' },
      { name: 'legacy-uid', status: 'loaded', error: null },
      { name: 'pending', status: 'pending', error: 'waiting for services: im' },
      { name: 'ready', status: 'loaded', error: null }
    ]);
  });

  it('samplePlugins distinguishes Cordis FiberState active, pending, failed, and disabled', () => {
    const ctx = {
      get(name) {
        if (name !== 'loader') return undefined;
        return {
          entries: () => [
            { options: { name: '@deepseek-ai/dsh-im' }, fiber: { uid: 1, state: 3 } },
            {
              options: { name: '@deepseek-ai/dsh-im-connector' },
              fiber: { uid: 2, state: 0, inject: { im: {} }, ctx: { get: () => undefined } }
            },
            { options: { name: '@junjiangao/assistant-startup' }, fiber: { uid: 3, state: 2 } },
            { options: { name: '@deepseek-ai/dsh-tool-bash' }, disabled: true, fiber: { uid: 4, state: 0 } }
          ]
        };
      }
    };
    assert.deepEqual(samplePlugins(ctx), [
      { name: '@deepseek-ai/dsh-im', status: 'failed', error: 'fiber state 3' },
      { name: '@deepseek-ai/dsh-im-connector', status: 'pending', error: 'waiting for services: im' },
      { name: '@deepseek-ai/dsh-tool-bash', status: 'disabled', error: null },
      { name: '@junjiangao/assistant-startup', status: 'loaded', error: null }
    ]);
  });
});
