import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DEFAULT_MAX_TEXT_BYTES, envForInstance, instanceEnvPrefix, parseUsers,
  resolveInstanceNames, resolveWecomConfig
} from '../src/config.js';

/** @param {Record<string, string>} env */
const env = (env) => /** @type {any} */ (env);
const FULL = {
  DSH_WECOM_MODE: 'wecom',
  DSH_WECOM_CORP_ID: 'ww-corp',
  DSH_WECOM_CORP_SECRET: 'secret',
  DSH_WECOM_AGENT_ID: '1000002',
  DSH_WECOM_TOKEN: 'token',
  DSH_WECOM_ENCODING_AES_KEY: 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG',
  DSH_WECOM_ALLOWED_USERS: 'zhangsan, lisi ,,zhangsan'
};

describe('通道配置', () => {
  it('没有 DSH_WECOM_MODE 时是未启用，且不校验其它字段', () => {
    const config = resolveWecomConfig({}, env({ DSH_WECOM_CORP_ID: 'x' }), '/home/me');
    assert.equal(config.enabled, false);
    assert.equal(config.mode, '');
    assert.equal(config.simulateDir, '/home/me/.dsh-assistant/channels/wecom/sim');
    assert.equal(DEFAULT_MAX_TEXT_BYTES, 2048);
  });

  it('wecom 模式缺字段时一次列全；配齐后可用', () => {
    assert.throws(() => resolveWecomConfig({}, env({ DSH_WECOM_MODE: 'wecom' })), /DSH_WECOM_CORP_ID、DSH_WECOM_CORP_SECRET、DSH_WECOM_AGENT_ID、DSH_WECOM_TOKEN、DSH_WECOM_ENCODING_AES_KEY/u);
    const config = resolveWecomConfig({}, env(FULL), '/home/me');
    assert.equal(config.enabled, true);
    assert.equal(config.agentId, 1000002);
    assert.equal(config.host, '127.0.0.1');
    assert.equal(config.port, 8787);
    assert.equal(config.path, '/wecom/callback');
    assert.deepEqual(config.allowedUsers, ['zhangsan', 'lisi']);
  });

  it('实例名默认 wecom，可显式指定，非法值直接拒绝', () => {
    assert.equal(resolveWecomConfig({}, env(FULL), '/home/me').instance, 'wecom');
    assert.equal(resolveWecomConfig({ instance: 'work' }, env(FULL), '/home/me').instance, 'work');
    assert.equal(resolveWecomConfig({}, env({ ...FULL, DSH_WECOM_INSTANCE: 'prod-2' }), '/home/me').instance, 'prod-2');
    // 实例名要当目录名与 URL 路径段用，斜杠、大写与超长都不能放过。
    for (const bad of ['Bad', 'a/b', '-lead', 'x'.repeat(33), 'a b']) {
      assert.throws(() => resolveWecomConfig({ instance: bad }, env(FULL), '/home/me'), /实例名/u, bad);
    }
    // 空串等同于"没配"，回落到默认实例，而不是变成一个空目录名。
    assert.equal(resolveWecomConfig({ instance: '' }, env(FULL), '/home/me').instance, 'wecom');
  });

  it('实例列表与 env 前缀：默认实例读无前缀键，非默认实例读 DSH_WECOM_<NAME>_*', () => {
    assert.deepEqual(resolveInstanceNames(env({})), ['wecom']);
    assert.deepEqual(resolveInstanceNames(env({ DSH_WECOM_INSTANCE: 'solo' })), ['solo']);
    assert.deepEqual(resolveInstanceNames(env({ DSH_WECOM_INSTANCES: 'work, home work' })), ['work', 'home']);
    assert.throws(() => resolveInstanceNames(env({ DSH_WECOM_INSTANCES: 'Bad' })), /实例名/u);
    assert.throws(() => resolveInstanceNames(env({ DSH_WECOM_INSTANCES: ' , ' })), /至少要列出/u);

    // 前缀折算：prod-2 → DSH_WECOM_PROD_2_*
    const shared = env({ DSH_WECOM_MODE: 'wecom', DSH_WECOM_PROD_2_MODE: 'bot', DSH_WECOM_PROD_2_BOT_ID: 'bid' });
    const prod = envForInstance(shared, 'prod-2');
    assert.equal(prod.DSH_WECOM_MODE, 'bot');
    assert.equal(prod.DSH_WECOM_BOT_ID, 'bid');
    // 默认实例原样返回，不会被某个实例前缀串味。
    assert.equal(envForInstance(shared, 'wecom').DSH_WECOM_MODE, 'wecom');
    assert.equal(envForInstance(shared, 'wecom').DSH_WECOM_BOT_ID, undefined);
    assert.equal(instanceEnvPrefix('prod-2'), 'DSH_WECOM_PROD_2_');
  });

  it('占位符目录跟着实例走，默认实例仍是 channels/wecom/sim', () => {
    const base = resolveWecomConfig({ mode: 'simulated', allowedUsers: ['zhangsan'] }, env({}), '/home/me');
    assert.equal(base.simulateDir, '/home/me/.dsh-assistant/channels/wecom/sim');
    const other = resolveWecomConfig({ mode: 'simulated', instance: 'work', allowedUsers: ['zhangsan'] }, env({}), '/home/me');
    assert.equal(other.simulateDir, '/home/me/.dsh-assistant/channels/work/sim');
  });


  it('maxTextBytes 默认值按模式区分：智能机器人 4096，其余 2048；显式配置优先', () => {
    const bot = { mode: 'bot', botId: 'bot', botSecret: 'fixture', allowedUsers: ['owner'] };
    assert.equal(resolveWecomConfig(bot, env({}), '/home/me').maxTextBytes, 4096);
    assert.equal(resolveWecomConfig({}, env(FULL), '/home/me').maxTextBytes, 2048);
    assert.equal(resolveWecomConfig({ mode: 'simulated', allowedUsers: ['a'] }, env({}), '/home/me').maxTextBytes, 2048);
    assert.equal(resolveWecomConfig({ mode: 'bridge', bridgeSendUrl: 'http://127.0.0.1:9/send', allowedUsers: ['a'] }, env({}), '/home/me').maxTextBytes, 2048);
    // 显式值（raw / 环境变量）优先于按模式的默认值。
    assert.equal(resolveWecomConfig({ ...bot, maxTextBytes: 1024 }, env({}), '/home/me').maxTextBytes, 1024);
    assert.equal(resolveWecomConfig(bot, env({ DSH_WECOM_MAX_TEXT_BYTES: '1500' }), '/home/me').maxTextBytes, 1500);
  });

  it('Bot 思考提示默认开启，实例可覆盖全局部署值', () => {
    const raw = { mode: 'bot', botId: 'bot', botSecret: 'fixture', allowedUsers: ['owner'] };
    const shared = env({ DSH_WECOM_SHOW_THINKING: 'false', DSH_WECOM_PROD_2_SHOW_THINKING: 'true' });
    assert.equal(resolveWecomConfig(raw, env({})).showThinking, true);
    assert.equal(resolveWecomConfig(raw, envForInstance(shared, 'wecom', true)).showThinking, false);
    assert.equal(resolveWecomConfig(raw, envForInstance(shared, 'prod-2', true)).showThinking, true);
    assert.throws(() => resolveWecomConfig(raw, env({ DSH_WECOM_SHOW_THINKING: 'yes' })), /true \/ false/u);
  });

  it('出站消息格式默认 text，大小写不敏感，非法值在启动解析时报错', () => {
    assert.equal(resolveWecomConfig({}, env(FULL), '/home/me').msgFormat, 'text');
    assert.equal(resolveWecomConfig({ msgFormat: 'Markdown' }, env(FULL), '/home/me').msgFormat, 'markdown');
    assert.equal(resolveWecomConfig({}, env({ ...FULL, DSH_WECOM_MSG_FORMAT: ' TEXT ' }), '/home/me').msgFormat, 'text');
    // patch 优先于 env：部署默认改了也不影响实例显式配置。
    assert.equal(resolveWecomConfig({ msgFormat: 'markdown' }, env({ ...FULL, DSH_WECOM_MSG_FORMAT: 'text' }), '/home/me').msgFormat, 'markdown');
    for (const bad of ['html', 'plain', 'markdown,text']) {
      assert.throws(() => resolveWecomConfig({}, env({ ...FULL, DSH_WECOM_MSG_FORMAT: bad }), '/home/me'), /只能是 text \/ markdown/u, bad);
      assert.throws(() => resolveWecomConfig({ msgFormat: bad }, env(FULL), '/home/me'), /只能是 text \/ markdown/u, bad);
    }
  });

  it('出站消息格式来源：Profile 补丁 > 实例前缀 > 全局 > 默认', async () => {
    const { resolveInstances } = await import('../src/instances.js');
    const fromProfile = resolveInstances({ msgFormat: 'markdown' }, env(FULL));
    assert.equal(fromProfile[0].config?.msgFormat, 'markdown');
    assert.equal(fromProfile[0].formatSource, 'Profile');
    assert.equal(resolveInstances({}, env({ ...FULL, DSH_WECOM_MSG_FORMAT: 'markdown' }))[0].formatSource, 'DSH_WECOM_MSG_FORMAT');
    assert.equal(resolveInstances({}, env(FULL))[0].formatSource, '默认');
  });

  it('出站消息格式跟随实例前缀：非默认实例读自己的 DSH_WECOM_<NAME>_MSG_FORMAT', () => {
    const shared = env({ ...FULL, DSH_WECOM_PROD_2_MODE: 'wecom', DSH_WECOM_PROD_2_MSG_FORMAT: 'markdown' });
    assert.equal(resolveWecomConfig({}, envForInstance(shared, 'prod-2', true)).msgFormat, 'markdown');
    // 默认实例读无前缀键，不会被别的实例前缀串味。
    assert.equal(resolveWecomConfig({}, envForInstance(shared, 'wecom', true)).msgFormat, 'text');
  });

  it('bridge 模式要出站地址；默认路径与 wecom 不同', () => {
    assert.throws(() => resolveWecomConfig({}, env({ DSH_WECOM_MODE: 'bridge', DSH_WECOM_ALLOWED_USERS: 'a' })), /DSH_WECOM_BRIDGE_URL/u);
    const config = resolveWecomConfig({}, env({ DSH_WECOM_MODE: 'bridge', DSH_WECOM_BRIDGE_URL: 'http://127.0.0.1:9000/send', DSH_WECOM_ALLOWED_USERS: 'a' }), '/home/me');
    assert.equal(config.path, '/bridge/inbound');
    assert.equal(config.bridge.sendUrl, 'http://127.0.0.1:9000/send');
  });

  it('未知模式、空白名单、非法端口/超时/agentId 都直接报错', () => {
    assert.throws(() => resolveWecomConfig({}, env({ DSH_WECOM_MODE: 'wechat' })), /只能是 simulated \/ wecom \/ bot \/ bridge/u);
    assert.throws(() => resolveWecomConfig({}, env({ DSH_WECOM_MODE: 'simulated' })), /必须显式配置 DSH_WECOM_ALLOWED_USERS/u);
    assert.throws(() => resolveWecomConfig({}, env({ ...FULL, DSH_WECOM_PORT: '-1' })), /非负整数/u);
    assert.throws(() => resolveWecomConfig({}, env({ ...FULL, DSH_WECOM_TIMEOUT_MS: '0' })), /正整数/u);
    assert.throws(() => resolveWecomConfig({}, env({ ...FULL, DSH_WECOM_AGENT_ID: 'abc' })), /正整数/u);
    assert.throws(() => resolveWecomConfig({ port: 8787, timeoutMs: 1.5 }, env(FULL)), /正整数/u);
  });

  it('端口允许 0（测试/内核分配），patch 配置优先于 env', () => {
    const config = resolveWecomConfig({ port: 0, account: 'work', mode: 'simulated', allowedUsers: ['x'] }, env(FULL), '/home/me');
    assert.equal(config.port, 0);
    assert.equal(config.account, 'work');
    assert.deepEqual(config.allowedUsers, ['x']);
  });

  it('parseUsers 去重去空', () => {
    assert.deepEqual(parseUsers(' a, b ,a, '), ['a', 'b']);
    assert.deepEqual(parseUsers(['a', ' a ']), ['a']);
    assert.deepEqual(parseUsers(undefined), []);
  });
});

it('显式名单中只有实例级模式生效，诊断个别错误及端口和身份冲突', async () => {
  const { resolveInstances } = await import('../src/instances.js');
  const sources = env({
    DSH_WECOM_INSTANCES: 'wecom,empty,missing,work,ops-prod,ops_prod',
    DSH_WECOM_MODE: 'bot', DSH_WECOM_WECOM_MODE: 'simulated',
    DSH_WECOM_ALLOWED_USERS: 'owner', DSH_WECOM_EMPTY_MODE: ' ',
    DSH_WECOM_WORK_MODE: 'wrong', DSH_WECOM_OPS_PROD_MODE: 'simulated'
  });
  const rows = Object.fromEntries(resolveInstances({ mode: 'wecom' }, sources).map((row) => [row.instance, row]));
  assert.equal(rows.wecom.config.mode, 'simulated');
  assert.equal(rows.wecom.modeSource, 'DSH_WECOM_WECOM_MODE');
  assert.equal(rows.empty.config, undefined);
  assert.equal(rows.empty.issue, undefined);
  assert.match(rows.missing.issue, /DSH_WECOM_MISSING_MODE.*bot/u);
  assert.match(rows.work.issue, /只能是/u);
  assert.match(rows['ops-prod'].issue, /前缀冲突/u);
  assert.match(rows.ops_prod.issue, /前缀冲突/u);

  const clashes = resolveInstances({}, env({
    ...FULL, DSH_WECOM_INSTANCES: 'a,b,c,d',
    DSH_WECOM_A_MODE: 'wecom', DSH_WECOM_B_MODE: 'bridge',
    DSH_WECOM_BRIDGE_URL: 'http://localhost/send', DSH_WECOM_ALLOWED_USERS: 'owner',
    DSH_WECOM_C_MODE: 'bot', DSH_WECOM_D_MODE: 'bot', DSH_WECOM_BOT_ID: 'shared', DSH_WECOM_BOT_SECRET: 'example'
  }));
  assert.match(clashes[0].issue, /端口冲突/u);
  assert.match(clashes[1].issue, /端口冲突/u);
  assert.match(clashes[2].issue, /身份重复/u);
  assert.match(clashes[3].issue, /身份重复/u);
});

it('同一企微身份允许 Secret 轮换，拒绝实例名称复用或模式切换', async (t) => {
  const { verifyInstanceIdentity } = await import('../src/instances.js');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const home = mkdtempSync(join(tmpdir(), 'wecom-identity-test-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const raw = { home, mode: 'bot', botId: 'example', botSecret: 'initial', allowedUsers: ['owner'] };
  verifyInstanceIdentity(resolveWecomConfig(raw, env({})), true);
  verifyInstanceIdentity(resolveWecomConfig({ ...raw, botSecret: 'rotated' }, env({})), false);
  assert.throws(() => verifyInstanceIdentity(resolveWecomConfig({ ...raw, botId: 'other' }, env({})), true), /新的实例名/u);
  assert.throws(() => verifyInstanceIdentity(resolveWecomConfig({ ...raw, mode: 'simulated' }, env({})), true), /新的实例名/u);
});
