import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { readJsonIfExists } from '@junjiangao/assistant-runtime/state-files';

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const HASH_EXTS = new Set(['.js', '.mjs', '.cjs', '.json']);

/**
 * @typedef {object} AssistantPackageEvidence
 * @property {string} version
 * @property {string} realPath
 * @property {string} digest
 */

/**
 * @typedef {object} PluginEvidence
 * @property {string} name
 * @property {'loaded'|'pending'|'failed'|'disabled'} status
 * @property {string | null} error
 */

/**
 * @typedef {object} RuntimeEvidence
 * @property {1} schemaVersion
 * @property {string | null} generationId
 * @property {string | null} launchedGenerationId
 * @property {'active'|'candidate'|'legacy'} launchMode
 * @property {string | null} runtimeId
 * @property {string | null} dshVersion
 * @property {string | null} dshEntry
 * @property {string} nodeVersion
 * @property {string} nodeAbi
 * @property {string | null} imBundleVersion
 * @property {Record<string, AssistantPackageEvidence>} assistantPackages
 * @property {PluginEvidence[]} plugins
 * @property {boolean | null} webListening
 */

/** @param {string} targetPath @returns {string} */
function realpathOrResolve(targetPath) {
  try {
    return realpathSync(targetPath);
  } catch {
    return resolve(targetPath);
  }
}

/** @param {string} entryPath @returns {{ version: string, dir: string } | undefined} */
function findDshPackage(entryPath) {
  let dir = dirname(entryPath);
  for (let depth = 0; depth < 8; depth++) {
    const pkgPath = join(dir, 'package.json');
    const pkg = /** @type {any} */ (readJsonIfExists(pkgPath));
    if (pkg?.name === '@deepseek-ai/dsh' && typeof pkg.version === 'string' && pkg.version.trim() !== '') {
      return { version: pkg.version.trim(), dir };
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

/**
 * Derive actual runtimeId strictly from the resolved entry path under `<dshHome>/runtimes/<id>/`.
 * Never falls back to controller-injected env vars.
 * @param {string} dshHome
 * @param {string | null} dshEntry
 * @returns {string | null}
 */
function deriveRuntimeId(dshHome, dshEntry) {
  if (!dshEntry) return null;
  const runtimesRoot = realpathOrResolve(join(dshHome, 'runtimes'));
  const rel = relative(runtimesRoot, dshEntry);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null;
  const segments = rel.split(sep);
  const candidateId = segments[0];
  if (!candidateId || !SAFE_ID.test(candidateId)) return null;

  const runtimeDir = join(runtimesRoot, candidateId);
  const meta = /** @type {any} */ (readJsonIfExists(join(runtimeDir, 'runtime.json')));
  if (meta && typeof meta === 'object') {
    if (meta.runtimeId !== candidateId) return null;
    if (typeof meta.entry === 'string' && meta.entry.trim() !== '') {
      const expectedEntry = realpathOrResolve(join(runtimeDir, meta.entry));
      if (expectedEntry !== dshEntry) return null;
    }
    return candidateId;
  }

  // Fallback when runtime.json is absent: only accept entries inside node_modules/@deepseek-ai/dsh.
  const normalized = segments.slice(1).join('/');
  if (normalized.startsWith('node_modules/@deepseek-ai/dsh/')) return candidateId;
  return null;
}

/**
 * Compute deterministic SHA-256 digest of a package's manifest and JS/JSON sources.
 * Detects byte changes even when package.json version strings are identical.
 * @param {string} pkgDir
 * @returns {string}
 */
export function computePackageDigest(pkgDir) {
  const hash = createHash('sha256');
  /** @type {string[]} */
  const files = [];

  const pkgJsonPath = join(pkgDir, 'package.json');
  if (existsSync(pkgJsonPath)) files.push('package.json');

  const pkg = /** @type {any} */ (readJsonIfExists(pkgJsonPath));
  if (typeof pkg?.main === 'string' && pkg.main.trim() !== '') {
    const mainRel = relative(pkgDir, resolve(pkgDir, pkg.main)).split(sep).join('/');
    if (mainRel && !mainRel.startsWith('..') && !files.includes(mainRel) && existsSync(join(pkgDir, mainRel))) {
      files.push(mainRel);
    }
  }

  /** @param {string} dir @param {string} prefix */
  const walk = (dir, prefix) => {
    if (!existsSync(dir)) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      const full = join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(full, rel);
      } else if (entry.isFile()) {
        const dot = entry.name.lastIndexOf('.');
        const ext = dot >= 0 ? entry.name.slice(dot) : '';
        if (HASH_EXTS.has(ext) && !files.includes(rel)) files.push(rel);
      }
    }
  };

  walk(join(pkgDir, 'src'), 'src');
  files.sort();

  for (const rel of files) {
    try {
      const content = readFileSync(join(pkgDir, rel));
      hash.update(rel);
      hash.update('\0');
      hash.update(content);
      hash.update('\0');
    } catch {
      // Unreadable file is omitted; missing expected content changes the digest.
    }
  }
  return hash.digest('hex');
}

/**
 * Scan installed `@junjiangao/*` assistant packages inside the active assistant profile.
 * @param {string} dshHome
 * @returns {Record<string, AssistantPackageEvidence>}
 */
function scanAssistantPackages(dshHome) {
  const scopeDir = join(dshHome, 'profiles', 'assistant', 'node_modules', '@junjiangao');
  if (!existsSync(scopeDir)) return {};
  /** @type {Record<string, AssistantPackageEvidence>} */
  const result = {};
  let entries;
  try {
    entries = readdirSync(scopeDir).sort();
  } catch {
    return {};
  }
  for (const name of entries) {
    const full = join(scopeDir, name);
    try {
      const realPath = realpathSync(full);
      if (!statSync(realPath).isDirectory()) continue;
      const pkg = /** @type {any} */ (readJsonIfExists(join(realPath, 'package.json')));
      if (typeof pkg?.name !== 'string' || typeof pkg?.version !== 'string') continue;
      result[pkg.name] = {
        version: pkg.version,
        realPath,
        digest: computePackageDigest(realPath)
      };
    } catch {
      // Ignore broken symlinks or transient entries.
    }
  }
  return result;
}

/** @param {string} dshHome @returns {string | null} */
function readImBundleVersion(dshHome) {
  const pkgPath = join(dshHome, 'profiles', 'assistant', 'node_modules', '@deepseek-ai', 'dsh-im-bundle', 'package.json');
  const pkg = /** @type {any} */ (readJsonIfExists(pkgPath));
  return typeof pkg?.version === 'string' && pkg.version.trim() !== '' ? pkg.version.trim() : null;
}

/**
 * Cross-check the claimed or active generation against actual loaded runtime and profile facts.
 * Returns null if the deployment manifest does not match actual loaded evidence.
 * @param {object} input
 * @param {string} input.dshHome
 * @param {string | null} input.launchedGenerationId
 * @param {'active'|'candidate'|'legacy'} input.launchMode
 * @param {string | null} input.runtimeId
 * @param {string | null} input.dshVersion
 * @param {string | null} input.dshEntry
 * @param {string | null} input.imBundleVersion
 * @returns {string | null}
 */
function verifyGenerationId({ dshHome, launchedGenerationId, launchMode, runtimeId, dshVersion, dshEntry, imBundleVersion }) {
  const active = /** @type {any} */ (readJsonIfExists(join(dshHome, 'run', 'active.json')));
  const activeGen = typeof active?.generationId === 'string' && SAFE_ID.test(active.generationId)
    ? active.generationId
    : null;

  const candidateGen = launchMode === 'candidate'
    ? launchedGenerationId
    : (launchedGenerationId ?? activeGen);

  if (!candidateGen || !SAFE_ID.test(candidateGen)) return null;

  const manifest = /** @type {any} */ (readJsonIfExists(join(dshHome, 'deployments', candidateGen, 'manifest.json')));
  if (!manifest || manifest.schemaVersion !== 1 || manifest.generationId !== candidateGen) return null;

  // Must prove actual loaded runtime matches the manifest, not just env vars.
  if (!runtimeId || manifest.runtime?.id !== runtimeId) return null;
  if (!dshVersion || manifest.runtime?.version !== dshVersion) return null;
  if (typeof manifest.runtime?.entry === 'string' && manifest.runtime.entry.trim() !== '') {
    const expectedEntry = realpathOrResolve(join(dshHome, 'runtimes', runtimeId, manifest.runtime.entry));
    if (!dshEntry || expectedEntry !== dshEntry) return null;
  }
  if (typeof manifest.profile?.imBundle === 'string' && manifest.profile.imBundle.trim() !== '') {
    if (imBundleVersion !== manifest.profile.imBundle.trim()) return null;
  }
  return candidateGen;
}

/** @param {unknown} err @returns {string} */
function formatError(err) {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.length > 240 ? `${raw.slice(0, 237)}...` : raw;
}

const FIBER_PENDING = 0;
const FIBER_LOADING = 1;
const FIBER_ACTIVE = 2;
const FIBER_FAILED = 3;
const FIBER_DISPOSED = 4;

/** @param {any} row @returns {boolean} */
function isEntryDisabled(row) {
  if (row?.options?.disabled === true) return true;
  try {
    if (row?.disabled === true) return true;
  } catch {
    return false;
  }
  return false;
}

/** @param {any} fiber @returns {string} */
function formatPendingError(fiber) {
  if (fiber?.inject && typeof fiber.inject === 'object' && typeof fiber?.ctx?.get === 'function') {
    const missing = Object.keys(fiber.inject).filter((service) => fiber.ctx.get(service) === undefined);
    if (missing.length > 0) return `waiting for services: ${missing.join(', ')}`;
  }
  return 'pending';
}

/** @param {any} ctx @returns {PluginEvidence[]} */
export function samplePlugins(ctx) {
  const entries = ctx?.get?.('loader')?.entries?.();
  if (!entries || typeof entries[Symbol.iterator] !== 'function') return [];
  /** @type {PluginEvidence[]} */
  const plugins = [];
  for (const row of entries) {
    const name = row?.options?.name;
    if (typeof name !== 'string' || !name.trim()) continue;
    if (isEntryDisabled(row)) {
      plugins.push({ name, status: 'disabled', error: null });
      continue;
    }
    const fiber = row?.fiber;
    const err = fiber?.error ?? row?.error;
    if (err) {
      plugins.push({ name, status: 'failed', error: formatError(err) });
      continue;
    }
    // 目标 Cordis 提供 isReady/isLive/isDisposed；旧 fiber 只有 state/uid。
    // 区分已释放、待就绪和失败，同时保留已弃用 uid 的兼容读取。
    if (fiber?.isDisposed === true) {
      plugins.push({ name, status: 'failed', error: 'fiber disposed' });
      continue;
    }
    if (fiber?.isReady === true) {
      plugins.push({ name, status: 'loaded', error: null });
      continue;
    }
    if (fiber?.isLive === true) {
      plugins.push({ name, status: 'pending', error: formatPendingError(fiber) });
      continue;
    }
    if (fiber?.isReady === false || fiber?.isLive === false) {
      plugins.push({ name, status: 'failed', error: 'fiber not live' });
      continue;
    }
    const state = fiber?.state;
    if (typeof state === 'number') {
      if (state === FIBER_ACTIVE) {
        plugins.push({ name, status: 'loaded', error: null });
      } else if (state === FIBER_PENDING || state === FIBER_LOADING) {
        plugins.push({ name, status: 'pending', error: formatPendingError(row.fiber) });
      } else if (state === FIBER_FAILED || state === FIBER_DISPOSED) {
        plugins.push({ name, status: 'failed', error: state === FIBER_DISPOSED ? 'fiber disposed' : `fiber state ${state}` });
      } else {
        plugins.push({ name, status: 'failed', error: `fiber state ${state}` });
      }
      continue;
    }
    if (fiber?.uid != null) {
      plugins.push({ name, status: 'loaded', error: null });
    } else {
      plugins.push({ name, status: 'disabled', error: null });
    }
  }
  plugins.sort((a, b) => a.name.localeCompare(b.name));
  return plugins;
}

/** DSH 的 webServer.port 在实际绑定后才有值，包括自动分配的端口。
 * 仅报告监听状态，页面和登录仍需单独验收。
 * @param {any} ctx @returns {boolean | null} */
export function sampleWebListening(ctx) {
  const server = ctx?.get?.('webServer');
  if (!server) return null;
  const port = server.port;
  return Number.isInteger(port) && port > 0 && port <= 65535;
}

/**
 * Create a runtime evidence sampler for the running daemon process.
 * Static file/package/runtime evidence is measured once at process startup;
 * dynamic plugin and web listener states are sampled on each heartbeat write.
 *
 * @param {object} options
 * @param {any} options.ctx
 * @param {string} options.dshHome
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {string | undefined} [options.argv1]
 * @param {{ node: string, modules?: string }} [options.versions]
 * @returns {() => RuntimeEvidence}
 */
export function createRuntimeEvidenceSampler({
  ctx,
  dshHome,
  env = process.env,
  argv1 = process.argv[1],
  versions = process.versions
}) {
  const dshEntry = typeof argv1 === 'string' && argv1.trim() !== '' && existsSync(argv1)
    ? realpathOrResolve(argv1)
    : null;
  const dshPkg = dshEntry ? findDshPackage(dshEntry) : undefined;
  const dshVersion = dshPkg?.version ?? null;
  const runtimeId = deriveRuntimeId(dshHome, dshEntry);
  const imBundleVersion = readImBundleVersion(dshHome);
  const assistantPackages = scanAssistantPackages(dshHome);

  const rawLaunchedGen = typeof env.DSH_ASSISTANT_GENERATION_ID === 'string' ? env.DSH_ASSISTANT_GENERATION_ID.trim() : '';
  const launchedGenerationId = rawLaunchedGen && SAFE_ID.test(rawLaunchedGen) ? rawLaunchedGen : null;

  /** @type {'active'|'candidate'|'legacy'} */
  const launchMode = env.DSH_ASSISTANT_MANAGED === '1'
    ? (env.DSH_ASSISTANT_LAUNCH_MODE === 'candidate' ? 'candidate' : 'active')
    : 'legacy';

  const generationId = verifyGenerationId({
    dshHome,
    launchedGenerationId,
    launchMode,
    runtimeId,
    dshVersion,
    dshEntry,
    imBundleVersion
  });

  const nodeVersion = versions.node ?? '';
  const nodeAbi = versions.modules ?? '';

  return () => ({
    schemaVersion: 1,
    generationId,
    launchedGenerationId,
    launchMode,
    runtimeId,
    dshVersion,
    dshEntry,
    nodeVersion,
    nodeAbi,
    imBundleVersion,
    assistantPackages,
    plugins: samplePlugins(ctx),
    webListening: sampleWebListening(ctx)
  });
}

/**
 * Register runtime evidence sampling on the daemon heartbeat (no-op in once/doctor modes).
 * @param {any} ctx
 * @param {any} runtime
 * @param {{ dshHome: string }} config
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {void}
 */
export function registerRuntimeEvidence(ctx, runtime, config, env = process.env) {
  const heartbeat = runtime?.daemon?.heartbeat;
  if (!heartbeat || typeof heartbeat.observeRuntime !== 'function') return;
  const sampler = createRuntimeEvidenceSampler({ ctx, dshHome: config.dshHome, env });
  ctx.effect(() => heartbeat.observeRuntime(sampler), 'assistant-startup: runtime evidence');
}
