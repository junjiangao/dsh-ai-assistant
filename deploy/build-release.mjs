#!/usr/bin/env node
/**
 * 构建稳定版源码压缩包与 release-manifest.json。
 *
 * 用法：
 *   node deploy/build-release.mjs --version <tag> --out-dir <dir> [--cli-asset <path> ...]
 *                                 [--dsh-bin <path>] [--web-app <dir>] [--im-bundle <dir>]
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyInstallTree } from './runtime-utils.mjs';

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
 * @property {string | undefined} [dshBin]
 * @property {string | undefined} [webAppDir]
 * @property {string | undefined} [imBundleDir]
 */

/**
 * @param {string[]} argv
 * @returns {BuildOptions}
 */
export function parseArgs(argv) {
  let version = '';
  let outDir = '';
  let root = repoRoot;
  /** @type {string | undefined} */
  let dshBin;
  /** @type {string | undefined} */
  let webAppDir;
  /** @type {string | undefined} */
  let imBundleDir;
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
    else if (arg === '--dsh-bin') dshBin = resolve(argv[++i] ?? '');
    else if (arg?.startsWith('--dsh-bin=')) dshBin = resolve(arg.slice('--dsh-bin='.length));
    else if (arg === '--web-app') webAppDir = resolve(argv[++i] ?? '');
    else if (arg?.startsWith('--web-app=')) webAppDir = resolve(arg.slice('--web-app='.length));
    else if (arg === '--im-bundle') imBundleDir = resolve(argv[++i] ?? '');
    else if (arg?.startsWith('--im-bundle=')) imBundleDir = resolve(arg.slice('--im-bundle='.length));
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
        '用法：node deploy/build-release.mjs --version <tag> --out-dir <dir> [--cli-asset <path> ...] [--dsh-bin <path>] [--web-app <dir>] [--im-bundle <dir>]\n'
      );
      process.exit(0);
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }

  if (!version || !/^[A-Za-z0-9._-]+$/.test(version)) {
    throw new Error('--version 必须是非空合法版本号（如 v0.2.5）');
  }
  if (!outDir) {
    throw new Error('--out-dir 需要输出目录路径');
  }
  return { version, outDir: resolve(outDir), cliAssets, repoRoot: root, dshBin, webAppDir, imBundleDir };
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
 * 计算 profileInputs.files 的确定性摘要，与 Rust artifactId 契约对齐。
 * @param {Record<string, string>} files
 * @returns {string}
 */
export function computeProfileInputsDigest(files) {
  const hash = createHash('sha256');
  for (const name of Object.keys(files).sort()) {
    hash.update(name + '\0' + files[name] + '\n');
  }
  return hash.digest('hex');
}

/**
 * 计算发布制品摘要（与 Rust Canonical Contract v1 一致）。
 * @param {{ version: string, tarballSha256: string, profileInputsDigest: string }} input
 * @returns {string}
 */
export function computeReleaseArtifactDigest({ version, tarballSha256, profileInputsDigest }) {
  return createHash('sha256')
    .update(`release\0${version}\0${tarballSha256}\0${profileInputsDigest}`)
    .digest('hex');
}

/**
 * 交叉检查生成预设、CLI、Web、Base 和 IM Bundle 的精确版本与 dshBaseline 一致。
 * @param {{ repoRoot: string, dshBaseline: string, dshBin?: string, webAppDir?: string, imBundleDir?: string }} input
 */
export function crossCheckReleaseBaseline({ repoRoot: root, dshBaseline, dshBin, webAppDir, imBundleDir }) {
  /** @type {Record<string, string>} */
  const presetHeaders = {};
  for (const rel of [
    'packages/assistant-core-bundle/generated/preset-standard.patch.yml',
    'packages/assistant-bundle/generated/preset-standard.patch.yml'
  ]) {
    const fullPath = join(root, rel);
    if (!existsSync(fullPath)) {
      throw new Error(`缺少生成预设快照：${rel}`);
    }
    const text = readFileSync(fullPath, 'utf8');
    const match = text.match(/^# 源：@deepseek-ai\/dsh-web-app@([^\s/]+)\/presets\/ptc\.patch\.yml$/mu);
    if (!match?.[1]) {
      throw new Error(`生成预设缺少 PTC 版本来源声明：${rel}`);
    }
    if (match[1] !== dshBaseline) {
      throw new Error(`生成预设版本 ${match[1]} 与 dshBaseline ${dshBaseline} 不一致：${rel}`);
    }
    if (!/^- id: preset-ptc\n  config:\n/mu.test(text) ||
        !/^\s{8}id: ptc\n/mu.test(text) ||
        !/^\s+timeout: 60\n/mu.test(text)) {
      throw new Error(`生成预设不是目标 PTC timed/60 快照：${rel}`);
    }
    presetHeaders[rel] = match[1];
  }

  /** @type {string | null} */
  let cliVersion = null;
  if (dshBin) {
    const out = execFileSync(dshBin, ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
      .trim().split('\n').at(-1)?.trim() ?? '';
    if (out !== dshBaseline) {
      throw new Error(`CLI 版本 ${out || '未知'} 与 dshBaseline ${dshBaseline} 不一致：${dshBin}`);
    }
    cliVersion = out;
  }

  /** @type {string | null} */
  let webVersion = null;
  /** @type {string | null} */
  let baseVersion = null;
  if (webAppDir) {
    const tree = verifyInstallTree({ webAppDir, expectedVersion: dshBaseline });
    webVersion = tree.webAppVersion;
    baseVersion = tree.baseVersion;
  }

  /** @type {string | null} */
  let imBundleVersion = null;
  if (imBundleDir) {
    const manifest = JSON.parse(readFileSync(join(imBundleDir, 'package.json'), 'utf8'));
    if (manifest.name !== '@deepseek-ai/dsh-im-bundle' || manifest.version !== dshBaseline) {
      throw new Error(`IM Bundle ${manifest.name}@${manifest.version} 与 dshBaseline ${dshBaseline} 不一致：${imBundleDir}`);
    }
    imBundleVersion = manifest.version;
  }

  return {
    baseline: dshBaseline,
    presetHeaders,
    cliVersion,
    webVersion,
    baseVersion,
    imBundleVersion
  };
}

/**
 * @param {BuildOptions} options
 */
export function buildRelease(options) {
  const { version, outDir, cliAssets, repoRoot: root, dshBin, webAppDir, imBundleDir } = options;
  mkdirSync(outDir, { recursive: true });

  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const dshBaseline = readDshBaseline(root);
  const crossCheck = crossCheckReleaseBaseline({
    repoRoot: root,
    dshBaseline,
    ...(dshBin ? { dshBin } : {}),
    ...(webAppDir ? { webAppDir } : {}),
    ...(imBundleDir ? { imBundleDir } : {})
  });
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
  const profileInputsDigest = computeProfileInputsDigest(files);
  const artifactDigest = computeReleaseArtifactDigest({ version, tarballSha256, profileInputsDigest });
  /** @type {Array<{ name: string, sha256: string, os: string | null, arch: string | null, minGlibc: string }>} */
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
    const symbols = execFileSync('readelf', ['--version-info', '--wide', targetPath], { encoding: 'utf8' });
    const versions = [...symbols.matchAll(/\bGLIBC_(\d+)\.(\d+)/gu)]
      .map(([, major, minor]) => [Number(major), Number(minor)])
      .sort(([a, b], [c, d]) => c - a || d - b);
    if (!versions.length) throw new Error('无法确定 CLI 最低 glibc 版本 ' + name);
    cliEntries.push({ name, sha256: digest, os, arch, minGlibc: versions[0].join('.') });
    checksumLines.push(`${digest}  ${name}`);
  }

  const cargo = readFileSync(join(root, 'Cargo.toml'), 'utf8');
  const pkgSection = cargo.split(/^\[package\]\s*$/mu)[1]?.split(/^\[/mu)[0];
  const assistantCliVersion = pkgSection?.match(/^version\s*=\s*["']([^"']+)["']/mu)?.[1];
  if (!assistantCliVersion) throw new Error('Cargo.toml 缺少 package.version');
  if (version !== `v${assistantCliVersion}`) {
    throw new Error(`Release 版本（${version}）必须与 Cargo.toml 的 package.version（v${assistantCliVersion}）一致`);
  }
  const manifest = {
    assistantCliVersion,
    schemaVersion: 1,
    version,
    commit,
    dshBaseline,
    minCliProtocol: pkg.minCliProtocol,
    dshChannel: dshDistTag(dshBaseline),
    artifactDigest,
    artifactId: `rel-${version}-${artifactDigest.slice(0, 16)}`,
    dshCrossCheck: crossCheck,
    profileInputs: { schema: 1, digest: profileInputsDigest, files },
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
