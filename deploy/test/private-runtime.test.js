import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import yaml from 'js-yaml';
import { buildRelease, computeProfileInputsDigest, computeReleaseArtifactDigest } from '../build-release.mjs';
import { listExtraPlugins, normalizeProfileBundles } from '../profile-bundles.mjs';
import {
  checkConfigDrift,
  fingerprintUserConfig,
  verifyProfileMovability
} from '../profile-preflight.mjs';
import {
  heartbeatStatus,
  readBaseline,
  resolveManagedRuntime,
  verifyPrivateRuntimeTree
} from '../runtime-utils.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');
const BASELINE = readBaseline(join(REPO_ROOT, 'deploy', 'gen-preset.mjs'));
const NODE_BIN = process.execPath;
const NODE_BIN_DIR = dirname(realpathSync(NODE_BIN));

/** @type {string[]} */
const cleanupDirs = [];
afterEach(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

/** @param {string} prefix */
function makeTemp(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

/**
 * 构建一个自包含的离线私有 DSH 运行时目录（用于 A01/A02/A03/A04 测试）。
 * @param {string} runtimeDir
 * @param {string} version
 * @param {{ baseDirOutside?: string }} [options]
 */
function createFakePrivateRuntime(runtimeDir, version, options = {}) {
  const scopeDir = join(runtimeDir, 'node_modules', '@deepseek-ai');
  const dshDir = join(scopeDir, 'dsh');
  const webDir = join(scopeDir, 'dsh-web-app');
  const baseDir = join(scopeDir, 'dsh-base');
  mkdirSync(join(dshDir, 'bin'), { recursive: true });
  mkdirSync(join(webDir, 'presets'), { recursive: true });

  const entryPath = join(dshDir, 'bin', 'dsh.mjs');
  writeFileSync(entryPath, [
    '#!/usr/bin/env node',
    'import fs from "node:fs";',
    'const args = process.argv.slice(2);',
    `if (args.includes('--version')) { console.log(${JSON.stringify(version)}); process.exit(0); }`,
    'if (args.includes("--doctor")) {',
    '  if (process.env.DOCTOR_LOG) fs.appendFileSync(process.env.DOCTOR_LOG, `RUNTIME=${process.argv[1]} HOME=${process.env.DSH_HOME} WATCHDOG=${process.env.DSH_ASSISTANT_WATCHDOG}\\n`);',
    '  console.log("private-runtime-doctor-ok");',
    '  process.exit(0);',
    '}',
    'process.exit(0);',
    ''
  ].join('\n'));
  chmodSync(entryPath, 0o755);

  writeFileSync(join(dshDir, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh',
    version,
    bin: { dsh: './bin/dsh.mjs' }
  }, null, 2));

  writeFileSync(join(webDir, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh-web-app',
    version,
    dsh: { bundle: { patch: ['./cordis.patch.yml', './presets/standard.patch.yml'] } }
  }, null, 2));
  writeFileSync(join(webDir, 'cordis.patch.yml'), '[]\n');
  writeFileSync(join(webDir, 'presets', 'standard.patch.yml'), '[]\n');

  if (options.baseDirOutside) {
    mkdirSync(options.baseDirOutside, { recursive: true });
    writeFileSync(join(options.baseDirOutside, 'package.json'), JSON.stringify({
      name: '@deepseek-ai/dsh-base',
      version,
      dsh: { bundle: { patch: ['./cordis.patch.yml'] } }
    }, null, 2));
    writeFileSync(join(options.baseDirOutside, 'cordis.patch.yml'), '[]\n');
    symlinkSync(options.baseDirOutside, baseDir, 'dir');
  } else {
    mkdirSync(baseDir, { recursive: true });
    writeFileSync(join(baseDir, 'package.json'), JSON.stringify({
      name: '@deepseek-ai/dsh-base',
      version,
      dsh: { bundle: { patch: ['./cordis.patch.yml'] } }
    }, null, 2));
    writeFileSync(join(baseDir, 'cordis.patch.yml'), '[]\n');
  }

  writeFileSync(join(runtimeDir, 'runtime.json'), JSON.stringify({
    schemaVersion: 1,
    status: 'verified',
    runtimeId: 'dsh-' + version + '-linux-x86_64-abi127-test',
    package: '@deepseek-ai/dsh',
    version,
    entry: 'node_modules/@deepseek-ai/dsh/bin/dsh.mjs',
    node: NODE_BIN
  }, null, 2));

  return { entryPath, webDir, baseDir };
}

describe('P1：发布清单交叉校验与私有运行时树校验', () => {
  it('buildRelease 生成 artifactDigest/artifactId 并交叉校验 CLI/Web/Base/IM Bundle 版本', () => {
    const root = makeTemp('release-crosscheck-');
    const fakeRepo = join(root, 'repo');
    const outDir = join(root, 'dist');
    const inputs = JSON.parse(readFileSync(join(REPO_ROOT, 'deploy', 'release-profile-inputs.json'), 'utf8'));
    for (const rel of inputs) {
      const target = join(fakeRepo, rel);
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(join(REPO_ROOT, rel), target);
    }
    writeFileSync(join(fakeRepo, 'package.json'), JSON.stringify({
      name: 'dsh-ai-assistant',
      engines: { node: '^24.22.3 || >=26.13.1', npm: '>=12', pnpm: '>=12' }
    }));

    const runtimeDir = join(root, 'private-rt');
    const { entryPath, webDir } = createFakePrivateRuntime(runtimeDir, BASELINE);
    const imDir = join(root, 'im-bundle');
    mkdirSync(imDir, { recursive: true });
    writeFileSync(join(imDir, 'package.json'), JSON.stringify({
      name: '@deepseek-ai/dsh-im-bundle',
      version: BASELINE
    }));

    const result = buildRelease({
      version: 'v2026.12.18',
      outDir,
      cliAssets: [],
      repoRoot: fakeRepo,
      dshBin: entryPath,
      webAppDir: webDir,
      imBundleDir: imDir
    });

    const expectedInputsDigest = computeProfileInputsDigest(result.manifest.profileInputs.files);
    const expectedArtifactDigest = computeReleaseArtifactDigest({
      version: 'v2026.12.18',
      tarballSha256: result.manifest.tarball.sha256,
      profileInputsDigest: expectedInputsDigest
    });
    assert.equal(result.manifest.profileInputs.digest, expectedInputsDigest);
    assert.equal(result.manifest.artifactDigest, expectedArtifactDigest);
    assert.equal(result.manifest.artifactId, `rel-v2026.12.18-${expectedArtifactDigest.slice(0, 16)}`);
    assert.equal(result.manifest.dshCrossCheck.cliVersion, BASELINE);
    assert.equal(result.manifest.dshCrossCheck.webVersion, BASELINE);
    assert.equal(result.manifest.dshCrossCheck.baseVersion, BASELINE);
    assert.equal(result.manifest.dshCrossCheck.imBundleVersion, BASELINE);

    // IM Bundle 版本不匹配时必须拒绝发布
    writeFileSync(join(imDir, 'package.json'), JSON.stringify({
      name: '@deepseek-ai/dsh-im-bundle',
      version: '0.0.1-wrong'
    }));
    assert.throws(() => buildRelease({
      version: 'v2026.12.18',
      outDir,
      cliAssets: [],
      repoRoot: fakeRepo,
      imBundleDir: imDir
    }), /IM Bundle .* 与 dshBaseline .* 不一致/u);
  });

  it('A01/A04：gen-preset --runtime-root 与 verifyPrivateRuntimeTree 禁止跨树/全局拼凑', () => {
    const root = makeTemp('private-rt-tree-');
    const goodRt = join(root, 'good-rt');
    createFakePrivateRuntime(goodRt, BASELINE);
    const verified = verifyPrivateRuntimeTree({ runtimeDir: goodRt, expectedVersion: BASELINE });
    assert.equal(verified.version, BASELINE);
    assert.ok(verified.entry.startsWith(realpathSync(goodRt)));

    const printed = execFileSync(NODE_BIN, [
      join(REPO_ROOT, 'deploy', 'gen-preset.mjs'), '--print-web-app', '--runtime-root', goodRt
    ], { encoding: 'utf8' }).trim();
    assert.equal(realpathSync(printed), realpathSync(join(goodRt, 'node_modules', '@deepseek-ai', 'dsh-web-app')));

    // 跨树拼接：dsh-base 指向运行时外部目录，必须被拒绝
    const badRt = join(root, 'bad-rt');
    createFakePrivateRuntime(badRt, BASELINE, { baseDirOutside: join(root, 'external-global-base') });
    assert.throws(() => verifyPrivateRuntimeTree({ runtimeDir: badRt, expectedVersion: BASELINE }), /跨树|不在同一棵树/u);

    const checkRes = spawnSync(NODE_BIN, [
      join(REPO_ROOT, 'deploy', 'gen-preset.mjs'), '--check', '--runtime-root', badRt
    ], { encoding: 'utf8' });
    assert.equal(checkRes.status, 1);
    assert.match(checkRes.stderr, /不在同一棵树|超出运行时根目录/u);
  });
});

describe('A01：受管实例 doctor.sh 与 install.sh 禁止 PATH 回退，统一使用私有运行时', () => {
  it('A01：存在全局冲突 dsh 时，doctor.sh 仍使用 active.json 指定的私有运行时，并拒绝矛盾 --dsh-bin', () => {
    const root = makeTemp('managed-doctor-');
    const home = join(root, 'instance');
    const configDir = join(root, 'config');
    const fakeGlobalBin = join(root, 'global-bin');
    const rtId = 'dsh-' + BASELINE + '-linux-x86_64-abi127-test';
    const rtDir = join(home, 'runtimes', rtId);
    const genId = 'gen-0123456789abcdef';
    const doctorLog = join(root, 'doctor.log');

    mkdirSync(join(home, 'profiles', 'assistant'), { recursive: true });
    mkdirSync(join(home, 'deployments', genId), { recursive: true });
    mkdirSync(join(home, 'run'), { recursive: true });
    mkdirSync(configDir, { recursive: true });
    mkdirSync(fakeGlobalBin, { recursive: true });

    writeFileSync(join(home, 'profiles', 'assistant', 'package.json'), '{}\n');
    const { entryPath } = createFakePrivateRuntime(rtDir, BASELINE);
    writeFileSync(join(home, 'deployments', genId, 'manifest.json'), JSON.stringify({
      schemaVersion: 1,
      generationId: genId,
      runtime: { id: rtId, version: BASELINE, entry: 'node_modules/@deepseek-ai/dsh/bin/dsh.mjs' },
      tools: { node: NODE_BIN }
    }, null, 2));
    writeFileSync(join(home, 'run', 'active.json'), JSON.stringify({
      schemaVersion: 1,
      generationId: genId,
      transactionId: 'txn-1'
    }, null, 2));

    // 在 PATH 中放置一个不同版本的全局 dsh，证明 doctor 绝不会误用它
    const globalDsh = join(fakeGlobalBin, 'dsh');
    writeFileSync(globalDsh, '#!/usr/bin/env bash\necho "WRONG_GLOBAL_DSH_USED" >&2\nexit 99\n');
    chmodSync(globalDsh, 0o755);

    const env = {
      HOME: join(root, 'fake-home'),
      ASSISTANT_CONFIG_DIR: configDir,
      DOCTOR_LOG: doctorLog,
      PATH: `${fakeGlobalBin}:${NODE_BIN_DIR}:/usr/bin:/bin`
    };

    const okRes = spawnSync('bash', [join(REPO_ROOT, 'deploy', 'bin', 'doctor.sh'), '--home', home], {
      env,
      encoding: 'utf8'
    });
    assert.equal(okRes.status, 0, okRes.stderr + okRes.stdout);
    assert.match(okRes.stdout, /private-runtime-doctor-ok/u);
    assert.doesNotMatch(okRes.stderr, /WRONG_GLOBAL_DSH_USED/u);
    const logText = readFileSync(doctorLog, 'utf8');
    assert.ok(logText.includes(realpathSync(entryPath)), logText);
    assert.ok(logText.includes('WATCHDOG=0'), '诊断模式不得启动常驻看门狗');

    // 显式传入矛盾的 --dsh-bin 必须失败，不切到全局
    const conflictRes = spawnSync('bash', [
      join(REPO_ROOT, 'deploy', 'bin', 'doctor.sh'), '--home', home, '--dsh-bin', globalDsh
    ], { env, encoding: 'utf8' });
    assert.equal(conflictRes.status, 1);
    assert.match(conflictRes.stderr, /拒绝矛盾的 --dsh-bin/u);

    // 破坏 runtime.json 状态后，doctor 必须明确失败，绝不回退到 PATH 里的 globalDsh
    writeFileSync(join(rtDir, 'runtime.json'), JSON.stringify({ status: 'corrupted' }));
    const brokenRes = spawnSync('bash', [join(REPO_ROOT, 'deploy', 'bin', 'doctor.sh'), '--home', home], {
      env,
      encoding: 'utf8'
    });
    assert.equal(brokenRes.status, 1);
    assert.match(brokenRes.stderr, /禁止回退到 PATH/u);
    assert.doesNotMatch(brokenRes.stderr, /WRONG_GLOBAL_DSH_USED/u);
  });

  it('P1：install.sh 在 CLI 协议 2 下渲染统一入口 `dsh-assistant run --home <root>`', () => {
    const stableBase = [realpathSync(REPO_ROOT), realpathSync(tmpdir())]
      .find(dir => !/^\/(?:tmp|var\/tmp|run\/user)(?:\/|$)/u.test(dir));
    if (!stableBase) return;
    const root = mkdtempSync(join(stableBase, '.managed-unit-test-'));
    cleanupDirs.push(root);

    const repo = join(root, 'repo');
    const fakeHome = join(root, 'fake-home');
    const assistantHome = join(root, 'assistant-home');
    const configDir = join(root, 'config');
    const xdgConfig = join(root, 'xdg-config');
    const binDir = join(root, 'bin');

    mkdirSync(join(repo, 'deploy', 'systemd'), { recursive: true });
    mkdirSync(join(repo, 'deploy', 'bin'), { recursive: true });
    mkdirSync(join(repo, 'node_modules', 'js-yaml'), { recursive: true });
    mkdirSync(join(repo, 'packages', 'assistant-bundle'), { recursive: true });
    mkdirSync(join(repo, 'packages', 'assistant-native-im', 'src'), { recursive: true });
    mkdirSync(join(repo, 'packages', 'assistant-runtime', 'src'), { recursive: true });
    mkdirSync(fakeHome, { recursive: true });
    mkdirSync(binDir, { recursive: true });

    copyFileSync(join(REPO_ROOT, 'deploy', 'install.sh'), join(repo, 'deploy', 'install.sh'));
    chmodSync(join(repo, 'deploy', 'install.sh'), 0o755);
    for (const file of ['local-packages.mjs', 'profile-bundles.mjs', 'runtime-utils.mjs']) {
      copyFileSync(join(REPO_ROOT, 'deploy', file), join(repo, 'deploy', file));
    }
    copyFileSync(join(REPO_ROOT, 'packages/assistant-runtime/src/state-files.js'), join(repo, 'packages/assistant-runtime/src/state-files.js'));
    writeFileSync(join(repo, 'packages/assistant-native-im/src/transport.js'), 'export {};');
    writeFileSync(join(repo, 'deploy/profile-preflight.mjs'), '// noop\n');
    cpSync(join(REPO_ROOT, 'deploy', 'systemd'), join(repo, 'deploy', 'systemd'), { recursive: true });
    cpSync(join(REPO_ROOT, 'deploy', 'templates'), join(repo, 'deploy', 'templates'), { recursive: true });
    writeFileSync(join(repo, 'deploy', 'gen-preset.mjs'), "const BASELINE_VERSION = '9.9.9-test';\nif (process.argv.includes('--print-web-app')) console.log('/fake/web');\n");
    writeFileSync(join(repo, 'deploy', 'bin', 'identity-snapshot.sh'), '#!/usr/bin/env bash\nexit 0\n');
    chmodSync(join(repo, 'deploy', 'bin', 'identity-snapshot.sh'), 0o755);
    writeFileSync(join(repo, 'packages', 'assistant-bundle', 'package.json'), '{"name":"@junjiangao/assistant-bundle"}\n');

    const dshBin = join(binDir, 'dsh');
    writeFileSync(dshBin, [
      '#!/usr/bin/env bash',
      'if [ "${1:-}" = "--version" ]; then echo "9.9.9-test"; exit 0; fi',
      'if [ "${1:-}" = "plugin" ] && [ "${4:-}" = "add" ]; then',
      '  mkdir -p "$DSH_HOME/profiles/assistant/node_modules/@junjiangao/assistant-bundle"',
      '  printf \'{"dependencies":{"@junjiangao/assistant-bundle":"file:%s"}}\\n\' "$REPO_BUNDLE" > "$DSH_HOME/profiles/assistant/package.json"',
      '  printf \'{"name":"@junjiangao/assistant-bundle"}\\n\' > "$DSH_HOME/profiles/assistant/node_modules/@junjiangao/assistant-bundle/package.json"',
      'fi',
      'exit 0',
      ''
    ].join('\n'));
    chmodSync(dshBin, 0o755);

    const pnpmBin = join(binDir, 'pnpm');
    writeFileSync(pnpmBin, '#!/bin/sh\n[ "$1" = "--version" ] && echo 12.25.1\nexit 0\n');
    chmodSync(pnpmBin, 0o755);

    const cliBin = join(binDir, 'dsh-assistant');
    writeFileSync(cliBin, '#!/bin/sh\n[ "$*" = "__upgrade-admit --protocol" ] && echo 2\nexit 0\n');
    chmodSync(cliBin, 0o755);

    const systemctlBin = join(binDir, 'systemctl');
    writeFileSync(systemctlBin, '#!/bin/sh\nexit 0\n');
    chmodSync(systemctlBin, 0o755);

    const res = spawnSync('bash', [join(repo, 'deploy', 'install.sh'), '--local', '--home', assistantHome], {
      env: {
        HOME: fakeHome,
        XDG_CONFIG_HOME: xdgConfig,
        ASSISTANT_CONFIG_DIR: configDir,
        DSH_BIN: dshBin,
        REPO_BUNDLE: join(repo, 'packages', 'assistant-bundle'),
        PATH: `${binDir}:${NODE_BIN_DIR}:/usr/bin:/bin`
      },
      encoding: 'utf8'
    });
    assert.equal(res.status, 0, res.stderr + res.stdout);
    const unitText = readFileSync(join(xdgConfig, 'systemd', 'user', 'dsh-assistant.service'), 'utf8');
    assert.match(unitText, new RegExp(`ExecStart="${cliBin.replaceAll('/', '\\/')}" run --home "${assistantHome.replaceAll('/', '\\/')}"`, 'u'));
    assert.ok(existsSync(join(assistantHome, 'runtimes')));
    assert.ok(existsSync(join(assistantHome, 'releases')));
    assert.ok(existsSync(join(assistantHome, 'deployments')));
    assert.ok(existsSync(join(assistantHome, 'staging')));
    assert.ok(existsSync(join(assistantHome, 'rollback')));
  });
});

describe('P2：可移动候选 Profile、配置指纹与漂移检测（A02/A05/A12）', () => {
  it('verifyProfileMovability 通过固定制品 file: 依赖并拒绝 staging 路径残留与 link:', () => {
    const root = makeTemp('movable-profile-');
    const releaseDir = join(root, 'releases', 'rel-v1');
    const stagingDir = join(root, 'staging', 'plan-1');
    const profileDir = join(stagingDir, 'profile');
    mkdirSync(join(releaseDir, 'packages', 'assistant-core-bundle'), { recursive: true });
    mkdirSync(join(releaseDir, 'packages', 'assistant-bundle'), { recursive: true });
    mkdirSync(join(profileDir, 'node_modules', '@junjiangao', 'assistant-core-bundle'), { recursive: true });
    mkdirSync(join(profileDir, 'node_modules', '@junjiangao', 'assistant-bundle'), { recursive: true });
    mkdirSync(join(profileDir, 'node_modules', '@deepseek-ai', 'dsh-im-bundle'), { recursive: true });

    writeFileSync(join(profileDir, 'node_modules', '@junjiangao', 'assistant-core-bundle', 'package.json'), '{}');
    writeFileSync(join(profileDir, 'node_modules', '@junjiangao', 'assistant-bundle', 'package.json'), '{}');
    writeFileSync(join(profileDir, 'node_modules', '@deepseek-ai', 'dsh-im-bundle', 'package.json'), '{}');

    const manifest = normalizeProfileBundles(
      { name: 'dsh-profile-assistant', private: true, dsh: { profile: { bundles: ['@custom/user-plugin'] } } },
      { flavor: 'full', repo: releaseDir, protocol: 'file', imVersion: BASELINE }
    );
    assert.deepEqual(listExtraPlugins(manifest, 'full'), ['@custom/user-plugin']);
    writeFileSync(join(profileDir, 'package.json'), JSON.stringify(manifest, null, 2));

    const ok = verifyProfileMovability({
      profileDir,
      stagingRoot: stagingDir,
      allowedReleaseRoots: [releaseDir],
      testRelocate: true
    });
    assert.equal(ok.movable, true, ok.issues.join('\n'));
    assert.equal(ok.relocatedTested, true);

    // 注入 staging 路径残留到 pnpm-lock.yaml，必须失败
    writeFileSync(join(profileDir, 'pnpm-lock.yaml'), `importers:\n  .: ${stagingDir}/leak\n`);
    const leaked = verifyProfileMovability({
      profileDir,
      stagingRoot: stagingDir,
      allowedReleaseRoots: [releaseDir],
      testRelocate: false
    });
    assert.equal(leaked.movable, false);
    assert.ok(leaked.issues.some(item => item.includes('pnpm-lock.yaml')));
    rmSync(join(profileDir, 'pnpm-lock.yaml'));

    // 注入 dev-only link: 依赖，必须失败
    const linkManifest = normalizeProfileBundles(
      { name: 'dsh-profile-assistant', private: true },
      { flavor: 'core', repo: releaseDir, protocol: 'link', imVersion: BASELINE }
    );
    writeFileSync(join(profileDir, 'package.json'), JSON.stringify(linkManifest, null, 2));
    const linkCheck = verifyProfileMovability({
      profileDir,
      stagingRoot: stagingDir,
      allowedReleaseRoots: [releaseDir],
      testRelocate: false
    });
    assert.equal(linkCheck.movable, false);
    assert.ok(linkCheck.issues.some(item => item.includes('link:')));
  });

  it('A05/A12：配置指纹检测用户改配与额外插件变化，忽略业务存储增长且不暴露明文凭据', () => {
    const home = makeTemp('config-drift-');
    const profileDir = join(home, 'profiles', 'assistant');
    mkdirSync(profileDir, { recursive: true });
    mkdirSync(join(home, 'sessions'), { recursive: true });
    writeFileSync(join(profileDir, 'package.json'), JSON.stringify({
      dependencies: { '@custom/extra': '1.0.0' },
      dsh: { profile: { bundles: ['@custom/extra'] } }
    }));
    writeFileSync(join(profileDir, 'cordis.patch.yml'), '- id: custom\n  config: { token: "super-secret-value" }\n');
    writeFileSync(join(home, 'im-provision.json'), '{"botToken":"secret-bot-token"}\n');

    const fp = fingerprintUserConfig({ home });
    assert.doesNotMatch(JSON.stringify(fp), /super-secret-value|secret-bot-token/u);
    assert.deepEqual(fp.extraPlugins, ['@custom/extra']);

    // 业务存储增长不应触发配置漂移
    writeFileSync(join(home, 'sessions', 'session-new.jsonl'), '{"msg":"hello"}\n');
    const noDrift = checkConfigDrift({ expected: fp, home });
    assert.equal(noDrift.drifted, false);

    // 用户修改 cordis.patch.yml 必须被检测
    writeFileSync(join(profileDir, 'cordis.patch.yml'), '- id: custom\n  config: { token: "changed" }\n');
    const drifted = checkConfigDrift({ expected: fp, home });
    assert.equal(drifted.drifted, true);
    assert.deepEqual(drifted.changes, ['profile-cordis-patch']);
  });
});

describe('P3：离线联合切换与运行代际心跳核验（A03/A05/A09）', () => {
  it('A03/A05/A09：upgrade.sh --plan --offline-switch 零联网换位、保留停机状态、拦截过期计划与配置漂移', () => {
    const root = makeTemp('offline-switch-');
    const home = join(root, 'instance');
    const planId = 'plan-rc2-to-rc4';
    const fromGen = 'gen-old0000000000001';
    const toGen = 'gen-new0000000000002';
    const rtId = 'dsh-' + BASELINE + '-linux-x86_64-abi127-test';
    const rtDir = join(home, 'runtimes', rtId);
    const releaseDir = join(home, 'releases', 'rel-v2');
    const stagingDir = join(home, 'staging', planId);
    const stagedProfile = join(stagingDir, 'profile');

    mkdirSync(join(home, 'profiles', 'assistant'), { recursive: true });
    mkdirSync(join(home, 'run'), { recursive: true });
    mkdirSync(join(releaseDir, 'packages', 'assistant-core-bundle'), { recursive: true });
    mkdirSync(join(stagedProfile, 'node_modules', '@junjiangao', 'assistant-core-bundle'), { recursive: true });
    mkdirSync(join(stagedProfile, 'node_modules', '@deepseek-ai', 'dsh-im-bundle'), { recursive: true });

    writeFileSync(join(home, 'profiles', 'assistant', 'package.json'), JSON.stringify({ name: 'old-profile' }));
    writeFileSync(join(home, 'run', 'active.json'), JSON.stringify({
      schemaVersion: 1,
      generationId: fromGen,
      transactionId: 'txn-prev'
    }));

    const { entryPath } = createFakePrivateRuntime(rtDir, BASELINE);
    writeFileSync(join(stagedProfile, 'node_modules', '@junjiangao', 'assistant-core-bundle', 'package.json'), '{}');
    writeFileSync(join(stagedProfile, 'node_modules', '@deepseek-ai', 'dsh-im-bundle', 'package.json'), '{}');
    const stagedManifest = normalizeProfileBundles(
      { name: 'new-profile', private: true },
      { flavor: 'core', repo: releaseDir, protocol: 'file', imVersion: BASELINE }
    );
    writeFileSync(join(stagedProfile, 'package.json'), JSON.stringify(stagedManifest, null, 2));

    const expectedFp = fingerprintUserConfig({ home });
    const resolvedJson = JSON.stringify({
      managed: true,
      generationId: toGen,
      runtimeId: rtId,
      runtimeDir: rtDir,
      node: NODE_BIN,
      entry: entryPath,
      dshVersion: BASELINE,
      profileDir: join(home, 'profiles', 'assistant'),
      artifactDir: releaseDir
    });

    // 1. 计划过期必须被拒绝（A05）
    writeFileSync(join(stagingDir, 'plan.json'), JSON.stringify({
      planId,
      home,
      fromGenerationId: fromGen,
      targetGenerationId: toGen,
      targetArtifactId: 'rel-v2',
      runtimeId: rtId,
      expiresAt: '2020-01-01T00:00:00Z',
      userConfigFingerprint: expectedFp
    }));
    const expiredRes = spawnSync('bash', [
      join(REPO_ROOT, 'deploy', 'upgrade.sh'),
      '--home', home, '--no-systemd', '--plan', planId, '--offline-switch', '--maintenance'
    ], {
      env: { HOME: join(root, 'fake-home'), PATH: `${NODE_BIN_DIR}:/usr/bin:/bin`, DSH_ASSISTANT_RESOLVED_RUNTIME_JSON: resolvedJson },
      encoding: 'utf8'
    });
    assert.equal(expiredRes.status, 1);
    assert.match(expiredRes.stderr, /计划已过期/u);

    // 2. 配置漂移必须被拒绝（A05）
    writeFileSync(join(stagingDir, 'plan.json'), JSON.stringify({
      planId,
      home,
      fromGenerationId: fromGen,
      targetGenerationId: toGen,
      targetArtifactId: 'rel-v2',
      runtimeId: rtId,
      expiresAt: '2099-01-01T00:00:00Z',
      userConfigFingerprint: expectedFp
    }));
    writeFileSync(join(home, 'cordis.patch.yml'), '- id: drifted\n');
    const driftRes = spawnSync('bash', [
      join(REPO_ROOT, 'deploy', 'upgrade.sh'),
      '--home', home, '--no-systemd', '--plan', planId, '--offline-switch', '--maintenance'
    ], {
      env: { HOME: join(root, 'fake-home'), PATH: `${NODE_BIN_DIR}:/usr/bin:/bin`, DSH_ASSISTANT_RESOLVED_RUNTIME_JSON: resolvedJson },
      encoding: 'utf8'
    });
    assert.equal(driftRes.status, 1);
    assert.match(driftRes.stderr, /配置发生漂移/u);
    rmSync(join(home, 'cordis.patch.yml'));

    // 2b. 起始代不匹配（计划绑定空起始代但实例已有活动代）必须被拒绝（A05）
    writeFileSync(join(stagingDir, 'plan.json'), JSON.stringify({
      planId,
      home,
      fromGenerationId: null,
      targetGenerationId: toGen,
      targetArtifactId: 'rel-v2',
      runtimeId: rtId,
      expiresAt: '2099-01-01T00:00:00Z',
      userConfigFingerprint: expectedFp
    }));
    const startGenMismatchRes = spawnSync('bash', [
      join(REPO_ROOT, 'deploy', 'upgrade.sh'),
      '--home', home, '--no-systemd', '--plan', planId, '--offline-switch', '--maintenance'
    ], {
      env: { HOME: join(root, 'fake-home'), PATH: `${NODE_BIN_DIR}:/usr/bin:/bin`, DSH_ASSISTANT_RESOLVED_RUNTIME_JSON: resolvedJson },
      encoding: 'utf8'
    });
    assert.equal(startGenMismatchRes.status, 1);
    assert.match(startGenMismatchRes.stderr, /当前活动代已变更/u);

    // 恢复正常 plan.json 后继续切换
    writeFileSync(join(stagingDir, 'plan.json'), JSON.stringify({
      planId,
      home,
      fromGenerationId: fromGen,
      targetGenerationId: toGen,
      targetArtifactId: 'rel-v2',
      runtimeId: rtId,
      expiresAt: '2099-01-01T00:00:00Z',
      userConfigFingerprint: expectedFp
    }));

    // 3. 离线切换成功（无 pnpm/npm/dsh 在 PATH 中），旧 Profile 移入 rollback，新 Profile 就位，服务保持停机（A03/A09）
    const switchRes = spawnSync('bash', [
      join(REPO_ROOT, 'deploy', 'upgrade.sh'),
      '--home', home, '--no-systemd', '--plan', planId, '--offline-switch', '--maintenance'
    ], {
      env: { HOME: join(root, 'fake-home'), PATH: `${NODE_BIN_DIR}:/usr/bin:/bin`, DSH_ASSISTANT_RESOLVED_RUNTIME_JSON: resolvedJson },
      encoding: 'utf8'
    });
    assert.equal(switchRes.status, 0, switchRes.stderr + switchRes.stdout);
    assert.match(switchRes.stdout, /离线联合切换完成，服务保持停机/u);
    assert.equal(JSON.parse(readFileSync(join(home, 'profiles', 'assistant', 'package.json'), 'utf8')).name, 'new-profile');
    assert.equal(JSON.parse(readFileSync(join(home, 'rollback', fromGen, 'profile', 'package.json'), 'utf8')).name, 'old-profile');
  });

  it('heartbeatStatus 核验代际与运行时证据，拒绝仅匹配 launchedGenerationId 或错误运行时心跳', () => {
    const home = makeTemp('hb-gen-');
    mkdirSync(join(home, 'run'), { recursive: true });
    const now = Date.now();
    // 仅 launchedGenerationId 匹配但 generationId 为 null（如缺少 IM Bundle 或加载了旧包）必须失败（§6.4 / A07）
    writeFileSync(join(home, 'run', 'heartbeat.json'), JSON.stringify({
      pid: 4242,
      ts: now,
      runtime: {
        schemaVersion: 1,
        generationId: null,
        launchedGenerationId: 'gen-target',
        runtimeId: 'rt-target'
      }
    }));
    assert.equal(heartbeatStatus({
      home, expectPid: 4242, sinceMs: now - 1000, maxAgeMs: 90000,
      expectGeneration: 'gen-target', expectRuntimeId: 'rt-target'
    }).state, 'stale-generation');

    // generationId 自证匹配且 runtimeId 匹配才通过
    writeFileSync(join(home, 'run', 'heartbeat.json'), JSON.stringify({
      pid: 4242,
      ts: now,
      runtime: {
        schemaVersion: 1,
        generationId: 'gen-target',
        launchedGenerationId: 'gen-target',
        runtimeId: 'rt-target'
      }
    }));
    assert.equal(heartbeatStatus({
      home, expectPid: 4242, sinceMs: now - 1000, maxAgeMs: 90000,
      expectGeneration: 'gen-target', expectRuntimeId: 'rt-target'
    }).state, 'ok');
    assert.equal(heartbeatStatus({
      home, expectPid: 4242, sinceMs: now - 1000, maxAgeMs: 90000,
      expectGeneration: 'gen-other'
    }).state, 'stale-generation');
    assert.equal(heartbeatStatus({
      home, expectPid: 4242, sinceMs: now - 1000, maxAgeMs: 90000,
      expectGeneration: 'gen-target', expectRuntimeId: 'rt-other'
    }).state, 'stale-runtime');
  });

  it('resolveManagedRuntime 在非受管实例返回 managed:false，受管实例损坏时明确失败', () => {
    const home = makeTemp('managed-resolve-');
    assert.equal(resolveManagedRuntime({ home }).managed, false);
    mkdirSync(join(home, 'run'), { recursive: true });
    writeFileSync(join(home, 'run', 'active.json'), '{"schemaVersion":1,"generationId":"gen-missing"}');
    assert.throws(() => resolveManagedRuntime({ home }), /manifest\.json/u);
  });
});
