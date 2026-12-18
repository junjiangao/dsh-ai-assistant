#!/usr/bin/env node
/**
 * deploy/upgrade.sh 的判定与校验层（纯 Node ESM，只用内建模块）。
 *
 * 为什么单独一个模块：来源识别（pnpm 全局 / npm 全局 / 官方源码树）、符号链接与 realpath、
 * manifest 读取、git 远端与 tag 校验全是"要么全对要么别动"的判定，用 shell 写既难读也难测。
 * 这里每个函数都可以直接 import 进 node:test；CLI 只是给 upgrade.sh 用的薄封装。
 *
 * 输出约定（CLI）：成功时向 stdout 打 key<TAB>value 行，失败时打错误信息到 stderr 并返回非零。
 * shell 只做 while IFS=$'\t' read -r k v 的机械解析，不解析 JSON。
 */
import { localPackageClosure } from './local-packages.mjs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, matchesGlob, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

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
export function normalizeRemote(url) {
  let text = url.trim().replace(/\/+$/u, '');
  const scp = /^(?:[^@/]+@)?([^:/]+):(.+)$/u.exec(text);
  if (scp !== null && !text.includes('://')) text = 'https://' + scp[1] + '/' + scp[2];
  text = text.replace(/^ssh:\/\//u, 'https://').replace(/^git@([^:/]+):/u, 'https://$1/');
  const https = /^https?:\/\/([^/]+)\/(.+)$/u.exec(text);
  if (https !== null) text = 'https://' + https[1] + '/' + https[2];
  if (text.startsWith('https://www.')) text = 'https://' + text.slice('https://www.'.length);
  // ssh://git@host/... 里的 userinfo 对"是不是同一个仓库"没有意义。
  text = text.replace(/^https:\/\/[^@/]+@/u, 'https://');
  return text.replace(/\.git$/u, '').replace(/\/+$/u, '');
}

/**
 * 两个绝对路径的公共祖先目录（按路径段比较，不碰文件系统）。
 * @param {string} left
 * @param {string} right
 * @returns {string | undefined}
 */
export function commonAncestor(left, right) {
  const a = left.split('/').filter((part) => part !== '');
  const b = right.split('/').filter((part) => part !== '');
  const shared = [];
  for (let index = 0; index < Math.min(a.length, b.length); index += 1) {
    if (a[index] !== b[index]) break;
    shared.push(a[index]);
  }
  if (shared.length === 0) return undefined;
  return '/' + shared.join('/');
}

/** @param {string} dir @returns {string | undefined} */
/**
 * target 是否在 root 之下（按路径段比较，两侧都应是已解析的绝对路径）。
 * @param {string} root
 * @param {string} target
 * @returns {boolean}
 */
export function isInside(root, target) {
  const base = root.endsWith('/') ? root.slice(0, -1) : root;
  return target === base || target.startsWith(base + '/');
}

/** @param {string} dir @returns {string | undefined} */
export function findGitRoot(dir) {
  let current = resolve(dir);
  for (let depth = 0; depth < 40; depth += 1) {
    if (existsSync(join(current, '.git'))) return current;
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
  return undefined;
}

/**
 * 同树校验（gen-preset 与 upgrade.sh 共用；对应 design 9.7 的"同一份 DSH"要求）。
 *
 * dsh-web-app 的宿主树 = 它所在作用域目录的上一级（例如 <root>/node_modules、<repo>/packages/bundle）。
 * 兄弟包必须在那里、包名/版本一致、且 realpath 也在同一棵树内 —— pnpm 把它链进
 * <tree>/node_modules/.pnpm/...；源码树里则是 <tree>/web-app 与 <tree>/base 并列。
 * 两种布局都落在同一个 treeRoot 之下，跨树链接（指向别的安装/别的 worktree）则一定在外。
 *
 * @param {{ webAppDir: string, expectedVersion?: string }} input
 * @returns {{ webAppDir: string, webAppReal: string, webAppVersion: string, baseDir: string, baseReal: string,
 *   baseVersion: string, treeRoot: string }}
 */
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
export function npmPrefixCandidates(binReal = '') {
  /** @type {string[]} */
  const candidates = [];
  /** @param {string} value */
  const push = (value) => {
    if (typeof value === 'string' && value.trim() !== '') candidates.push(resolve(value.trim()));
  };
  push(process.env.npm_config_prefix ?? '');
  push(process.env.NPM_CONFIG_PREFIX ?? '');
  push(readNpmrcPrefix());
  // ① <prefix>/bin/dsh ⇒ prefix 就是它的上两级；
  // ② 解引用后的 <prefix>/lib/node_modules/@deepseek-ai/dsh/... ⇒ 截到 <prefix>。
  // 两种都试（解引用后 ① 的形态已经不成立了），存在性检查会兜住误判。
  if (binReal.endsWith(join('bin', 'dsh'))) push(dirname(dirname(binReal)));
  const marker = join('lib', 'node_modules', '@deepseek-ai', 'dsh') + '/';
  const index = binReal.indexOf(marker);
  if (index > 0) push(binReal.slice(0, index));
  // npm 的默认 prefix 就是 Node 自己的安装前缀。
  push(dirname(dirname(process.execPath)));
  return [...new Set(candidates)];
}

/**
 * 从用户 npmrc 里读 \`prefix=\`（只读文件，不启动 npm）。
 * @returns {string}
 */
function readNpmrcPrefix() {
  const file = process.env.npm_config_userconfig ?? join(process.env.HOME ?? '', '.npmrc');
  if (file === '' ) return '';
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return '';
  }
  /** @type {string} */
  let prefix = '';
  for (const line of text.split('\n')) {
    const match = /^\s*prefix\s*=\s*(.+)$/u.exec(line);
    if (match !== null) prefix = match[1].trim();
  }
  return prefix;
}

/**
 * 找出 npm 全局安装（\`<prefix>/lib/node_modules/@deepseek-ai/dsh\`），同样不调用 npm。
 * @param {{ binReal?: string }} [input]
 * @returns {{ prefix: string, pkgDir: string, version: string } | undefined}
 */
export function npmGlobalInstall({ binReal = '' } = {}) {
  for (const prefix of npmPrefixCandidates(binReal)) {
    const pkgDir = join(prefix, 'lib', 'node_modules', '@deepseek-ai', 'dsh');
    const manifest = readJson(join(pkgDir, 'package.json'));
    if (manifest?.name === DSH_NAME) {
      return { prefix, pkgDir, version: String(manifest.version ?? '') };
    }
  }
  return undefined;
}

/** @param {string} file @returns {string} */
function readShimText(file) {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

/**
 * 从 pnpm/npm 的 shim 脚本里读出它要执行的目标脚本与所属包目录。
 * 优先认 pnpm 写的 cmd-shim-target 行，其次在文本里找 @deepseek-ai/dsh 的路径片段。
 * @param {string} shim
 * @returns {{ target: string, dir: string } | undefined}
 */
export function shimTarget(shim) {
  const text = readShimText(shim);
  if (text === '') return undefined;
  const declared = /^# cmd-shim-target=(.+)$/mu.exec(text)?.[1]?.trim();
  if (declared !== undefined && declared !== '') return { target: declared, dir: dirname(dirname(declared)) };
  const marker = '/@deepseek-ai/dsh/';
  const index = text.indexOf(marker);
  if (index < 0) return undefined;
  // 取出包含该 marker 的那一段引号内路径（pnpm 会把它和 $basedir 拼起来，可能是相对路径）。
  let start = index;
  while (start > 0 && !/[\s"'`]/u.test(text[start - 1])) start -= 1;
  let end = index;
  while (end < text.length && !/[\s"'`]/u.test(text[end])) end += 1;
  const piece = text.slice(start, end);
  if (!piece.includes(marker)) return undefined;
  const resolved = resolve(piece.startsWith('/') ? piece : join(dirname(shim), piece));
  return { target: resolved, dir: resolved.slice(0, resolved.indexOf(marker)) + marker.slice(0, -1) };
}

/**
 * 把一个 dsh 可执行文件归类到三种来源之一；归不了类就报错并列出所有线索。
 * @param {string} dshBin
 * @returns {{ kind: 'pnpm'|'npm'|'source', bin: string, real: string, root?: string, version?: string,
 *   prefix?: string }}
 */
export function classifyDshBin(dshBin) {
  const bin = resolve(dshBin);
  const real = realpathOrUndefined(bin);
  if (real === undefined) fail('DSH_BIN 指向的文件不存在：' + bin);

  // 1. 官方源码树：可执行文件在 git 工作区里，且 apps/cli/package.json 的 bin.dsh 与之吻合。
  const gitRoot = findGitRoot(dirname(real));
  if (gitRoot !== undefined) {
    const cli = readJson(join(gitRoot, 'apps', 'cli', 'package.json'));
    if (cli?.name === DSH_NAME && typeof cli?.bin?.dsh === 'string') {
      const declared = realpathOrUndefined(join(gitRoot, 'apps', 'cli', cli.bin.dsh));
      if (declared === real) return { kind: 'source', bin, real, root: gitRoot, version: String(cli.version ?? '') };
    }
  }

  // 2. pnpm 全局：bin -g 的 shim 决定"真正会跑哪一份"，全局记录负责佐证版本。
  //    注意 pnpm 的 shim 是**脚本**（不是指向包的符号链接），所以要读它写死的目标；
  //    全局记录里的 path 可能是另一个 hash 目录里的同一版本，哈希不同不代表冲突，版本不同才是。
  const pnpmBin = run('pnpm', ['bin', '-g']);
  const pnpmRoot = run('pnpm', ['root', '-g']);
  if (pnpmBin.ok && pnpmRoot.ok) {
    const shim = join(pnpmBin.out, 'dsh');
    if (existsSync(shim) && realpathOrUndefined(shim) === real) {
      const target = shimTarget(shim) ?? fail([
        '无法从 pnpm 的 dsh shim 里读出它要执行的脚本（未知 shim）：',
        '  shim = ' + shim,
        '既没有 cmd-shim-target 行，也没有指向 @deepseek-ai/dsh 的 exec 行。',
        '请重新安装：pnpm add -g ' + DSH_NAME + '@<项目基线>'
      ].join('\n'));
      const pkgDir = realpathOrUndefined(target.dir) ?? fail('shim 指向的包目录不存在：' + target.dir);
      const manifest = readJson(join(pkgDir, 'package.json')) ?? fail('shim 指向的目录里没有 package.json：' + pkgDir);
      if (manifest.name !== DSH_NAME) fail(pkgDir + ' 不是 ' + DSH_NAME + '（实际 ' + String(manifest.name) + '）');
      const record = pnpmGlobalRecord();
      // 没有全局包记录就不认领：只凭一个 shim 文件判断来源，会把手工放的脚本也当成安装。
      if (record === undefined) fail('pnpm 全局里找不到 ' + DSH_NAME + ' 的记录（pnpm list -g），不能认领该 shim：' + real);
      if (record.version !== manifest.version) {
        fail([
          'pnpm 全局记录与 dsh shim 指向的安装版本不同（双安装/残留）：',
          '  shim 指向：' + manifest.version + '（' + pkgDir + '）',
          '  全局记录：' + record.version + (record.path === undefined ? '' : '（' + record.path + '）'),
          '先清理其中一份（pnpm remove -g ' + DSH_NAME + '），再重装目标版本。'
        ].join('\n'));
      }
      // 版本相同还不够：必须证明 shim 指向的包就是 pnpm 全局根下的那一份
      // （或在全局记录里就是同一个 realpath），否则可能是别处手放的安装。
      const globalRootReal = realpathOrUndefined(pnpmRoot.out) ?? pnpmRoot.out;
      const insideGlobalRoot = pkgDir === globalRootReal || pkgDir.startsWith(globalRootReal + '/');
      const recordReal = record.path === undefined ? undefined : realpathOrUndefined(record.path);
      const sameInstall = insideGlobalRoot || (recordReal !== undefined && recordReal === pkgDir);
      if (!sameInstall) {
        fail([
          'pnpm 的 dsh shim 指向的安装不在 pnpm 全局根之下，全局记录也对不上（来源存疑）：',
          '  shim 指向   = ' + pkgDir,
          '  pnpm root -g = ' + globalRootReal,
          '  全局记录     = ' + (record.path === undefined ? '（没有 path 字段）' : record.path),
          '重新安装：pnpm add -g ' + DSH_NAME + '@<项目基线>；之后用 pnpm list -g 确认只有这一份。'
        ].join('\n'));
      }
      return { kind: 'pnpm', bin, real, root: pkgDir, version: String(manifest.version) };
    }
  }

  // 3. npm 全局：<prefix>/bin/dsh ⇄ <prefix>/lib/node_modules/@deepseek-ai/dsh 必须互相指认。
  //    **不调用 npm**：npm 的任何子命令都会初始化缓存目录（实测即使 --logs-max=0 也会创建
  //    <npm_config_cache> 或 $HOME/.npm），而 --dry-run 要求零写入。这里只读盘。
  const npmInstall = npmGlobalInstall({ binReal: bin }) ?? npmGlobalInstall({ binReal: real });
  if (npmInstall !== undefined) {
    const declaredBinField = readJson(join(npmInstall.pkgDir, 'package.json'))?.bin?.dsh;
    const declaredBin = typeof declaredBinField === 'string'
      ? realpathOrUndefined(join(npmInstall.pkgDir, declaredBinField))
      : undefined;
    const shimReal = realpathOrUndefined(join(npmInstall.prefix, 'bin', 'dsh'));
    // 只有当这个文件确实属于这份 npm 安装（在 prefix 或包目录里）或被它的 shim 指认时才继续核对；
    // 否则说明选定的 dsh 和这份 npm 安装无关，不要拿它去"解释"另一个文件。
    const belongs = isInside(npmInstall.prefix, real) || isInside(npmInstall.pkgDir, real);
    if (!belongs && shimReal !== real) {
      // 落到后面的"无法识别来源"分支
    } else if (typeof declaredBinField !== 'string') {
      fail('npm 全局的 ' + npmInstall.pkgDir + ' 里读不到 bin.dsh，无法确认来源：' + real);
    } else if (declaredBin !== real) {
      fail([
        'npm 全局的 bin/dsh 与包清单 bin.dsh 指向不一致（来源存疑）：',
        '  shim         -> ' + String(shimReal ?? '（不存在）'),
        '  清单 bin.dsh -> ' + String(declaredBin ?? '（读取失败）'),
        '  本次选定     -> ' + real,
        '重装：npm install -g --prefix ' + npmInstall.prefix + ' ' + DSH_NAME + '@<项目基线>'
      ].join('\n'));
    } else if (shimReal !== undefined && shimReal !== real) {
      fail([
        'npm 全局的 bin/dsh 与本次选定的文件不是同一份（来源存疑）：',
        '  ' + npmInstall.prefix + '/bin/dsh -> ' + shimReal,
        '  本次选定            -> ' + real
      ].join('\n'));
    } else {
      return { kind: 'npm', bin, real, root: npmInstall.pkgDir, version: npmInstall.version, prefix: npmInstall.prefix };
    }
  }

  fail([
    '无法识别 DSH_BIN 的安装来源（既不是 pnpm 全局、也不是 npm 全局、也不在官方源码树里）：',
    '  DSH_BIN       = ' + bin,
    '  realpath      = ' + real,
    '  pnpm bin -g   = ' + (pnpmBin.ok ? pnpmBin.out : '（pnpm 不可用）'),
    '  pnpm root -g  = ' + (pnpmRoot.ok ? pnpmRoot.out : '（pnpm 不可用）'),
    '  npm 全局      = ' + (npmGlobalInstall({ binReal: real })?.prefix ?? '（没有找到 <prefix>/lib/node_modules/@deepseek-ai/dsh）'),
    '手动升级（三选一），然后用同一个 DSH_BIN 重跑本脚本：',
    '  pnpm add -g ' + DSH_NAME + '@<项目基线>',
    '  npm install -g --prefix <npm 全局 prefix> ' + DSH_NAME + '@<项目基线>',
    '  cd <deepseek-harness 源码> && git fetch --tags && git worktree add --detach <dir> dsh-v<项目基线>'
      + ' && (cd <dir> && pnpm install --frozen-lockfile && pnpm run build)'
  ].join('\n'));
}

/** @param {string} output @param {string} ref @returns {string | undefined} */
function pickRemoteRef(output, ref) {
  for (const line of output.split('\n')) {
    const parts = line.trim().split(/\s+/u);
    if (parts.length === 2 && parts[1] === ref) return parts[0];
  }
  return undefined;
}

/**
 * 仓库的共同 git 目录：同一个仓库的不同 worktree 共享它，用来判断"是不是同一个源码仓库"。
 * @param {string} dir
 * @returns {string | undefined}
 */
export function gitCommonDir(dir) {
  const result = run('git', ['-C', dir, 'rev-parse', '--git-common-dir']);
  if (!result.ok || result.out === '') return undefined;
  const raw = resolve(dir, result.out);
  return realpathOrUndefined(raw) ?? raw;
}

/**
 * 目标 tag 声明的工具链（Node / pnpm）。源码构建与版本校验都锁它，避免用错 Node/pnpm 构建出
 * 与基线不匹配的产物。
 * @param {{ sourceDir: string, tag: string }} input
 * @returns {{ node: string, packageManager: string }}
 */
export function readTagToolchain({ sourceDir, tag }) {
  const manifest = run('git', ['-C', sourceDir, 'show', tag + ':package.json']);
  if (!manifest.ok) fail('读不到 ' + tag + ' 的根 package.json：' + manifest.err);
  const parsed = parseJsonLoose(manifest.out) ?? {};
  const node = typeof parsed?.engines?.node === 'string' ? parsed.engines.node : '';
  const packageManager = typeof parsed?.packageManager === 'string' ? parsed.packageManager : '';
  return { node, packageManager };
}

/**
 * 核对本机工具链是否满足目标 tag 的要求。
 *
 * pnpm 必须用"源码构建那一份"（pnpm-binding 解析出来的 source 角色）来核对：
 * PATH 上的 pnpm 属于助理侧（>= 12），与目标 tag 声明的 11.x 不是一个角色，
 * 拿它比较只会把"角色没拆开"当成版本冲突。
 * @param {{ sourceDir: string, tag: string, pnpmBin?: string }} input
 * @returns {{ node: string, packageManager: string, nodeVersion: string, pnpmVersion: string }}
 */
export function verifyToolchain({ sourceDir, tag, pnpmBin = 'pnpm' }) {
  const required = readTagToolchain({ sourceDir, tag });
  const nodeVersion = process.versions.node;
  const pnpm = run(pnpmBin, ['--version'], { env: { ...process.env, ...pnpmRoleEnv(PNPM_ROLES.source) } });
  const pnpmVersion = pnpm.ok ? pnpm.out.split('\n').at(-1)?.trim() ?? '' : '';
  // engines 可能是复合范围（例如 "^24.22.3 || >=26.13.1"），按范围判定而不是只认 ">=x.y.z"。
  const engines = required.node.trim();
  if (engines !== '') {
    const verdict = satisfiesRange(nodeVersion, engines);
    if (verdict.recognized && !verdict.ok) {
      fail([
        '本机 Node 版本不满足目标 tag 的 engines 要求，拒绝用它构建发布版本：',
        '  本机 node = ' + nodeVersion,
        '  ' + tag + ' engines.node = ' + required.node,
        '装匹配的 Node 后重跑（切换后确认 systemd 单元的 PATH 也跟着变）。'
      ].join('\n'));
    }
  }
  if (required.packageManager !== '') {
    const expected = required.packageManager.replace(/^pnpm@/u, '');
    if (pnpmVersion === '') fail('读不到本机 pnpm 版本（pnpm --version 失败），无法核对目标 tag 的 packageManager');
    if (pnpmVersion !== expected) {
      fail([
        '本机 pnpm 版本与目标 tag 声明的不一致，拒绝用它构建发布版本：',
        '  本机 pnpm = ' + pnpmVersion,
        '  ' + tag + ' packageManager = ' + required.packageManager,
        '装匹配版本后重跑（corepack enable 或 pnpm self-update）。'
      ].join('\n'));
    }
  }
  return { node: required.node, packageManager: required.packageManager, nodeVersion, pnpmVersion };
}

/**
 * 升级里有两个 pnpm 角色，版本要求互不相容，不能共用一个 PATH 版本：
 *   source    —— DSH 源码构建：必须精确等于目标 tag 的 packageManager（例如 11.28.5），
 *                并且要用 manage-package-manager-versions=true 让构建尊重源码树自己的声明；
 *   assistant —— 助理仓库依赖与 Profile 刷新：要求 major >= 12，且必须 manage=false
 *                （否则 pnpm 会为了"尊重 packageManager"去下载另一个版本，离线/无 TTY 时直接失败）。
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
export function verifySourceCheckout({ sourceDir, baseline, fetch = true, checkRemote = undefined }) {
  const dir = resolve(sourceDir);
  if (!existsSync(dir)) fail('源码目录不存在：' + dir);
  const top = run('git', ['-C', dir, 'rev-parse', '--show-toplevel']);
  if (!top.ok) fail(dir + ' 不是 git 工作区：' + top.err);
  const topReal = realpathOrUndefined(top.out) ?? top.out;
  const dirReal = realpathOrUndefined(dir) ?? dir;
  if (topReal !== dirReal) fail('--dsh-source 必须是仓库根（收到 ' + dir + '，实际根是 ' + top.out + '）');

  const origin = run('git', ['-C', dir, 'remote', 'get-url', 'origin']);
  if (!origin.ok) fail(dir + ' 没有配置 origin：' + origin.err);
  const remote = normalizeRemote(origin.out);
  if (remote !== OFFICIAL_REMOTE) {
    fail(['origin 不是官方仓库，拒绝用它升级：', '  origin   = ' + origin.out, '  标准化   = ' + remote, '  期望     = ' + OFFICIAL_REMOTE].join('\n'));
  }

  // --no-optional-locks：git status 否则会写 index 的 stat 缓存（dry-run 要求零写入）。
  const status = run('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-C', dir, 'status', '--porcelain', '--untracked-files=normal']);
  if (!status.ok) fail('git status 失败：' + status.err);
  if (status.out !== '') {
    fail(['源码工作区不干净（含未跟踪文件），拒绝在它之上构建发布版本：',
      ...status.out.split('\n').slice(0, 20).map((line) => '  ' + line)].join('\n'));
  }

  const tag = 'dsh-v' + baseline;
  const remoteRef = 'refs/tags/' + tag;
  // 只读模式（--dry-run）不联网：不做 ls-remote、不做 fetch，只报告"能否用本地状态判断"。
  const wantsNetwork = checkRemote ?? fetch;
  /** @type {string | undefined} */
  let remoteCommit;
  if (wantsNetwork) {
    // 先比"本地 tag 的 peeled commit"与"远端目标 ref 的 peeled commit"，冲突就报错，
    // **绝不** 先 fetch --tags --force 覆盖本地再比（那会把冲突掩盖成"已一致"）。
    const remoteTags = run('git', ['-C', dir, 'ls-remote', 'origin', remoteRef, remoteRef + '^{}']);
    if (!remoteTags.ok) fail('git ls-remote 失败：' + remoteTags.err);
    const remotePeeled = pickRemoteRef(remoteTags.out, remoteRef + '^{}') ?? pickRemoteRef(remoteTags.out, remoteRef);
    if (remotePeeled === undefined) {
      fail(['远端没有 tag ' + tag + '（目标版本 ' + baseline + ' 尚未发布）：', '  origin = ' + OFFICIAL_REMOTE, '先确认版本号，或等上游打出该 tag。'].join('\n'));
    }
    const localPeeled = run('git', ['-C', dir, 'rev-parse', '--verify', remoteRef + '^{commit}']);
    if (localPeeled.ok && localPeeled.out !== remotePeeled) {
      fail([
        '本地 tag ' + tag + ' 与远端指向不一致（tag 冲突）：',
        '  本地 = ' + localPeeled.out,
        '  远端 = ' + remotePeeled,
        '不做强制覆盖。核对后手动处理（例如 git tag -d ' + tag + ' && git fetch origin ' + remoteRef + '）。'
      ].join('\n'));
    }
    if (!localPeeled.ok) {
      // 只取目标 ref，且不带 --force：本地若已存在且不同，fetch 自己就会拒绝。
      const fetched = run('git', ['-C', dir, 'fetch', 'origin', remoteRef + ':' + remoteRef]);
      if (!fetched.ok) fail('git fetch ' + remoteRef + ' 失败：' + fetched.err);
    }
    remoteCommit = remotePeeled;
  }

  const localCommit = run('git', ['-C', dir, 'rev-parse', '--verify', remoteRef + '^{commit}']);
  if (!localCommit.ok) {
    fail(wantsNetwork
      ? '本地没有 tag ' + tag + '（fetch 之后仍然缺失，请手动 git fetch origin ' + remoteRef + '）'
      : ['本地没有 tag ' + tag + '，只读模式不联网获取：', '  先手动 git fetch origin ' + remoteRef + '，或用非 --dry-run 的执行路径。'].join('\n'));
  }
  if (remoteCommit !== undefined && localCommit.out !== remoteCommit) {
    fail(['本地 tag ' + tag + ' 与远端指向不一致：', '  本地 = ' + localCommit.out, '  远端 = ' + remoteCommit].join('\n'));
  }

  const branch = run('git', ['-C', dir, 'symbolic-ref', '--short', '-q', 'HEAD']);
  const head = run('git', ['-C', dir, 'rev-parse', '--verify', 'HEAD']);
  if (!head.ok) fail('git rev-parse HEAD 失败：' + head.err);
  if (branch.ok && branch.out !== '') {
    if (branch.out !== 'master') {
      fail([
        '源码树停在自定义分支 ' + branch.out + '，拒绝升级：',
        '  只接受未分叉的 master，或停在已验证 release tag 的 detached HEAD。',
        '  git -C ' + dir + ' checkout master   # 先切回去'
      ].join('\n'));
    }
    const behind = run('git', ['-C', dir, 'rev-list', '--count', 'refs/remotes/origin/master..HEAD']);
    if (!behind.ok) fail('无法比较 origin/master（缺 refs/remotes/origin/master？）：' + behind.err);
    if (behind.out !== '0') {
      fail(['master 有 ' + behind.out + ' 个未推送提交（已分叉），拒绝升级：', '  只在干净的官方 master 或 release tag 上构建发布版本。'].join('\n'));
    }
  } else if (head.out !== localCommit.out) {
    fail(['detached HEAD 不在已验证的官方 release tag ' + tag + ' 上：', '  HEAD = ' + head.out, '  ' + tag + ' = ' + localCommit.out].join('\n'));
  }

  const manifest = run('git', ['-C', dir, 'show', tag + ':apps/cli/package.json']);
  if (!manifest.ok) fail('读不到 ' + tag + ' 的 apps/cli/package.json：' + manifest.err);
  const parsed = parseJsonLoose(manifest.out);
  if (parsed?.version !== baseline) {
    fail(['tag ' + tag + ' 里的 apps/cli 版本是 ' + String(parsed?.version) + '，与项目基线 ' + baseline + ' 不一致：',
      '  上游可能改过 tag；核对后再升级。'].join('\n'));
  }
  return { tag, commit: localCommit.out, sourceDir: dir };
}

/**
 * 建立/复用持久 worktree（git worktree add --detach），返回该目录。
 * @param {{ sourceDir: string, releaseDir: string, commit: string, inUse?: boolean }} input
 * @returns {{ releaseDir: string, reused: boolean }}
 */
export function prepareReleaseWorktree({ sourceDir, releaseDir, commit, inUse = false }) {
  const existing = readJson(join(releaseDir, 'apps', 'cli', 'package.json'));
  if (existing !== undefined) {
    const head = run('git', ['-C', releaseDir, 'rev-parse', '--verify', 'HEAD']);
    if (head.ok && head.out === commit) return { releaseDir, reused: true };
    // 已有的发布目录一律不动：它可能就是正在运行的那份代码（`--home` 传符号链接别名时
    // 上面按路径比对的"正在使用"判断可能漏判），也可能是别人正在构建的 worktree。
    // 删掉它代价远高于让用户手工处理，所以这里只报错、保留现场。
    fail([
      '发布目录已存在，但里面的 commit 与目标不一致，拒绝重建或删除（保留现场）：',
      '  目录        = ' + releaseDir,
      '  目录里 HEAD = ' + (head.ok ? head.out : '（读不到）'),
      '  目标 commit = ' + commit,
      '若确认没有实例在用它，手工处理后再重跑：',
      '  git -C ' + sourceDir + ' worktree remove ' + releaseDir,
      '（脚本不会替你执行 --force 删除。）'
    ].join('\n'));
  } else if (inUse) {
    fail('运行中的实例指向 ' + releaseDir + '，但该目录里没有构建产物；先修好实例或换一个 --home，不要就地重建正在使用的目录');
  }
  const added = run('git', ['-C', sourceDir, 'worktree', 'add', '--detach', releaseDir, commit]);
  if (!added.ok) fail('git worktree add 失败（' + releaseDir + '）：' + added.err);
  return { releaseDir, reused: false };
}

/**
 * 源码构建产物的校验：bin.dsh 可执行、--version 精确匹配、同树的 dsh-web-app/dsh-base 齐全。
 * @param {{ releaseDir: string, baseline: string }} input
 * @returns {{ bin: string, webapp: string, webappReal: string, base: string, baseReal: string, release: string }}
 */
export function verifySourceBuild({ releaseDir, baseline }) {
  const dir = resolve(releaseDir);
  const manifest = readJson(join(dir, 'apps', 'cli', 'package.json')) ?? fail('构建产物里没有 apps/cli/package.json：' + dir);
  if (manifest.name !== DSH_NAME) fail(dir + '/apps/cli 不是 ' + DSH_NAME + '（实际 ' + String(manifest.name) + '）');
  const binField = manifest.bin?.dsh;
  if (typeof binField !== 'string') fail('apps/cli/package.json 缺少 bin.dsh，无法定位可执行文件');
  const binPath = resolve(dir, 'apps', 'cli', binField);
  if (!existsSync(binPath)) fail('构建产物缺少可执行文件：' + binPath);
  if (!statSync(binPath).isFile()) fail('bin.dsh 不是普通文件：' + binPath);
  const version = run(binPath, ['--version']);
  if (!version.ok) fail('无法执行 ' + binPath + ' --version：' + version.err);
  const actual = version.out.split('\n').at(-1)?.trim();
  if (actual !== baseline) fail('源码构建产物的版本是 ' + String(actual) + '，与基线 ' + baseline + ' 不一致：' + binPath);
  // 校验目标 CLI **实际解析**出的那一对包，而不是硬拼 packages/bundle/*：
  // 源码树 build 后可能把 bundle 包放进 apps/cli/node_modules，也可能仍是 workspace 目录。
  const webAppCandidates = [
    join(dir, 'apps', 'cli', 'node_modules', '@deepseek-ai', 'dsh-web-app'),
    join(dir, 'node_modules', '@deepseek-ai', 'dsh-web-app'),
    join(dir, 'packages', 'bundle', 'web-app')
  ];
  const webAppDir = webAppCandidates.find((candidate) => {
    const candidateManifest = readJson(join(candidate, 'package.json'));
    return candidateManifest?.name === WEB_APP_NAME;
  }) ?? fail([
    '构建产物里找不到 ' + WEB_APP_NAME + '（CLI 解析出的位置都没有）：',
    ...webAppCandidates.map((candidate) => '  ' + candidate)
  ].join('\n'));
  const tree = verifyInstallTree({ webAppDir, expectedVersion: baseline });
  // 不仅要"两包彼此同树"，还要"就在这次构建的发布 worktree 里"：
  // 指向别的 checkout / 全局安装的链接会让 install.sh 用另一份预设。
  const releaseReal = realpathOrUndefined(dir) ?? dir;
  /** @type {string[]} */
  const outside = [];
  for (const [label, real] of [['dsh-web-app', tree.webAppReal], ['dsh-base', tree.baseReal]]) {
    if (!isInside(releaseReal, real)) outside.push('  ' + label + ' -> ' + real);
  }
  if (outside.length > 0) {
    fail([
      '构建产物里的 DSH 包不在本次发布 worktree 里（可能是符号链接到别处）：',
      '  发布 worktree = ' + releaseReal,
      ...outside,
      '重新构建这一份 worktree（pnpm install --frozen-lockfile && pnpm run build），不要复用别处的包。'
    ].join('\n'));
  }
  return {
    bin: realpathOrUndefined(binPath) ?? binPath,
    webapp: tree.webAppDir,
    webappReal: tree.webAppReal,
    base: tree.baseDir,
    baseReal: tree.baseReal,
    release: releaseReal
  };
}

/**
 * 读取已部署 profile 的 assistant-bundle 协议（决定安装模式是否保持）。
 * @param {{ home: string }} input
 * @returns {{ protocol: 'link'|'file', target: string, manifest: string, bundle:string }}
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
export function toolchainInfo({ home, repoRoot, dryRun = false }) {
  const offline = { npm_config_manage_package_manager_versions: 'false' };
  const viaPath = run('sh', ['-c', 'command -v pnpm']);
  const pnpmPath = viaPath.ok ? viaPath.out : '';
  const viaNpm = run('sh', ['-c', 'command -v npm']);
  const npmPath = viaNpm.ok ? viaNpm.out : '';
  const repoManifest = readJson(join(repoRoot, 'package.json'));
  const profileDir = join(home, 'profiles', 'assistant');
  const profileManifest = readJson(join(profileDir, 'package.json'));
  /**
   * 跑一次版本探测并取最后一行（多行输出里只有最后一行是版本号）。
   * dry-run 一律不执行：预检承诺"只读、不碰包管理器"。
   * @param {string} bin 包管理器路径（空串表示 PATH 里没有）
   * @param {string} cwd 在哪个目录里探测
   * @returns {string}
   */
  const spawn = (bin, cwd) => (dryRun || bin === '' || pathPresence(cwd) === 'absent'
    ? ''
    : run(bin, ['--version'], { cwd, env: { ...process.env, ...offline } }).out);
  const pnpmVersion = spawn(pnpmPath, tmpdir());
  const npmVersion = spawn(npmPath, tmpdir());
  const profileVersion = spawn(pnpmPath, profileDir);
  const head = run('git', ['-C', repoRoot, 'rev-parse', 'HEAD']);
  const version = pnpmVersion.split('\n').at(-1) ?? '';
  const npm = npmVersion.split('\n').at(-1) ?? '';
  /** @param {string[]} names @returns {string} */
  /**
   * 展示一组"大小写同名"的环境变量：两者都非空且值不同时附加提示，
   * 避免让人以为展示的就是子进程实际采用的那一份。
   * @param {string} upper 优先读的变量名
   * @param {string} lower 备用（大小写变体）变量名
   * @param {(value: string) => string} mask
   * @returns {string}
   */
  const pair = (upper, lower, mask) => {
    const first = process.env[upper] ?? '';
    const second = process.env[lower] ?? '';
    const raw = first !== '' ? first : second;
    const shown = mask(raw);
    if (shown === '') return '';
    const conflict = first !== '' && second !== '' && first !== second;
    return conflict ? shown + '（存在大小写同名变量且值不同）' : shown;
  };
  return {
    pnpmpath: pnpmPath,
    pnpmversion: version,
    // 主版本单独给出来：预检据此判断"低于 12 会 abort 刷新"，不锁定补丁号。
    pnpmmajor: majorOf(version),
    // npm 安装来源同样核对：两条路径都以大版本 >= 12 为基线（同样不锁补丁号）。
    npmpath: npmPath,
    npmversion: npm,
    npmmajor: majorOf(npm),
    repopm: typeof repoManifest?.packageManager === 'string' ? repoManifest.packageManager : '',
    profilepm: typeof profileManifest?.packageManager === 'string' ? profileManifest.packageManager : '',
    profilepnpm: profileVersion.split('\n').at(-1) ?? '',
    repocommit: head.ok ? head.out : '',
    // 代理 / registry 只展示"配了什么"，凭据一律抹掉（升级日志常被贴进聊天和工单）。
    // 大小写同名变量同时存在且值不同时附加提示：子进程到底用哪个取决于具体实现，别让人误判。
    httpproxy: pair('HTTP_PROXY', 'http_proxy', maskSecretUrl),
    httpsproxy: pair('HTTPS_PROXY', 'https_proxy', maskSecretUrl),
    noproxy: pair('NO_PROXY', 'no_proxy', maskNoProxy),
    registry: pair('npm_config_registry', 'NPM_CONFIG_REGISTRY', maskSecretUrl)
  };
}

/**
 * 取版本号的主版本（"12.25.1" → "12"）。读不到或格式不认识时给空串，由调用方决定怎么提示。
 * @param {string} version
 * @returns {string}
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
export function maskSecretUrl(value) {
  if (typeof value !== 'string' || value === '') return '';
  let url;
  try {
    url = new URL(value);
  } catch {
    // 解析失败（缺 scheme、非法格式）绝不回退原文：宁可不说明，也不能回显。
    return HIDDEN;
  }
  // 只按白名单输出 协议 + 主机端口。pathname / search / hash 一律不出现，
  // 连"原样展示"这条路都不留（query 里塞 token 是常见现象）。
  if (!value.includes('//') || url.host === '') return HIDDEN;
  const trimmed = url.username !== '' || url.password !== ''
    || url.search !== '' || url.hash !== ''
    || (url.pathname !== '' && url.pathname !== '/');
  return url.protocol + '//' + url.host + (trimmed ? '（已脱敏）' : '');
}

/**
 * NO_PROXY 是逗号分隔的主机 / IP / CIDR / 域名后缀列表，不是 URL：
 * 只有每一项都只含这类字符时才原样展示，否则统一隐藏（避免把带凭据的写法当列表打出来）。
 * @param {string} value
 * @returns {string}
 */
export function maskNoProxy(value) {
  if (typeof value !== 'string' || value === '') return '';
  const entries = value.split(',').map((entry) => entry.trim()).filter((entry) => entry !== '');
  if (entries.length === 0) return HIDDEN;
  const safe = entries.every((entry) => /^[A-Za-z0-9._:*\[\]/-]+$/u.test(entry) && !/(:\/\/|\/\/)/u.test(entry));
  return safe ? entries.join(',') : HIDDEN;
}

/**
 * Node 风格的裸包解析：从 fromDir 开始逐级向上找 `<dir>/node_modules/<name>`。
 * @param {string} fromDir
 * @param {string} name
 * @returns {string | undefined}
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
export function parseProperties(output) {
  /** @type {Record<string, string>} */
  const props = {};
  for (const line of output.split('\n')) {
    const index = line.indexOf('=');
    if (index <= 0) continue;
    props[line.slice(0, index)] = line.slice(index + 1);
  }
  return props;
}

/**
 * 读**生效的** systemd 单元属性（含 drop-in 与 EnvironmentFile 的合并结果），
 * 而不是磁盘上的模板文件：升级前后的启动路径必须与真正在跑的那份一致。
 * @param {{ unit?: string }} [input]
 * @returns {{ unit: string, exists: boolean, fragmentPath: string, dshBin: string, dshHome: string,
 *   assistantHome: string, envPath: string, envFiles: string[], argv: string[] }}
 */
export function readEffectiveUnit({ unit = UNIT_NAME } = {}) {
  const result = run('systemctl', ['--user', 'show', unit, '-p', 'FragmentPath', '-p', 'ExecStart',
    '-p', 'Environment', '-p', 'EnvironmentFiles']);
  if (!result.ok) fail('无法读取生效单元（systemctl --user show ' + unit + ' 失败）：' + (result.err || result.out));
  const props = parseProperties(result.out);
  const fragmentPath = props.FragmentPath ?? '';
  if (fragmentPath === '') {
    return { unit, exists: false, fragmentPath: '', dshBin: '', dshHome: '', assistantHome: '', envPath: '', envFiles: [], argv: [] };
  }
  const exec = props.ExecStart ?? '';
  const execPath = /path=([^;]+?)\s*;/u.exec(exec)?.[1]?.trim() ?? '';
  const argvRaw = /argv\[\]=([^;]*)/u.exec(exec)?.[1]?.trim() ?? '';
  // systemctl show 把 argv 平铺为文本。先用 path 字段认出 argv[0]，避免拆开路径中的空格。
  const argv = argvRaw.startsWith(execPath + ' ') && execPath !== ''
    ? [execPath, ...argvRaw.slice(execPath.length).trim().split(/\s+/u)]
    : [];
  /** @param {string} key */
  const environment = (key) => {
    const match = new RegExp('(?:^|\\s)' + key + '=("([^"]*)"|\\S+)', 'u').exec(props.Environment ?? '');
    return match === null ? '' : (match[2] ?? match[1] ?? '').replace(/^"|"$/gu, '');
  };
  const envFiles = (props.EnvironmentFiles ?? '')
    .split(/\s+/u)
    .map((part) => part.trim())
    .filter((part) => part.startsWith('/'));
  return {
    unit,
    exists: true,
    fragmentPath,
    dshBin: execPath,
    dshHome: environment('DSH_HOME'),
    assistantHome: environment('ASSISTANT_HOME'),
    envPath: environment('PATH'),
    envFiles,
    argv
  };
}

/**
 * 生效单元的运行状态。写入前必须拿到 safe=yes：任何过渡态（activating / auto-restart /
 * deactivating …）或查询异常都拒绝继续，否则会在"服务其实还在起/还在停"时动安装树。
 * @param {{ unit?: string }} [input]
 * @returns {{ activeState: string, subState: string, mainPid: number, controlPid: number, safe: 'yes'|'no' }}
 */
export function unitState({ unit = UNIT_NAME } = {}) {
  const result = run('systemctl', ['--user', 'show', unit, '-p', 'ActiveState', '-p', 'SubState', '-p', 'MainPID', '-p', 'ControlPID']);
  if (!result.ok) fail('无法读取 ' + unit + ' 的运行状态（systemctl --user show 失败）：' + (result.err || result.out));
  const props = parseProperties(result.out);
  const activeState = (props.ActiveState ?? '').trim();
  if (activeState === '') fail('systemctl --user show 没有返回 ActiveState，无法确认服务状态（拒绝在状态未知时写入）');
  const subState = (props.SubState ?? '').trim();
  if (subState === '') fail('systemctl --user show 没有返回 SubState，无法确认服务状态（拒绝在状态未知时写入）');
  // pid 缺失或被写成别的东西一律当异常：把"读不出来"当成 0 会让门禁在服务还在跑时放行。
  /** @param {string | undefined} raw @param {string} label @returns {number} */
  const parsePid = (raw, label) => {
    const text = (raw ?? '').trim();
    if (text === '') fail('systemctl --user show 没有返回 ' + label + '，无法确认是否还有残留进程（拒绝在状态未知时写入）');
    if (!/^[0-9]+$/u.test(text)) {
      fail('systemctl --user show 返回的 ' + label + ' 不是纯数字（' + text + '），拒绝在状态未知时写入');
    }
    return Number.parseInt(text, 10);
  };
  const mainPid = parsePid(props.MainPID, 'MainPID');
  const controlPid = parsePid(props.ControlPID, 'ControlPID');
  const safe = activeState === 'inactive' && subState === 'dead' && mainPid === 0 && controlPid === 0;
  return { activeState, subState, mainPid, controlPid, safe: safe ? 'yes' : 'no' };
}

/**
 * 目标目录是否可写：升级要在全局安装目录里写东西，先确认权限，别等停完服务才发现写不进去。
 * @param {{ path: string }} input
 * @returns {{ writable: 'yes', checked: string }}
 */
export function checkWritable({ path }) {
  let current = resolve(path);
  for (let depth = 0; depth < 40; depth += 1) {
    if (existsSync(current)) {
      try {
        accessSync(current, constants.W_OK);
        return { writable: 'yes', checked: current };
      } catch {
        fail('目标目录不可写：' + current + '（升级要在这里安装全局包；先修权限或用有权限的账号重跑，别等停了服务才发现）');
      }
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  fail('目标目录不存在，也找不到可写的祖先目录：' + path);
}

/**
 * 生成的 preset 是否被本地手改：用 Git 判断（与 DSH 版本无关，任何基线下都成立）。
 * @param {{ repoRoot: string, relative?: string }} input
 * @returns {{ clean: 'yes'|'no', status: string, tracked: 'yes'|'no' }}
 */
export function presetCleanInGit({ repoRoot, relative = 'packages/assistant-bundle/generated/preset-standard.patch.yml' }) {
  const core='packages/assistant-core-bundle/generated/preset-standard.patch.yml';
  const paths=[relative,...(relative==='packages/assistant-bundle/generated/preset-standard.patch.yml' && existsSync(join(repoRoot,core)) ? [core]:[])];
  const status = run('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-C', repoRoot, 'status', '--porcelain', '--untracked-files=all', '--', ...paths]);
  if (!status.ok) fail('git status 失败（无法判断生成的 preset 是否被本地手改）：' + status.err);
  const tracked = run('git', ['-C', repoRoot, 'ls-files', '--', ...paths]);
  return {
    clean: status.out === '' ? 'yes' : 'no',
    status: status.out.split('\n').slice(0, 10).join(' | '),
    tracked: tracked.ok && paths.every(path=>tracked.out.split('\n').includes(path)) ? 'yes' : 'no'
  };
}

/** @param {string} path @returns {string} */
function realpathOrResolve(path) {
  return realpathOrUndefined(path) ?? resolve(path);
}

/**
 * \`EnvironmentFile\` 只接受标准布局：单份、文件名必须是 \`env\`。
 *
 * 多份或自定义文件名说明这套部署有自己的环境文件约定，脚本无法安全地推断"哪一份才是运行实例读的"，
 * 静默拼成 \`<dir>/env\` 会让升级后的单元丢掉配置。所以停服前直接拒绝。
 * @param {{ envFiles: string[] }} input
 * @returns {{ envFile: string }}
 */
export function verifyEnvFileLayout({ envFiles }) {
  if (envFiles.length > 1) {
    fail([
      '生效单元里有 ' + envFiles.length + ' 份 EnvironmentFile，本脚本只支持单份标准布局：',
      ...envFiles.map((file) => '  ' + file),
      '请把它收敛成一份 <配置目录>/env，或手工升级后再重跑 --dry-run 复核。'
    ].join('\n'));
  }
  if (envFiles.length === 0) return { envFile: '' };
  const file = envFiles[0];
  if (basename(file) !== 'env') {
    fail([
      '生效单元的 EnvironmentFile 文件名不是 env（自定义布局，本脚本不猜）：',
      '  ' + file,
      '升级会按 <配置目录>/env 重新渲染单元，静默改路径会让运行实例丢掉配置。',
      '请改回标准布局，或手工升级。'
    ].join('\n'));
  }
  return { envFile: file };
}

/**
 * env 文件里如果覆盖了 DSH_HOME / ASSISTANT_HOME / DSH_BIN，必须与本次要升级的实例一致。
 *
 * systemd 的 EnvironmentFile 不是 shell：它**不做**变量展开，所以 \`$HOME/x\` 这种写法本身就是错的，
 * 这里按"冲突"报出来而不是替用户猜。
 * @param {{ file: string, home?: string, dshBin?: string }} input
 * @returns {{ envFile: string, missing: boolean, conflicts: string[] }}
 */
export function verifyEnvFileTargets({ file, home = '', dshBin = '' }) {
  /** @type {string} */
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return { envFile: file, missing: true, conflicts: [] };
  }
  const wantHome = home === '' ? '' : realpathOrResolve(home);
  const wantBin = dshBin === '' ? '' : realpathOrResolve(dshBin);
  /** @type {string[]} */
  const conflicts = [];
  for (const line of text.split('\n')) {
    const match = /^\s*(?:export\s+)?(DSH_HOME|ASSISTANT_HOME|DSH_BIN)\s*=\s*(.*)$/u.exec(line);
    if (match === null) continue;
    const key = match[1];
    const raw = match[2].trim().replace(/^["']|["']$/gu, '');
    const unexpanded = /[$~\u0060]/u.test(raw);
    const actual = raw === '' || unexpanded ? raw : realpathOrResolve(raw);
    if (key === 'DSH_BIN') {
      if (wantBin === '' || actual === wantBin) continue;
      conflicts.push(key + '=' + raw + '（期望 ' + wantBin + '）');
      continue;
    }
    if (wantHome === '' || actual === wantHome) continue;
    conflicts.push(key + '=' + raw + '（期望 ' + wantHome + '）');
  }
  return { envFile: file, missing: false, conflicts };
}

/**
 * 从 env 文件里读出的 PATH（systemd 会先应用 \`Environment=\`，再用 \`EnvironmentFile=\` 覆盖）。
 * @param {{ envFiles: string[] }} input
 * @returns {{ path: string, source: string, missing: string[] }}
 */
export function envFilePath({ envFiles }) {
  /** @type {string} */
  let path = '';
  /** @type {string} */
  let source = '';
  /** @type {string[]} */
  const missing = [];
  for (const file of envFiles) {
    let text;
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      missing.push(file);
      continue;
    }
    for (const line of text.split('\n')) {
      const match = /^\s*(?:export\s+)?PATH\s*=\s*(.*)$/u.exec(line);
      if (match === null) continue;
      path = match[1].trim().replace(/^["']|["']$/gu, '');
      source = file;
    }
  }
  return { path, source, missing };
}


/**
 * 安装/重装之后核对**生效单元**确实指向本次升级的目标。
 *
 * 只看 install.sh 的输入不够：单元可能被 drop-in 覆盖，或者 daemon-reload 没生效。
 * 除了 ExecStart 与两个数据根，还核对：
 *  - 托管模式：`ExecStart=<abs-dsh-assistant> run --home <home>`；
 *  - 旧模式：`ExecStart=<dshBin> --profile assistant`（防止 drop-in 把它改去启动别的 profile）；
 *  - `PATH` 的最终来源（`EnvironmentFile` 会覆盖 `Environment=`），源码模式下用它解析 node 并核对同一份。
 * @param {{ unit?: string, dshBin?: string, cliBin?: string, home: string, nodeBin?: string }} input
 * @returns {{ dshBin: string, unitFile: string, pathSource: string, argv: string, mode: 'managed'|'legacy' }}
 */
export function unitMatchesTarget({ unit = UNIT_NAME, dshBin = undefined, cliBin = undefined, home, nodeBin = undefined }) {
  const effective = readEffectiveUnit({ unit });
  if (!effective.exists) {
    fail('安装后读不到生效单元 ' + unit + '（FragmentPath 为空）：install.sh 可能没写单元，或 daemon-reload 没执行');
  }
  /** @type {string[]} */
  const problems = [];
  const wantHome = realpathOrResolve(home);
  const argv = effective.argv;
  const isManagedArgv = argv.length >= 4 && argv[1] === 'run' && (argv[2] === '--home' || argv[2]?.startsWith('--home='));
  /** @type {'managed'|'legacy'} */
  const mode = cliBin !== undefined || isManagedArgv ? 'managed' : 'legacy';

  let gotBin = effective.dshBin === '' ? '' : realpathOrResolve(effective.dshBin);
  if (mode === 'managed') {
    const execPath = argv[0] ? realpathOrResolve(argv[0]) : '';
    gotBin = execPath;
    if (cliBin !== undefined) {
      const wantCli = realpathOrResolve(cliBin);
      if (execPath !== wantCli) problems.push('ExecStart 实际指向 ' + (execPath || '（空）') + '，期望 ' + wantCli);
    } else if (!execPath) {
      problems.push('读不到 ExecStart 可执行文件路径');
    }
    const homeArg = argv[2] === '--home' ? (argv[3] ?? '') : (argv[2]?.startsWith('--home=') ? argv[2].slice('--home='.length) : '');
    if (argv[1] !== 'run' || !homeArg) {
      problems.push('托管单元 argv 不是 run --home <实例根>：' + argv.join(' '));
    } else if (realpathOrResolve(homeArg) !== wantHome) {
      problems.push('ExecStart --home 实际是 ' + realpathOrResolve(homeArg) + '，期望 ' + wantHome);
    }
  } else {
    const wantBin = realpathOrResolve(dshBin ?? fail('缺少 --dsh-bin'));
    if (gotBin !== wantBin) problems.push('ExecStart 实际指向 ' + (gotBin || '（空）') + '，期望 ' + wantBin);
    // argv 核对：同一个可执行文件也能被 drop-in 改去启动别的 profile。
    if (argv.length === 0) {
      problems.push('读不到 ExecStart 的 argv[]，无法确认启动的是哪个 profile');
    } else if (argv.length !== 3 || argv[1] !== '--profile' || argv[2] !== PROFILE_NAME) {
      problems.push('argv 不是 --profile ' + PROFILE_NAME);
    }
  }
  for (const [name, value] of [['DSH_HOME', effective.dshHome], ['ASSISTANT_HOME', effective.assistantHome]]) {
    const got = value === '' ? '' : realpathOrResolve(value);
    if (got !== wantHome) problems.push(name + ' 实际是 ' + (got || '（未设置）') + '，期望 ' + wantHome);
  }
  const { envFile } = verifyEnvFileLayout({ envFiles: effective.envFiles });
  if (envFile !== '') {
    const { conflicts } = verifyEnvFileTargets({ file: envFile, home, ...(dshBin ? { dshBin } : {}) });
    problems.push(...conflicts.map((conflict) => envFile + ' 中的 ' + conflict));
  }
  // PATH 的最终来源：EnvironmentFile 优先于 Environment=。
  const fromEnv = envFilePath({ envFiles: effective.envFiles });
  const effectivePath = fromEnv.source !== '' ? fromEnv.path : effective.envPath;
  const pathSource = fromEnv.source || (effective.envPath === '' ? '' : 'Environment=PATH');
  if (nodeBin !== undefined) {
    const wantNode = realpathOrResolve(nodeBin);
    const onPath = effectivePath === '' ? undefined : findOnPath(effectivePath, 'node');
    if (onPath === undefined) {
      problems.push('生效 PATH 里找不到 node（来源：' + (pathSource || '无') + '，PATH=' + (effectivePath || '（未设置）') + '）'
        + '，无法用它运行本次构建的 ' + wantNode);
    } else if (onPath !== wantNode) {
      problems.push('生效 PATH 解析出的 node 是 ' + onPath + '（来源：' + pathSource + '），与本次构建使用的 ' + wantNode + ' 不是同一份');
    }
  }
  // env 文件不存在不算"单元指错了目标"（可能还没创建），但要让人看见。
  for (const file of fromEnv.missing) {
    say_stdout('upgrade: env 文件   ' + file + ' 当前不存在（沿用该路径，重启前请确认它存在）');
  }
  if (problems.length > 0) {
    fail([
      '安装后的生效单元与本次升级目标不一致：',
      ...problems.map((line) => '  ' + line),
      '  （单元文件：' + effective.fragmentPath + '）',
      '不要在这里拉起服务；先修好单元（或清掉覆盖它的 drop-in）再重跑本脚本。'
    ].join('\n'));
  }
  return { dshBin: gotBin, unitFile: effective.fragmentPath, pathSource, argv: argv.join(' '), mode };
}

/**
 * 核对本次事务拥有的单元文件和数据根。中断恢复可能晚于另一次部署，
 * 因此必须在按固定单元名停启之前重新读取生效属性。
 * @param {{ unit?: string, unitFile: string, home: string }} input
 * @returns {{ exists: 'yes'|'no' }}
 */
function unitBinding({ unit = UNIT_NAME, unitFile, home }) {
  const effective = readEffectiveUnit({ unit });
  if (!effective.exists) return { exists: 'no' };
  const wantHome = realpathOrResolve(home);
  if (realpathOrResolve(effective.fragmentPath) !== realpathOrResolve(unitFile)
      || effective.dshHome === '' || realpathOrResolve(effective.dshHome) !== wantHome
      || effective.assistantHome === '' || realpathOrResolve(effective.assistantHome) !== wantHome) {
    fail('生效单元的文件或数据根与升级事务不一致：' + effective.fragmentPath);
  }
  const { envFile } = verifyEnvFileLayout({ envFiles: effective.envFiles });
  if (envFile !== '' && verifyEnvFileTargets({ file: envFile, home }).conflicts.length > 0) {
    fail('生效单元的 EnvironmentFile 覆盖了升级事务的数据根：' + envFile);
  }
  return { exists: 'yes' };
}

/**
 * 在 PATH 字符串里找第一个存在的可执行文件，返回其 realpath。
 * @param {string} pathEnv
 * @param {string} name
 * @returns {string | undefined}
 */
export function findOnPath(pathEnv, name) {
  for (const dir of pathEnv.split(':')) {
    if (dir === '') continue;
    const candidate = join(dir, name);
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return realpathOrResolve(candidate);
    } catch {
      // 和 PATH 查找一样，跳过当前不可执行的候选项。
    }
  }
  return undefined;
}

/**
 * 读已部署的用户单元：ExecStart 的 dsh 路径与两个数据根变量。
 * @param {{ unitFile: string }} input
 * @returns {{ unitFile: string, exists: boolean, dshBin: string, dshHome: string, assistantHome: string,
 *   envFiles: string[], envPath: string }}
 */
export function readUnitInfo({ unitFile }) {
  const file = resolve(unitFile);
  if (!existsSync(file)) return { unitFile: file, exists: false, dshBin: '', dshHome: '', assistantHome: '', envFiles: [], envPath: '' };
  const text = readFileSync(file, 'utf8');
  /** @param {string} key */
  const environment = (key) => {
    const match = new RegExp('^Environment=' + key + '=(.*)$', 'mu').exec(text);
    return match === null ? '' : match[1].trim().replace(/^"|"$/gu, '');
  };
  const exec = /^ExecStart=(.*)$/mu.exec(text);
  const firstToken = exec === null ? '' : (exec[1].trim().split(/\s+/u)[0] ?? '').replace(/^"|"$/gu, '');
  const envFiles = [...text.matchAll(/^EnvironmentFile=(.*)$/gmu)]
    .map((match) => match[1].trim().replace(/^"|"$/gu, ''))
    .filter((value) => value !== '');
  return {
    unitFile: file,
    exists: true,
    dshBin: firstToken,
    dshHome: environment('DSH_HOME'),
    assistantHome: environment('ASSISTANT_HOME'),
    envFiles,
    envPath: environment('PATH')
  };
}


/**
 * 合并后的来源判定：显式参数、环境变量、生效单元三者必须相互一致。
 *
 * 两个刻意的设计：
 *  1. **当前运行来源** 与 **目标 tag** 分开校验：源码版升级后单元指向的是一个 detached worktree
 *     （旧 tag），下次再升级时它当然不等于新 tag —— 它只用来回答"现在跑的是哪一份"。
 *     同一仓库的不同 worktree 用 git 共同目录（rev-parse --git-common-dir）认亲，不按绝对路径比。
 *  2. "源码安装升级到下一版"时，目标来源取主 checkout（共同目录的父目录），所以自动就能继续升；
 *     显式 --dsh-source 仍然优先，允许指向另一个干净、尚未构建的 checkout。
 *
 * @param {{ baseline: string, dshBin?: string, dshSource?: string, unitFile?: string,
 *   unitName?: string, systemd?: boolean, dryRun?: boolean, probe?: string }} input
 * @returns {Record<string, string>}
 */
export function planUpgrade({ baseline, dshBin, dshSource, unitFile, unitName = UNIT_NAME, systemd = undefined, dryRun = false, probe }) {
  if (typeof dshSource === 'string' && dshSource !== '') {
    fail('已移除 --dsh-source（DSH 官方源码构建模式）：仅支持宿主机 npm 12 / pnpm 12 全局安装的 @deepseek-ai/dsh');
  }
  const systemdAvailable = systemd ?? (run('systemctl', ['--user', 'show-environment']).ok);
  // 生效单元（含 drop-in / EnvironmentFile）优先；读不到才退回磁盘模板。
  /** @type {ReturnType<typeof readUnitInfo> | undefined} */
  let unit;
  let unitEffective = 'no';
  if (systemdAvailable) {
    try {
      const effective = readEffectiveUnit({ unit: unitName });
      if (effective.exists) {
        unit = {
          unitFile: effective.fragmentPath,
          exists: true,
          dshBin: effective.dshBin,
          dshHome: effective.dshHome,
          assistantHome: effective.assistantHome,
          envFiles: effective.envFiles,
          envPath: effective.envPath
        };
        unitEffective = 'yes';
      }
    } catch (error) {
      // 读不到生效单元时不要静默退回模板：那会让后续提示与真实运行实例不一致。
      fail(error instanceof Error ? error.message : String(error));
    }
  }
  if (unit === undefined && unitFile !== undefined) unit = readUnitInfo({ unitFile });

  /** @param {string} path @param {string} [mode]
   * @returns {ReturnType<typeof classifyDshBin> & {entry?: string, globalRoot?: string}} */
  const classify = (path, mode = 'explicit') => {
    if (!probe) return classifyDshBin(path);
    const bin = resolve(path);
    const result = run(probe, ['__upgrade-probe', bin, process.execPath, mode]);
    if (!result.ok) fail(result.err || '无法读取 DSH 安装来源：' + bin);
    return { ...JSON.parse(result.out), bin };
  };

  /** @param {string} dir @returns {{ dir: string, common: string }} */
  const signalOf = (dir) => {
    const absolute = resolve(dir);
    return { dir: absolute, common: gitCommonDir(absolute) ?? (realpathOrUndefined(absolute) ?? absolute) };
  };
  /** @type {{ dir: string, common: string }[]} */
  const sourceSignals = [];
  if (typeof dshSource === 'string' && dshSource !== '') sourceSignals.push(signalOf(dshSource));
  if (typeof dshBin === 'string' && dshBin !== '') {
    const classified = classify(dshBin);
    if (classified.kind === 'source') sourceSignals.push(signalOf(/** @type {string} */ (classified.root)));
  }
  if (unit !== undefined && unit.dshBin !== '') {
    const classified = classify(unit.dshBin);
    if (classified.kind === 'source') sourceSignals.push(signalOf(/** @type {string} */ (classified.root)));
  }
  const distinctSources = [...new Set(sourceSignals.map((signal) => signal.common))];
  if (distinctSources.length > 1) {
    fail([
      '检测到多个互相矛盾的官方源码树：',
      ...sourceSignals.map((signal) => '  ' + signal.dir + '（共同目录 ' + signal.common + '）'),
      '显式 --dsh-source 与环境变量/单元里的 dsh 指向不同仓库，请只保留一个。'
    ].join('\n'));
  }

  /** @type {'explicit'|'unit'|'path'} */
  let binSource = 'explicit';
  /** @type {string} */
  let bin = '';
  if (typeof dshBin === 'string' && dshBin !== '') {
    bin = resolve(dshBin);
  } else if (unit !== undefined && unit.dshBin !== '') {
    bin = unit.dshBin;
    binSource = 'unit';
  } else {
    const viaPath = run('sh', ['-c', 'command -v dsh']);
    if (viaPath.ok && viaPath.out !== '') bin = viaPath.out;
    binSource = 'path';
  }

  /** @type {ReturnType<typeof classify>} */
  let classified;
  if (bin === '') {
    fail('检测不到 dsh：本项目的安装与升级前提是宿主机已通过 npm 12 或 pnpm 12 全局安装可用的 @deepseek-ai/dsh');
  } else {
    classified = classify(bin, binSource);
  }
  if (classified.kind === 'source') {
    fail('不再支持 DSH 源码构建模式：请改用 npm 12 或 pnpm 12 全局安装 @deepseek-ai/dsh');
  }

  if (unit !== undefined && unit.dshBin !== '' && realpathOrUndefined(unit.dshBin) !== classified.real) {
    fail([
      '生效单元里的 ExecStart 与本次选定的 dsh 不是同一份（参数矛盾）：',
      '  单元（' + unit.unitFile + '）：' + unit.dshBin,
      '  本次                     ：' + classified.bin,
      '要么用 DSH_BIN 指向单元里那份，要么重跑 install.sh 让单元指向新的一份；不要在两者之间猜。'
    ].join('\n'));
  }

  const currentSourceRoot = '';
  const sourceTarget = '';
  const sourceTargetFrom = '';

  // 生效单元的 EnvironmentFile 必须是我们认得的标准布局，且不能把数据根/dsh 指到别处。
  const envFiles = unit?.envFiles ?? [];
  const layout = verifyEnvFileLayout({ envFiles });
  if (layout.envFile !== '') {
    const target = verifyEnvFileTargets({
      file: layout.envFile,
      ...(unit?.dshHome === '' || unit?.dshHome === undefined ? {} : { home: unit.dshHome }),
      dshBin: classified.real
    });
    if (target.conflicts.length > 0) {
      fail([
        'env 文件 ' + layout.envFile + ' 覆盖了本次升级要动的东西，先对齐再升级：',
        ...target.conflicts.map((line) => '  ' + line),
        'env 文件由 systemd 直接读取（不是 shell，变量不会被展开）：把它改成与单元一致的实际路径，或从 env 里删掉这些行。'
      ].join('\n'));
    }
    if (target.missing) {
      // 文件不存在不算冲突（可能还没创建），但要让运维看见。
      say_stdout('upgrade: env 文件   ' + layout.envFile + ' 当前不存在（沿用该路径）');
    }
  }

  let actualVersion = classified.version ?? '';
  if (!dryRun || !probe) {
    const version = run(classified.bin, ['--version']);
    actualVersion = version.ok ? (version.out.split('\n').at(-1)?.trim() ?? '') : '';
    if (actualVersion === '') fail('无法执行 ' + classified.bin + ' --version：' + (version.err || version.out));
    if (probe && actualVersion !== classified.version) {
      fail(classified.bin + ' 的实际版本 ' + actualVersion + ' 与磁盘清单 ' + classified.version + ' 不一致');
    }
  }

  // 只有"按 PATH 猜"的情况才算真冲突：显式 DSH_BIN 或生效单元已经指明了要动哪一份。
  if (!probe && binSource === 'path') {
    const pnpmRecord = pnpmGlobalRecord();
    const npmInstall = npmGlobalInstall({ binReal: classified.real });
    if (pnpmRecord !== undefined && npmInstall !== undefined) {
      fail([
        'pnpm 全局与 npm 全局各装了一份 ' + DSH_NAME + '，无法判断该升级哪一份（双安装冲突）：',
        '  pnpm 全局：' + pnpmRecord.version + (pnpmRecord.path === undefined ? '' : '（' + pnpmRecord.path + '）'),
        '  npm 全局 ：' + npmInstall.version + '（' + npmInstall.prefix + '）',
        '用 DSH_BIN=/绝对/路径/dsh 显式选定其中一份后重跑；另一份建议卸掉。'
      ].join('\n'));
    }
  }

  // dry-run 使用磁盘布局。执行全局更新前还要确认当前 pnpm 将写入同一个位置。
  let writepath = '';
  let npmprefix = '';
  if (classified.kind === 'pnpm') {
    writepath = classified.globalRoot ?? run('pnpm', ['root', '-g']).out;
    if (probe && !dryRun && actualVersion !== baseline) {
      const pnpmBin = run('pnpm', ['bin', '-g']);
      const pnpmRoot = run('pnpm', ['root', '-g']);
      if (!pnpmBin.ok || !pnpmRoot.ok
        || realpathOrUndefined(join(pnpmBin.out, 'dsh')) !== classified.real
        || realpathOrUndefined(pnpmRoot.out) !== realpathOrUndefined(writepath)) {
        fail('当前 pnpm 的全局安装目录或 dsh shim 与磁盘预检结果不一致，升级已取消');
      }
    }
  }
  else if (classified.kind === 'npm') {
    npmprefix = classified.prefix ?? '';
    writepath = npmprefix;
  }

  /** @type {Record<string, string>} */
  const plan = {
    baseline,
    kind: classified.kind,
    dshbin: classified.bin,
    dshreal: classified.real,
    dshversion: actualVersion,
    versionmatch: actualVersion === baseline ? 'yes' : 'no',
    tree: String(classified.root ?? ''),
    systemd: systemdAvailable ? 'yes' : 'no',
    unit: unit?.unitFile ?? '',
    uniteffective: unitEffective,
    unitdsh: unit?.dshBin ?? '',
    unitdshhome: unit?.dshHome ?? '',
    unitassistanthome: unit?.assistantHome ?? '',
    unitenvfiles: envFiles.join(','),
    unitenvpath: unit?.envPath ?? '',
    binsource: binSource,
    sourcetree: currentSourceRoot,
    sourcetarget: sourceTarget,
    sourcetargetfrom: sourceTargetFrom,
    sourcecommon: '',
    writepath,
    npmprefix,
    webapp: ''
  };
  // 目标版本的 dsh-web-app：源码模式要等构建后才知道，这里先给"当前这份"，供预检的 preset 校验用。
  plan.presetbin = classified.entry ?? classified.bin;
  try {
    const tree = verifyInstallTree({ webAppDir: resolveWebAppForBin(plan.presetbin), expectedVersion: baseline });
    plan.webapp = tree.webAppDir;
    plan.webappreal = tree.webAppReal;
    plan.basepkg = tree.baseDir;
  } catch (error) {
    plan.webapperror = error instanceof Error ? error.message.split('\n')[0] : String(error);
  }
  return plan;
}

/**
 * 找这一份 dsh 自己的 dsh-web-app：直接复用 gen-preset 的 --print-web-app，避免两处实现漂移。
 * @param {string} dshBin
 * @returns {string}
 */
export function resolveWebAppForBin(dshBin) {
  const here = dirname(fileURLToPath(import.meta.url));
  const result = run(process.execPath, [join(here, 'gen-preset.mjs'), '--print-web-app', '--dsh-bin', dshBin]);
  if (!result.ok) fail(result.err === '' ? '无法定位 ' + dshBin + ' 所属安装树里的 dsh-web-app' : result.err);
  return result.out.split('\n').at(-1)?.trim() ?? '';
}


/**
 * 解析受管实例的私有 DSH 运行时（优先调用 Rust CLI 唯一解析器，或直接按同一契约读取 active.json）。
 * 受管实例（run/active.json 存在）绝不回退到 PATH。
 * @param {{ home: string, generationId?: string, cliBin?: string }} input
 */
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
export function pidState({ pidFile }) {
  /** @type {string} */
  let text;
  try {
    if (!statSync(pidFile).isFile()) return { state: 'error', pid: 0, code: 'EINVAL' };
    text = readFileSync(pidFile, 'utf8');
  } catch (error) {
    const code = String(/** @type {any} */ (error)?.code ?? '');
    // 只有"锁文件不存在"才算没有实例；EACCES/EIO/EISDIR 这类读错误一律报异常，
    // 把"读不出来"当成"已停"正是最危险的默认值。
    if (code === 'ENOENT') return { state: 'gone', pid: 0, code };
    return { state: 'error', pid: 0, code: code || 'EUNKNOWN' };
  }
  const trimmed = text.trim();
  // 锁文件必须是纯数字：宁可拒绝写入，也不要从 'pid 1234 (stale)' 这种内容里"猜"出 pid。
  if (!/^[0-9]+$/u.test(trimmed)) return { state: 'error', pid: 0, code: 'EINVAL' };
  const pid = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(pid) || pid <= 0) return { state: 'error', pid: 0, code: 'ERANGE' };
  try {
    process.kill(pid, 0);
    return { state: 'running', pid, code: '' };
  } catch (error) {
    const code = String(/** @type {any} */ (error)?.code ?? '');
    // ESRCH = 进程不存在（gone）；EPERM = 存在但不属于我们（仍在跑）；
    // 其它错误（EINVAL 等）= 无法判定，按异常处理。
    if (code === 'ESRCH') return { state: 'gone', pid, code };
    if (code === 'EPERM') return { state: 'running', pid, code };
    return { state: 'error', pid, code: code || 'EUNKNOWN' };
  }
}

/**
 * 读取指定 dsh 可执行文件同树 @deepseek-ai/dsh/package.json 声明的 engines.node。
 * @param {string | undefined} dshBin
 * @returns {string | undefined}
 */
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
export function checkDshAlphaChannel({ kind, npmBin = 'npm', pnpmBin = 'pnpm', dryRun = false }) {
  if (dryRun) {
    return { channel: 'alpha', latest: '', status: 'skipped' };
  }
  const tool = kind === 'pnpm' ? pnpmBin : npmBin;
  const result = run(tool, ['view', `${DSH_NAME}@alpha`, 'version'], {
    env: kind === 'pnpm' ? pnpmRoleEnv('assistant') : process.env
  });
  if (!result.ok) {
    return { channel: 'alpha', latest: '', status: 'unavailable' };
  }
  const latest = result.out.split('\n').at(-1)?.trim().replace(/^['"]|['"]$/g, '') ?? '';
  return {
    channel: 'alpha',
    latest,
    status: latest ? 'ok' : 'unavailable'
  };
}

/** @param {string[]} argv @returns {{ command: string, flags: Record<string, string> }} */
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
export function main(argv) {
  const { command, flags } = parseCli(argv);
  /** @param {Record<string, string | number | boolean | string[]>} rows */
  const emit = (rows) => {
    for (const [key, value] of Object.entries(rows)) {
      process.stdout.write(key + '\t' + (Array.isArray(value) ? value.join(' | ') : String(value)) + '\n');
    }
  };
  try {
    if (command === 'plan') {
      emit(planUpgrade({
        baseline: flags.baseline ?? fail('缺少 --baseline'),
        ...(flags['dsh-bin'] === undefined ? {} : { dshBin: flags['dsh-bin'] }),
        ...(flags['dsh-source'] === undefined ? {} : { dshSource: flags['dsh-source'] }),
        ...(flags.unit === undefined ? {} : { unitFile: flags.unit }),
        ...(flags['unit-name'] === undefined ? {} : { unitName: flags['unit-name'] }),
        ...(flags.systemd === undefined ? {} : { systemd: flags.systemd === 'yes' }),
        dryRun: flags['dry-run'] === 'true',
        ...(process.env.DSH_ASSISTANT_UPGRADE_PROBE === undefined ? {} : { probe: process.env.DSH_ASSISTANT_UPGRADE_PROBE })
      }));
      return 0;
    }
    if (command === 'classify') {
      emit(classifyDshBin(flags.bin ?? fail('缺少 --bin')));
      return 0;
    }
    if (command === 'npm-global') {
      const found = npmGlobalInstall({ ...(flags['bin-real'] === undefined ? {} : { binReal: flags['bin-real'] }) });
      emit(found === undefined ? { found: 'no' } : { found: 'yes', prefix: found.prefix, version: found.version });
      return 0;
    }
    if (command === 'source-verify') {
      emit(verifySourceCheckout({
        sourceDir: flags.source ?? fail('缺少 --source'),
        baseline: flags.baseline ?? fail('缺少 --baseline'),
        fetch: flags['no-fetch'] === undefined,
        // --no-remote：只读预检（--dry-run）用，完全不联网（不 ls-remote、不 fetch）。
        ...(flags['no-remote'] === undefined ? {} : { checkRemote: false })
      }));
      return 0;
    }
    if (command === 'source-worktree') {
      emit(prepareReleaseWorktree({
        sourceDir: flags.source ?? fail('缺少 --source'),
        releaseDir: flags.release ?? fail('缺少 --release'),
        commit: flags.commit ?? fail('缺少 --commit'),
        // --in-use：该目录正被运行中的实例使用，禁止重建/删除。
        inUse: flags['in-use'] !== undefined
      }));
      return 0;
    }
    if (command === 'source-build-verify') {
      emit(verifySourceBuild({
        releaseDir: flags.release ?? fail('缺少 --release'),
        baseline: flags.baseline ?? fail('缺少 --baseline')
      }));
      return 0;
    }
    if (command === 'install-tree') {
      emit(verifyInstallTree({
        webAppDir: flags.webapp ?? fail('缺少 --webapp'),
        ...(flags['expected-version'] === undefined ? {} : { expectedVersion: flags['expected-version'] })
      }));
      return 0;
    }
    if (command === 'profile') {
      emit(profileBundleProtocol({ home: flags.home ?? fail('缺少 --home') }));
      return 0;
    }
    if (command === 'freshness') {
      emit(bundleFreshness({ home: flags.home ?? fail('缺少 --home'), repoRoot: flags.repo ?? fail('缺少 --repo') }));
      return 0;
    }
    if (command === 'toolinfo') {
      emit(toolchainInfo({
        home: flags.home ?? fail('缺少 --home'),
        repoRoot: flags.repo ?? fail('缺少 --repo'),
        dryRun: flags['dry-run'] !== undefined
      }));
      return 0;
    }
    if (command === 'unit') {
      emit(readUnitInfo({ unitFile: flags.file ?? fail('缺少 --file') }));
      return 0;
    }
    if (command === 'unit-effective') {
      emit(readEffectiveUnit({ ...(flags.unit === undefined ? {} : { unit: flags.unit }) }));
      return 0;
    }
    if (command === 'unit-state') {
      emit(unitState({ ...(flags.unit === undefined ? {} : { unit: flags.unit }) }));
      return 0;
    }
    if (command === 'unit-binding') {
      emit(unitBinding({
        ...(flags.unit === undefined ? {} : { unit: flags.unit }),
        unitFile: flags.file ?? fail('缺少 --file'),
        home: flags.home ?? fail('缺少 --home')
      }));
      return 0;
    }
    if (command === 'unit-match') {
      emit(unitMatchesTarget({
        ...(flags.unit === undefined ? {} : { unit: flags.unit }),
        ...(flags['dsh-bin'] === undefined ? {} : { dshBin: flags['dsh-bin'] }),
        ...(flags['cli-bin'] === undefined ? {} : { cliBin: flags['cli-bin'] }),
        home: flags.home ?? fail('缺少 --home'),
        ...(flags['node-bin'] === undefined ? {} : { nodeBin: flags['node-bin'] })
      }));
      return 0;
    }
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
    if (command === 'env-check') {
      const envFiles = (flags.files ?? '').split(',').map((file) => file.trim()).filter((file) => file !== '');
      const layout = verifyEnvFileLayout({ envFiles });
      const targets = layout.envFile === ''
        ? { envFile: '', missing: false, conflicts: [] }
        : verifyEnvFileTargets({
          file: layout.envFile,
          ...(flags.home === undefined ? {} : { home: flags.home }),
          ...(flags['dsh-bin'] === undefined ? {} : { dshBin: flags['dsh-bin'] })
        });
      emit({
        envfile: layout.envFile,
        missing: targets.missing ? 'yes' : 'no',
        conflicts: targets.conflicts
      });
      return 0;
    }
    if (command === 'writable') {
      emit(checkWritable({ path: flags.path ?? fail('缺少 --path') }));
      return 0;
    }
    if (command === 'preset-clean') {
      emit(presetCleanInGit({
        repoRoot: flags.repo ?? fail('缺少 --repo'),
        ...(flags.relative === undefined ? {} : { relative: flags.relative })
      }));
      return 0;
    }
    if (command === 'toolchain') {
      emit(verifyToolchain({
        sourceDir: flags.source ?? fail('缺少 --source'),
        tag: flags.tag ?? fail('缺少 --tag'),
        ...(flags['pnpm-bin'] === undefined ? {} : { pnpmBin: flags['pnpm-bin'] })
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
    if (command === 'heartbeat') {
      emit(heartbeatStatus({
        home: flags.home ?? fail('缺少 --home'),
        expectPid: Number(flags.pid ?? fail('缺少 --pid')),
        sinceMs: Number(flags.since ?? fail('缺少 --since')),
        ...(flags['max-age'] === undefined ? {} : { maxAgeMs: Number(flags['max-age']) }),
        ...(flags.generation === undefined ? {} : { expectGeneration: flags.generation }),
        ...(flags['runtime-id'] === undefined ? {} : { expectRuntimeId: flags['runtime-id'] })
      }));
      return 0;
    }
    if (command === 'pid') {
      emit(pidState({ pidFile: flags.file ?? fail('缺少 --file') }));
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
    if (command === 'dsh-alpha') {
      emit(checkDshAlphaChannel({
        kind: flags.kind ?? 'pnpm',
        ...(flags['npm-bin'] === undefined ? {} : { npmBin: flags['npm-bin'] }),
        ...(flags['pnpm-bin'] === undefined ? {} : { pnpmBin: flags['pnpm-bin'] }),
        dryRun: flags['dry-run'] !== undefined
      }));
      return 0;
    }
    process.stderr.write('用法：node deploy/upgrade-lib.mjs <plan|classify|npm-global|'
      + 'install-tree|profile|freshness|toolinfo|unit|unit-effective|unit-state|unit-binding|unit-match|'
      + 'env-check|writable|preset-clean|pnpm-binding|heartbeat|pid|node-check|dsh-alpha> [--key value]\n');
    return 2;
  } catch (error) {
    process.stderr.write((error instanceof Error ? error.message : String(error)) + '\n');
    return 1;
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main(process.argv.slice(2)));
}

