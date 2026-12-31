import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { buildRelease, dshDistTag, sha256File } from '../build-release.mjs';
import { verifyNodeEngines } from '../runtime-utils.mjs';

/** @type {string[]} */
const cleanup = [];
afterEach(() => {
  while (cleanup.length > 0) {
    const dir = cleanup.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('deploy/build-release.mjs', () => {
  it('保留安装与诊断脚本入口，已移除旧版 upgrade.sh', () => {
    for (const file of ['install.sh', 'bin/doctor.sh']) {
      assert.ok(existsSync(join(import.meta.dirname, '..', file)), file);
    }
    assert.ok(!existsSync(join(import.meta.dirname, '../upgrade.sh')));
  });

  it('清单遵循 DSH 的 npm dist-tag，RC 属于 next，不能跟随 alpha', () => {
    assert.equal(dshDistTag('0.2.3-alpha.4'), 'alpha');
    assert.equal(dshDistTag('0.3.0-canary.1'), 'canary');
    assert.equal(dshDistTag('0.3.0-rc.4'), 'next');
    assert.equal(dshDistTag('0.3.0'), 'latest');
  });

  it('生成稳定版压缩包、release-manifest.json 与 SHA256SUMS', () => {
    const root = mkdtempSync(join(tmpdir(), 'build-release-test-'));
    cleanup.push(root);
    const fakeRepo = join(root, 'repo');
    const outDir = join(root, 'dist');
    const fakeCli = join(root, 'dsh-assistant-linux-x86_64');
    const inputs = JSON.parse(readFileSync(new URL('../release-profile-inputs.json', import.meta.url),'utf8'));
    const units=['render.mjs','dsh-assistant.service.in','dsh-assistant-reconcile.service.in',
      'dsh-assistant-reconcile-boot.service.in','upgrade-gate.conf.in'].map(name=>'deploy/systemd/'+name);
    for (const name of [...inputs,...units]) {
      const target = join(fakeRepo, name);
      mkdirSync(dirname(target), {recursive:true});
      copyFileSync(join(import.meta.dirname,'../..',name), target);
    }
    const extraPreset = join(fakeRepo, 'packages/assistant-bundle/generated/preset-standard.patch.yml');
    mkdirSync(dirname(extraPreset), { recursive: true });
    copyFileSync(join(import.meta.dirname, '../..', 'packages/assistant-bundle/generated/preset-standard.patch.yml'), extraPreset);
    writeFileSync(
      join(fakeRepo, 'package.json'),
      JSON.stringify({
        name: 'dsh-ai-assistant',
        engines: { node: '^24.22.3 || >=26.13.1', npm: '>=12', pnpm: '>=12' }
      })
    );
    writeFileSync(
      join(fakeRepo, 'deploy', 'gen-preset.mjs'),
      "const BASELINE_VERSION = '0.4.1-alpha.1';\n"
    );
    writeFileSync(fakeCli, readFileSync('/usr/bin/true'));
    writeFileSync(join(fakeRepo, 'Cargo.toml'), '[package]\nversion = "0.2.5"\n');

    const result = buildRelease({
      version: 'v0.2.5',
      outDir,
      cliAssets: [fakeCli],
      repoRoot: fakeRepo
    });

    assert.equal(result.manifest.version, 'v0.2.5');
    assert.equal(result.manifest.dshBaseline, '0.4.1-alpha.1');
    assert.equal(result.manifest.dshChannel, 'alpha');
    assert.equal(result.manifest.engines.node, '^24.22.3 || >=26.13.1');
    assert.equal(result.manifest.tarball.name, 'dsh-ai-assistant-v0.2.5.tar.gz');
    assert.equal(result.manifest.tarball.sha256, sha256File(result.tarballPath));
    const archive=spawnSync('tar',['-tzf',result.tarballPath],{encoding:'utf8'});
    assert.equal(archive.status,0);
    const names=archive.stdout.split('\n');
    for (const file of units) assert.ok(names.some(name=>name.endsWith('/'+file)),file);
    assert.equal(result.manifest.profileInputs.schema, 1);
    assert.ok(inputs.includes('deploy/runtime-utils.mjs'), 'release-profile-inputs.json 应包含 runtime-utils.mjs');
    assert.ok(!inputs.includes('deploy/upgrade.sh'), 'release-profile-inputs.json 不应再包含已退场的 upgrade.sh');
    assert.ok(!inputs.includes('deploy/upgrade-lib.mjs'), 'release-profile-inputs.json 不应再包含已退场的 upgrade-lib.mjs');
    assert.ok(!inputs.includes('deploy/migrate-im-sessions.mjs'), 'release-profile-inputs.json 不应再包含已退场的 migrate-im-sessions.mjs');
    assert.ok(!inputs.includes('deploy/migrate-rc4-snapshot.mjs'), 'release-profile-inputs.json 不应再包含已退场的 migrate-rc4-snapshot.mjs');
    assert.deepEqual(result.manifest.profileInputs.files,
      Object.fromEntries(inputs.map(/** @param {string} name */ name=>[name,sha256File(join(fakeRepo,name))])));
    assert.equal(result.manifest.assistantCliVersion, '0.2.5');
    assert.match(result.manifest.cliAssets[0].minGlibc, /^\d+\.\d+$/u);
    assert.equal(result.manifest.cliAssets.length, 1);
    assert.equal(result.manifest.cliAssets[0].os, 'linux');
    assert.equal(result.manifest.cliAssets[0].arch, 'x86_64');
    assert.ok(existsSync(join(outDir, 'dsh-assistant-linux-x86_64')));

    const sums = readFileSync(result.sumsPath, 'utf8');
    assert.match(sums, /dsh-ai-assistant-v0\.2\.5\.tar\.gz/u);
    assert.match(sums, /dsh-assistant-linux-x86_64/u);
    assert.match(sums, /release-manifest\.json/u);

    for (const badVersion of ['v2026.12.07', 'v0.2.6']) {
      assert.throws(
        () => buildRelease({ version: badVersion, outDir, cliAssets: [fakeCli], repoRoot: fakeRepo }),
        /必须与 Cargo\.toml 的 package\.version（v0\.2\.5）一致/u
      );
    }
  });
});

describe('verifyNodeEngines', () => {
  it('按 DSH engines.node 复合范围校验当前 Node 版本', () => {
    const ok24 = verifyNodeEngines({ requiredRange: '^24.22.3 || >=26.13.1', nodeVersion: '24.23.0' });
    assert.equal(ok24.ok, 'yes');
    const ok26 = verifyNodeEngines({ requiredRange: '^24.22.3 || >=26.13.1', nodeVersion: '26.14.0' });
    assert.equal(ok26.ok, 'yes');
    assert.throws(
      () => verifyNodeEngines({ requiredRange: '^24.22.3 || >=26.13.1', nodeVersion: '22.18.0' }),
      /不满足 DSH 最低要求/u
    );
  });
});
