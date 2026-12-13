import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import yaml from 'js-yaml';
import { parseArgs } from '../src/mode.js';

describe('运行时模式与加载前门控', () => {
  it('环境模式生效，显式参数优先，非法模式明确报错', () => {
    assert.equal(parseArgs([], { DSH_ASSISTANT_MODE: ' doctor ' }).mode, 'doctor');
    assert.deepEqual(parseArgs(['报时'], { DSH_ASSISTANT_MODE: 'once' }), { mode: 'once', errors: [], task: '报时' });
    assert.equal(parseArgs(['--doctor'], { DSH_ASSISTANT_MODE: 'once' }).mode, 'doctor');
    assert.equal(parseArgs(['--help'], { DSH_ASSISTANT_MODE: 'invalid' }).errors.length, 0);
    assert.match(parseArgs([], { DSH_ASSISTANT_MODE: 'invalid' }).errors[0], /DSH_ASSISTANT_MODE/u);
    assert.equal(parseArgs(['--once', '-h']).errors.length, 1);
  });

  it('补丁只读全局 argv/env，守护与探针行和运行时模式一致', () => {
    const patches=['assistant-core-bundle','assistant-bundle'].map(name=>readFileSync(new URL('../../'+name+'/cordis.patch.yml',import.meta.url),'utf8'));
    const schema = yaml.DEFAULT_SCHEMA.extend([new yaml.Type('tag:yaml.org,2002:js', { kind: 'scalar', construct: value => value })]);
    const rows = patches.flatMap(patch=>yaml.load(patch, { schema }).flatMap(row => row.insert ?? [row]));
    const disabled = Object.fromEntries(rows.filter(row => row.disabled !== undefined).map(row => [row.id, row.disabled]));
    const { nativeIm } = JSON.parse(readFileSync(new URL('../../../deploy/plugin-catalog.json', import.meta.url), 'utf8'));
    const daemonOnly = [
      'web-startup', 'webserver', 'web-runtime', 'schedule',
      ...nativeIm.map(row => row.id), 'assistant-native-im', 'assistant-im-provision',
      'channel-telegram', 'channel-wecom', 'channel-discord',
    ];
    for (const id of ['channel-core', 'channel-telegram-doctor', 'channel-wecom-doctor']) {
      assert.equal(rows.some(row => row.id === id), false, `${id} 不再装配`);
    }
    for (const envMode of ['', 'daemon', 'once', 'doctor']) {
      for (const args of [[], ['--help'], ['-h'], ['--doctor'], ['--once=报时'], ['-o', '报时']]) {
        const env = { DSH_ASSISTANT_MODE: envMode };
        const mode = parseArgs(args, env).mode;
        for (const id of daemonOnly) {
          assert.ok(disabled[id], `${id} 缺少门控`);
          const value = new Function('process', `return ${disabled[id]}`)({ argv: ['node', 'dsh', ...args], env });
          assert.equal(value, mode !== 'daemon', `${id} ${envMode} ${args}`);
        }
      }
    }
  });
});
