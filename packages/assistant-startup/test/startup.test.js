import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { resolveStartupConfig } from '../src/config.js';
import { identityProblems, loadIdentity, registerIdentitySections, SOUL_SECTION, SYSTEM_SECTION } from '../src/identity.js';
import { parseArgs } from '../src/argv.js';

/** @param {string} home */
function makeHome(home) {
  mkdirSync(join(home, 'identity'), { recursive: true });
  return home;
}

describe('启动参数', () => {
  it('三种模式与错误路径', () => {
    assert.deepEqual(parseArgs([]), { mode: 'daemon', errors: [] });
    assert.deepEqual(parseArgs(['--port', '18081']), { mode: 'daemon', errors: [] });
    assert.deepEqual(parseArgs(['--port=0']), { mode: 'daemon', errors: [] });
    assert.match(parseArgs(['--port']).errors[0], /--port 需要数字端口/u);
    assert.deepEqual(parseArgs(['--once', '报一下时间']), { mode: 'once', errors: [], task: '报一下时间' });
    assert.deepEqual(parseArgs(['--once=报一下时间']), { mode: 'once', errors: [], task: '报一下时间' });
    assert.equal(parseArgs(['--doctor']).mode, 'doctor');
    assert.equal(parseArgs(['-h']).mode, 'help');
    assert.match(parseArgs(['--once']).errors[0], /--once 需要一个非空任务/u);
    assert.match(parseArgs(['--doctor', 'x']).errors[0], /不接受任务参数/u);
    assert.match(parseArgs(['--once', 'a', '--doctor']).errors[0], /互斥/u);
    assert.match(parseArgs(['--bogus']).errors[0], /未知选项/u);
  });

  it('多个词的任务被拼成一条', () => {
    assert.equal(parseArgs(['--once', '列出', '你的', '工具']).task, '列出 你的 工具');
  });
});

describe('身份装配', () => {
  it('缺文件只告警；存在则按原样进 section，并禁用插值', () => {
    const home = makeHome(mkdtempSync(join(tmpdir(), 'identity-')));
    writeFileSync(join(home, 'identity', 'SOUL.md'), '你是小助手。\n');
    writeFileSync(join(home, 'identity', 'SYSTEM.md'), '规则里出现 {{model}} 也应当原样保留。\n');

    const identity = loadIdentity({ dshHome: home });
    const soul = identity.sections.find((section) => section.name === SOUL_SECTION);
    const system = identity.sections.find((section) => section.name === SYSTEM_SECTION);
    assert.equal(soul?.text, '你是小助手。\n');
    assert.equal(soul?.order, 0);
    assert.equal(system?.order, 10200);
    assert.equal(system?.interpolate, false, '身份文本必须原样保留，不能被 {{…}} 插值炸掉');
    assert.equal(identity.files.find((file) => file.label === 'SOUL')?.braceReferences, 0);
    assert.ok(identity.warnings.some((warning) => warning.includes('AGENTS')), 'AGENTS 缺失应被告知');
    assert.deepEqual(identityProblems(identity), ['SYSTEM 有 1 处 {{…}}']);
  });

  it('把 section 注册进 systemPrompt，空文本不注册', () => {
    const home = makeHome(mkdtempSync(join(tmpdir(), 'identity-')));
    writeFileSync(join(home, 'identity', 'SOUL.md'), 'S');
    const identity = loadIdentity({ dshHome: home });
    /** @type {any[]} */
    const registered = [];
    const ctx = {
      get: (/** @type {string} */ name) => name === 'systemPrompt' ? { section: (/** @type {any} */ section) => registered.push(section) } : undefined
    };
    const result = registerIdentitySections(ctx, identity);
    assert.deepEqual(result.registered, [SOUL_SECTION]);
    assert.equal(registered[0].interpolate, false);
  });

  it('没有 systemPrompt 服务时安静跳过而不是崩溃', () => {
    const identity = loadIdentity({ dshHome: makeHome(mkdtempSync(join(tmpdir(), 'identity-'))) });
    assert.deepEqual(registerIdentitySections({ get: () => undefined }, identity), { registered: [] });
  });

  it('systemPrompt 晚于 apply 就绪时仍会注册（此前这里静默丢掉整层身份）', () => {
    const home = makeHome(mkdtempSync(join(tmpdir(), 'identity-')));
    writeFileSync(join(home, 'identity', 'SOUL.md'), '你是小助手。');
    const identity = loadIdentity({ dshHome: home });

    /** @type {{ deps: string[], cb: (child: any) => void } | undefined} */
    let injected;
    const ctx = {
      get: () => undefined,
      inject: (/** @type {string[]} */ deps, /** @type {(child: any) => void} */ cb) => { injected = { deps, cb }; }
    };
    // 同步拿不到服务：不能假装注册成功，但必须留下等待注入的挂载点。
    assert.deepEqual(registerIdentitySections(ctx, identity), { registered: [] });
    assert.deepEqual(injected?.deps, ['systemPrompt']);

    /** @type {string[]} */
    const names = [];
    /** @type {(() => void)[]} */
    const disposers = [];
    /** @type {any} */
    const child = {
      systemPrompt: {
        /** @param {any} section */
        section(section) {
          names.push(section.name);
          const dispose = () => { names.push('disposed:' + section.name); };
          disposers.push(dispose);
          return dispose;
        }
      },
      effect(/** @type {() => (() => void)} */ factory, /** @type {string} */ label) {
        assert.match(String(label), /identity/u);
        return factory();
      }
    };
    injected?.cb(child);
    assert.deepEqual(names, [SOUL_SECTION]);
    // 卸载时把 section 一并摘掉，避免热重载后重复叠加。
    for (const dispose of disposers) dispose();
    assert.deepEqual(names, [SOUL_SECTION, 'disposed:' + SOUL_SECTION]);
  });
});

describe('启动配置', () => {
  it('默认值与非法值', () => {
    const config = resolveStartupConfig({}, { DSH_HOME: '/tmp/home' }, '/home/t');
    assert.equal(config.dshHome, '/tmp/home');
    assert.equal(config.onceTimeoutMs, 600000);
    assert.throws(() => resolveStartupConfig({ onceTimeoutMs: 0 }), /onceTimeoutMs/u);
  });
});

it('工作区指令交给 DSH：不插入 AGENTS、不对占位符告警，身份 section 可注销', () => {
  const home = makeHome(mkdtempSync(join(tmpdir(), 'identity-')));
  writeFileSync(join(home, 'identity', 'SOUL.md'), '身份');
  writeFileSync(join(home, 'AGENTS.md'), '{{project}}');
  const identity = loadIdentity({ dshHome: home });
  assert.deepEqual(identityProblems(identity), []);
  assert.equal(identity.files.find(file => file.label === 'AGENTS').bytes, 11);
  const active = new Set();
  let cleanup;
  registerIdentitySections({
    get: () => ({ section({ name }) { active.add(name); return () => active.delete(name); } }),
    effect: factory => { cleanup = factory(); }
  }, identity);
  assert.deepEqual([...active], [SOUL_SECTION]);
  cleanup();
  assert.equal(active.size, 0);
});
