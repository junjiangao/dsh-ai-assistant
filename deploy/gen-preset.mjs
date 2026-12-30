#!/usr/bin/env node
/**
 * 生成 `preset-ptc` 的快照，并核对本 bundle 引用的 row id（设计文档 §4.4）。
 *
 * 为什么是"生成"而不是手抄：preset 的插件列表在 `config.plugins` 里，而补丁层只按
 * **顶层行 id** 整段替换 config（`applyPatches` 只把顶层行与 group 行收进 id 表），
 * 所以无法只改其中一项；必须把整行重新声明一遍。手抄一份 60 行的结构迟早会落后。
 *
 * 做法：读安装目录里的 `dsh-web-app/presets/ptc.patch.yml`，做一处**文本级**修改：
 *   `tool-ask-user` 改为 `{ mode: timed, timeout: 60 }`（默认前台等待 60 秒，迟答由宿主状态裁决）。
 * 其余内容（包括 persona、PTC 注册器与插件管理工具的上游条件）原样保留并与来源逐项核对。
 *
 * 修改要求**恰好命中一次**；DSH 改格式或改结构时这里会报错退出，而不是静默漂移。
 *
 * 同一次运行还核对 `cordis.patch.yml` 引用的宿主 row id 与包名：
 * bundle 现在保留 dsh-web-app 的 Web 控制台（只钉 loopback），不再自带一份"禁用表现层"
 * 名单，所以核对对象是「本补丁覆盖的 id」与「本补丁插入的包名」。`applyPatches` 对不存在的
 * id 只告警并跳过覆盖，覆盖行会**悄悄失效**，因此这件事必须在升级时主动查。
 *
 * 用法：
 *   node deploy/gen-preset.mjs             # 生成/更新（引用缺失只告警）
 *   node deploy/gen-preset.mjs --strict    # 生成，但引用缺失即失败
 *   node deploy/gen-preset.mjs --check     # 只检查（CI/升级时用；引用缺失即失败）
 *   node deploy/gen-preset.mjs --web-app /path/to/dsh-web-app
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import { generatePluginBundles } from './plugin-bundles.mjs';
import { localPackageClosure } from './local-packages.mjs';
import { isInside, verifyInstallTree } from './runtime-utils.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..');
const outputPath = join(repoRoot, 'packages', 'assistant-bundle', 'generated', 'preset-standard.patch.yml');
const bundlePatchPath = join(repoRoot, 'packages', 'assistant-bundle', 'cordis.patch.yml');

/** 接口基线（设计文档 §2）。快照必须来自同一版本，避免"半升级"。 */
const BASELINE_VERSION = '0.4.1-alpha.1';

/** `!!js` 标量在 js-yaml 里没有内置类型；这里只做"能解析"的占位，不执行表达式。 */
const EXPRESSION_SCHEMA = yaml.DEFAULT_SCHEMA.extend([
  new yaml.Type('tag:yaml.org,2002:js', {
    kind: 'scalar',
    resolve: () => true,
    construct: (/** @type {string} */ data) => ({ __jsExpr: data })
  })
]);

/**
 * @typedef {object} Options
 * @property {boolean} check
 * @property {boolean} strict
 * @property {string | undefined} webApp
 * @property {string | undefined} dshBin 用于 --print-web-app：定位"这一份" DSH 的 dsh-web-app
 * @property {string | undefined} runtimeRoot 私有 DSH 运行时根目录（只允许同树 Web/Base，禁止跨树/全局拼凑）
 * @property {boolean} printWebApp 只解析并打印该 DSH 安装树里的 dsh-web-app 目录
 */

/**
 * @param {string[]} argv
 * @returns {Options}
 */
function parseArgs(argv) {
  const explicitBin = argv.some(arg => arg === '--dsh-bin' || arg.startsWith('--dsh-bin='));
  const explicitRuntime = argv.some(arg => arg === '--runtime-root' || arg.startsWith('--runtime-root='));
  /** @type {Options} */
  const options = {
    check: false,
    strict: false,
    webApp: (explicitBin || explicitRuntime) ? undefined : process.env.DSH_WEB_APP_DIR,
    dshBin: explicitRuntime ? undefined : process.env.DSH_BIN,
    runtimeRoot: explicitBin ? undefined : process.env.DSH_RUNTIME_ROOT,
    printWebApp: false
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--check') options.check = true;
    else if (argument === '--strict') options.strict = true;
    else if (argument === '--print-web-app') options.printWebApp = true;
    else if (argument === '--web-app') options.webApp = argv[++index];
    else if (argument?.startsWith('--web-app=')) options.webApp = argument.slice('--web-app='.length);
    else if (argument === '--dsh-bin') options.dshBin = argv[++index];
    else if (argument?.startsWith('--dsh-bin=')) options.dshBin = argument.slice('--dsh-bin='.length);
    else if (argument === '--runtime-root') options.runtimeRoot = argv[++index];
    else if (argument?.startsWith('--runtime-root=')) options.runtimeRoot = argument.slice('--runtime-root='.length);
    else if (argument === '--help' || argument === '-h') {
      process.stdout.write([
        '用法：node deploy/gen-preset.mjs [--check] [--strict] [--web-app <dsh-web-app 目录> | --runtime-root <私有运行时目录> | --dsh-bin <dsh 可执行文件>]',
        '      node deploy/gen-preset.mjs --print-web-app [--runtime-root <私有运行时目录> | --dsh-bin <dsh 可执行文件>]',
        '',
        '--print-web-app  打印该 dsh 安装树里的 dsh-web-app 目录（供 install.sh 与校验共用同一份 DSH）',
        '--runtime-root   仅在该私有 DSH 运行时安装树内解析并核对 Web/Base，禁止跨树或全局拼凑',
        ''
      ].join('\n'));
      process.exit(0);
    } else {
      throw new Error('未知参数：' + argument);
    }
  }
  return options;
}

/** @param {string} file @returns {any} */
function readPackageJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}

/**
 * 判断可执行文件是否为桌面 AppImage 动态挂载包装脚本（如 `--appimage-mount`）。
 * 这类脚本在运行期临时挂载 FUSE，退出即卸载，不具备持久的同树 `dsh-web-app` 目录。
 * @param {string} filePath
 * @returns {boolean}
 */
function isAppImageWrapper(filePath) {
  try {
    const raw = readFileSync(filePath);
    const slice = raw.subarray(0, 8192);
    if (slice.includes(0)) return false;
    const text = slice.toString('utf8');
    return text.includes('--appimage-mount')
      || text.includes('APPIMAGE_EXTRACT_AND_RUN')
      || text.includes('TARGET_APPIMAGE')
      || /\.AppImage\b/u.test(text)
      || (text.startsWith('#!') && text.includes('AppImage'));
  } catch {
    return false;
  }
}

/**
 * 从包内或源码树内的可执行文件路径向上推导同树 `dsh-web-app` 候选路径。
 * 覆盖 npm/pnpm 安装树（`node_modules/@deepseek-ai/dsh/...`）与源码工作树（`apps/cli/...` → `packages/bundle/web-app`）。
 * @param {string} filePath
 * @param {string[]} candidates
 * @returns {void}
 */
function addPackageScopeCandidates(filePath, candidates) {
  let dir = dirname(filePath);
  for (let depth = 0; depth < 6; depth += 1) {
    if (dirname(dir).endsWith(join('node_modules', '@deepseek-ai'))) {
      candidates.push(join(dirname(dir), 'dsh-web-app'));
      break;
    }
    const sourceWebApp = join(dir, 'packages', 'bundle', 'web-app');
    if (existsSync(join(sourceWebApp, 'presets', 'ptc.patch.yml'))) {
      candidates.push(sourceWebApp);
      break;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
}

/**
 * 收集本机已安装的私有 DSH 运行时（`$ASSISTANT_HOME/runtimes/*`）中的 `dsh-web-app` 候选路径。
 * @param {string[]} candidates
 * @returns {void}
 */
function collectPrivateRuntimeCandidates(candidates) {
  const assistantHome = process.env.ASSISTANT_HOME?.trim()
    || (process.env.HOME ? join(process.env.HOME, '.dsh-assistant') : '');
  if (!assistantHome) return;
  const runtimesDir = join(assistantHome, 'runtimes');
  for (const entry of safeReaddir(runtimesDir).sort()) {
    if (entry.startsWith('.')) continue;
    const runtimeRoot = join(runtimesDir, entry);
    candidates.push(join(runtimeRoot, 'node_modules', '@deepseek-ai', 'dsh-web-app'));
    const pnpmDir = join(runtimeRoot, 'node_modules', '.pnpm');
    for (const pkg of safeReaddir(pnpmDir)) {
      if (pkg.startsWith('@deepseek-ai+dsh-web-app@') || pkg.startsWith('@deepseek-ai+dsh@')) {
        candidates.push(join(pnpmDir, pkg, 'node_modules', '@deepseek-ai', 'dsh-web-app'));
      }
    }
  }
}

/**
 * 找 `dsh-web-app` 包目录。找不到就报错并给出明确的解决方式，不做猜测。
 *
 * 定位顺序（与 DSH 自己的模块解析一致：先显式指定、再安装目录与私有运行时）：
 *  1. 显式 `--web-app` / `DSH_WEB_APP_DIR` / `DSH_INSTALL_ROOT` / `DSH_SOURCE_DIR`（必须与基线一致）；
 *  2. `dsh` 可执行文件所属安装树（npm 全局符号链接、pnpm shim 的 `NODE_PATH`/`cmd-shim-target`、源码树）；
 *  3. pnpm 全局 store 里的 `@deepseek-ai+dsh-web-app@*`；
 *  4. 本机已安装的私有 DSH 运行时（`$ASSISTANT_HOME/runtimes/*`）；
 *  5. 桌面解包目录（`app.asar.unpacked` 与旧的 `app` 布局）。
 * 自动发现时**只接受与基线版本一致的那一份**：同机常同时存在多个 DSH 版本，混用会让
 * 快照与 patch 的依据不一致。
 * @param {string | undefined} explicit
 * @returns {string}
 */
function locateWebApp(explicit) {
  /** @param {string} dir */
  const usable = (dir) => dir !== '' && existsSync(join(dir, 'presets', 'ptc.patch.yml'));
  /** @param {string} dir @returns {string | undefined} */
  const versionOf = (dir) => {
    const manifest = readPackageJson(join(dir, 'package.json'));
    return typeof manifest?.version === 'string' ? manifest.version : undefined;
  };
  if (explicit !== undefined) {
    const candidate = resolve(explicit);
    if (!usable(candidate)) throw new Error('--web-app 指向的目录里没有 presets/ptc.patch.yml：' + candidate);
    return candidate;
  }

  /** @type {string[]} */
  const candidates = [];
  if (process.env.DSH_INSTALL_ROOT) candidates.push(join(process.env.DSH_INSTALL_ROOT, 'node_modules', '@deepseek-ai', 'dsh-web-app'));
  if (process.env.DSH_SOURCE_DIR) candidates.push(join(process.env.DSH_SOURCE_DIR, 'packages', 'bundle', 'web-app'));
  candidates.push(join(repoRoot, 'node_modules', '@deepseek-ai', 'dsh-web-app'));

  // `dsh` shim / 符号链接里写死的线索就是"DSH 自己怎么找插件"的答案。
  /** @type {string[]} */
  const shimPaths = [];
  /** @type {string | undefined} */
  let appImageShim;
  try {
    const shim = execFileSync('sh', ['-c', 'command -v dsh'], { encoding: 'utf8' }).trim();
    if (shim !== '') {
      const real = safeRealpath(shim);
      if (isAppImageWrapper(real) || isAppImageWrapper(shim)) {
        appImageShim = shim;
      } else {
        addPackageScopeCandidates(real, candidates);
        addPackageScopeCandidates(shim, candidates);
        const text = readFileSync(real, 'utf8');
        for (const match of text.matchAll(/NODE_PATH=(?:'([^']+)'|"([^"]+)")/gu)) {
          shimPaths.push(...(match[1] ?? match[2]).split(':'));
        }
        const target = /# cmd-shim-target=(.+)$/mu.exec(text)?.[1]?.trim();
        if (target) {
          const resolvedTarget = safeRealpath(resolve(dirname(real), target));
          addPackageScopeCandidates(resolvedTarget, candidates);
          shimPaths.push(join(dirname(resolvedTarget), '..'));
        }
        shimPaths.push(
          join(dirname(real), 'node_modules'),
          join(dirname(real), '..', 'node_modules'),
          join(dirname(real), '..', 'lib', 'node_modules'),
          join(dirname(real), '..', '..', 'node_modules')
        );
      }
    }
  } catch {
    /* 没有 dsh 就继续用其它线索 */
  }
  if (process.env.NODE_PATH) shimPaths.push(...process.env.NODE_PATH.split(':'));
  for (const dir of shimPaths) candidates.push(join(dir, '@deepseek-ai', 'dsh-web-app'));

  // pnpm 全局 store 兜底：<pnpm home>/global/*/*/node_modules/.pnpm/@deepseek-ai+dsh-web-app@*/node_modules/@deepseek-ai/dsh-web-app
  for (const pnpmHome of [process.env.PNPM_HOME, process.env.HOME ? join(process.env.HOME, '.local', 'share', 'pnpm') : '']) {
    if (!pnpmHome) continue;
    for (const globalRoot of safeReaddir(join(pnpmHome, 'global'))) {
      for (const store of safeReaddir(join(pnpmHome, 'global', globalRoot))) {
        const modules = join(pnpmHome, 'global', globalRoot, store, 'node_modules', '.pnpm');
        for (const entry of safeReaddir(modules)) {
          if (entry.startsWith('@deepseek-ai+dsh-web-app@')) candidates.push(join(modules, entry, 'node_modules', '@deepseek-ai', 'dsh-web-app'));
        }
      }
    }
  }

  // 本机已安装的私有 DSH 运行时（$ASSISTANT_HOME/runtimes/*）。
  collectPrivateRuntimeCandidates(candidates);

  // 桌面解包目录兜底：resources/app.asar.unpacked/dsh 与旧布局 resources/app/dsh。
  if (process.env.HOME) {
    const desktopRoot = join(process.env.HOME, '.local', 'opt', 'deepseek-harness');
    for (const layout of [join('current', 'resources', 'app.asar.unpacked', 'dsh'), join('resources', 'app', 'dsh')]) {
      candidates.push(join(desktopRoot, layout, 'node_modules', '@deepseek-ai', 'dsh-web-app'));
    }
  }

  /** @type {{ dir: string, version: string | undefined }[]} */
  const found = [];
  for (const candidate of [...new Set(candidates)].filter(usable)) {
    found.push({ dir: candidate, version: versionOf(candidate) });
  }
  const matched = found.find((entry) => entry.version === BASELINE_VERSION);
  if (matched !== undefined) return matched.dir;
  throw new Error([
    '找不到 dsh-web-app@' + BASELINE_VERSION + '（接口基线见 docs/design/native-im-architecture.md）。',
    ...(appImageShim
      ? ['检测到 PATH 中的 dsh（' + appImageShim + '）是桌面 AppImage 包装脚本（运行期临时挂载 FUSE，不包含持久可读取的 dsh-web-app 目录）。']
      : []),
    '可选解决方式：',
    '  1. 显式指定 dsh-web-app 目录：node deploy/gen-preset.mjs --check --web-app /path/to/dsh-web-app（或设置 DSH_WEB_APP_DIR / DSH_SOURCE_DIR）',
    '  2. 指定私有 DSH 运行时目录：node deploy/gen-preset.mjs --check --runtime-root /path/to/runtime（或设置 DSH_RUNTIME_ROOT）',
    '  3. 安装匹配版本的全局 DSH：pnpm add -g @deepseek-ai/dsh@' + BASELINE_VERSION,
    '已找到的位置与版本：\n  ' + (found.length === 0
      ? '（没有可用目录）'
      : found.map((entry) => dsh_web_app_note(entry)).join('\n  '))
  ].join('\n'));
}

/**
 * 找**指定那份 DSH 可执行文件**所属安装树里的 `dsh-web-app`。
 *
 * 为什么不能直接用 `locateWebApp()` 的自动发现：那会挑"机器上任意一份版本匹配的 dsh-web-app"，
 * 于是可能用 A 的 preset 校验、却用 B 去安装/运行（reviewer 的 #1）。
 * 这里只认 `dshBin` 自己的线索：
 *  1. 可执行文件直接在 `node_modules/@deepseek-ai/dsh/` 下（桌面随包构建、直接 node 调用都属这类）；
 *  2. shim 脚本里写死的 `NODE_PATH` / `# cmd-shim-target=` / `dsh_runtime=`（pnpm、harness 自己的启动器）；
 *  3. 可执行文件同级的 `node_modules` 与上一级 `node_modules`。
 * 全部候选都要求版本等于基线，找不到就报错并列出找到的版本。
 * @param {string | undefined} dshBin
 * @returns {string}
 */
function locateWebAppForBin(dshBin) {
  if (typeof dshBin !== 'string' || dshBin.trim() === '') {
    throw new Error('需要 --dsh-bin <dsh 可执行文件> 或环境变量 DSH_BIN，才能定位"这一份" DSH 的 dsh-web-app');
  }
  const bin = resolve(dshBin.trim());
  if (!existsSync(bin)) throw new Error('--dsh-bin 指向的文件不存在：' + bin);
  const real = safeRealpath(bin);

  if (isAppImageWrapper(real) || isAppImageWrapper(bin)) {
    throw new Error([
      'DSH_BIN=' + bin + ' 是桌面 AppImage 包装脚本（运行期通过 FUSE 临时挂载），无法提供持久的同树 dsh-web-app@' + BASELINE_VERSION + ' 目录，也不能直接作为受管服务运行时。',
      '请改用以下方式之一：',
      '  1. 仅做 preset 校验：node deploy/gen-preset.mjs --check --web-app /path/to/dsh-web-app',
      '  2. 使用私有运行时：node deploy/gen-preset.mjs --check --runtime-root /path/to/runtime（安装请使用 dsh-assistant install）',
      '  3. 安装标准 npm/pnpm 全局 DSH：pnpm add -g @deepseek-ai/dsh@' + BASELINE_VERSION
    ].join('\n'));
  }

  /** @param {string} dir */
  const usable = (dir) => dir !== '' && existsSync(join(dir, 'presets', 'ptc.patch.yml'));
  /** @param {string} dir @returns {string | undefined} */
  const versionOf = (dir) => {
    const manifest = readPackageJson(join(dir, 'package.json'));
    return typeof manifest?.version === 'string' ? manifest.version : undefined;
  };

  /** @type {string[]} */
  const candidates = [];
  // 1. 可执行文件就在 @deepseek-ai/dsh 包内或源码工作树内：向上找到同树 dsh-web-app。
  addPackageScopeCandidates(real, candidates);
  addPackageScopeCandidates(bin, candidates);
  // 2. 从脚本内容里读"DSH 自己怎么找插件"。
  /** @type {string[]} */
  const searchPaths = [];
  try {
    const text = readFileSync(real, 'utf8');
    for (const match of text.matchAll(/NODE_PATH=(?:'([^']+)'|"([^"]+)")/gu)) {
      searchPaths.push(...(match[1] ?? match[2]).split(':'));
    }
    const target = /# cmd-shim-target=(.+)$/mu.exec(text)?.[1]?.trim();
    if (target) {
      const resolvedTarget = safeRealpath(resolve(dirname(real), target));
      addPackageScopeCandidates(resolvedTarget, candidates);
      searchPaths.push(join(dirname(resolvedTarget), '..'));
    }
    const runtime = /dsh_runtime="?\$\{?HOME\}?([^"\s]+)"?/u.exec(text)?.[1]
      ?? /dsh_runtime="([^"]+)"/u.exec(text)?.[1]
      ?? /dsh_runtime=(\S+)/u.exec(text)?.[1];
    if (runtime) searchPaths.push(runtime.replace(/^\$HOME/u, process.env.HOME ?? ''));
  } catch {
    /* 不是文本脚本（例如 ELF）：用路径线索就够 */
  }
  // 2b. shell 包装脚本（如 ~/.local/bin/dsh-desktop-cli → <版本>/resources/runtime/cli/bin/dsh）：
  //     它把 Electron 随包挂在 <resources>/app.asar.unpacked/dsh，脚本里没有 NODE_PATH。
  //     沿脚本所在目录向上找 app.asar.unpacked/dsh / app.asar/dsh（resources 通常在上 3 层内）。
  try {
    const text = readFileSync(real, 'utf8');
    if (text.includes('app.asar')) {
      let dir = dirname(real);
      for (let depth = 0; depth < 8; depth += 1) {
        candidates.push(join(dir, 'app.asar.unpacked', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-web-app'));
        candidates.push(join(dir, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-web-app'));
        const parent = dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
    }
  } catch {
    /* 读不了脚本就只靠路径线索 */
  }
  // 3. 可执行文件同级与上两级的 node_modules（含 npm 全局 ../lib/node_modules）。
  searchPaths.push(
    join(dirname(real), 'node_modules'),
    join(dirname(real), '..', 'node_modules'),
    join(dirname(real), '..', 'lib', 'node_modules'),
    join(dirname(real), '..', '..', 'node_modules')
  );
  for (const dir of searchPaths) candidates.push(join(dir, '@deepseek-ai', 'dsh-web-app'));

  /** @type {{ dir: string, version: string | undefined }[]} */
  const found = [];
  for (const candidate of [...new Set(candidates)].filter(usable)) {
    found.push({ dir: candidate, version: versionOf(candidate) });
  }
  const matched = found.find((entry) => entry.version === BASELINE_VERSION);
  if (matched !== undefined) return matched.dir;
  throw new Error([
    'DSH_BIN=' + bin + ' 所属安装树里没有 dsh-web-app@' + BASELINE_VERSION + '（接口基线）。',
    '安装、校验与运行必须用同一份 DSH：把 DSH_BIN 指向匹配版本的 dsh，或使用 --web-app / --runtime-root，或先升级全局 dsh：',
    '  pnpm add -g @deepseek-ai/dsh@' + BASELINE_VERSION,
    '该可执行文件附近找到的候选：\n  ' + (found.length === 0
      ? '（没有 dsh-web-app 目录）'
      : found.map((entry) => dsh_web_app_note(entry)).join('\n  '))
  ].join('\n'));
}

/**
 * 仅在指定的私有 DSH 运行时根目录内定位 `dsh-web-app`，禁止跨树或全局拼凑。
 * @param {string} runtimeRoot
 * @returns {string}
 */
function locateWebAppForRuntimeRoot(runtimeRoot) {
  const resolvedRoot = resolve(runtimeRoot.trim());
  if (!existsSync(resolvedRoot)) {
    throw new Error('--runtime-root 指向的目录不存在：' + resolvedRoot);
  }
  const realRoot = safeRealpath(resolvedRoot);
  /** @param {string} dir */
  const usable = (dir) => dir !== '' && existsSync(join(dir, 'presets', 'ptc.patch.yml'));
  /** @param {string} dir @returns {string | undefined} */
  const versionOf = (dir) => {
    const manifest = readPackageJson(join(dir, 'package.json'));
    return typeof manifest?.version === 'string' ? manifest.version : undefined;
  };
  /** @type {string[]} */
  const candidates = [
    join(resolvedRoot, 'node_modules', '@deepseek-ai', 'dsh-web-app')
  ];
  const pnpmDir = join(resolvedRoot, 'node_modules', '.pnpm');
  for (const entry of safeReaddir(pnpmDir)) {
    if (entry.startsWith('@deepseek-ai+dsh-web-app@') || entry.startsWith('@deepseek-ai+dsh@')) {
      candidates.push(join(pnpmDir, entry, 'node_modules', '@deepseek-ai', 'dsh-web-app'));
    }
  }
  /** @type {{ dir: string, version: string | undefined, inside: boolean }[]} */
  const found = [];
  for (const candidate of [...new Set(candidates)].filter(usable)) {
    const realCandidate = safeRealpath(candidate);
    found.push({
      dir: candidate,
      version: versionOf(candidate),
      inside: isInside(realRoot, realCandidate)
    });
  }
  const escaped = found.find((entry) => !entry.inside);
  if (escaped !== undefined && found.every((entry) => !entry.inside)) {
    throw new Error('私有运行时 ' + resolvedRoot + ' 中的 dsh-web-app 指向树外路径（禁止跨树/全局拼凑）：' + safeRealpath(escaped.dir));
  }
  const matched = found.find((entry) => entry.inside && entry.version === BASELINE_VERSION);
  if (matched !== undefined) return matched.dir;
  throw new Error([
    '私有运行时 ' + resolvedRoot + ' 内没有同树的 dsh-web-app@' + BASELINE_VERSION + '（禁止跨树或全局拼凑）。',
    '该运行时内找到的候选：\n  ' + (found.length === 0
      ? '（没有 dsh-web-app 目录）'
      : found.map((entry) => dsh_web_app_note(entry) + (entry.inside ? '' : '（树外链接）')).join('\n  '))
  ].join('\n'));
}

/**
 * @param {string} path
 * @returns {string}
 */
function safeRealpath(path) {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/**
 * @param {{ dir: string, version: string | undefined }} entry
 * @returns {string}
 */
function dsh_web_app_note(entry) {
  return (entry.version ?? '版本未知') + '：' + entry.dir;
}

/**
 * @param {string} dir
 * @returns {string[]}
 */
function safeReaddir(dir) {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/**
 * 找到 `- id: <id>` 起始行，返回其缩进与块结束位置（下一条同缩进的 `- id:` 或文件尾）。
 * @param {string[]} lines
 * @param {string} id
 * @returns {{ start: number, end: number, indent: string }}
 */
function findBlock(lines, id) {
  const pattern = new RegExp('^(\\s*)- id: ' + id.replaceAll(/[.*+?^\${}()|[\]\\]/gu, '\\$&') + '$', 'u');
  const start = lines.findIndex((line) => pattern.test(line));
  if (start < 0) throw new Error('源文件里没有 "- id: ' + id + '"，无法按预期生成');
  const indent = /** @type {RegExpExecArray} */ (pattern.exec(lines[start]))[1];
  let end = lines.length;
  const nextItem = new RegExp('^' + indent + '- id: ', 'u');
  for (let index = start + 1; index < lines.length; index += 1) {
    if (nextItem.test(lines[index])) {
      end = index;
      break;
    }
  }
  return { start, end, indent };
}

/**
 * 对源文本做一处修改：tool-ask-user → timed/60。
 * @param {string} source
 * @returns {string}
 */
function transform(source) {
  const lines = source.split('\n');
  let hits = 0;

  {
    const block = findBlock(lines, 'tool-ask-user');
    const blockLines = lines.slice(block.start, block.end);
    const nameIndex = blockLines.findIndex((line) => /^\s*name: '@deepseek-ai\/dsh-tool-ask-user'$/u.test(line));
    if (nameIndex < 0) throw new Error('tool-ask-user 块的 name 行不匹配预期，拒绝生成');
    if (blockLines.some((line) => /^\s*config:/u.test(line))) {
      throw new Error('tool-ask-user 块已经带 config，生成器的"插入 config"假设失效，请人工确认');
    }
    const indent = /^(\s*)/u.exec(blockLines[nameIndex])?.[1] ?? '';
    lines.splice(block.start + nameIndex + 1, 0, indent + 'config:', indent + '  mode: timed', indent + '  timeout: 60');
    hits += 1;
  }

  if (hits !== 1) throw new Error('生成器只命中 ' + hits + ' 处修改（期望 1 处）');
  // Web 已插入 PTC 预设，助手只覆盖该行。再次 insert 会注册两个相同 ID。
  const start = lines.indexOf('    - id: preset-ptc');
  if (lines[start - 1] !== '- insert:' || lines[start + 2] !== '      config:' ||
      lines.slice(start + 3).some(line => line.trim() && !line.startsWith('        ') && !line.trimStart().startsWith('#')))
    throw new Error('上游 PTC 预设布局已变化，请核对覆盖范围');
  return ['- id: preset-ptc', '  config:', ...lines.slice(start + 3)].join('\n');
}

/**
 * 校验生成结果本身：能被 YAML 解析，除允许的提问配置差异外与目标上游完全一致。
 * @param {string} text
 * @param {string} sourceText
 * @returns {void}
 */
function validateGenerated(text, sourceText) {
  const entries = /** @type {any[]} */ (yaml.load(text, { schema: EXPRESSION_SCHEMA }));
  if (!Array.isArray(entries) || entries.length !== 1) throw new Error('生成结果必须只有一个 preset-ptc 覆盖行');
  const preset = entries[0];
  if (preset.id !== 'preset-ptc') throw new Error('生成结果里没有 preset-ptc 行');
  const config = preset.config;
  if (!config || config.id !== 'ptc') throw new Error('preset-ptc 缺少 config.id: ptc');
  const plugins = config.plugins;
  if (!Array.isArray(plugins)) throw new Error('preset-ptc 缺少 config.plugins');
  const sourceEntries = /** @type {any[]} */ (yaml.load(sourceText, { schema: EXPRESSION_SCHEMA }));
  const sourcePreset = sourceEntries?.flatMap((row) => row.insert ?? []).find((row) => row.id === 'preset-ptc');
  if (!sourcePreset?.config || !Array.isArray(sourcePreset.config.plugins)) throw new Error('上游 ptc.patch.yml 缺少 preset-ptc 定义');
  const sourceConfig = sourcePreset.config;
  for (const [key, value] of Object.entries(sourceConfig)) {
    if (key === 'plugins') continue;
    if (JSON.stringify(config[key]) !== JSON.stringify(value)) throw new Error('preset-ptc 的 config.' + key + ' 与上游不一致');
  }
  for (const key of Object.keys(config)) if (!Object.hasOwn(sourceConfig, key)) throw new Error('preset-ptc 多出 config.' + key);
  if (plugins.length !== sourceConfig.plugins.length) throw new Error('preset-ptc 插件数量与上游不一致');
  for (const [index, sourcePlugin] of sourceConfig.plugins.entries()) {
    const plugin = plugins[index];
    if (plugin?.id !== sourcePlugin.id || plugin?.name !== sourcePlugin.name)
      throw new Error('preset-ptc 插件顺序或名称与上游不一致：' + String(sourcePlugin.id));
    if (sourcePlugin.id === 'tool-ask-user') {
      if (plugin.config?.mode !== 'timed' || plugin.config?.timeout !== 60)
        throw new Error('tool-ask-user 未改成 timed/60');
      const { config: _askConfig, ...rest } = plugin;
      const { config: _sourceAskConfig, ...sourceRest } = sourcePlugin;
      if (JSON.stringify(rest) !== JSON.stringify(sourceRest)) throw new Error('tool-ask-user 除 timed/60 外与上游不一致');
    } else if (JSON.stringify(plugin) !== JSON.stringify(sourcePlugin)) {
      throw new Error('preset-ptc 的 ' + String(sourcePlugin.id) + ' 与上游不一致');
    }
  }
  const byId = new Map(plugins.map((plugin) => [plugin.id, plugin]));
  if (!byId.has('persona')) throw new Error('生成结果缺少上游 persona');
  if (!byId.has('tool-registry-ptc')) throw new Error('生成结果缺少 PTC 注册器');
  if (plugins.filter((plugin) => plugin.id === 'tool-registry-ptc').length !== 1) throw new Error('生成结果存在重复 PTC 注册器');
  if (byId.get('tool-cua')?.config?.exposedTool !== 'cua') throw new Error('tool-cua 未保留 PTC 暴露名 cua');
  if (!byId.has('tool-cordis')) throw new Error('生成结果缺少 tool-cordis');
  if (!byId.get('tool-plugin-manager') || !byId.get('tool-plugin-market'))
    throw new Error('生成结果缺少插件管理工具的上游声明');
  for (const required of ['tool-bash', 'tool-fs', 'tool-skill', 'tool-schedule', 'tool-goal', 'tool-web', 'present', 'agent-instructions', 'time-context']) {
    if (!byId.has(required)) throw new Error('生成结果缺少 ' + required + '，preset 快照不完整');
  }
}

/**
 * 读一个补丁层，返回其顶层条目。
 * @param {string} file
 * @returns {any[]}
 */
function readRows(file) {
  const rows = yaml.load(readFileSync(file, 'utf8'), { schema: EXPRESSION_SCHEMA });
  if (!Array.isArray(rows)) throw new Error('补丁层不是行数组：' + file);
  return rows;
}

/**
 * 递归收集 id：`applyPatches` 的 id 表包含顶层行、group 行内部的 `- id:`，以及 `insert:` 插入的条目。
 * @param {any} row
 * @param {Set<string>} into
 * @returns {void}
 */
function collectIds(row, into) {
  if (typeof row?.id === 'string') into.add(row.id);
  if (row?.group === true && Array.isArray(row.config)) for (const child of row.config) collectIds(child, into);
  if (Array.isArray(row?.insert)) for (const child of row.insert) collectIds(child, into);
}

/**
 * 核对本 bundle 的引用：覆盖的 id 必须在宿主层里存在，插入的包必须在工作区里存在。
 *
 * 覆盖行找不到 id 时 `applyPatches` 只告警并跳过，等于"补丁悄悄失效"；DSH 升级改名后
 * 这正是最容易静默退化的地方（例如 webserver 改名 → loopback 固定与 openBrowser: false 失效）。
 *
 * @param {any[]} hostRows 按 Base、Web 清单顺序解析的宿主补丁行
 * @returns {{ missingRows: string[], missingPackages: string[] }}
 */
function validateReferences(hostRows) {
  const closure=localPackageClosure(join(repoRoot,'packages/assistant-bundle'));
  const ownLayers=closure.packages.flatMap(row=>{const patch=row.manifest.dsh?.bundle?.patch;return (Array.isArray(patch) ? patch : typeof patch==='string' ? [patch]:[]).map(file=>join(row.source,file));});
  const bundleRows=ownLayers.flatMap(readRows);
  const inserted = new Set();
  const sourceById=new Map();
  for (const row of bundleRows) {
    for (const child of row?.insert ?? []) if (typeof child?.id === 'string') {
      if(sourceById.has(child.id))throw new Error('插件行重复插入：'+child.id);
      if(!child.id.startsWith('assistant-') && !child.id.startsWith('channel-') && !child.id.startsWith('preset-'))throw new Error('自有插件行命名空间无效：'+child.id);
      sourceById.set(child.id,true);inserted.add(child.id);
    }
  }
  const overrides = bundleRows.filter((row) => row?.insert === undefined && typeof row?.id === 'string' && !inserted.has(row.id));

  // The IM dependency is installed in the Profile *after* preset generation.
  // Its real version, IDs and names are verified by profile-preflight after install.
  const catalog = JSON.parse(readFileSync(join(here,'plugin-catalog.json'),'utf8'));
  const known = new Set(catalog.nativeIm.map((/** @type {any} */ row) => row.id));
  for (const row of hostRows) collectIds(row, known);
  const missingRows = overrides.filter((row) => !known.has(row.id) && !inserted.has(row.id)).map((row) => row.id);

  /** @type {string[]} */
  const missingPackages = [];
  for (const row of bundleRows) {
    for (const child of row?.insert ?? []) {
      const name = child?.name;
      if (typeof name !== 'string' || !name.startsWith('@junjiangao/')) continue;
      const [scope, packageName, ...subpath] = name.split('/');
      const packageDir = join(repoRoot, 'packages', packageName ?? '');
      const manifest = readPackageJson(join(packageDir, 'package.json'));
      const target = subpath.length === 0 ? manifest?.exports?.['.'] ?? manifest?.main : manifest?.exports?.['./' + subpath.join('/')];
      if (manifest?.name !== scope + '/' + packageName ||
        (typeof target !== 'string' || !existsSync(join(packageDir, target)))) {
        missingPackages.push(name + '（' + packageDir + ' 未声明对应包或导出）');
      }
    }
  }
  return { missingRows, missingPackages };
}

/**
 * Match DSH app-boot/profile.ts bundlePatchFiles + bundlePatchPaths:
 * the manifest, not a list of familiar filenames, selects the host rows.
 * @param {string} dir @returns {string[]}
 */
function declaredLayers(dir) {
  const patch = readPackageJson(join(dir, 'package.json'))?.dsh?.bundle?.patch;
  const files = typeof patch === 'string' ? [patch] : patch;
  if (!Array.isArray(files) || !files.length || !files.every(file => typeof file === 'string' && file)) {
    throw new Error('无有效 dsh.bundle.patch 声明：' + dir);
  }
  return files.map(file => {
    const path = join(dir, file);
    if (!existsSync(path)) throw new Error('缺少 DSH Bundle 声明的补丁：' + path);
    return path;
  });
}

// 同树校验：dsh-web-app 与兄弟包 dsh-base 必须来自同一棵树（安装树或源码 worktree）。
// 只做这一件事的 --print-web-app 分支不校验（它返回的是目录，调用方自己会再查）。
const options = parseArgs(process.argv.slice(2));
// --print-web-app：只解析"这一份 DSH"的安装树，供 install.sh 与校验共用同一份 DSH（reviewer #1）。
if (options.printWebApp) {
  try {
    const printed = typeof options.runtimeRoot === 'string' && options.runtimeRoot.trim() !== ''
      ? locateWebAppForRuntimeRoot(options.runtimeRoot)
      : locateWebAppForBin(options.dshBin);
    process.stdout.write(printed + '\n');
    process.exit(0);
  } catch (error) {
    process.stderr.write((error instanceof Error ? error.message : String(error)) + '\n');
    process.exit(1);
  }
}
/**
 * 选哪一棵 dsh-web-app：
 *  - 显式 `--web-app` 优先；
 *  - 其次若给了 `--runtime-root` / `DSH_RUNTIME_ROOT`，只认该私有运行时安装树内部；
 *  - 否则若给了 `DSH_BIN`（环境变量或 `--dsh-bin`），**只认它自己的安装树**——安装、校验、运行必须同一份；
 *    这里不静默回退到其它匹配版本的目录，配置错误就应该失败。
 *  - 都没有才用自动发现（CI / 纯校验场景）。
 * @param {Options} options
 * @returns {string}
 */
function resolveWebApp(options) {
  if (options.webApp !== undefined) return locateWebApp(options.webApp);
  if (typeof options.runtimeRoot === 'string' && options.runtimeRoot.trim() !== '') {
    return locateWebAppForRuntimeRoot(options.runtimeRoot);
  }
  if (typeof options.dshBin === 'string' && options.dshBin.trim() !== '') return locateWebAppForBin(options.dshBin);
  return locateWebApp(undefined);
}

/** @type {string} */
let webApp;
/** @type {string[]} */
let layers;
try {
  webApp = resolveWebApp(options);
  // 安装与升级会传 --web-app 或 --runtime-root；显式路径只指定位置，不能改变基线或生成另一版快照。
  // 源码树里兄弟目录叫 base，npm/pnpm 里叫 dsh-base，跨树链接会让快照与运行的 DSH 不是同一份。
  // 这里记下校验过的 baseDir：后面收集宿主 row 必须用它，不能再硬拼 "dsh-base"（源码树里叫 base）。
  const installTree = verifyInstallTree({
    webAppDir: webApp,
    expectedVersion: BASELINE_VERSION
  });
  if (typeof options.runtimeRoot === 'string' && options.runtimeRoot.trim() !== '') {
    const realRuntime = safeRealpath(resolve(options.runtimeRoot.trim()));
    if (!isInside(realRuntime, installTree.webAppReal) || !isInside(realRuntime, installTree.baseReal)) {
      throw new Error([
        '私有运行时校验失败：Web 或 Base 超出运行时根目录（禁止跨树/全局拼凑）：',
        '  runtimeRoot -> ' + realRuntime,
        '  dsh-web-app -> ' + installTree.webAppReal,
        '  dsh-base    -> ' + installTree.baseReal
      ].join('\n'));
    }
  }
  const webLayers = declaredLayers(webApp);
  if (!webLayers.includes(join(webApp, 'presets', 'ptc.patch.yml'))) {
    throw new Error('当前 Web Bundle 未声明 PTC preset');
  }
  layers = [...declaredLayers(installTree.baseDir), ...webLayers];
} catch (error) {
  // 安装树定位/同树校验失败是配置问题，不该甩一屏栈：给一句人话 + 退出码即可。
  process.stderr.write((error instanceof Error ? error.message : String(error)) + '\n');
  process.exit(1);
}
const sourcePath = join(webApp, 'presets', 'ptc.patch.yml');
const source = readFileSync(sourcePath, 'utf8');
const version = JSON.parse(readFileSync(join(webApp, 'package.json'), 'utf8')).version;
const generated = [
  '# 由 deploy/gen-preset.mjs 生成，请勿手工编辑。',
  '# 源：@deepseek-ai/dsh-web-app@' + version + '/presets/ptc.patch.yml',
  '# 上游 Copyright (c) 2026 DeepSeek，MIT；许可见包内 THIRD_PARTY_NOTICES.md。',
  '# 一处修改：tool-ask-user 改 timed/60；其余内容（含 persona、PTC 注册器与插件管理工具条件）与上游一致。',
  '# 升级 DSH 后重跑并看 diff：更改的是"官方能力快照"本身。',
  '',
  transform(source)
].join('\n');

validateGenerated(generated, source);
// Parse every declared host layer before writing even a local plugin bundle.
const hostRows = layers.flatMap(readRows);
generatePluginBundles({check:options.check});
const { missingRows, missingPackages } = validateReferences(hostRows);
const missing = [...missingRows, ...missingPackages];

if (missing.length > 0) {
  process.stderr.write('⚠️  本 bundle 引用的 ' + String(missing.length) + ' 项在当前安装（' + webApp + '）里找不到：\n  ' + missing.join('\n  ') + '\n');
  process.stderr.write('   不存在的 row id 只会让该覆盖被跳过（profile 不会崩），但"补丁悄悄失效"正是升级时最难查的问题；\n');
  process.stderr.write('   升级 DSH 后请对照更新 packages/assistant-bundle/cordis.patch.yml（--strict 可让这项检查失败）。\n');
  if (options.strict) process.exit(1);
}

if (options.check) {
  if (!existsSync(outputPath)) {
    process.stderr.write('缺少生成文件：' + outputPath + '；先跑 node deploy/gen-preset.mjs\n');
    process.exit(1);
  }
  const coreOutput=join(repoRoot,'packages/assistant-core-bundle/generated/preset-standard.patch.yml');
  if(!existsSync(coreOutput) || readFileSync(coreOutput,'utf8')!==generated)throw new Error('基础组合 preset 快照过期：'+coreOutput);
  const current = readFileSync(outputPath, 'utf8');
  if (current !== generated) {
    const currentLines = current.split('\n');
    const nextLines = generated.split('\n');
    const index = currentLines.findIndex((line, position) => line !== nextLines[position]);
    process.stderr.write('生成文件已过期（第一处差异在第 ' + String(index + 1) + ' 行）：\n');
    process.stderr.write('  当前：' + JSON.stringify(currentLines[index] ?? '') + '\n');
    process.stderr.write('  期望：' + JSON.stringify(nextLines[index] ?? '') + '\n');
    process.stderr.write('跑 node deploy/gen-preset.mjs 更新后看 diff。\n');
    process.exit(1);
  }
  if (missing.length > 0) {
    process.stderr.write('--check 同时要求本 bundle 的引用全部命中；见上面的清单。\n');
    process.exit(1);
  }
  process.stdout.write('preset 快照（dsh-web-app@' + version + '：' + webApp + '）与 row 引用核对均通过。\n');
  process.exit(0);
}

mkdirSync(dirname(outputPath), { recursive: true });
writeFileSync(outputPath, generated, 'utf8');
const coreOutput=join(repoRoot,'packages/assistant-core-bundle/generated/preset-standard.patch.yml');
mkdirSync(dirname(coreOutput),{recursive:true});writeFileSync(coreOutput,generated,'utf8');
process.stdout.write('已写入 ' + outputPath + '（dsh-web-app@' + version + '：' + webApp + '）\n');
