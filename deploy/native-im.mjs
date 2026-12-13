#!/usr/bin/env node
// Prepare only the isolated Profile. DSH itself installs plugins and owns all credentials.
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { assertIndependent, routeFor } from '../packages/assistant-native-im/src/config.js';
import { normalizeProfileBundles } from './profile-bundles.mjs';
import { readBaseline } from './upgrade-lib.mjs';

const repo = resolve(import.meta.dirname, '..');
const upstream = '@deepseek-ai/dsh-im-bundle';
const local = '@junjiangao/assistant-native-im';

/** @param {string} home @param {any} config */
export function prepareNativeProfile(home, config) {
  assertIndependent(home);
  mkdirSync(home, {recursive:true, mode:0o700});
  if (readdirSync(home).length) throw Error('请为 assistant-native 指定空的新数据目录，不会覆盖已有实例');
  routeFor(config, home);
  const manifest = normalizeProfileBundles({name:'dsh-profile-assistant-native', private:true},
    {flavor:'core', repo, protocol:'file'});
  manifest.dsh.profile.bundles.push(upstream, local);
  manifest.dependencies[upstream] = readBaseline(join(repo, 'deploy/gen-preset.mjs'));
  manifest.dependencies[local] = 'file:' + join(repo, 'packages/assistant-native-im');
  const profile = join(home, 'profiles/assistant-native');
  mkdirSync(profile, {recursive:true, mode:0o700});
  const options = {flag:'wx', mode:0o600};
  // Same settings as rc.1 initProfile; plugin install only populates these if package.json is absent.
  writeFileSync(join(profile, 'pnpm-workspace.yaml'), 'packages:\n  - .\nnodeLinker: hoisted\nautoInstallPeers: false\n', options);
  writeFileSync(join(profile, 'cordis.patch.yml'), '[]\n', options);
  writeFileSync(join(home, 'native-im.json'), JSON.stringify(config, null, 2) + '\n', options);
  writeFileSync(join(profile, 'package.json'), JSON.stringify(manifest, null, 2) + '\n', options);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const {values} = parseArgs({options:{home:{type:'string'}, config:{type:'string'}}});
    if (!values.home || !values.config) throw Error('用法：node deploy/native-im.mjs --home <新目录> --config <JSON 文件>');
    prepareNativeProfile(resolve(values.home), JSON.parse(readFileSync(values.config, 'utf8')));
    console.log('已生成 assistant-native。请用指定的 DSH_HOME 执行 dsh plugin --profile assistant-native install。');
  } catch (error) {
    console.error(error instanceof SyntaxError ? '无法解析原生 IM 配置，请检查 JSON 格式。' : String(error));
    process.exitCode = 1;
  }
}
