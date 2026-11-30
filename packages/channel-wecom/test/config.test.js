import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DEFAULT_MAX_TEXT_BYTES, parseUsers, resolveWecomConfig } from '../src/config.js';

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
