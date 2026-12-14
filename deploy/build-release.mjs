#!/usr/bin/env node
/**
 * 构建稳定版源码压缩包与 release-manifest.json。
 *
 * 用法：
 *   node deploy/build-release.mjs --version <tag> --out-dir <dir> [--cli-asset <path> ...]
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..');
/** @type {string[]} */
const profileFiles = JSON.parse(readFileSync(join(here, 'release-profile-inputs.json'), 'utf8'));

/**
 * @typedef {object} BuildOptions
 * @property {string} version
 * @property {string} outDir
 * @property {string[]} cliAssets
 * @property {string} repoRoot
 */

/**
 * @param {string[]} argv
 * @returns {BuildOptions}
 */
export function parseArgs(argv) {
  let version = '';
  let outDir = '';
  let root = repoRoot;
  /** @type {string[]} */
  const cliAssets = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--version') version = argv[++i] ?? '';
    else if (arg?.startsWith('--version=')) version = arg.slice('--version='.length);
    else if (arg === '--out-dir') outDir = argv[++i] ?? '';
    else if (arg?.startsWith('--out-dir=')) outDir = arg.slice('--out-dir='.length);
    else if (arg === '--repo') root = resolve(argv[++i] ?? '');
    else if (arg?.startsWith('--repo=')) root = resolve(arg.slice('--repo='.length));
    else if (arg === '--cli-asset') {
      const value = argv[++i];
      if (!value) throw new Error('--cli-asset 需要文件路径');
      cliAssets.push(resolve(value));
    } else if (arg?.startsWith('--cli-asset=')) {
      const value = arg.slice('--cli-asset='.length);
      if (!value) throw new Error('--cli-asset 需要文件路径');
      cliAssets.push(resolve(value));
    } else if (arg === '--help' || arg === '-h') {
      process.stdout.write(
        '用法：node deploy/build-release.mjs --version <tag> --out-dir <dir> [--cli-asset <path> ...]\n'
      );
      process.exit(0);
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }

  if (!version || !/^[A-Za-z0-9._-]+$/.test(version)) {
    throw new Error('--version 必须是非空合法版本号（如 v2026.12.07 或 v0.2.4）');
  }
  if (!outDir) {
    throw new Error('--out-dir 需要输出目录路径');
  }
  return { version, outDir: resolve(outDir), cliAssets, repoRoot: root };
}

/**
 * @param {string} filePath
 * @returns {string}
 */
export function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

/**
 * @param {string} root
 * @returns {string}
 */
export function readDshBaseline(root) {
  const genPresetPath = join(root, 'deploy', 'gen-preset.mjs');
  const content = readFileSync(genPresetPath, 'utf8');
  const match = content.match(/^const BASELINE_VERSION = '([^']+)';/m);
  if (!match?.[1]) {
    throw new Error(`无法从 ${genPresetPath} 读取 BASELINE_VERSION`);
  }
  return match[1];
}

/**
 * 与上游 scripts/release/families.ts 的 DSH distTagForVersion 一致。
 * 仅用于清单展示，安装始终锁定 dshBaseline，不解析浮动标签。
 * @param {string} version
 */
export function dshDistTag(version) {
  const prerelease = version.split('-')[1];
  if (!prerelease) return 'latest';
  const channel = prerelease.split('.')[0];
  return channel === 'alpha' || channel === 'canary' ? channel : 'next';
}

/**
 * @param {string} root
 * @returns {string | null}
 */
export function readGitCommit(root) {
  try {
    const out = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

/**
 * @param {string} name
 * @returns {{ os: string | null, arch: string | null }}
 */
function parseAssetPlatform(name) {
  const lower = name.toLowerCase();
  const os = lower.includes('linux') ? 'linux' : lower.includes('darwin') || lower.includes('macos') ? 'macos' : null;
  const arch = lower.includes('x86_64') || lower.includes('amd64')
    ? 'x86_64'
    : lower.includes('aarch64') || lower.includes('arm64')
      ? 'aarch64'
      : null;
  return { os, arch };
}

/**
 * @param {BuildOptions} options
 */
export function buildRelease(options) {
  const { version, outDir, cliAssets, repoRoot: root } = options;
  mkdirSync(outDir, { recursive: true });

  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const dshBaseline = readDshBaseline(root);
  const commit = readGitCommit(root);

  const tarballName = `dsh-ai-assistant-${version}.tar.gz`;
  const tarballPath = join(outDir, tarballName);
  const prefix = `dsh-ai-assistant-${version}`;

  execFileSync(
    'tar',
    [
      '-czf',
      tarballPath,
      '--exclude=.git',
      '--exclude=node_modules',
      '--exclude=*/node_modules',
      '--exclude=target',
      '--exclude=dist',
      `--transform=s,^\\.,${prefix},`,
      '-C',
      root,
      '.'
    ],
    { stdio: 'inherit' }
  );

  const tarballSha256 = sha256File(tarballPath);
  // Measure the actual archived files, not a checkout that may have
  // changed since packing. The Rust reader owns the same fixed allowlist.
  const files = Object.fromEntries(profileFiles.map(name => {
    const bytes = execFileSync('tar', ['-xOzf', tarballPath, prefix + '/' + name]);
    return [name, createHash('sha256').update(bytes).digest('hex')];
  }));
  /** @type {Array<{ name: string, sha256: string, os: string | null, arch: string | null }>} */
  const cliEntries = [];
  /** @type {string[]} */
  const checksumLines = [`${tarballSha256}  ${tarballName}`];

  for (const assetPath of cliAssets) {
    if (!existsSync(assetPath)) {
      throw new Error(`找不到 CLI 产物：${assetPath}`);
    }
    const name = basename(assetPath);
    const targetPath = join(outDir, name);
    if (resolve(assetPath) !== resolve(targetPath)) {
      copyFileSync(assetPath, targetPath);
    }
    const digest = sha256File(targetPath);
    const { os, arch } = parseAssetPlatform(name);
    cliEntries.push({ name, sha256: digest, os, arch });
    checksumLines.push(`${digest}  ${name}`);
  }

  const manifest = {
    schemaVersion: 1,
    version,
    commit,
    dshBaseline,
    dshChannel: dshDistTag(dshBaseline),
    profileInputs: { schema: 1, files },
    engines: {
      node: pkg.engines?.node ?? '^24.22.3 || >=26.13.1',
      npm: pkg.engines?.npm ?? '>=12',
      pnpm: pkg.engines?.pnpm ?? '>=12'
    },
    tarball: {
      name: tarballName,
      sha256: tarballSha256
    },
    cliAssets: cliEntries
  };

  const manifestPath = join(outDir, 'release-manifest.json');
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  const manifestSha256 = sha256File(manifestPath);
  checksumLines.push(`${manifestSha256}  release-manifest.json`);

  const sumsPath = join(outDir, 'SHA256SUMS');
  writeFileSync(sumsPath, `${checksumLines.join('\n')}\n`, 'utf8');

  return { manifest, manifestPath, tarballPath, sumsPath };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const options = parseArgs(process.argv.slice(2));
  const result = buildRelease(options);
  process.stdout.write(
    `release built: ${result.manifest.version} (dshBaseline=${result.manifest.dshBaseline}, tarball=${result.tarballPath})\n`
  );
}
