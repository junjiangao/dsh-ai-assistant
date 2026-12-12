import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * deploy/upgrade.sh 的沙盒：临时目录 + 假命令（pnpm/npm/systemctl/git/dsh）。
 *
 * 为什么要假命令：升级脚本的价值在**顺序与失败保护**（先停服务再换包、失败不拉起、验收看新心跳），
 * 这些只能用"记录每次调用的假命令 + 可控的失败开关"来断言。真实 pnpm/npm/git 的行为不在本测试范围内。
 *
 * 布局：
 *   root/bin/                 假命令（PATH 第一位）
 *   root/repo/                仓库副本：真实的 deploy/upgrade.sh 与 deploy/upgrade-lib.mjs，
 *                             install.sh / gen-preset.mjs / bin/doctor.sh 换成记录型 stub
 *   root/home/                助理数据根（--home）
 *   root/config/              XDG_CONFIG_HOME（单元文件在这里）
 *   root/state/               可变状态：dsh 版本、生效单元状态、失败开关
 *   root/state/commands.log   所有假命令的调用记录（含 cwd）
 */

export const BASELINE = '9.9.9';
export const OLD_VERSION = '0.0.1';

/** @param {string} path @param {string} content @param {number} [mode] */
function script(path, content, mode = 0o755) {
  writeFileSync(path, content.startsWith('#!') ? content : '#!/usr/bin/env bash\nset -uo pipefail\n' + content);
  chmodSync(path, mode);
}

/** @param {string} path @param {unknown} value */
function json(path, value) {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n');
}

/**
 * @param {object} [options]
 * @param {'pnpm'|'npm'|'source'|'unknown'} [options.kind]
 * @param {string} [options.version] 当前 dsh 版本（默认旧版本，触发安装）
 * @param {boolean} [options.running]
 * @param {'link'|'file'} [options.protocol]
 * @param {'match'|'none'|'otherdsh'|'otherhome'|'custom'} [options.unit]
 * @param {string} [options.unitExec] unit='custom' 时的 ExecStart
 * @param {string} [options.unitEnvFile] 单元里的 EnvironmentFile（用来验证 env 路径被保留）
 * @param {'fresh'|'stale'|'changed'|'extra'|'missing'|'absent'} [options.freshness]
 * @param {boolean} [options.native] 模拟 Rust 受管事务（提供 DSH_ASSISTANT_UPGRADE_TRANSACTION/PROBE）
 * @param {'fresh'|'old'|'wrongpid'} [options.heartbeat]
 * @param {{ active: string, subState: string, mainPid?: number, controlPid?: number }} [options.unitState]
 * @param {string} [options.pnpmVersion] 假 pnpm 的 --version（默认 12.25.1，助理侧要求 major >= 12）
 * @param {string} [options.sourcePnpmVersion] 源码构建那份 pnpm 的 --version（默认同 pnpmVersion）
 * @param {string} [options.npmVersion] 假 npm 的 --version（默认 12.2.3）
 * @param {boolean} [options.npmGlobal] 额外造一份 npm 全局安装（默认只给 kind='npm'）
 * @param {Record<string, string>} [options.flags] FAKE_* 开关（见假命令实现）
 * @param {Record<string, string|number>} [options.source] 源码树的假 git 状态
 */
export function makeSandbox(options = {}) {
  const root = execFileSync('mktemp', ['-d', join(tmpdir(), 'upgrade-sandbox-XXXXXX')], { encoding: 'utf8' }).trim();
  const bin = join(root, 'bin');
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  const config = join(root, 'config');
  const state = join(root, 'state');
  const fixture = join(root, 'fixture');
  const log = join(state, 'commands.log');
  const unitFile = join(config, 'systemd', 'user', 'dsh-assistant.service');
  for (const dir of [bin, repo, home, config, state, fixture, join(config, 'systemd', 'user')]) mkdirSync(dir, { recursive: true });
  writeFileSync(log, '');

  const kind = options.kind ?? 'pnpm';
  const version = options.version ?? OLD_VERSION;
  const protocol = options.protocol ?? 'file';
  const flags = options.flags ?? {};

  const pnpmRoot = join(root, 'global', 'pnpm', 'root');
  const pnpmScope = join(pnpmRoot, 'node_modules', '@deepseek-ai');
  const pnpmPkg = join(pnpmScope, 'dsh');
  const pnpmBinDir = join(root, 'global', 'pnpm', 'bin');
  const npmPrefix = join(root, 'global', 'npm');
  const npmRoot = join(npmPrefix, 'lib', 'node_modules');
  const npmScope = join(npmRoot, '@deepseek-ai');
  const npmPkg = join(npmScope, 'dsh');
  const sourceDir = join(root, 'source');
  const sourcePkg = join(sourceDir, 'apps', 'cli');

  /** @param {string} dir @param {string} [pkgVersion] */
  const dshPackage = (dir, pkgVersion = version) => {
    json(join(dir, 'package.json'), { name: '@deepseek-ai/dsh', version: pkgVersion, bin: { dsh: 'lib/bin.js' } });
    mkdirSync(join(dir, 'lib'), { recursive: true });
    writeFileSync(join(dir, 'lib', 'bin.js'),
      '#!/usr/bin/env bash\nif [ "${1:-}" = "--version" ]; then cat "' + state + '/dsh-version"; exit 0; fi\nexit 0\n');
    chmodSync(join(dir, 'lib', 'bin.js'), 0o755);
  };
  /** @param {string} scopeDir @param {string} pkgName @param {string} [pkgVersion] @returns {string} */
  const bundlePackage = (scopeDir, pkgName, pkgVersion = version) => {
    const dir = join(scopeDir, pkgName.split('/').pop() ?? pkgName);
    json(join(dir, 'package.json'), { name: pkgName, version: pkgVersion });
    mkdirSync(join(dir, 'presets'), { recursive: true });
    writeFileSync(join(dir, 'presets', 'standard.patch.yml'), '- id: preset-standard\n');
    return dir;
  };

  writeFileSync(join(state, 'dsh-version'), version + '\n');
  // 冷重建走 "dsh plugin --profile assistant install"：假 dsh 要像真 install.sh 一样把
  // file: 快照按仓库内容重铺一遍（FAKE_COLD_REBUILD_NO_REFRESH=1 时故意不铺，用来验证"二次仍不一致"）。
  const refreshSnapshots = 'target="$FAKE_HOME/profiles/assistant/node_modules/@junjiangao/assistant-bundle"\n'
    + 'rm -rf "$target"; mkdir -p "$target"\n'
    + 'cp -r "$FAKE_REPO/packages/assistant-bundle/." "$target/"\n'
    + 'dep="$FAKE_HOME/profiles/assistant/node_modules/@junjiangao/channel-core"\n'
    + 'rm -rf "$dep"; mkdir -p "$dep"\n'
    + 'cp -r "$FAKE_REPO/packages/channel-core/." "$dep/"\n';
  const pluginBranch = 'if [[ " $* " == *" plugin "*" install "* ]]; then\n'
    // 用状态文件而不是环境变量：假脚本带 set -u，未设置的变量会直接报错。
    + '  if [ ! -f "$FAKE_STATE/cold-no-refresh" ]; then\n'
    + refreshSnapshots
    + '  fi\n'
    + 'fi\n';
  const pnpmVersion = options.pnpmVersion ?? '12.25.1';
  writeFileSync(join(state, 'pnpm-version'), (options.pnpmVersion ?? '12.25.1') + '\n');
  // 源码构建那份 pnpm（source 角色）默认与助理侧同版本；需要"助理侧 12 + 源码 11"两套时单独给。
  writeFileSync(join(state, 'source-pnpm-version'), (options.sourcePnpmVersion ?? pnpmVersion) + '\n');
  writeFileSync(join(state, 'npm-version'), (options.npmVersion ?? '12.2.3') + '\n');

  // pnpm 全局：shim 是脚本（带 cmd-shim-target），包与 dsh-web-app/dsh-base 同作用域。
  mkdirSync(pnpmBinDir, { recursive: true });
  dshPackage(pnpmPkg);
  bundlePackage(pnpmScope, '@deepseek-ai/dsh-web-app');
  bundlePackage(pnpmScope, '@deepseek-ai/dsh-base');
  const pnpmShim = join(pnpmBinDir, 'dsh');
  script(pnpmShim, '#! /usr/bin/env bash\n# cmd-shim-target=' + join(pnpmPkg, 'lib', 'bin.js') + '\n'
    + 'printf "dsh %s\\n" "$*" >> "' + log + '"\n'
    + 'if [ "${1:-}" = "--version" ]; then cat "' + state + '/dsh-version"; exit 0; fi\n'
    + pluginBranch + 'exit 0\n');

  // npm 全局：bin/dsh 是指向包内 bin.js 的符号链接。
  // 默认只在 npm 安装来源的沙盒里建：pnpm 安装不会在 npm 全局里留一份，两边都有会让预检
  // 判定成"双安装冲突"（那是真实存在的歧义，沙盒不该凭空造出来）。需要"双安装"场景时用
  // npmGlobal: true 显式造出来。
  if (kind === 'npm' || options.npmGlobal === true) {
    mkdirSync(join(npmPrefix, 'bin'), { recursive: true });
    dshPackage(npmPkg);
    bundlePackage(npmScope, '@deepseek-ai/dsh-web-app');
    bundlePackage(npmScope, '@deepseek-ai/dsh-base');
    symlinkSync(join(npmPkg, 'lib', 'bin.js'), join(npmPrefix, 'bin', 'dsh'));
  }

  // 源码树替身：.git 目录 + apps/cli 声明 bin.dsh。
  const sourceTreeInit = (dir) => {
    mkdirSync(join(dir, '.git'), { recursive: true });
    json(join(dir, 'package.json'), {
      private: true,
      engines: { node: options.enginesNode ?? '>=22.18.0' },
      packageManager: 'pnpm@' + (options.packageManagerVersion ?? pnpmVersion)
    });
    json(join(dir, 'apps', 'cli', 'package.json'), { name: '@deepseek-ai/dsh', version: BASELINE, bin: { dsh: 'lib/bin.js' } });
    mkdirSync(join(dir, 'apps', 'cli', 'lib'), { recursive: true });
    writeFileSync(join(dir, 'apps', 'cli', 'node_modules-marker'), '');
    json(join(dir, 'packages', 'bundle', 'web-app', 'package.json'), { name: '@deepseek-ai/dsh-web-app', version: BASELINE });
    json(join(dir, 'packages', 'bundle', 'base', 'package.json'), { name: '@deepseek-ai/dsh-base', version: BASELINE });
  };
  sourceTreeInit(sourceDir);
  writeFileSync(join(sourcePkg, 'lib', 'bin.js'),
    '#!/usr/bin/env bash\nif [ "${1:-}" = "--version" ]; then cat "' + state + '/dsh-version"; exit 0; fi\nexit 0\n');
  chmodSync(join(sourcePkg, 'lib', 'bin.js'), 0o755);

  // ── 仓库副本 ──────────────────────────────────────────────────────────────
  mkdirSync(join(repo, 'deploy', 'bin'), { recursive: true });
  mkdirSync(join(repo, '.git')); // 默认模拟 Git 源码安装；Release 用例移除此标记。
  const realDeploy = join(import.meta.dirname, '..', '..');
  for (const file of ['upgrade.sh', 'upgrade-lib.mjs', 'local-packages.mjs']) cpSync(join(realDeploy, file), join(repo, 'deploy', file));
  chmodSync(join(repo, 'deploy', 'upgrade.sh'), 0o755);
  // 使用真实只读预检，依赖取自测试仓库，独立于下面模拟缺失/补齐的 js-yaml。
  writeFileSync(join(repo, 'deploy', 'profile-preflight.mjs'),
    'import { checkProfileRows } from ' + JSON.stringify(join(realDeploy, 'profile-preflight.mjs')) + ';\n'
    + 'checkProfileRows(process.argv[2], process.argv[3]);\n');
  const bundleDir = join(repo, 'packages', 'assistant-bundle');
  json(join(bundleDir, 'package.json'), {
    name: '@junjiangao/assistant-bundle',
    version: '0.0.0',
    dependencies: { '@junjiangao/channel-core': 'file:../channel-core' }
  });
  writeFileSync(join(bundleDir, 'cordis.patch.yml'), '- id: x\n');
  json(join(bundleDir, 'generated', 'preset-standard.patch.yml'), { id: 'preset-standard' });
  writeFileSync(join(bundleDir, 'src-entry.js'), 'export {};\n');
  json(join(repo, 'packages', 'channel-core', 'package.json'), { name: '@junjiangao/channel-core', version: '0.0.0' });
  writeFileSync(join(repo, 'packages', 'channel-core', 'index.js'), 'export {};\n');
  writeFileSync(join(repo, 'pnpm-lock.yaml'), 'lockfileVersion: "9.0"\n');

  // gen-preset stub：--check 期间可以模拟"有人把服务拉起来了"，用来验证 file: 二次 add 前的门禁。
  // 真实仓库里 gen-preset 要 import js-yaml：默认视为已装好，避免每个用例都触发"补依赖"；
  // 缺依赖时的行为由专门用例（移走这个目录）覆盖。
  json(join(repo, 'node_modules', 'js-yaml', 'package.json'), { name: 'js-yaml', version: '0.0.0', main: 'index.js' });
  writeFileSync(join(repo, 'node_modules', 'js-yaml', 'index.js'), 'export default {};\n');
  writeFileSync(join(repo, 'deploy', 'gen-preset.mjs'),
    "import { appendFileSync, existsSync, writeFileSync } from 'node:fs';\n"
    + "const BASELINE_VERSION = '" + BASELINE + "';\n"
    + 'const args = process.argv.slice(2);\n'
    // 真实生成器 import js-yaml：这里同样按"仓库根有没有 node_modules/js-yaml"决定成败，
    // 让"全新 checkout 里 plan 拿不到 webapp"在沙盒里也能复现。
    + "const hasYaml = existsSync(new URL('../node_modules/js-yaml/package.json', import.meta.url));\n"
    + "if (process.env.FAKE_LOG) appendFileSync(process.env.FAKE_LOG, 'gen-preset ' + args.join(' ') + String.fromCharCode(10));\n"
    + 'if (args.includes("--print-web-app")) {\n'
    + '  if (!hasYaml && process.env.FAKE_YAML_REQUIRED === "1") { process.stderr.write("Error [ERR_MODULE_NOT_FOUND]: Cannot find package js-yaml" + String.fromCharCode(10)); process.exit(1); }\n'
    + '  if (process.env.FAKE_PRINT_WEBAPP_FAIL === "1") { process.stderr.write("生成器真实报错：dsh-web-app 结构不匹配" + String.fromCharCode(10)); process.exit(1); }\n'
    + '  const idx = args.indexOf("--dsh-bin");\n'
    + '  const bin = idx >= 0 ? String(args[idx + 1]) : String(process.env.DSH_BIN || "");\n'
    + '  process.stdout.write((bin.includes("/global/npm/") ? process.env.FAKE_NPM_WEBAPP : process.env.FAKE_WEBAPP) + "\\n");\n'
    + '  process.exit(0);\n'
    + '}\n'
    + 'if (process.env.FAKE_PRESET_FAIL === "1") { process.stderr.write("generated file is stale\\n"); process.exit(1); }\n'
    + 'if (process.env.FAKE_ACTIVATE_ON_PRESET === "1") {\n'
    + '  writeFileSync(process.env.FAKE_STATE + "/active", "active\\n");\n'
    + '  writeFileSync(process.env.FAKE_STATE + "/substate", "running\\n");\n'
    + '  writeFileSync(process.env.FAKE_STATE + "/mainpid", "8888\\n");\n'
    + '}\n'
    + 'process.stdout.write("preset ok\\n");\n');

  // install.sh stub：记录参数、按开关刷新 file: 快照、并像真实 install.sh 一样重新渲染单元。
  // 单元里带 Environment=PATH：源码模式的 unit-match 要核对"单元里的 node 就是本次构建用的那份"。
  script(join(repo, 'deploy', 'install.sh'),
    'printf "install.sh %s\n" "$*" >> "$FAKE_LOG"\n'
    + 'printf "install.sh-config ASSISTANT_CONFIG_DIR=%s\n" "${ASSISTANT_CONFIG_DIR:-}" >> "$FAKE_LOG"\n'
    + '[ "${FAKE_INSTALL_FAIL:-0}" = "1" ] && { echo "install failed" >&2; exit 1; }\n'
    + 'case "${FAKE_FRESHNESS:-fresh}" in\n'
    + '  fresh)\n'
    + refreshSnapshots
    + '    ;;\n'
    + 'esac\n'
    + 'if [ "${FAKE_INSTALL_REACTIVATE:-0}" = "1" ]; then\n'
    + '  printf "active\\n" > "$FAKE_STATE/active"; printf "running\\n" > "$FAKE_STATE/substate"; printf "777\\n" > "$FAKE_STATE/mainpid"\n'
    + 'fi\n'
    + 'if [ "${FAKE_STUB_NO_UNIT:-0}" != "1" ]; then\n'
    + '  printf "[Service]\\nExecStart=%s --profile %s\\nEnvironment=DSH_HOME=%s\\n'
    + 'Environment=ASSISTANT_HOME=%s\\nEnvironment=PATH=%s\\nEnvironmentFile=%s/env\\n" \\\n'
    + '    "${FAKE_STUB_UNIT_EXEC:-$DSH_BIN}" "${FAKE_STUB_UNIT_PROFILE:-assistant}" "${FAKE_STUB_UNIT_HOME:-$FAKE_HOME}" "${FAKE_STUB_UNIT_HOME:-$FAKE_HOME}" \\\n'
    + '    "${FAKE_UNIT_PATH:-$(dirname "$FAKE_NODE"):/usr/local/bin:/usr/bin:/bin}" \\\n'
    + '    "${ASSISTANT_CONFIG_DIR:-$FAKE_CONFIG}" > "$FAKE_UNIT"\n'
    + 'fi\n'
    + 'exit 0\n');
  // gen-preset stub：--check 期间可以模拟"有人把服务拉起来了"，用来验证 file: 二次 add 前的门禁。
  script(join(repo, 'deploy', 'bin', 'doctor.sh'),
    'printf "doctor.sh ASSISTANT_HOME=%s DSH_HOME=%s DSH_BIN=%s\n" "$ASSISTANT_HOME" "$DSH_HOME" "$DSH_BIN" >> "$FAKE_LOG"\n'
    + 'if [ "${FAKE_DOCTOR_KILL:-0}" = "1" ]; then rm -f "$FAKE_STATE/running"; printf "inactive\n" > "$FAKE_STATE/active"; printf "dead\n" > "$FAKE_STATE/substate"; printf "0\n" > "$FAKE_STATE/mainpid"; fi\n'
    + 'if [ "${FAKE_DOCTOR_SWAP:-0}" = "1" ]; then printf "5555\n" > "$FAKE_STATE/mainpid"; fi\n'
    + 'if [ "${FAKE_DOCTOR_AGE_HEARTBEAT:-0}" = "1" ]; then\n'
    + '  pid="$(cat "$FAKE_STATE/mainpid")"\n'
    + '  printf \'{"ts":%s,"pid":%s}\n\' "$(( $(date +%s%3N) - 300000 ))" "$pid" > "$FAKE_HOME/run/heartbeat.json"\n'
    + 'fi\n'
    + '[ "${FAKE_DOCTOR_FAIL:-0}" = "1" ] && { echo "doctor failed" >&2; exit 1; }\n'
    + 'exit 0\n');
  // ── 假命令 ────────────────────────────────────────────────────────────────
  const bump = (pkgs) => pkgs.map((pkg) => '"' + pkg + '"').join(' ');
  const bumpCmd = (pkgs) => '    for pkg in ' + bump(pkgs) + '; do\n'
    + '      "$FAKE_NODE" -e \'const fs=require("fs");const p=process.argv[1];const m=JSON.parse(fs.readFileSync(p,"utf8"));m.version=process.argv[2];fs.writeFileSync(p,JSON.stringify(m,null,2)+"\\n")\' "$pkg/package.json" "$ver"\n'
    + '    done ;;\n';

  // 同一个脚本同时充当两份 pnpm：按 argv[0] 选版本文件（pnpm-source = 源码构建角色）。
  script(join(bin, 'pnpm'),
    'pfx="$(basename "$0")"\n'
    + 'vfile="pnpm-version"; [ "$pfx" = "pnpm-source" ] && vfile="source-pnpm-version"\n'
    + 'printf "%s %s (cwd=%s) manage=%s\n" "$pfx" "$*" "$PWD" "${npm_config_manage_package_manager_versions:-unset}" >> "$FAKE_LOG"\n'
    + 'case "${1:-}" in\n'
    + '  --version|-v) cat "$FAKE_STATE/$vfile" ;;\n'
    + '  bin) echo "' + pnpmBinDir + '" ;;\n'
    + '  root) echo "' + pnpmRoot + '" ;;\n'
    + '  list) printf \'%s\\n\' "{\\"dependencies\\":{\\"@deepseek-ai/dsh\\":{\\"version\\":\\"$(cat \'' + state + '/dsh-version\')\\",\\"path\\":\\"' + pnpmPkg + '\\"}}}" ;;\n'
    + '  add)\n'
    + '    [ "${FAKE_FAIL_ADD:-0}" = "1" ] && exit 1\n'
    + '    spec="${@: -1}"; ver="${spec##*@}"\n'
    + '    echo "$ver" > \'' + state + '/dsh-version\'\n'
    + bumpCmd([pnpmPkg, join(pnpmScope, 'dsh-web-app'), join(pnpmScope, 'dsh-base')])
    + '  install)\n'
    + '    [ "${FAKE_FAIL_PNPM_INSTALL:-0}" = "1" ] && exit 1\n'
    // 真实 pnpm install 会把 js-yaml 装上：沙盒里补一份，好让"补依赖后生成器可用"成立。
    + '    mkdir -p node_modules/js-yaml && echo "{}" > node_modules/js-yaml/package.json && echo "export default {};" > node_modules/js-yaml/index.js ;;\n'
    + '  run)\n'
    + '    [ "${FAKE_FAIL_BUILD:-0}" = "1" ] && { echo "build failed" >&2; exit 1; }\n'
    + '    if [ "${2:-}" = "build" ]; then\n'
    + '      "$FAKE_NODE" -e \'const fs=require("fs");fs.writeFileSync(process.argv[1], JSON.parse(fs.readFileSync("apps/cli/package.json","utf8")).version+"\\n")\' \'' + state + '/dsh-version\'\n'
    + '      mkdir -p apps/cli/lib\n'
    + '      printf \'#!/usr/bin/env bash\\nif [ "$1" = "--version" ]; then cat "%s"; exit 0; fi\\nexit 0\\n\' \'' + state + '/dsh-version\' > apps/cli/lib/bin.js\n'
    + '      chmod +x apps/cli/lib/bin.js\n'
    + '    fi ;;\n'
    + 'esac\n'
    + 'exit 0\n');

  // 源码构建角色的 pnpm：同一份脚本，argv[0] 决定读哪个版本文件。
  cpSync(join(bin, 'pnpm'), join(fixture, 'pnpm-source'));

  script(join(bin, 'npm'),
    'printf "npm %s (cwd=%s)\\n" "$*" "$PWD" >> "$FAKE_LOG"\n'
    // 模拟真实 npm 的副作用：没带 --logs-max=0 就会在 cache 里写日志。
    + 'case " $* " in\n'
    + '  *" --logs-max=0 "*) ;;\n'
    + '  *) mkdir -p "${npm_config_cache:-$HOME/.npm}/_logs"; : > "${npm_config_cache:-$HOME/.npm}/_logs/fake.log" ;;\n'
    + 'esac\n'
    + 'case "${1:-}" in\n'
    + '  --version|-v) cat \'' + state + '/npm-version\' ;;\n'
    + '  prefix) echo "' + npmPrefix + '" ;;\n'
    + '  root) echo "' + npmRoot + '" ;;\n'
    + '  ls) printf \'%s\\n\' "{\\"dependencies\\":{\\"@deepseek-ai/dsh\\":{\\"version\\":\\"$(cat \'' + state + '/dsh-version\')\\"}}}" ;;\n'
    + '  install)\n'
    + '    [ "${FAKE_FAIL_ADD:-0}" = "1" ] && exit 1\n'
    + '    spec="${@: -1}"; ver="${spec##*@}"\n'
    + '    echo "$ver" > \'' + state + '/dsh-version\'\n'
    + bumpCmd([npmPkg, join(npmScope, 'dsh-web-app'), join(npmScope, 'dsh-base')])
    + 'esac\n'
    + 'exit 0\n');
  // systemctl：属性快照来自单元文件 + state；过渡态/查询失败都能模拟。
  script(join(bin, 'systemctl'),
    'printf "systemctl %s\\n" "$*" >> "$FAKE_LOG"\n'
    + 'shift\n'
    + 'cmd="${1:-}"; shift || true\n'
    + 'prop() {\n'
    + '  case "$1" in\n'
    + '    FragmentPath) echo "' + unitFile + '" ;;\n'
    + '    ExecStart) ex="$(grep -m1 \'^ExecStart=\' "' + unitFile + '" 2>/dev/null | cut -d= -f2-)"\n'
    + '      echo "{ path=${ex%% *} ; argv[]=${ex} ; }" ;;\n'
    + '    Environment) grep \'^Environment=\' "' + unitFile + '" 2>/dev/null | cut -d= -f2- | paste -sd" " - ;;\n'
    + '    EnvironmentFiles) grep \'^EnvironmentFile=\' "' + unitFile + '" 2>/dev/null | cut -d= -f2- | sed "s/$/ (ignore_errors=no)/" | paste -sd" " - ;;\n'
    + '    ActiveState) cat "' + state + '/active" 2>/dev/null || echo inactive ;;\n'
    + '    SubState) cat "' + state + '/substate" 2>/dev/null || echo dead ;;\n'
    + '    MainPID)\n'
    + '      case "${FAKE_PID_STATE:-ok}" in\n'
    + '        missing) echo "" ;;\n'
    + '        garbage) echo "12abc" ;;\n'
    + '        *) cat "' + state + '/mainpid" 2>/dev/null || echo 0 ;;\n'
    + '      esac ;;\n'
    + '    ControlPID)\n'
    + '      case "${FAKE_CONTROL_PID_STATE:-ok}" in\n'
    + '        missing) echo "" ;;\n'
    + '        garbage) echo "not-a-pid" ;;\n'
    + '        *) cat "' + state + '/controlpid" 2>/dev/null || echo 0 ;;\n'
    + '      esac ;;\n'
    + '  esac\n'
    + '}\n'
    + 'case "$cmd" in\n'
    + '  show-environment) [ "${FAKE_NO_SYSTEMD:-0}" = "1" ] && exit 1; exit 0 ;;\n'
    + '  is-active) [ "$(cat "' + state + '/active" 2>/dev/null)" = "active" ] && exit 0; exit 3 ;;\n'
    + '  show)\n'
    + '    [ "${FAKE_SHOW_FAIL:-0}" = "1" ] && exit 1\n'
    + '    props=(); value=0\n'
    + '    while [ "$#" -gt 0 ]; do case "$1" in -p) props+=("$2"); shift 2 ;; --value) value=1; shift ;; *) shift ;; esac; done\n'
    + '    if [ "${#props[@]}" -eq 0 ]; then echo ""; exit 0; fi\n'
    + '    for p in "${props[@]}"; do if [ "$value" = "1" ]; then prop "$p"; else echo "$p=$(prop "$p")"; fi; done ;;\n'
    + '  stop)\n'
    + '    if [ "${FAKE_STOP_TRANSITION:-0}" = "1" ]; then\n'
    + '      printf "deactivating\\n" > "' + state + '/active"; printf "stop-sigterm\\n" > "' + state + '/substate"; printf "4242\\n" > "' + state + '/mainpid"\n'
    + '    else\n'
    + '      printf "inactive\\n" > "' + state + '/active"; printf "dead\\n" > "' + state + '/substate"\n'
    + '      printf "0\\n" > "' + state + '/mainpid"; printf "0\\n" > "' + state + '/controlpid"; rm -f "' + state + '/running"\n'
    + '    fi\n'
    + '    exit 0 ;;\n'
    + '  start)\n'
    + '    pid="${FAKE_NEXT_PID:-4242}"; printf "%s\\n" "$pid" > "' + state + '/mainpid"; : > "' + state + '/running"\n'
    + '    printf "active\\n" > "' + state + '/active"; printf "running\\n" > "' + state + '/substate"\n'
    + '    mkdir -p "$FAKE_HOME/run"\n'
    + '    case "${FAKE_HEARTBEAT:-fresh}" in\n'
    + '      old) printf \'{"ts":1000,"pid":%s}\\n\' "$pid" > "$FAKE_HOME/run/heartbeat.json" ;;\n'
    + '      wrongpid) printf \'{"ts":%s,"pid":999999}\\n\' "$(date +%s%3N)" > "$FAKE_HOME/run/heartbeat.json" ;;\n'
    + '      *) printf \'{"ts":%s,"pid":%s}\\n\' "$(date +%s%3N)" "$pid" > "$FAKE_HOME/run/heartbeat.json" ;;\n'
    + '    esac ;;\n'
    + 'esac\n'
    + 'exit 0\n');

  // ── git 假命令（fixture 驱动） ────────────────────────────────────────────
  const gitFixture = options.source ?? {};
  writeFileSync(join(fixture, 'remote'), (gitFixture.remote ?? 'https://github.com/deepseek-ai/deepseek-harness') + '\n');
  writeFileSync(join(fixture, 'status'), gitFixture.status === undefined ? '' : gitFixture.status + '\n');
  writeFileSync(join(fixture, 'branch'), (gitFixture.branch ?? 'master') + '\n');
  writeFileSync(join(fixture, 'head'), (gitFixture.head ?? 'c0ffee1') + '\n');
  writeFileSync(join(fixture, 'tag'), (gitFixture.tag ?? 'c0ffee1') + '\n');
  writeFileSync(join(fixture, 'tagpeeled'), (gitFixture.tagPeeled ?? gitFixture.tag ?? 'c0ffee1') + '\n');
  writeFileSync(join(fixture, 'remotepeeled'), (gitFixture.remotePeeled ?? gitFixture.tag ?? 'c0ffee1') + '\n');
  writeFileSync(join(fixture, 'ahead'), (gitFixture.ahead ?? '0') + '\n');
  writeFileSync(join(fixture, 'manifest'), JSON.stringify({ name: '@deepseek-ai/dsh', version: gitFixture.manifestVersion ?? BASELINE }) + '\n');
  writeFileSync(join(fixture, 'rootmanifest'), JSON.stringify({
    engines: { node: options.enginesNode ?? '>=22.18.0' },
    packageManager: 'pnpm@' + (options.packageManagerVersion ?? pnpmVersion)
  }) + '\n');
  cpSync(sourceDir, join(fixture, 'tree'), { recursive: true });

  const q = String.fromCharCode(39);
  script(join(bin, 'git'), [
    'printf "git %s (cwd=%s)\\n" "$*" "$PWD" >> "$FAKE_LOG"',
    'if [ "${1:-}" = "--no-optional-locks" ]; then shift; fi',
    'if [ "${1:-}" = "-c" ]; then shift 2; fi',
    'dir="$PWD"',
    'if [ "${1:-}" = "-C" ]; then dir="$2"; shift 2; fi',
    'cmd="${1:-}"; shift || true',
    'case "$cmd" in',
    '  rev-parse)',
    '    case "${1:-}" in',
    '      --show-toplevel) echo "' + sourceDir + '" ;;',
    '      --git-common-dir) case "$dir" in "$FAKE_SOURCE"|"$FAKE_SOURCE"/*|"$FAKE_HOME"/dsh-releases/*) echo "' + sourceDir + '/.git" ;; *) echo ".git" ;; esac ;;',
    '      --verify)',
    '        key="${2:-HEAD}"',
    '        case "$key" in',
    '          refs/tags/*) [ "${FAKE_TAG_MODE:-ok}" = "missing" ] && exit 1; cat ' + q + fixture + '/tag' + q + ' ;;',
    '          *) if [ -f "$dir/.fake-head" ]; then cat "$dir/.fake-head"; else cat ' + q + fixture + '/head' + q + '; fi ;;',
    '        esac ;;',
    '    esac ;;',
    '  remote) cat ' + q + fixture + '/remote' + q + ' ;;',
    '  status)',
    '    if [[ " $* " == *" -- "* ]]; then',
    '      [ "${FAKE_PRESET_DIRTY:-0}" = "1" ] && echo " MM packages/assistant-bundle/generated/preset-standard.patch.yml"',
    '      exit 0',
    '    fi',
    '    cat ' + q + fixture + '/status' + q + ' ;;',
    '  ls-files)',
    '    [ "${FAKE_PRESET_UNTRACKED:-0}" = "1" ] && exit 0',
    '    echo "packages/assistant-bundle/generated/preset-standard.patch.yml" ;;',
    '  fetch)',
    '    [ "${FAKE_FETCH_FAIL:-0}" = "1" ] && exit 1',
    '    exit 0 ;;',
    '  ls-remote)',
    '    [ "${FAKE_LSREMOTE_FAIL:-0}" = "1" ] && { echo "network down" >&2; exit 1; }',
    '    if [ "${FAKE_REMOTE_TAG_MISSING:-0}" = "1" ]; then exit 0; fi',
    '    name=$(cat ' + q + fixture + '/tagname' + q + ')',
    '    peeled=$(cat ' + q + fixture + '/remotepeeled' + q + ')',
    '    printf "%s\\trefs/tags/%s\\n" "$peeled" "$name"',
    '    printf "%s\\trefs/tags/%s^{}\\n" "$peeled" "$name" ;;',
    '  symbolic-ref) if [ -s ' + q + fixture + '/branch' + q + ' ]; then cat ' + q + fixture + '/branch' + q + '; fi ;;',
    '  rev-list) cat ' + q + fixture + '/ahead' + q + ' ;;',
    '  show)',
    '    spec="${1:-}"',
    '    case "$spec" in',
    '      *:apps/cli/package.json) cat ' + q + fixture + '/manifest' + q + ' ;;',
    '      *:package.json) cat ' + q + fixture + '/rootmanifest' + q + ' ;;',
    '      *) exit 1 ;;',
    '    esac ;;',
    '  worktree)',
    '    sub="${1:-}"',
    '    if [ "$sub" = "add" ]; then',
    '      target="${@: -2:1}"; commit="${@: -1}"',
    '      mkdir -p "$target"; cp -r ' + q + fixture + '/tree/.' + q + ' "$target/"',
    '      echo "$commit" > "$target/.fake-head"',
    '    elif [ "$sub" = "remove" ]; then rm -rf "${@: -1}"',
    '    fi ;;',
    'esac',
    'exit 0'
  ].join('\n') + '\n');

  writeFileSync(join(fixture, 'tagname'), 'dsh-v' + BASELINE + '\n');

  const probeBody = "#!/usr/bin/env node\n// \u539f\u751f\u4e8b\u52a1\u7684\u5047 probe\uff1a\u53ea\u8bb0\u5f55\u8c03\u7528\u987a\u5e8f\uff0c\u5e76\u6a21\u62df checkpoint / \u51b7\u91cd\u5efa\u72b6\u6001\u843d\u76d8\u3002\n// \u771f\u6b63\u7684\"\u79fb\u8d70 node_modules\"\u4e0e\u79bb\u7ebf\u56de\u6eda\u8bed\u4e49\u7531 cargo \u96c6\u6210\u6d4b\u8bd5\u8986\u76d6\u3002\nconst { execFileSync } = require('node:child_process');\nconst fs = require('node:fs');\n\nconst args = process.argv.slice(2);\nconst journal = process.env.DSH_ASSISTANT_UPGRADE_TRANSACTION;\nconst state = process.env.FAKE_STATE;\nconst home = process.env.FAKE_HOME;\nfs.appendFileSync(process.env.FAKE_LOG, 'probe ' + args.join(' ') + '\\n');\n\nif (args[0] === '__upgrade-probe') {\n  const out = execFileSync(process.execPath, [\n    process.env.FAKE_REPO + '/deploy/upgrade-lib.mjs', 'classify', '--bin', args[1]\n  ], { encoding: 'utf8' });\n  const rows = {};\n  for (const line of out.split('\\n')) {\n    const at = line.indexOf('\\t');\n    if (at > 0) rows[line.slice(0, at)] = line.slice(at + 1);\n  }\n  process.stdout.write(JSON.stringify({\n    kind: rows.kind,\n    real: rows.real,\n    root: rows.root,\n    version: rows.version,\n    entry: rows.entry,\n    prefix: rows.prefix || null,\n    globalRoot: rows.globalroot || null\n  }));\n  process.exit(0);\n}\n\nfs.mkdirSync(journal, { recursive: true });\nconst write = (record) => fs.writeFileSync(journal + '/state.json', JSON.stringify(record));\nif (args[0] === '__upgrade-checkpoint') {\n  write({ phase: 'protected', managed: false, running: false, wait: 2, repo: process.env.FAKE_REPO, appCommit: 'test' });\n} else if (args[0] === '__upgrade-cold-rebuild-prepare') {\n  if (fs.existsSync(state + '/cold-prepare-fail')) {\n    process.stderr.write('\u8de8\u6587\u4ef6\u7cfb\u7edf\uff08EXDEV\uff09\\n');\n    process.exit(1);\n  }\n  write({ phase: 'protected', coldRebuild: { attempted: true, state: 'moved' } });\n  const modules = home + '/profiles/assistant/node_modules';\n  if (fs.existsSync(modules)) fs.renameSync(modules, journal + '/stale-node-modules');\n} else if (args[0] === '__upgrade-cold-rebuild-done') {\n  write({ phase: 'protected', coldRebuild: { attempted: true, state: 'rebuilt' } });\n} else if (args[0] === '__upgrade-commit') {\n  fs.writeFileSync(state + '/committed', '');\n}\nprocess.exit(0);\n"
  if (options.native === true) script(join(bin, 'upgrade-probe'), probeBody);

  const pathDsh = kind === 'npm' ? join(npmPrefix, 'bin', 'dsh') : pnpmShim;
  symlinkSync(pathDsh, join(bin, 'dsh'));

  // ── profile / 单元 / 状态 ─────────────────────────────────────────────────
  const profileDir = join(home, 'profiles', 'assistant');
  const bundleSpec = (protocol === 'link' ? 'link:' : 'file:') + bundleDir;
  json(join(profileDir, 'package.json'), {
    name: 'assistant',
    dependencies: { '@junjiangao/assistant-bundle': bundleSpec },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@junjiangao/assistant-bundle'] } }
  });
  if (protocol === 'file') {
    const installed = join(profileDir, 'node_modules', '@junjiangao', 'assistant-bundle');
    mkdirSync(join(profileDir, 'node_modules', '@junjiangao'), { recursive: true });
    cpSync(bundleDir, installed, { recursive: true });
    const dep = join(profileDir, 'node_modules', '@junjiangao', 'channel-core');
    cpSync(join(repo, 'packages', 'channel-core'), dep, { recursive: true });
    const freshness = options.freshness ?? 'fresh';
    if (freshness !== 'fresh') {
      // 三种"看起来装好了其实没刷新"的样子：缺文件 / 多残留 / 同名文件内容陈旧（含同级依赖）。
      if (freshness === 'stale') rmSync(join(installed, 'generated', 'preset-standard.patch.yml'), { force: true });
      if (freshness === 'extra') writeFileSync(join(installed, 'obsolete.js'), 'old\n');
      if (freshness === 'changed') writeFileSync(join(dep, 'index.js'), 'export const stale = true;\n');
      // 更彻底的两类"没装好"：整份 bundle 缺失、同级本地子包缺失。
      if (freshness === 'missing') rmSync(installed, { recursive: true, force: true });
      if (freshness === 'absent') rmSync(dep, { recursive: true, force: true });
    }
  }

  const unitKind = options.unit ?? 'match';
  if (unitKind !== 'none') {
    const execBin = unitKind === 'custom'
      ? (options.unitExec ?? pathDsh)
      : unitKind === 'otherdsh' ? join(npmPrefix, 'bin', 'dsh') : pathDsh;
    const unitHome = unitKind === 'otherhome' ? join(root, 'other-home') : home;
    // unitEnvFiles 支持多份（用来验证"多份 EnvironmentFile 直接拒绝"）；
    // unitEnvFile 是单份的简写；都没有就不写 EnvironmentFile。
    const envFiles = options.unitEnvFiles
      ?? (options.unitEnvFile === undefined ? [] : [options.unitEnvFile]);
    const envLines = envFiles.map((file) => 'EnvironmentFile=' + file + '\n').join('');
    const pathLine = options.unitPathEnv === undefined ? '' : 'Environment=PATH=' + options.unitPathEnv + '\n';
    writeFileSync(unitFile,
      '[Service]\nExecStart=' + execBin + ' --profile assistant\n'
      + 'Environment=DSH_HOME=' + unitHome + '\n'
      + 'Environment=ASSISTANT_HOME=' + unitHome + '\n'
      + pathLine
      + envLines);
  }
  if (options.envFileContent !== undefined) {
    const target = options.unitEnvFile ?? join(config, 'env');
    mkdirSync(join(target, '..'), { recursive: true });
    writeFileSync(target, options.envFileContent);
  }
  if (options.pidLock !== undefined) {
    mkdirSync(join(home, 'run'), { recursive: true });
    writeFileSync(join(home, 'run', 'host.pid'), String(options.pidLock) + '\n');
  }

  const running = options.running === true;
  writeFileSync(join(state, 'active'), (options.unitState?.active ?? (running ? 'active' : 'inactive')) + '\n');
  writeFileSync(join(state, 'substate'), (options.unitState?.subState ?? (running ? 'running' : 'dead')) + '\n');
  writeFileSync(join(state, 'mainpid'), String(options.unitState?.mainPid ?? (running ? 4242 : 0)) + '\n');
  writeFileSync(join(state, 'controlpid'), String(options.unitState?.controlPid ?? 0) + '\n');
  if (running) writeFileSync(join(state, 'running'), '');

  /** @type {Record<string, string>} */
  const env = {
    PATH: bin + ':' + (process.env.PATH ?? ''),
    HOME: join(root, 'fake-home'),
    XDG_CONFIG_HOME: config,
    FAKE_LOG: log,
    FAKE_HOME: home,
    FAKE_CONFIG: config,
    FAKE_UNIT: unitFile,
    FAKE_REPO: repo,
    FAKE_STATE: state,
    FAKE_NODE: process.execPath,
    FAKE_SOURCE: sourceDir,
    // npm 全局改为读盘识别（不调用 npm），所以用环境变量告诉它沙盒的 npm prefix。
    npm_config_prefix: npmPrefix,
    npm_config_cache: join(root, 'fake-home', '.npm'),
    FAKE_WEBAPP: kind === 'source' ? join(sourceDir, 'packages', 'bundle', 'web-app') : join(pnpmScope, 'dsh-web-app'),
    FAKE_NPM_WEBAPP: join(npmScope, 'dsh-web-app'),
    FAKE_NEXT_PID: '4242',
    FAKE_HEARTBEAT: options.heartbeat ?? 'fresh',
    FAKE_FRESHNESS: options.freshness ?? 'fresh',
    // native：模拟"由 Rust CLI 发起"的受管事务（升级脚本据此允许冷重建并提交）。
    ...(options.native === true
      ? {
        DSH_ASSISTANT_UPGRADE_TRANSACTION: join(home, 'run', 'upgrade-transaction'),
        DSH_ASSISTANT_UPGRADE_PROBE: join(bin, 'upgrade-probe')
      }
      : {}),
    ...flags
  };
  mkdirSync(env.HOME, { recursive: true });

  /** @param {Record<string, string>} [override] */
  const withEnv = (override = {}) => {
    /** @type {Record<string, string>} */
    const merged = { ...process.env, ...env, ...override };
    for (const key of ['ASSISTANT_HOME', 'DSH_HOME', 'DSH_BIN', 'ASSISTANT_CONFIG_DIR']) {
      if (override[key] === undefined) delete merged[key];
    }
    return merged;
  };

  return {
    root,
    repo,
    home,
    config,
    state,
    bin,
    log,
    unitFile,
    baseline: BASELINE,
    kind,
    version,
    env: withEnv,
    /**
     * @param {string[]} [args]
     * @param {Record<string, string>} [extraEnv]
     */
    run(args = [], extraEnv = {}) {
      return execFileSync('bash', [join(repo, 'deploy', 'upgrade.sh'), ...args], {
        env: withEnv(extraEnv),
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe']
      });
    },
    /**
     * @param {string[]} [args]
     * @param {Record<string, string>} [extraEnv]
     * @returns {{ status: number, stdout: string, stderr: string }}
     */
    runExpectFailure(args = [], extraEnv = {}) {
      const result = spawnSync('bash', [join(repo, 'deploy', 'upgrade.sh'), ...args], {
        env: withEnv(extraEnv),
        encoding: 'utf8'
      });
      return { status: result.status ?? -1, stdout: String(result.stdout ?? ''), stderr: String(result.stderr ?? '') };
    },
    /** @returns {string[]} */
    logLines() {
      return readFileSync(log, 'utf8').split('\n').filter((line) => line !== '');
    },
    /** @param {string} needle */
    logIndex(needle) {
      return this.logLines().findIndex((line) => line.includes(needle));
    },
    /** @param {string} path @param {unknown} value */
    writeJson(path, value) {
      json(path, value);
    },
    /** @param {string} key @param {string} value */
    setState(key, value) {
      writeFileSync(join(state, key), value + '\n');
    },
    /** 写一份 env 文件（用来验证"env 里覆盖了数据根/dsh"这条门禁）。@param {string} path @param {string} content */
    writeEnvFile(path, content) {
      mkdirSync(join(path, '..'), { recursive: true });
      writeFileSync(path, content);
    },
    /** 把生效单元的 EnvironmentFile 改成给定路径（模拟自定义布局）。@param {string} path */
    setUnitEnvFile(path) {
      const text = readFileSync(unitFile, 'utf8')
        .split('\n')
        .filter((line) => !line.startsWith('EnvironmentFile='))
        .join('\n')
        .trimEnd();
      writeFileSync(unitFile, text + '\nEnvironmentFile=' + path + '\n');
    },
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    },
    paths: { pnpmRoot, pnpmScope, pnpmPkg, pnpmBinDir, npmPrefix, npmRoot, npmScope, npmPkg, sourceDir, sourcePkg, profileDir, bundleDir }
  };
}
