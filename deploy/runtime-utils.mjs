#!/usr/bin/env node
/**
 * 运行时与 Profile 校验工具（从 legacy upgrade-lib.mjs 抽离的精简公共模块）。
 * 供 install.sh、doctor.sh、gen-preset.mjs、build-release.mjs、profile-bundles.mjs、
 * profile-preflight.mjs 与 doctor-version.mjs 共用。
 */
import { localPackageClosure } from './local-packages.mjs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const OFFICIAL_REMOTE = 'https://github.com/deepseek-ai/deepseek-harness';
export const WEB_APP_NAME = '@deepseek-ai/dsh-web-app';
export const BASE_NAME = '@deepseek-ai/dsh-base';
export const DSH_NAME = '@deepseek-ai/dsh';
export const BUNDLE_NAME = '@junjiangao/assistant-bundle';
export const UNIT_NAME = 'dsh-assistant.service';
export const PROFILE_NAME = 'assistant';

/** 判定失败的统一错误类型（CLI 只打消息，不甩栈）。 */
export class UpgradeError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'UpgradeError';
  }
}

/**
 * 给运维看的提示：写 stderr，不污染 CLI 的 key<TAB>value 输出。
 * @param {string} message
 */
function say_stdout(message) {
  process.stderr.write(message + '\n');
}

/** @param {string} message @returns {never} */
function fail(message) {
  throw new UpgradeError(message);
}

/** @param {string} path @returns {string | undefined} */
export function realpathOrUndefined(path) {
  try {
    return realpathSync.native(path);
  } catch {
    return undefined;
  }
}

/** @param {string} file @returns {any} */
export function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}

/**
 * 严格读 JSON：只有"文件不存在"返回 undefined。
 *
 * 权限、磁盘、语法错误必须直接失败 —— 把 EACCES 或半截 JSON 当成"没装过"会让升级做出
 * 错误判断（例如把读不出来的快照判成 missing，然后去动 node_modules）。
 * @param {string} file
 * @returns {any}
 */
export function readJsonStrict(file) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    const code = String(/** @type {any} */ (error)?.code ?? '');
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    fail('读取 ' + file + ' 失败（' + (code || String(error)) + '）：权限或磁盘错误不能被当成"没装过"');
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    fail(file + ' 不是合法 JSON（' + (error instanceof Error ? error.message : String(error)) + '）');
  }
}

/**
 * 路径是否存在：ENOENT/ENOTDIR 算"明确不存在"，其它错误直接失败。
 * existsSync 会把 EACCES 也当成 false，正是"权限问题被误判成没装"的来源。
 * @param {string} path
 * @returns {'present'|'absent'}
 */
export function pathPresence(path) {
  try {
    lstatSync(path);
    return 'present';
  } catch (error) {
    const code = String(/** @type {any} */ (error)?.code ?? '');
    if (code === 'ENOENT' || code === 'ENOTDIR') return 'absent';
    fail('无法读取 ' + path + '（' + (code || String(error)) + '）：先修权限，别把读不出来当成"没装"');
  }
}

/**
 * 基线版本只认一个来源：deploy/gen-preset.mjs 里的 BASELINE_VERSION。
 * @param {string} genPreset
 * @returns {string}
 */
export function readBaseline(genPreset) {
  let text;
  try {
    text = readFileSync(genPreset, 'utf8');
  } catch {
    fail('读不到 ' + genPreset + '（缺少它就无法确定目标版本）');
  }
  const match = /^const BASELINE_VERSION = '([^']+)';/mu.exec(text);
  if (match === null) fail('无法从 ' + genPreset + ' 读出 BASELINE_VERSION');
  return match[1];
}

/**
 * 把 origin 的 HTTPS / SSH 写法标准化，只用来做"是不是官方仓库"的比对。
 * @param {string} url
 * @returns {string}
 */

export function commonAncestor(left, right) {
  const a = resolve(left).split('/');
  const b = resolve(right).split('/');
  const common = [];
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
    if (a[i] !== b[i]) break;
    common.push(a[i]);
  }
  if (common.length === 0) return '/';
  const joined = common.join('/');
  return joined === '' ? '/' : joined;
}

function realpathOrResolve(path) {
  return realpathOrUndefined(path) ?? resolve(path);
}

export function isInside(root, target) {
  const base = root.endsWith('/') ? root.slice(0, -1) : root;
  return target === base || target.startsWith(base + '/');
}

/** @param {string} dir @returns {string | undefined} */

export function verifyInstallTree({ webAppDir, expectedVersion }) {
  const webApp = realpathOrUndefined(webAppDir) ?? fail('dsh-web-app 目录不存在：' + webAppDir);
  const webAppManifest = readJson(join(webApp, 'package.json')) ?? fail('读不到 ' + webApp + '/package.json');
  if (webAppManifest.name !== WEB_APP_NAME) {
    fail(webApp + ' 不是 ' + WEB_APP_NAME + '（实际 ' + String(webAppManifest.name) + '）');
  }
  if (expectedVersion !== undefined && webAppManifest.version !== expectedVersion) {
    fail(WEB_APP_NAME + ' 版本是 ' + String(webAppManifest.version) + '，期望 ' + expectedVersion + '：' + webApp);
  }

  // 兄弟包：npm/pnpm 里叫 dsh-base，源码树里的目录名是 base。
  const scopeDir = dirname(resolve(webAppDir));  // 必须用**未解引用**的路径：兄弟包只在这个作用域里并列
  /** @type {{ dir: string, name: string | undefined, version: string | undefined }[]} */
  const baseCandidates = [];
  for (const name of ['dsh-base', 'base']) {
    const dir = join(scopeDir, name);
    const manifest = readJson(join(dir, 'package.json'));
    if (manifest !== undefined) baseCandidates.push({ dir, name: manifest.name, version: manifest.version });
  }
  const base = baseCandidates.find((entry) => entry.name === BASE_NAME);
  if (base === undefined) {
    fail([
      '在 ' + WEB_APP_NAME + ' 的同级目录里找不到 ' + BASE_NAME + '：',
      '  已尝试：' + join(scopeDir, 'dsh-base') + '、' + join(scopeDir, 'base'),
      baseCandidates.length === 0
        ? '  （两个位置都没有 package.json）'
        : '  找到的包名都不对：' + baseCandidates.map((entry) => String(entry.name) + '（' + entry.dir + '）').join('、'),
      '安装、校验与运行必须是同一棵 DSH 树；请重装完整的 @deepseek-ai/dsh，或在源码树里 build 出 packages/bundle/base。'
    ].join('\n'));
  }
  const baseReal = realpathOrUndefined(base.dir) ?? fail('无法解析 ' + base.dir);
  if (expectedVersion !== undefined && base.version !== expectedVersion) {
    fail(BASE_NAME + ' 版本是 ' + String(base.version) + '，期望 ' + expectedVersion + '：' + base.dir);
  }
  // 同树判定覆盖实际解析作用域及两种 pnpm 虚拟 store。
  //  1. npm 全局 / 源码树：两个包 realpath 后是同一个作用域目录下的兄弟目录；
  //  2. pnpm：两个包各自链进同一个 store（<root>/node_modules/.pnpm/<pkg>@.../...），
  //     共同祖先的目录名就是 .pnpm。
  // 其它情况（共同祖先只是 /home 之类）一律判定为跨树链接。
  const webAppScope = dirname(webApp);
  const baseScope = dirname(baseReal);
  const common = commonAncestor(webApp, baseReal);
  const siblings = webAppScope === baseScope;
  const sharedStore = common !== undefined && basename(common) === '.pnpm' ? common : undefined;
  // pnpm 11 的依赖作用域也位于全局虚拟 store。两个链接目标都必须落在该作用域所属的 links 下。
  const modulesReal = realpathOrUndefined(dirname(scopeDir)) ?? dirname(scopeDir);
  const links = /^(.*\/v11\/links)\//u.exec(modulesReal)?.[1];
  const v11Store = links !== undefined && isInside(links, webApp) && isInside(links, baseReal) ? links : undefined;
  const treeRoot = siblings ? webAppScope : (sharedStore ?? v11Store);
  if (treeRoot === undefined) {
    fail([
      WEB_APP_NAME + ' 与 ' + BASE_NAME + ' 不在同一棵树里（跨树链接）：',
      '  dsh-web-app -> ' + webApp,
      '  dsh-base    -> ' + baseReal,
      '  共同祖先    -> ' + String(common ?? '（无）'),
      '混用两棵树会让 preset 快照与实际运行的 DSH 不是同一个版本。请重装完整的 @deepseek-ai/dsh。'
    ].join('\n'));
  }
  return {
    // webAppDir 保持调用方的解析作用域（后续步骤要在这个作用域里找兄弟包，
    // pnpm 里解引用后的真实目录在 .pnpm 虚拟包里，那里没有 dsh-base）；
    // webAppReal 是解引用后的真实目录，只用于打印与日志。
    webAppDir: resolve(webAppDir),
    webAppReal: webApp,
    webAppVersion: String(webAppManifest.version),
    baseDir: base.dir,
    baseReal,
    baseVersion: String(base.version),
    treeRoot
  };
}

/**
 * 执行一条命令并抓 stdout；失败时返回 ok:false 而不是抛错（判定逻辑要自己给消息）。
 * @param {string} command
 * @param {string[]} args
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv }} [options]
 * @returns {{ ok: boolean, out: string, err: string }}
 */

export function run(command, args, options = {}) {
  try {
    const out = execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options });
    return { ok: true, out: String(out).trim(), err: '' };
  } catch (error) {
    const captured = /** @type {any} */ (error);
    return {
      ok: false,
      out: String(captured?.stdout ?? '').trim(),
      err: String(captured?.stderr ?? captured?.message ?? '').trim()
    };
  }
}

/**
 * 判断版本是否满足 engines 里声明的范围。
 *
 * 只实现 DSH（以及绝大多数 Node 包）实际会写的子集：`^x.y.z`、`~x.y.z`、`>=x.y.z`、`>x.y.z`、
 * `<=x.y.z`、`<x.y.z`、`=x.y.z`、裸版本，用空格表示"同时满足"，用 `||` 表示"任一满足"。
 * 认不出的比较符（例如 `lts/*`）**不**作为拒绝理由：宁可放过也不要用解析不了的范围挡住升级。
 * @param {string} version
 * @param {string} range
 * @returns {{ ok: boolean, recognized: boolean }}
 */
export function satisfiesRange(version, range) {
  /** @param {string} text @returns {number[]} */
  const parseVersion = (text) => {
    const parts = text.trim().replace(/^v/u, '').split('.');
    return [0, 1, 2].map((index) => {
      const raw = parts[index] ?? '0';
      return /^\d+$/u.test(raw) ? Number.parseInt(raw, 10) : 0;
    });
  };
  /**
   * @param {number[]} left
   * @param {number[]} right
   * @returns {number}
   */
  const compare = (left, right) => {
    for (let index = 0; index < 3; index += 1) {
      if ((left[index] ?? 0) !== (right[index] ?? 0)) return (left[index] ?? 0) < (right[index] ?? 0) ? -1 : 1;
    }
    return 0;
  };
  const have = parseVersion(version);
  let recognized = false;
  /** @param {string} token @returns {boolean} */
  const satisfiesToken = (token) => {
    const match = /^(\^|~|>=|<=|>|<|=)?\s*v?(\d+)(?:\.(\d+))?(?:\.(\d+))?$/u.exec(token);
    if (match === null) return true; // 认不出的写法不作为拒绝理由
    recognized = true;
    const operator = match[1] ?? '=';
    const want = [Number(match[2] ?? 0), Number(match[3] ?? 0), Number(match[4] ?? 0)];
    const order = compare(have, want);
    switch (operator) {
      case '>=': return order >= 0;
      case '>': return order > 0;
      case '<=': return order <= 0;
      case '<': return order < 0;
      case '^': {
        // ^a.b.c：只锁最高位（a>0 时到 (a+1).0.0，否则到 0.(b+1).0 之类）
        if (order < 0) return false;
        if (want[0] > 0) return have[0] === want[0];
        if (want[1] > 0) return have[0] === 0 && have[1] === want[1];
        return have[0] === 0 && have[1] === 0 && have[2] === want[2];
      }
      case '~': {
        if (order < 0) return false;
        return have[0] === want[0] && have[1] === want[1];
      }
      default: return order === 0;
    }
  };
  const ok = range
    .split('||')
    .map((part) => part.trim())
    .filter((part) => part !== '')
    .some((part) => part.split(/\s+/u).filter((token) => token !== '').every(satisfiesToken));
  return { ok, recognized };
}

/** @param {string} json @returns {any} */
function parseJsonLoose(json) {
  try {
    return JSON.parse(json);
  } catch {
    return undefined;
  }
}

/**
 * pnpm 全局记录（pnpm list -g --depth=0 --json；数组或对象都兼容）。
 * @returns {{ version: string, path?: string } | undefined}
 */
function pnpmGlobalRecord() {
  const listing = run('pnpm', ['list', '-g', '--depth=0', '--json']);
  if (!listing.ok && listing.out === '') return undefined;
  const parsed = parseJsonLoose(listing.out);
  const entries = Array.isArray(parsed) ? parsed : [parsed];
  for (const entry of entries) {
    const record = entry?.dependencies?.[DSH_NAME];
    if (record !== undefined) {
      return { version: String(record.version ?? ''), ...(typeof record.path === 'string' ? { path: record.path } : {}) };
    }
  }
  return undefined;
}

/**
 * npm 全局 prefix 的候选列表（按可信度排序）。
 *
 * **不调用 npm**：npm 的任何子命令都会初始化缓存目录（实测：即使 \`--logs-max=0\`，
 * \`npm prefix -g\` 仍会创建 \`<npm_config_cache>\` 或 \`$HOME/.npm\`），而 \`--dry-run\` 要求零写入。
 * 这里改成读盘推导，优先级：环境变量 → 用户 .npmrc 的 prefix= → 选定 bin 所在 prefix → Node 自己的前缀。
 * @param {string} [binReal] 选定的 dsh 可执行文件的 realpath
 * @returns {string[]}
 */

export const PNPM_ROLES = /** @type {{ source: 'source', assistant: 'assistant' }} */ ({
  source: 'source',
  assistant: 'assistant'
});
/** 助理侧 pnpm 的最低大版本：< 12 在非交互无 TTY 时会 abort 掉需要重建的 node_modules。 */
export const ASSISTANT_PNPM_MIN_MAJOR = 12;

/**
 * 角色对应的包管理器环境：大小写两份都显式给出（npm 同时读两者，只设一份等于没设）。
 * @param {'source'|'assistant'} role
 * @returns {Record<string, string>}
 */
export function pnpmRoleEnv(role) {
  const manage = role === PNPM_ROLES.source ? 'true' : 'false';
  return {
    npm_config_manage_package_manager_versions: manage,
    NPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS: manage
  };
}

/**
 * 在指定目录用指定 pnpm 跑 `--version`，取最后一行（pnpm 会先打自己的告警再打版本）。
 * @param {{ bin: string, cwd: string, role: 'source'|'assistant', dryRun?: boolean }} input
 * @returns {string}
 */
export function pnpmVersionAt({ bin, cwd, role, dryRun = false }) {
  if (dryRun || bin === '') return '';
  const result = run(bin, ['--version'], { cwd, env: { ...process.env, ...pnpmRoleEnv(role) } });
  if (!result.ok) {
    fail(['读不到 ' + bin + ' 的 pnpm 版本（' + role + ' 角色）：', result.err || result.out].join('\n'));
  }
  return result.out.split('\n').at(-1)?.trim() ?? '';
}

/**
 * 校验一个角色的 pnpm 版本：source 精确等于目标 tag 的 packageManager，assistant 要求 major >= 12。
 * dry-run 一律不执行任何包管理器（预检承诺"只读"）。
 * @param {{ role: 'source'|'assistant', bin: string, cwd: string, expected?: string, dryRun?: boolean }} input
 * @returns {{ role: string, bin: string, version: string, major: string, expected: string, state: string }}
 */
export function verifyPnpmRole({ role, bin, cwd, expected = '', dryRun = false }) {
  if (dryRun) return { role, bin, version: '', major: '', expected, state: 'dry-run' };
  if (bin === '') fail('PATH 里找不到 pnpm：' + role + ' 角色无法执行');
  const version = pnpmVersionAt({ bin, cwd, role });
  if (version === '') fail('读不到 ' + bin + ' 的版本（' + role + ' 角色）');
  const major = majorOf(version);
  if (role === PNPM_ROLES.source) {
    if (expected === '') fail('目标 tag 没有声明 packageManager（源码构建无法锁定 pnpm 版本）：' + cwd);
    if (version !== expected) {
      fail([
        '本机 pnpm 版本与目标 tag 声明的不一致，拒绝用它构建发布版本：',
        '  source pnpm = ' + version + '（' + bin + '）',
        '  期望        = ' + expected + '（目标 tag 的 packageManager）',
        '装匹配版本后用 DSH_SOURCE_PNPM_BIN 指向它，或把它放在 PATH 最前重跑。'
      ].join('\n'));
    }
  } else if (major === '' || Number(major) < ASSISTANT_PNPM_MIN_MAJOR) {
    fail([
      '助理侧 pnpm 主版本不满足 >= ' + ASSISTANT_PNPM_MIN_MAJOR + '，拒绝继续（Profile 快照会刷不新）：',
      '  ' + bin + ' --version = ' + version,
      'pnpm 12+ 才能在没有 TTY 的维护窗口里可靠重建 node_modules；源码构建用的那一份请用 DSH_SOURCE_PNPM_BIN 单独指定。'
    ].join('\n'));
  }
  return { role, bin, version, major, expected, state: 'ok' };
}

/**
 * 一次性解析两个 pnpm 角色（升级脚本只需要一次调用）。
 * source 角色只在给了 --source/--tag 或显式 --source-bin 时才核验，否则 state=unused。
 * @param {{ sourceDir?: string, tag?: string, sourceBin?: string, dryRun?: boolean }} input
 * @returns {Record<string, string>}
 */
export function pnpmBinding({ sourceDir = '', tag = '', sourceBin = '', dryRun = false }) {
  const viaPath = run('sh', ['-c', 'command -v pnpm']);
  const assistantBin = viaPath.ok ? viaPath.out : '';
  const assistantDir = assistantBin === '' ? '' : dirname(assistantBin);
  const assistant = verifyPnpmRole({
    role: PNPM_ROLES.assistant,
    bin: assistantBin,
    cwd: tmpdir(),
    dryRun
  });
  const hasSource = sourceBin !== '' || (sourceDir !== '' && tag !== '');
  /** @type {{ role: string, bin: string, version: string, major: string, expected: string, state: string }} */
  let source = { role: PNPM_ROLES.source, bin: '', version: '', major: '', expected: '', state: 'unused' };
  if (hasSource) {
    const declared = sourceDir !== '' && tag !== '' ? readTagToolchain({ sourceDir, tag }).packageManager : '';
    const expected = declared.replace(/^pnpm@/u, '');
    const bin = sourceBin !== '' ? realpathOrResolve(sourceBin) : assistantBin;
    source = verifyPnpmRole({
      role: PNPM_ROLES.source,
      bin,
      cwd: sourceDir !== '' ? resolve(sourceDir) : tmpdir(),
      expected,
      dryRun
    });
  }
  return {
    assistantbin: assistant.bin,
    assistantbindir: assistantDir,
    assistantversion: assistant.version,
    assistantmajor: assistant.major,
    assistantstate: assistant.state,
    sourcebin: source.bin,
    sourcebindir: source.bin === '' ? '' : dirname(source.bin),
    sourceexpected: source.expected,
    sourceversion: source.version,
    sourcemajor: source.major,
    sourcestate: source.state
  };
}

/**
 * 源码树的只读校验：origin、干净工作区、HEAD 位置、目标 tag 的存在与一致性、目标清单版本。
 * @param {{ sourceDir: string, baseline: string, fetch?: boolean, checkRemote?: boolean }} input
 * @returns {{ tag: string, commit: string, sourceDir: string }}
 */

export function profileBundleProtocol({ home }) {
  const profileDir = join(home, 'profiles', 'assistant');
  const manifestPath = join(profileDir, 'package.json');
  const manifest = readJson(manifestPath);
  if (manifest === undefined) fail('读不到 ' + manifestPath + '（还没装过？先跑 deploy/install.sh）');
  const bundle=manifest?.dependencies?.[BUNDLE_NAME] ? 'assistant-bundle':'assistant-core-bundle';
  const spec = manifest?.dependencies?.[BUNDLE_NAME] ?? manifest?.dependencies?.['@junjiangao/assistant-core-bundle'];
  if (typeof spec !== 'string') fail(manifestPath + ' 里没有依赖 ' + BUNDLE_NAME + '（缺失说明 profile 结构已被改坏）');
  if (spec.startsWith('link:')) return { protocol: 'link', target: resolve(profileDir, spec.slice('link:'.length)), manifest: manifestPath, bundle };
  if (spec.startsWith('file:')) return { protocol: 'file', target: resolve(profileDir, spec.slice('file:'.length)), manifest: manifestPath, bundle };
  fail(['profile 里 ' + BUNDLE_NAME + ' 的协议不受支持：' + spec,
    '只接受 link:（开发）或 file:（生产快照）；其它协议请手工改成这两者之一再升级。'].join('\n'));
}

/** @param {string} dir @param {string[]} into @param {number} budget */
function collectFiles(dir, into, budget = 4000) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    const code = String(/** @type {any} */ (error)?.code ?? '');
    // 只有"目录不存在"可以安静跳过；读不动一个存在的目录意味着这一侧的清单不完整，
    // 继续比下去会得出"文件缺失"这种假结论。
    if (code === 'ENOENT' || code === 'ENOTDIR') return;
    fail('无法列出 ' + dir + '（' + (code || String(error)) + '）：权限或磁盘错误会让快照比对失真');
  }
  for (const entry of entries) {
    if (into.length >= budget) return;
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) collectFiles(full, into, budget);
    else if (entry.isFile()) into.push(full);
  }
}

/**
 * 比较两个目录的文件集合与内容：名字相同但内容陈旧、以及"快照里多出来的残留文件"都要检出。
 * @param {string} source
 * @param {string} installed
 * @returns {{ missing: string[], extra: string[], changed: string[] }}
 */
export function compareTrees(source, installed) {
  // 源清单是"该有哪些文件"的唯一依据：缺失/损坏时不能退回"比全部文件"，
  // 否则一个半坏 checkout 会被判成 stale，进而去冷重建真实 Profile。
  const manifest = readJsonStrict(join(source, 'package.json'));
  if (manifest === undefined) {
    fail(source + ' 里没有可用的 package.json（缺失、不可读或不是合法 JSON）：无法判断快照该有哪些文件');
  }
  /** @type {string[]} */
  const sourceFiles = [];
  /** @type {string[]} */
  const installedFiles = [];
  collectFiles(source, sourceFiles);
  collectFiles(installed, installedFiles);
  const bin = typeof manifest?.bin === 'string' ? [manifest.bin] : Object.values(manifest?.bin ?? {});
  const packPaths = Array.isArray(manifest?.files)
    ? [...manifest.files, manifest.main, ...bin]
      .filter((pattern) => typeof pattern === 'string' && pattern !== '')
      .map((pattern) => pattern.replace(/^\.\//u, '').replace(/\/+$/u, ''))
    : undefined;
  // 本地包声明 files 时，快照没有开发测试和工具文件。只限制期望清单，仍检查安装端的残留文件。
  const expectedFiles = packPaths === undefined ? sourceFiles : sourceFiles.filter((file) => {
    const name = relative(source, file);
    return /^(?:package\.json|(?:readme|licen[cs]e|copying)(?:\.[^/]*)?)$/iu.test(name)
      || packPaths.some((pattern) => pattern === '.' || name.startsWith(pattern + '/') || matchesGlob(name, pattern));
  });
  /** @param {string} root @param {string} file */
  const relativeOf = (root, file) => file.slice(root.length + 1);
  const installedSet = new Set(installedFiles.map((file) => relativeOf(installed, file)));
  const sourceSet = new Set(expectedFiles.map((file) => relativeOf(source, file)));
  /** @type {string[]} */
  const missing = [];
  /** @type {string[]} */
  const changed = [];
  for (const file of expectedFiles) {
    const relative = relativeOf(source, file);
    if (!installedSet.has(relative)) {
      missing.push(relative);
      continue;
    }
    if (hashFile(file) !== hashFile(join(installed, relative))) changed.push(relative);
  }
  const extra = installedFiles.map((file) => relativeOf(installed, file)).filter((relative) => !sourceSet.has(relative));
  return { missing, extra, changed };
}

/** @param {string} file @returns {string} */
function hashFile(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

/**
 * 校验仓库侧源包：目录必须存在且可读，package.json 必须存在、可读、是合法 JSON。
 * 这里失败一律抛错（不是 stale/missing）：升级不能因为"仓库 checkout 不完整"去动 Profile 的
 * node_modules——把半个 checkout 判成陈旧比直接失败危险得多。
 * @param {string} name 包名（报错定位用）
 * @param {string} source 源包目录
 */
function requireSourceManifest(name, source) {
  if (pathPresence(source) === 'absent') {
    fail('仓库里声明了本地依赖 ' + name + '（' + source + '），但源目录不存在：checkout 不完整');
  }
  if (readJsonStrict(join(source, 'package.json')) === undefined) {
    fail(source + ' 里没有可用的 package.json（缺失、不可读或不是合法 JSON）：无法确定 ' + name + ' 的快照内容');
  }
}

/**
 * file: 快照是否真的被刷新过。
 *
 * 只查"同名文件在不在"不够：pnpm 的 file: 快照会把包文件硬链接进 profile，
 * 于是"内容被改过但没重新 add"、"源包删了文件而快照还留着"、以及 **同级的本地 workspace 依赖**
 * （assistant-native-im / channel-telegram / … 各自也是一份 file: 快照）仍停在旧代码，都会让旧代码被当成已升级。
 * 所以这里逐文件比内容哈希，并同时比对 bundle 声明为本地依赖的那些同级包。
 *
 * 结论分三类，供 upgrade.sh 决定能不能动 node_modules：
 *   fresh          —— 一致；
 *   stale/missing  —— **明确**认得出旧内容（含"本地子包整个没装上"，记在 absent 里）；
 *   其它读取错误   —— 直接失败（readJsonStrict / pathPresence / collectFiles 抛出），不当成 stale。
 * @param {{ home: string, repoRoot: string }} input
 * @returns {{ state: 'fresh'|'stale'|'missing', missing: string[], extra: string[], changed: string[], absent: string[], packages: string[] }}
 */
export function bundleFreshness({ home, repoRoot }) {
  const profileDir = join(home, 'profiles', 'assistant');
  const profile=readJson(join(profileDir,'package.json'));
  const name=profile?.dependencies?.['@junjiangao/assistant-core-bundle'] && !profile?.dependencies?.[BUNDLE_NAME] ? '@junjiangao/assistant-core-bundle':BUNDLE_NAME;
  const sourceDir=join(repoRoot,'packages',name.split('/')[1]);
  const installed=join(profileDir,'node_modules',name);
  const empty = { missing: [], extra: [], changed: [], absent: [], packages: [] };
  if (pathPresence(sourceDir) === 'absent') {
    fail('仓库里找不到 ' + sourceDir + '：--repo 指错了，或这份 checkout 不完整');
  }
  // 先校验仓库侧清单：它坏了就没法定义"正确内容"，这时连 missing 都不能给（否则会拿坏清单去重装）。
  const closure=localPackageClosure(sourceDir);
  if(closure.root!==name)throw new Error('组合包清单名称不匹配：'+sourceDir);
  const packages=closure.packages.map(row=>row.name);
  // 仓库侧全部可读之后才允许给出 missing/absent 结论；读不动就是错误，不是陈旧。
  if (pathPresence(installed) === 'absent') return { state: 'missing', ...empty };

  /** @type {string[]} */
  const missing = [];
  /** @type {string[]} */
  const extra = [];
  /** @type {string[]} */
  const changed = [];
  /** @type {string[]} */
  const absent = [];
  const sources=new Map(closure.packages.map(row=>[row.name,row]));
  const checked=new Set();
  /** @param {string} name @param {string} target */
  function compare(name,target) {
    const key=name+'\0'+realpathOrResolve(target);if(checked.has(key))return;checked.add(key);
    const source=sources.get(name);if(!source)throw new Error('本地依赖图缺少 '+name);
    const diff=compareTrees(source.source,target);
    for(const file of diff.missing)missing.push(name+'/'+file);
    for(const file of diff.extra)extra.push(name+'/'+file);
    for(const file of diff.changed)changed.push(name+'/'+file);
    for(const child of source.dependencies) {
      const dependency=resolvePackageDir(target,child);
      if(!dependency){absent.push(child);continue;}
      compare(child,dependency);
    }
  }
  compare(closure.root,installed);
  const clean = missing.length === 0 && extra.length === 0 && changed.length === 0 && absent.length === 0;
  return {
    state: clean ? 'fresh' : (absent.length > 0 && missing.length === 0 && changed.length === 0 && extra.length === 0 ? 'missing' : 'stale'),
    missing: missing.slice(0, 20),
    extra: extra.slice(0, 20),
    changed: changed.slice(0, 20),
    absent: [...new Set(absent)].slice(0, 20),
    packages: packages.slice(0, 20)
  };
}

/**
 * 预检用：实际会使用的 pnpm 与仓库状态。
 *
 * 升级现场最常见的事故是"以为用的 pnpm 与实际子进程用的不是一个版本"，所以都要如实打印：
 * PATH 的 pnpm / npm 与实际解析到的版本、仓库 package.json 声明的 packageManager、以及 profile
 * 目录里再跑一次 `pnpm --version` 得到的版本。子进程带 manage-package-manager-versions=false，
 * 避免预检为了报版本去下另一个 pnpm（升级预检必须能在离线/弱网下跑完）。
 *
 * 仓库对两条安装来源都只要求大版本 >= 12（不锁补丁号）：pnpm 负责 profile 依赖与 file: 快照刷新，
 * npm 只是 DSH 的另一种全局安装来源。
 * dry-run 保持"只读预检不执行任何包管理器"的约定：那时只报路径与 package.json 声明，
 * 版本字段留空（由调用方显示成"dry-run 未执行"）。
 * @param {{ home: string, repoRoot: string, dryRun?: boolean }} input
 * @returns {Record<string, string>}
 */

export function majorOf(version) {
  return (/^v?(\d+)/u.exec(String(version))?.[1]) ?? '';
}

/** 无法安全展示时的占位：只说明"配了"，不说明内容。 */
const HIDDEN = '已设置（已隐藏）';

/**
 * 展示用的 URL 脱敏：严格白名单输出 协议 + 主机端口。
 *
 * 代理和私有 registry 的凭据常被塞进 URL（http://user:secret@proxy:8080/path?token=x），
 * 而升级日志会被贴进聊天、工单和 CI 输出里。这里**只**输出 URL 的 protocol 与 host：
 * userinfo、pathname、search、hash 一律丢弃（不是"替换成 ***"，而是根本不出现）；
 * 解析失败（缺 scheme、非法格式）也绝不回退原文，统一给 HIDDEN。
 * @param {string} value
 * @returns {string} 空串表示未设置
 */

export function resolvePackageDir(fromDir, name) {
  // 先对起点做 realpath：真实 pnpm 布局里 profile 顶层的 bundle 是符号链接，
  // 指向 <store>/<bundle>@x/node_modules/@junjiangao/assistant-bundle，
  // 它的同级依赖在 <store>/<bundle>@x/node_modules/@junjiangao/ 下 ——
  // 从链接路径向上找只会找到 profile 的 node_modules，永远找不到那些依赖。
  let current = realpathOrResolve(fromDir);
  for (let depth = 0; depth < 40; depth += 1) {
    const candidate = join(current, 'node_modules', name);
    if (pathPresence(join(candidate, 'package.json')) === 'present') return candidate;
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
  return undefined;
}

/** @param {string} output @returns {Record<string, string>} */

export function resolveManagedRuntime({ home, generationId = undefined, cliBin = undefined }) {
  const resolvedHome = resolve(home);
  const activePath = join(resolvedHome, 'run', 'active.json');
  if (!existsSync(activePath) && !generationId) {
    return { managed: false };
  }
  if (cliBin) {
    const args = ['__resolve-runtime', '--home', resolvedHome, '--json'];
    if (generationId) args.push('--generation', generationId);
    const res = run(cliBin, args);
    if (!res.ok) {
      fail('受管实例运行时解析失败（禁止回退到 PATH）：' + (res.err || res.out || 'exit error'));
    }
    return JSON.parse(res.out);
  }
  const active = readJsonStrict(activePath);
  const genId = generationId || (typeof active?.generationId === 'string' ? active.generationId : '');
  if (!genId) fail('run/active.json 缺少有效的 generationId，拒绝回退到 PATH');
  const manifestPath = join(resolvedHome, 'deployments', genId, 'manifest.json');
  const manifest = readJsonStrict(manifestPath);
  const runtimeId = typeof manifest?.runtime?.id === 'string' ? manifest.runtime.id : '';
  const relEntry = typeof manifest?.runtime?.entry === 'string' ? manifest.runtime.entry : '';
  if (!runtimeId || !relEntry) fail('部署清单缺少 runtime.id 或 runtime.entry：' + manifestPath);
  const runtimeDir = join(resolvedHome, 'runtimes', runtimeId);
  const runtimeMetaPath = join(runtimeDir, 'runtime.json');
  const runtimeMeta = readJsonStrict(runtimeMetaPath);
  if (runtimeMeta?.status !== 'verified') {
    fail('私有运行时未通过校验（status=' + String(runtimeMeta?.status ?? 'unknown') + '）：' + runtimeDir);
  }
  const realRuntimeDir = realpathOrUndefined(runtimeDir) ?? fail('私有运行时目录不存在：' + runtimeDir);
  const entryPath = resolve(realRuntimeDir, relEntry);
  const realEntry = realpathOrUndefined(entryPath) ?? fail('私有运行时入口不存在：' + entryPath);
  if (!isInside(realRuntimeDir, realEntry)) {
    fail('私有运行时入口超出运行时根目录（禁止跨树引用）：' + realEntry);
  }
  const nodePath = typeof manifest?.tools?.node === 'string' ? manifest.tools.node : (typeof runtimeMeta?.node === 'string' ? runtimeMeta.node : '');
  if (!nodePath || !existsSync(nodePath)) {
    fail('私有运行时声明的 Node 不可用：' + (nodePath || '（空）'));
  }
  const artifactId = typeof manifest?.assistant?.artifactId === 'string' ? manifest.assistant.artifactId : '';
  return {
    managed: true,
    generationId: genId,
    runtimeId,
    runtimeDir: realRuntimeDir,
    node: nodePath,
    entry: realEntry,
    dshVersion: String(manifest?.runtime?.version ?? runtimeMeta?.version ?? ''),
    profileDir: join(resolvedHome, 'profiles', PROFILE_NAME),
    artifactDir: artifactId ? join(resolvedHome, 'releases', artifactId) : ''
  };
}

/**
 * 校验私有 DSH 运行时目录：bin.dsh、dsh-web-app 与 dsh-base 均须在同树且匹配期望版本。
 * @param {{ runtimeDir: string, expectedVersion?: string }} input
 */
export function verifyPrivateRuntimeTree({ runtimeDir, expectedVersion = undefined }) {
  const realRoot = realpathOrUndefined(runtimeDir) ?? fail('私有运行时目录不存在：' + runtimeDir);
  const dshPkgDir = join(realRoot, 'node_modules', '@deepseek-ai', 'dsh');
  const dshPkg = readJson(join(dshPkgDir, 'package.json')) ?? fail('私有运行时缺少 @deepseek-ai/dsh/package.json：' + dshPkgDir);
  if (dshPkg.name !== DSH_NAME) fail('私有运行时包名错误：' + String(dshPkg.name));
  if (expectedVersion !== undefined && dshPkg.version !== expectedVersion) {
    fail('私有运行时 @deepseek-ai/dsh 版本是 ' + String(dshPkg.version) + '，期望 ' + expectedVersion);
  }
  const binRel = typeof dshPkg.bin === 'string' ? dshPkg.bin : dshPkg.bin?.dsh;
  if (typeof binRel !== 'string' || !binRel) fail('@deepseek-ai/dsh 缺少 bin.dsh 声明');
  const entry = realpathOrUndefined(resolve(dshPkgDir, binRel)) ?? fail('私有运行时 bin.dsh 入口不存在：' + resolve(dshPkgDir, binRel));
  if (!isInside(realRoot, entry)) fail('私有运行时 bin.dsh 入口超出运行时根目录：' + entry);
  const webAppDir = join(realRoot, 'node_modules', '@deepseek-ai', 'dsh-web-app');
  const tree = verifyInstallTree({ webAppDir, expectedVersion: expectedVersion ?? String(dshPkg.version) });
  if (!isInside(realRoot, tree.webAppReal) || !isInside(realRoot, tree.baseReal)) {
    fail('私有运行时 Web 或 Base 超出运行时根目录（禁止跨树/全局拼凑）');
  }
  return {
    runtimeDir: realRoot,
    entry,
    version: String(dshPkg.version),
    webAppDir: tree.webAppDir,
    baseDir: tree.baseDir
  };
}

/**
 * 心跳是否由本次启动的新进程写出，并且足够新；可选核对运行证据中的代际与运行时 ID。
 * @param {{ home: string, expectPid: number, sinceMs: number, maxAgeMs?: number, expectGeneration?: string, expectRuntimeId?: string }} input
 * @returns {{ state: 'ok'|'stale-pid'|'stale-ts'|'stale-age'|'stale-generation'|'stale-runtime'|'missing', pid: number, ts: number, ageMs: number }}
 */
export function heartbeatStatus({ home, expectPid, sinceMs, maxAgeMs = undefined, expectGeneration = undefined, expectRuntimeId = undefined }) {
  const data = readJson(join(home, 'run', 'heartbeat.json'));
  if (data === undefined) return { state: 'missing', pid: 0, ts: 0, ageMs: 0 };
  const pid = typeof data.pid === 'number' ? data.pid : 0;
  const ts = typeof data.ts === 'number' ? data.ts : 0;
  const ageMs = Math.max(0, Date.now() - ts);
  if (pid !== expectPid) return { state: 'stale-pid', pid, ts, ageMs };
  if (ts < sinceMs) return { state: 'stale-ts', pid, ts, ageMs };
  // 只有"新心跳"还不够：进程写完第一个心跳后卡住时，ts>=since 仍然成立。
  // 所以再要求心跳足够新（不超过 maxAgeMs，一般取 2 个心跳周期）。
  if (maxAgeMs !== undefined && ageMs > maxAgeMs) return { state: 'stale-age', pid, ts, ageMs };
  if (expectGeneration !== undefined && expectGeneration !== '') {
    // 必须校验运行实例自证的 generationId（已交叉核对实际加载的运行时与包），
    // 不能仅凭控制器注入的 launchedGenerationId 判健康（§6.4 / A07）。
    if (data.runtime?.generationId !== expectGeneration) return { state: 'stale-generation', pid, ts, ageMs };
  }
  if (expectRuntimeId !== undefined && expectRuntimeId !== '') {
    if (data.runtime?.runtimeId !== expectRuntimeId) return { state: 'stale-runtime', pid, ts, ageMs };
  }
  return { state: 'ok', pid, ts, ageMs };
}

/**
 * pid 锁的状态（只有三种结论，含糊一律算 error）。
 *
 * 判定规则刻意保守：**只**把 ENOENT（锁文件不存在）与"严格纯数字 pid 的 ESRCH（进程不存在）"
 * 判成 gone；EACCES/EIO/坏格式等一律 error —— 让调用方拒绝写入，而不是把"读不出来"当成"已停"。
 * @param {{ pidFile: string }} input
 * @returns {{ state: 'gone'|'running'|'error', pid: number, code: string }}
 */

function readShimText(file) {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

export function shimTarget(shim) {
  const text = readShimText(shim);
  if (text === '') return undefined;
  const declared = /^# cmd-shim-target=(.+)$/mu.exec(text)?.[1]?.trim();
  if (declared !== undefined && declared !== '') return { target: declared, dir: dirname(dirname(declared)) };
  const marker = '/@deepseek-ai/dsh/';
  const index = text.indexOf(marker);
  if (index < 0) return undefined;
  let start = index;
  while (start > 0 && !/[\s"'`]/u.test(text[start - 1])) start -= 1;
  let end = index;
  while (end < text.length && !/[\s"'`]/u.test(text[end])) end += 1;
  const piece = text.slice(start, end);
  if (!piece.includes(marker)) return undefined;
  const resolved = resolve(piece.startsWith('/') ? piece : join(dirname(shim), piece));
  return { target: resolved, dir: resolved.slice(0, resolved.indexOf(marker)) + marker.slice(0, -1) };
}

export function readDshNodeEngines(dshBin) {
  if (!dshBin) return undefined;
  const real = realpathOrUndefined(resolve(dshBin));
  if (!real) return undefined;
  let dir = dirname(real);
  // 若是 pnpm shim，读 shim 指向的包目录
  const target = shimTarget(real);
  if (target?.dir) {
    const manifest = readJson(join(target.dir, 'package.json'));
    if (manifest?.name === DSH_NAME && typeof manifest?.engines?.node === 'string') {
      return manifest.engines.node;
    }
  }
  for (let depth = 0; depth < 6; depth += 1) {
    const manifest = readJson(join(dir, 'package.json'));
    if (manifest?.name === DSH_NAME && typeof manifest?.engines?.node === 'string') {
      return manifest.engines.node;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

/**
 * 校验当前 Node.js 版本是否满足 DSH 最低版本要求。
 * @param {{ dshBin?: string, repoRoot?: string, requiredRange?: string, nodeVersion?: string }} input
 * @returns {{ node: string, required: string, source: string, ok: string }}
 */
export function verifyNodeEngines({ dshBin, repoRoot, requiredRange, nodeVersion = process.versions.node }) {
  let required = requiredRange?.trim() || '';
  let source = 'explicit';
  if (!required) {
    const fromDsh = readDshNodeEngines(dshBin);
    if (fromDsh) {
      required = fromDsh;
      source = 'dsh';
    }
  }
  if (!required && repoRoot) {
    const pkg = readJson(join(repoRoot, 'package.json'));
    if (typeof pkg?.engines?.node === 'string' && pkg.engines.node.trim() !== '') {
      required = pkg.engines.node.trim();
      source = 'repo';
    }
  }
  if (!required) {
    required = '^24.22.3 || >=26.13.1';
    source = 'default';
  }
  const cleanNode = String(nodeVersion).replace(/^v/i, '').trim();
  const { ok } = satisfiesRange(cleanNode, required);
  if (!ok) {
    fail(
      `当前 Node.js 版本 ${cleanNode} 不满足 DSH 最低要求（${required}，来源：${source}）；请先升级 Node.js 再继续`
    );
  }
  return { node: cleanNode, required, source, ok: 'yes' };
}

/**
 * 按宿主机包管理器（npm / pnpm）检查 @deepseek-ai/dsh 的 alpha 通道最新版本。
 * @param {{ kind: string, npmBin?: string, pnpmBin?: string, dryRun?: boolean }} input
 * @returns {{ channel: string, latest: string, status: string }}
 */

export function parseCli(argv) {
  const command = argv[0] ?? '';
  /** @type {Record<string, string>} */
  const flags = {};
  for (let index = 1; index < argv.length; index += 1) {
    const argument = argv[index];
    if (!argument.startsWith('--')) fail('未知参数：' + argument);
    const [name, inline] = argument.slice(2).split('=', 2);
    if (inline !== undefined) {
      flags[name] = inline;
      continue;
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) {
      flags[name] = 'true';
    } else {
      flags[name] = value;
      index += 1;
    }
  }
  return { command, flags };
}

/**
 * CLI 入口：给 upgrade.sh 用。所有输出都是 key<TAB>value。
 * @param {string[]} argv
 * @returns {number} 退出码
 */

/** @param {string[]} argv */
export function main(argv) {
  const { command, flags } = parseCli(argv);
  /** @param {string} msg @returns {never} */
  const fail = (msg) => { throw new UpgradeError(msg); };
  /** @param {Record<string, unknown>} obj */
  const emit = (obj) => {
    for (const [key, value] of Object.entries(obj)) {
      if (value === undefined || value === null || typeof value === 'object') continue;
      process.stdout.write(`${key}\t${String(value)}\n`);
    }
  };
  try {
    if (command === 'managed-runtime') {
      const resolved = resolveManagedRuntime({
        home: flags.home ?? fail('缺少 --home'),
        ...(flags.generation === undefined ? {} : { generationId: flags.generation }),
        ...(flags['cli-bin'] === undefined ? {} : { cliBin: flags['cli-bin'] })
      });
      if (flags.json !== undefined) {
        process.stdout.write(JSON.stringify(resolved) + '\n');
      } else {
        emit(resolved);
      }
      return 0;
    }
    if (command === 'private-runtime-tree') {
      emit(verifyPrivateRuntimeTree({
        runtimeDir: flags['runtime-dir'] ?? fail('缺少 --runtime-dir'),
        ...(flags['expected-version'] === undefined ? {} : { expectedVersion: flags['expected-version'] })
      }));
      return 0;
    }
    if (command === 'pnpm-binding') {
      emit(pnpmBinding({
        ...(flags.source === undefined ? {} : { sourceDir: flags.source }),
        ...(flags.tag === undefined ? {} : { tag: flags.tag }),
        ...(flags['source-bin'] === undefined ? {} : { sourceBin: flags['source-bin'] }),
        dryRun: flags['dry-run'] !== undefined
      }));
      return 0;
    }
    if (command === 'node-check') {
      emit(verifyNodeEngines({
        ...(flags['dsh-bin'] === undefined ? {} : { dshBin: flags['dsh-bin'] }),
        ...(flags.repo === undefined ? {} : { repoRoot: flags.repo }),
        ...(flags.range === undefined ? {} : { requiredRange: flags.range }),
        ...(flags['node-version'] === undefined ? {} : { nodeVersion: flags['node-version'] })
      }));
      return 0;
    }
    process.stderr.write('用法：node deploy/runtime-utils.mjs <managed-runtime|private-runtime-tree|pnpm-binding|node-check> [--key value]\n');
    return 2;
  } catch (error) {
    process.stderr.write((error instanceof Error ? error.message : String(error)) + '\n');
    return 1;
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main(process.argv.slice(2)));
}
