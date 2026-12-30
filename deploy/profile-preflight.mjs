import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import yaml from 'js-yaml';
import { EXPRESSION_SCHEMA } from './plugin-bundles.mjs';
import { listExtraPlugins, normalizeProfileBundles } from './profile-bundles.mjs';
import { isInside, readBaseline, resolvePackageDir } from './runtime-utils.mjs';

const root = resolve(import.meta.dirname, '..');
// DSH 0.4：只校验直接参与 Profile 组合的声明；不执行 !!js、不改写用户补丁或会话。
const oldHosts = [
  'environment', 'environment-local', 'environment-ssh', 'environment-ssh-config',
  'tool-environment', 'client-ui-environment'
];
const removedTools = ['workflow', 'workflow-ptc', 'ui-workflow-run', 'tool-workflow', 'tool-ralph', 'agent-tool-presentation'];
const retiredRows = new Set([...removedTools, ...oldHosts, 'rewind', 'channel-core', 'assistant-ops-bridge', 'preset-cordis']);
const retiredPackages = new Set([...removedTools, 'experimental-ralph-bundle', ...oldHosts, 'fs-env', 'client-ui-rewind']
  .map(id => '@deepseek-ai/dsh-' + id));
retiredPackages.add('@junjiangao/channel-core');
retiredPackages.add('@junjiangao/assistant-ops-bridge');
const catalog = JSON.parse(readFileSync(join(root, 'deploy/plugin-catalog.json'), 'utf8'));

/** The official IM layer is a Profile dependency, not part of the global CLI.
 * @param {string} dir @param {string} baseline */
export function checkNativeBundle(dir, baseline) {
  const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  if (manifest.name !== '@deepseek-ai/dsh-im-bundle' || manifest.version !== baseline ||
      manifest.dsh?.bundle?.patch !== './cordis.patch.yml') {
    throw Error('原生 IM Bundle 与 DSH 基线不匹配（需要 ' + baseline + '）');
  }
  const patch = yaml.load(readFileSync(join(dir, 'cordis.patch.yml'), 'utf8'), {schema:EXPRESSION_SCHEMA});
  if (!Array.isArray(patch)) throw Error('原生 IM Bundle 缺少组合声明');
  const rows = patch.flatMap(row => row.insert ?? []);
  for (const entry of catalog.nativeIm) {
    const found = rows.filter(row => row.id === entry.id);
    if (found.length !== 1 || found[0].name !== entry.name) throw Error('原生 IM 插件行不匹配：' + entry.id);
  }
}

const IM='@deepseek-ai/dsh-im-bundle';
const CORE='@junjiangao/assistant-core-bundle', FULL='@junjiangao/assistant-bundle';
const NATIVE='@junjiangao/assistant-native-im';

/** Read the managed file: Profile's installed bytes, not a claimed name or
 * version. No boot, no evaluation of !!js and no authority to switch a
 * running service. The measured set is only the selected IM composition,
 * Assistant entry and user layer, not the whole execution dependency graph.
 * @param {string} home @param {string} repo */
export function measureManagedProfile(home,repo) {
  repo=realpathSync(repo);
  home=realpathSync(home);
  const profile=join(home,'profiles/assistant'), modules=join(profile,'node_modules');
  if(realpathSync(profile)!==profile || realpathSync(modules)!==modules) throw Error('预检只接受本实例内的受管 Profile');
  /** @param {string} dir @param {string} path */
  function bytes(dir,path) {
    const file=join(dir,path), stat=lstatSync(file);
    if(!stat.isFile() || stat.size>4*1024*1024 || realpathSync(file)!==file) throw Error('无法确认受管 Profile 文件');
    return readFileSync(file);
  }
  /** @param {Buffer} content */
  const digest=content=>createHash('sha256').update(content).digest('hex');
  /** @param {string|undefined} path */
  function installed(path) {
    if(!path) throw Error('受管 Profile 尚未安装所需的包');
    const dir=realpathSync(path);
    if(dir===modules || !isInside(modules,dir)) throw Error('受管包不在此 Profile 的依赖目录');
    return dir;
  }
  const baseline=readBaseline(join(repo,'deploy/gen-preset.mjs'));
  const manifestBytes=bytes(profile,'package.json'), manifest=JSON.parse(manifestBytes.toString('utf8'));
  const full=manifest.dependencies?.[FULL]!==undefined;
  const expected=['@deepseek-ai/dsh-base','@deepseek-ai/dsh-web-app',IM,CORE,...(full?[FULL]:[])];
  const bundles=manifest.dsh?.profile?.bundles;
  if(!Array.isArray(bundles) || expected.length!==bundles.length || expected.some((name,i)=>name!==bundles[i]) ||
      manifest.dependencies?.[IM]!==baseline) throw Error('受管 Profile 与固定组合或 IM 基线不符');
  /** @param {string} name @param {string} target @param {string[]} paths */
  function matched(name,target,paths) {
    const source=join(repo,'packages',name.split('/')[1]);
    return Object.fromEntries(paths.map(path=>{
      const actual=bytes(target,path);
      if(!actual.equals(bytes(source,path))) throw Error('已安装文件与候选源码不符：'+name+'/'+path);
      return [name+'/'+path,digest(actual)];
    }));
  }
  /** @param {string} name @param {string[]} paths */
  function managed(name,paths) {
    const spec=manifest.dependencies?.[name];
    const source=join(repo,'packages',name.split('/')[1]);
    if(typeof spec!=='string' || !spec.startsWith('file:') || realpathSync(resolve(profile,spec.slice(5)))!==source) {
      throw Error('受管 Profile 未指向此版本的 file: 快照：'+name);
    }
    const target=installed(join(modules,name));
    return {target,proof:matched(name,target,paths)};
  }
  const core=managed(CORE,['package.json','cordis.patch.yml','generated/preset-standard.patch.yml']);
  const fullPackage=full?managed(FULL,['package.json','cordis.patch.yml']):null;
  const native=installed(resolvePackageDir(core.target,NATIVE));
  const nativeFiles=matched(NATIVE,native,['package.json','src/index.js','src/transport.js']);
  const im=installed(join(modules,IM));
  const imManifest=bytes(im,'package.json'), imPatch=bytes(im,'cordis.patch.yml');
  checkNativeBundle(im,baseline);
  /** @param {string} dir */
  function userPatch(dir) {
    try { return digest(bytes(dir,'cordis.patch.yml')); }
    catch(error) {
      if(/** @type {NodeJS.ErrnoException} */(error).code==='ENOENT') return null;
      throw error;
    }
  }
  const profilePatchSha256=userPatch(profile), instancePatchSha256=userPatch(home);
  checkProfileRows(profile,home);
  return {schema:1,dsh:baseline,flavor:full?'full':'core',profileManifestSha256:digest(manifestBytes),
    profilePatchSha256,instancePatchSha256,files:{...core.proof,...fullPackage?.proof,...nativeFiles,
      [IM+'/package.json']:digest(imManifest),[IM+'/cordis.patch.yml']:digest(imPatch)}};
}

/** 仅包含待迁移的声明名，不携带用户配置值。 */
export class ProfileMigrationError extends Error {}

/** @param {string} field */
function migrationError(field) {
  throw new ProfileMigrationError('发现 DSH 旧版声明 ' + field + '，可能失效或被忽略；请先手动迁移（见 docs/install.md#跨基座迁移）');
}

/** @param {string} profile @param {string} [home] */
export function checkProfileRows(profile, home) {
  const manifest = join(profile, 'package.json');
  if (existsSync(manifest)) {
    let bundles;
    try { bundles = JSON.parse(readFileSync(manifest, 'utf8')).dsh?.profile?.bundles; }
    catch { throw new Error('无法读取或解析 Profile package.json'); }
    if (Array.isArray(bundles)) {
      for (const name of bundles) if (retiredPackages.has(name)) migrationError('dsh.profile.bundles: ' + name);
    }
  }
  const owned = new Set([...catalog.slots, ...catalog.nativeIm].map((/** @type {any} */ row) => row.id));
  // 只筛显式旧声明，不模拟整个 Cordis 装配。简单同 ID 覆盖的 config 取后层值。
  const entries = new Map();
  /** @param {any[]} list @param {boolean} profileLayer */
  function visit(list, profileLayer) {
    for (const row of list) {
      if (Array.isArray(row.insert)) {
        if (profileLayer) for (const child of row.insert) {
          if (owned.has(child.id)) throw new Error('Profile 重复插入保留行 ' + child.id + '；保留原配置，改成按 id 覆盖后再安装');
        }
        visit(row.insert, profileLayer);
        continue;
      }
      const key = row.id ?? Symbol();
      entries.set(key, { ...entries.get(key), ...row });
    }
  }
  // 上游 profile-boot：用户 Profile 之后还要叠加同一实例的顶层补丁。
  for (const dir of home ? [profile, home] : [profile]) {
    const file = join(dir, 'cordis.patch.yml');
    if (!existsSync(file)) continue;
    let rows;
    try { rows = yaml.load(readFileSync(file, 'utf8'), { schema: EXPRESSION_SCHEMA }); }
    catch { throw new Error('无法读取或解析 ' + file + '，请检查文件权限和 YAML 格式'); }
    if (rows == null) continue;
    if (!Array.isArray(rows)) throw new Error('Profile 补丁必须为行数组');
    visit(rows, dir === profile);
  }
  /** @param {any} row */
  function checkRow({ id, name, config, disabled, group }) {
    if (disabled === true) return;
    if (group && Array.isArray(config)) {
      config.forEach(checkRow);
      return;
    }
    if (retiredPackages.has(name) || (!name && retiredRows.has(id))) migrationError(name || id);
    if ((id === 'im-session-commands' || name === '@deepseek-ai/dsh-im-session-commands')
        && Array.isArray(config?.passthrough) && config.passthrough.includes('model')
        && !config.passthrough.includes('assistant-model')) {
      migrationError('im-session-commands.config.passthrough（请将 model 换为 assistant-model）');
    }
    // alpha.2 的 Node PTC 和 CUA 共用运行时字段。旧默认值兼容，表达式由宿主解析。
    const ptc = name === '@deepseek-ai/dsh-ptc-runtime-node' || (!name && id === 'ptc-runtime');
    const cua = name === '@deepseek-ai/dsh-cua' || (!name && id === 'ui-cua');
    if (ptc || cua) {
      const runtime = ptc ? config : config?.standaloneRunCode?.runtime;
      const defaults = {executionMode:'persistent-in-memory', scriptPersistence:false, replScoped:true};
      for (const [field, prior] of Object.entries(defaults)) {
        const value = runtime?.[field];
        if (typeof value === typeof prior && value !== prior)
          migrationError((ptc ? 'ptc-runtime.config.' : 'ui-cua.config.standaloneRunCode.runtime.') + field);
      }
    }
    if (typeof id === 'string' && id.startsWith('preset-') && Array.isArray(config?.plugins)) {
      for (const plugin of /** @type {any[]} */ (config.plugins)) {
        const key = typeof plugin === 'string' ? plugin : plugin?.id;
        if (plugin?.disabled === true) continue;
        if (removedTools.includes(key) || retiredPackages.has(plugin?.name))
          migrationError(id + '.config.plugins.' + (key ?? plugin.name));
        if (plugin?.group && Array.isArray(plugin.config)) plugin.config.forEach((/** @type {any} */ row) => checkRow(row));
      }
    }
    const fields = id === 'session-title-llm' ? ['provider', 'model']
      : id === 'timeline-experimental' ? ['reportReasoningEffort']
      : id === 'translator' ? ['deepseekTimeoutMs', 'deepseekMaxOutputTokens'] : [];
    for (const field of fields) if (config && Object.hasOwn(config, field)) migrationError(id + '.config.' + field);
    if (['translator', 'cot-translation'].includes(id) && ['deepseek-account', 'deepseek-official'].includes(config?.provider))
      migrationError(id + '.config.provider');
    if ((name === '@deepseek-ai/dsh-agent-loop' || (!name && id === 'agent-loop'))
        && config && Object.hasOwn(config, 'agents')) migrationError('agent-loop.config.agents');
  }
  for (const row of entries.values()) checkRow(row);
}

/**
 * 只读预览 Q9.1 的机器人预设迁移候选；不写配置、不读取密钥。
 * @param {string} home
 */
export function previewBotPresetMigration(home) {
  const file = join(resolve(home), 'storages', 'im_connector.json');
  if (!existsSync(file)) return { schema: 1, source: null, affected: [], skipped: [] };
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size > 4 * 1024 * 1024) throw Error('im_connector 存储文件类型异常或过大');
  const data = JSON.parse(readFileSync(file, 'utf8'));
  if (data?.unit?.name !== 'im_connector' || data.unit.version !== 1 ||
      !data.tables || typeof data.tables.bots !== 'object' || Array.isArray(data.tables.bots))
    throw Error('im_connector 存储格式或版本不支持');
  const affected = [];
  const skipped = [];
  for (const [id, bot] of Object.entries(data.tables.bots)) {
    if (!bot || typeof bot !== 'object' || bot.id !== id || typeof bot.satoriId !== 'string') continue;
    const preset = bot.access?.dispatch?.agentPreset;
    if (preset === 'standard') {
      affected.push({ botId: id, platform: bot.platform, label: bot.label, satoriId: bot.satoriId, from: 'standard', to: 'ptc' });
    } else {
      skipped.push({ botId: id, platform: bot.platform, label: bot.label, satoriId: bot.satoriId,
        reason: preset === undefined ? 'no-dispatch' : 'other-mode', agentPreset: preset ?? null });
    }
  }
  return { schema: 1, source: 'storages/im_connector.json', affected, skipped };
}

/**
 * 读取单个文件的 SHA-256，不存在时返回 null（不读取或暴露明文内容）。
 * @param {string} filePath
 * @returns {string | null}
 */
function optionalFileSha256(filePath) {
  try {
    const stat = lstatSync(filePath);
    if (!stat.isFile() || stat.size > 4 * 1024 * 1024) {
      throw new Error('配置文件类型异常或超过大小限制：' + filePath);
    }
    return createHash('sha256').update(readFileSync(filePath)).digest('hex');
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') return null;
    throw error;
  }
}

const MANAGED_DEP_NAMES = new Set([IM, CORE, FULL]);

/**
 * 计算用户可编辑配置的确定性指纹（不记录明文凭据，不因业务存储增长而变化）。
 * @param {{ home: string, profileDir?: string }} input
 */
export function fingerprintUserConfig({ home, profileDir }) {
  const resolvedHome = resolve(home);
  const resolvedProfile = resolve(profileDir ?? join(resolvedHome, 'profiles', 'assistant'));
  const profileCordisPatch = optionalFileSha256(join(resolvedProfile, 'cordis.patch.yml'));
  const instanceCordisPatch = optionalFileSha256(join(resolvedHome, 'cordis.patch.yml'));
  const imProvision = optionalFileSha256(join(resolvedHome, 'im-provision.json'));
  /** @type {string[]} */
  let extraPlugins = [];
  /** @type {Record<string, string>} */
  const extraPluginDeps = {};
  const manifestPath = join(resolvedProfile, 'package.json');
  if (existsSync(manifestPath)) {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    extraPlugins = listExtraPlugins(manifest);
    if (manifest.dependencies && typeof manifest.dependencies === 'object') {
      for (const name of Object.keys(manifest.dependencies).sort()) {
        if (MANAGED_DEP_NAMES.has(name)) continue;
        const spec = manifest.dependencies[name];
        if (typeof spec === 'string') extraPluginDeps[name] = spec;
      }
    }
  }
  const payload = {
    schemaVersion: 1,
    profileCordisPatch,
    instanceCordisPatch,
    imProvision,
    extraPlugins,
    extraPluginDeps
  };
  const digest = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  return { ...payload, digest };
}

/**
 * 切换前复核用户配置与额外插件是否发生漂移。
 * @param {{ expected: ReturnType<typeof fingerprintUserConfig>, home: string, profileDir?: string }} input
 * @returns {{ drifted: boolean, changes: string[], actual: ReturnType<typeof fingerprintUserConfig> }}
 */
export function checkConfigDrift({ expected, home, profileDir }) {
  const actual = fingerprintUserConfig({ home, profileDir });
  /** @type {string[]} */
  const changes = [];
  if (expected.profileCordisPatch !== actual.profileCordisPatch) changes.push('profile-cordis-patch');
  if (expected.instanceCordisPatch !== actual.instanceCordisPatch) changes.push('instance-cordis-patch');
  if (expected.imProvision !== actual.imProvision) changes.push('im-provision');
  if (JSON.stringify(expected.extraPlugins) !== JSON.stringify(actual.extraPlugins)) changes.push('extra-plugins');
  if (JSON.stringify(expected.extraPluginDeps) !== JSON.stringify(actual.extraPluginDeps)) changes.push('extra-plugin-deps');
  return { drifted: changes.length > 0, changes, actual };
}

/**
 * 检查候选 Profile 的可移动性：无临时/staging 路径残留、无断链、无 dev-only link: 依赖，
 * 并可执行一次等价离线换位验证。
 * @param {{ profileDir: string, stagingRoot: string, allowedReleaseRoots?: string[], testRelocate?: boolean }} input
 * @returns {{ movable: boolean, issues: string[], relocatedTested: boolean }}
 */
export function verifyProfileMovability({ profileDir, stagingRoot, allowedReleaseRoots = [], testRelocate = true }) {
  const resolvedProfile = resolve(profileDir);
  const resolvedStaging = resolve(stagingRoot);
  const realStaging = existsSync(resolvedStaging) ? realpathSync(resolvedStaging) : resolvedStaging;
  const realAllowed = allowedReleaseRoots.map(dir => existsSync(dir) ? realpathSync(dir) : resolve(dir));
  /** @type {string[]} */
  const issues = [];

  const manifestPath = join(resolvedProfile, 'package.json');
  if (!existsSync(manifestPath)) {
    return { movable: false, issues: ['缺少候选 Profile package.json：' + manifestPath], relocatedTested: false };
  }
  const manifestText = readFileSync(manifestPath, 'utf8');
  if (manifestText.includes(resolvedStaging) || manifestText.includes(realStaging)) {
    issues.push('package.json 含有 staging 临时路径残留');
  }
  const manifest = JSON.parse(manifestText);
  if (manifest.dependencies && typeof manifest.dependencies === 'object') {
    for (const [name, spec] of Object.entries(manifest.dependencies)) {
      if (typeof spec !== 'string') continue;
      if (spec.startsWith('link:')) {
        issues.push('生产候选 Profile 不允许使用 dev-only link: 依赖：' + name);
      } else if (spec.startsWith('file:')) {
        const target = resolve(resolvedProfile, spec.slice(5));
        const realTarget = existsSync(target) ? realpathSync(target) : target;
        if (isInside(resolvedStaging, target) || isInside(realStaging, realTarget)) {
          issues.push('file: 依赖指向 staging 临时目录：' + name + ' -> ' + spec);
        } else if (realAllowed.length > 0 && !realAllowed.some(rootDir => isInside(rootDir, realTarget))) {
          issues.push('file: 依赖未指向固定制品目录：' + name + ' -> ' + realTarget);
        }
      }
    }
  }

  const lockPath = join(resolvedProfile, 'pnpm-lock.yaml');
  if (existsSync(lockPath)) {
    const lockText = readFileSync(lockPath, 'utf8');
    if (lockText.includes(resolvedStaging) || lockText.includes(realStaging)) {
      issues.push('pnpm-lock.yaml 含有 staging 临时路径残留');
    }
  }

  // 扫描 node_modules/.bin 脚本与符号链接，禁止残留 staging 路径或断链。
  const modulesDir = join(resolvedProfile, 'node_modules');
  const binDir = join(modulesDir, '.bin');
  if (existsSync(binDir)) {
    for (const entry of readdirSync(binDir)) {
      const full = join(binDir, entry);
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) {
        const rawTarget = readlinkSync(full);
        if (rawTarget.includes(resolvedStaging) || rawTarget.includes(realStaging)) {
          issues.push('.bin 符号链接含有 staging 路径：' + entry);
        }
        if (!existsSync(full)) issues.push('.bin 符号链接悬空：' + entry);
      } else if (stat.isFile() && stat.size <= 64 * 1024) {
        const text = readFileSync(full, 'utf8');
        if (text.includes(resolvedStaging) || text.includes(realStaging)) {
          issues.push('.bin 启动脚本含有 staging 路径：' + entry);
        }
      }
    }
  }

  if (existsSync(modulesDir)) {
    /** @param {string} dir @param {number} depth */
    const scanSymlinks = (dir, depth) => {
      if (depth > 4) return;
      for (const entry of readdirSync(dir)) {
        if (entry === '.bin') continue;
        const full = join(dir, entry);
        const stat = lstatSync(full);
        if (stat.isSymbolicLink()) {
          const rawTarget = readlinkSync(full);
          if (rawTarget.includes(resolvedStaging) || rawTarget.includes(realStaging)) {
            issues.push('node_modules 符号链接含有 staging 路径：' + full);
          }
          if (!existsSync(full)) {
            issues.push('node_modules 符号链接悬空：' + full);
          }
        } else if (stat.isDirectory() && (entry.startsWith('@') || entry === '.pnpm' || depth < 2)) {
          scanSymlinks(full, depth + 1);
        }
      }
    };
    scanSymlinks(modulesDir, 0);
  }

  // 等价离线换位测试：在同级目录临时重命名并验证包清单仍可解析，随后还原。
  let relocatedTested = false;
  if (testRelocate && issues.length === 0) {
    const relocated = join(dirname(resolvedProfile), '.reloc-verify-' + String(process.pid) + '-' + String(Date.now()));
    renameSync(resolvedProfile, relocated);
    try {
      relocatedTested = true;
      const movedManifest = JSON.parse(readFileSync(join(relocated, 'package.json'), 'utf8'));
      const checkPackages = [CORE, IM, ...(movedManifest.dependencies?.[FULL] !== undefined ? [FULL] : [])];
      for (const pkgName of checkPackages) {
        const pkgJson = join(relocated, 'node_modules', pkgName, 'package.json');
        if (!existsSync(pkgJson)) {
          issues.push('离线换位后无法读取必需包清单：' + pkgName);
        }
      }
    } finally {
      renameSync(relocated, resolvedProfile);
    }
  }

  return { movable: issues.length === 0, issues, relocatedTested };
}

/**
 * 在隔离的 staging/<planId>/ 中准备候选 assistant Profile，并验证其可移动性与配置指纹。
 * 不挂载活动账号、真实存储或常驻服务。
 * @param {{
 *   stagingDir: string,
 *   releaseDir: string,
 *   dshBin: string,
 *   baseline?: string,
 *   flavor?: 'core' | 'full',
 *   existingProfileDir?: string,
 *   instanceHome?: string,
 *   offline?: boolean
 * }} input
 */
export function prepareStagingProfile({
  stagingDir,
  releaseDir,
  dshBin,
  baseline,
  flavor = 'full',
  existingProfileDir,
  instanceHome,
  offline = false
}) {
  const resolvedStaging = resolve(stagingDir);
  const resolvedRelease = realpathSync(resolve(releaseDir));
  const verifyHome = join(resolvedStaging, 'verify-home');
  const stagedVerifyProfile = join(verifyHome, 'profiles', 'assistant');
  const finalStagedProfile = join(resolvedStaging, 'profile');
  const targetBaseline = baseline || readBaseline(join(resolvedRelease, 'deploy', 'gen-preset.mjs'));

  rmSync(verifyHome, { recursive: true, force: true });
  rmSync(finalStagedProfile, { recursive: true, force: true });
  mkdirSync(stagedVerifyProfile, { recursive: true });

  // 只复制安全的用户层声明，绝不挂载活动账号、sessions/storages/im-provision.json。
  /** @type {any} */
  let baseManifest = { name: 'dsh-profile-assistant', private: true };
  if (existingProfileDir && existsSync(join(existingProfileDir, 'package.json'))) {
    baseManifest = JSON.parse(readFileSync(join(existingProfileDir, 'package.json'), 'utf8'));
  }
  const normalized = normalizeProfileBundles(baseManifest, {
    flavor,
    repo: resolvedRelease,
    protocol: 'file',
    imVersion: targetBaseline
  });
  writeFileSync(join(stagedVerifyProfile, 'package.json'), JSON.stringify(normalized, null, 2) + '\n', 'utf8');

  if (existingProfileDir && existsSync(join(existingProfileDir, 'cordis.patch.yml'))) {
    copyFileSync(join(existingProfileDir, 'cordis.patch.yml'), join(stagedVerifyProfile, 'cordis.patch.yml'));
  }
  if (instanceHome && existsSync(join(instanceHome, 'cordis.patch.yml'))) {
    copyFileSync(join(instanceHome, 'cordis.patch.yml'), join(verifyHome, 'cordis.patch.yml'));
  }

  checkProfileRows(stagedVerifyProfile, verifyHome);

  const installArgs = ['plugin', '--profile', 'assistant', 'install'];
  const installEnv = {
    ...process.env,
    HOME: verifyHome,
    DSH_HOME: verifyHome,
    ASSISTANT_HOME: verifyHome,
    DSH_ASSISTANT_WATCHDOG: '0',
    DSH_ASSISTANT_ISOLATED_VERIFY: '1',
    npm_config_manage_package_manager_versions: 'false',
    NPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS: 'false',
    ...(offline ? { COREPACK_ENABLE_NETWORK: '0', npm_config_offline: 'true' } : {})
  };
  const installed = spawnSync(dshBin, installArgs, {
    cwd: verifyHome,
    env: installEnv,
    encoding: 'utf8'
  });
  if (installed.status !== 0) {
    throw new Error('隔离准备 Profile 安装失败：' + (installed.stderr || installed.stdout || 'exit ' + String(installed.status)).trim());
  }

  checkNativeBundle(join(stagedVerifyProfile, 'node_modules', IM), targetBaseline);
  const measured = measureManagedProfile(verifyHome, resolvedRelease);

  renameSync(stagedVerifyProfile, finalStagedProfile);
  const movability = verifyProfileMovability({
    profileDir: finalStagedProfile,
    stagingRoot: resolvedStaging,
    allowedReleaseRoots: [resolvedRelease],
    testRelocate: true
  });
  if (!movability.movable) {
    throw new Error('候选 Profile 未通过可移动性检查：\n  ' + movability.issues.join('\n  '));
  }

  const userConfigFingerprint = instanceHome
    ? fingerprintUserConfig({ home: instanceHome, profileDir: existingProfileDir })
    : fingerprintUserConfig({ home: verifyHome, profileDir: finalStagedProfile });
  const profileLockDigest = optionalFileSha256(join(finalStagedProfile, 'pnpm-lock.yaml'));
  /** @type {any} */
  let botPresetMigration;
  try { botPresetMigration = previewBotPresetMigration(instanceHome ?? verifyHome); }
  catch (reason) {
    botPresetMigration = { schema: 1, source: null, unavailable: true,
      reason: reason instanceof Error ? reason.message : String(reason), affected: [], skipped: [] };
  }

  return {
    schemaVersion: 1,
    stagedProfileDir: finalStagedProfile,
    baseline: targetBaseline,
    flavor,
    extraPlugins: listExtraPlugins(normalized, flavor),
    profileLockDigest,
    managedProof: measured,
    userConfigFingerprint,
    movability,
    botPresetMigration
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    if (!process.argv[2]) throw new Error('需要 Profile 目录');
    if (process.argv[2] === '--native-installed') {
      checkNativeBundle(join(process.argv[3], 'node_modules/@deepseek-ai/dsh-im-bundle'), process.argv[4]);
    } else if (process.argv[2] === '--measure-managed') {
      if(process.argv.length!==5) throw Error('需要 --measure-managed <实例根> <候选源码目录>');
      console.log(JSON.stringify(measureManagedProfile(process.argv[3],process.argv[4])));
    } else if (process.argv[2] === '--preset-migration-preview') {
      if (!process.argv[3]) throw Error('需要 --preset-migration-preview <实例根>');
      console.log(JSON.stringify(previewBotPresetMigration(process.argv[3])));
    } else if (process.argv[2] === '--fingerprint') {
      if (!process.argv[3]) throw Error('需要 --fingerprint <实例根> [Profile 目录]');
      console.log(JSON.stringify(fingerprintUserConfig({ home: process.argv[3], profileDir: process.argv[4] })));
    } else if (process.argv[2] === '--check-drift') {
      if (!process.argv[3] || !process.argv[4]) throw Error('需要 --check-drift <实例根> <期望指纹JSON文件> [Profile 目录]');
      const expected = JSON.parse(readFileSync(process.argv[4], 'utf8'));
      const result = checkConfigDrift({ expected, home: process.argv[3], profileDir: process.argv[5] });
      console.log(JSON.stringify(result));
      if (result.drifted) process.exitCode = 1;
    } else if (process.argv[2] === '--verify-movable') {
      if (!process.argv[3] || !process.argv[4]) throw Error('需要 --verify-movable <Profile 目录> <staging 根目录> [固定制品目录]');
      const result = verifyProfileMovability({
        profileDir: process.argv[3],
        stagingRoot: process.argv[4],
        allowedReleaseRoots: process.argv[5] ? [process.argv[5]] : [],
        testRelocate: true
      });
      console.log(JSON.stringify(result));
      if (!result.movable) process.exitCode = 1;
    } else {
      checkProfileRows(resolve(process.argv[2]), process.argv[3]);
    }
  } catch (error) {
    process.stderr.write(String(error) + '\n');
    process.exitCode = 1;
  }
}
