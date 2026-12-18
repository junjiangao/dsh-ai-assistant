#!/usr/bin/env bash
# 安装/更新个人 AI 助理（设计文档 §4/§9/§10）。
#
# 幂等：重复执行只补齐缺失项，不覆盖已有的身份文件与 env。
# 用法：
#   deploy/install.sh [--dry-run] [--start] [--no-systemd] [--link] [--bundle core|full] [--home <dir>]
#                     [--local] [--offline] [--repo-url <url>] [--ref <ref>]
#
# 代码来源（默认从 GitHub 同步到数据根内的本地缓存）：
#   默认：把 --repo-url（默认 https://github.com/junjiangao/dsh-ai-assistant.git）的 --ref
#        （默认 main）同步到 $DSH_HOME/repo（首次 git clone --depth 1，之后 fetch + checkout），
#        再用这份缓存做 file: 快照安装、preset 生成与 systemd 单元渲染。单元里的
#        ExecStartPre 因此指向 $DSH_HOME/repo/deploy/bin/identity-snapshot.sh。
#   --local：用当前 checkout，跳过 Git 同步（升级、本地开发与 CI 用）。
#   --offline：跳过 Git 同步，复用已有的 $DSH_HOME/repo，补齐脚本依赖时使用 pnpm 离线缓存。
#   --link：本地开发，link: 挂载当前 checkout（隐含不拉取）。
#   仓库地址/分支也可用环境变量 DSH_ASSISTANT_REPO_URL / DSH_ASSISTANT_REPO_REF。
#
# 数据根固定为 ~/.dsh-assistant（不沿用环境里的 DSH_HOME：从 dsh 里跑脚本时它指向 ~/.dsh，
# 那是桌面 Web 的数据根）。--home 可覆盖到别的目录。
#
# --link 用 `link:` 而不是 `file:` 安装 bundle：本地开发时改仓库代码立即生效
# （生产安装用 file: 快照：pnpm 把包文件硬链接进 profile；就地改内容会同步，新增/改名不会）。
# link 模式要显式 link 的同级包清单来自 assistant-bundle 的 file: 依赖，不再手写名单。
#
# **DSH 版本必须与项目基线一致**（基线写在 deploy/gen-preset.mjs 的 BASELINE_VERSION）：
# 安装、preset 校验与实际运行共用 `DSH_BIN` 这一份安装树，不允许"用一套校验、用另一套运行"。
#
# 它做的事：
#   1. 建数据根与目录骨架；
#   2. 从模板落地 SOUL/SYSTEM/AGENTS、长期记忆 MEMORY/USER 与 ~/.config/dsh-assistant/env（仅当缺失）；
#   3. 生成 preset 快照（会核对 bundle 引用的 row id 与 preset 结构是否随 DSH 升级失效）；
#   4. 建/更新 profile assistant：按基线安装 dsh-im-bundle，与 Web 和助手共用一个宿主；
#   5. 渲染并安装唯一的 systemd 用户单元（单主服务 + 进程内看门狗）；
#   6. 跑一次 identity-snapshot。
set -euo pipefail

# 保存原始参数，供 sync_repository 更新缓存后 exec 重载新版安装脚本时原样透传。
ORIG_ARGS=("$@")

# 当前 checkout（脚本自己所在的那份）：--local/--link 用它，默认模式下只作为兜底。
SOURCE_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO_ROOT="$SOURCE_ROOT"
DEFAULT_REPO_URL="https://github.com/junjiangao/dsh-ai-assistant.git"
REPO_URL="${DSH_ASSISTANT_REPO_URL:-$DEFAULT_REPO_URL}"
REPO_REF="${DSH_ASSISTANT_REPO_REF:-main}"
OFFLINE=0
LOCAL=0
# 助理固定用独立数据根。注意：从 dsh 进程里跑本脚本时环境里常常带着 DSH_HOME=~/.dsh
# （桌面 Web 的数据根），直接沿用会把 assistant profile 装进桌面数据根，所以这里只认自己的变量。
ASSISTANT_HOME="${ASSISTANT_HOME:-$HOME/.dsh-assistant}"
CONFIG_DIR="${ASSISTANT_CONFIG_DIR:-$HOME/.config/dsh-assistant}"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
DRY_RUN=0
START=0
USE_SYSTEMD=1
BUNDLE_PROTOCOL="file"
BUNDLE_FLAVOR=""
RUNTIME_ROOT="${DSH_RUNTIME_ROOT:-}"
EXPLICIT_DSH_BIN="${DSH_BIN:-}"

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=1 ;;
    --start) START=1 ;;
    --no-systemd) USE_SYSTEMD=0 ;;
    --link) BUNDLE_PROTOCOL="link" ;;
    --bundle)
      [ "$#" -ge 2 ] || { echo "install: --bundle 需要 core 或 full" >&2; exit 2; }
      BUNDLE_FLAVOR="$2"; shift ;;
    --bundle=*) BUNDLE_FLAVOR="${1#--bundle=}" ;;
    --runtime-root)
      [ "$#" -ge 2 ] || { echo "install: --runtime-root 需要目录参数" >&2; exit 2; }
      RUNTIME_ROOT="$2"; shift ;;
    --runtime-root=*) RUNTIME_ROOT="${1#--runtime-root=}" ;;
    --dsh-bin)
      [ "$#" -ge 2 ] || { echo "install: --dsh-bin 需要可执行文件路径" >&2; exit 2; }
      EXPLICIT_DSH_BIN="$2"; shift ;;
    --dsh-bin=*) EXPLICIT_DSH_BIN="${1#--dsh-bin=}" ;;
    --local) LOCAL=1 ;;
    --offline) OFFLINE=1 ;;
    --repo-url)
      [ "$#" -ge 2 ] || { echo "install: --repo-url 需要仓库地址" >&2; exit 2; }
      REPO_URL="$2"; shift ;;
    --repo-url=*) REPO_URL="${1#--repo-url=}" ;;
    --ref)
      [ "$#" -ge 2 ] || { echo "install: --ref 需要分支或标签" >&2; exit 2; }
      REPO_REF="$2"; shift ;;
    --ref=*) REPO_REF="${1#--ref=}" ;;
    --home)
      [ "$#" -ge 2 ] || { echo "install: --home 需要目录参数" >&2; exit 2; }
      ASSISTANT_HOME="$2"; shift ;;
    --home=*) ASSISTANT_HOME="${1#--home=}" ;;
    -h|--help)
      # 用法说明就是文件头的注释块：按"到 set -euo pipefail 为止"截取，加参数时不用同步改行号。
      sed -n '2,/^set -euo pipefail$/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *) echo "install: 未知参数 $1" >&2; exit 2 ;;
  esac
  shift
done

if [ -n "${DSH_HOME:-}" ] && [ "$DSH_HOME" != "$ASSISTANT_HOME" ]; then
  echo "install: 忽略环境里的 DSH_HOME=$DSH_HOME（那是其它 profile 的数据根）；本助理用 $ASSISTANT_HOME（--home 可改）" >&2
fi
# 与 DSH 桌面版的数据根冲突：桌面 App（含 Web 控制台）固定用 ~/.dsh，
# 把助理也装进去会和桌面 profile/会话混在一起，出问题很难分辨是谁的。
canonical() {
  realpath -m -- "$1" 2>/dev/null || printf '%s' "$1"
}
if [ "$(canonical "$ASSISTANT_HOME")" = "$(canonical "$HOME/.dsh")" ]; then
  cat >&2 <<EOF
install: 拒绝使用 $HOME/.dsh 作为助理数据根
  那是 DSH 桌面版（含 Web 控制台）的默认数据根；助理的 profile、会话与状态会与它混在一起。
  请换一个目录，例如：
    $0 --home "$HOME/.dsh-assistant" ...
  或者不传 --home，使用默认的 ~/.dsh-assistant。
EOF
  exit 2
fi
# 子进程（dsh plugin / identity-snapshot / gen-preset）都按这个数据根工作。
export DSH_HOME="$ASSISTANT_HOME"
PROFILE_DIR="$ASSISTANT_HOME/profiles/assistant"

say() { printf '%s\n' "$*"; }
run() {
  if [ "$DRY_RUN" -eq 1 ]; then
    printf '  + %s\n' "$*"
  else
    "$@"
  fi
}

# A local/source install must not rewrite the Profile or units underneath a
# resident writer. A previously released SQLite lease file is not itself busy;
# require the native-aware CLI to check its kernel lock before any sync.
if [ "$DRY_RUN" -eq 0 ]; then
  for name in native-writer.json native-writer.sqlite upgrade-transaction/native-handover.json; do
    path="$ASSISTANT_HOME/run/$name"
    if [ -e "$path" ] || [ -L "$path" ]; then
      if ! "${DSH_ASSISTANT_UPGRADE_PROBE:-dsh-assistant}" __native-writer-admit --home "$ASSISTANT_HOME" >/dev/null 2>&1; then
        echo "install: 无法确认原生 IM 写入者已释放，请先核对交接状态及 CLI 版本" >&2
        exit 1
      fi
      break
    fi
  done
fi

# ── 0. 代码来源：默认同步 GitHub 到数据根内的本地缓存 ───────────────────────────
# 缓存放在数据根里（$DSH_HOME/repo），这样单元里的 ExecStartPre 与后续升级都不依赖
# 当初在哪份 checkout 里跑的安装；--local/--link 才用调用者自己的那一份。
if [ -e "$UNIT_DIR/dsh-assistant-im-gateway.service" ]; then
  echo "install: 请先停用并移走旧 dsh-assistant-im-gateway.service，避免两个入口同时消费同一账号" >&2
  exit 1
fi
require_native_source() {
  if [ ! -f "$REPO_ROOT/packages/assistant-native-im/src/transport.js" ] || [ -f "$REPO_ROOT/packages/channel-core/package.json" ]; then
    echo "install: 目标源码不是统一 DSH IM 版本，请更新安装来源" >&2
    exit 1
  fi
}
REPO_CACHE="$ASSISTANT_HOME/repo"
sync_repository() {
  if [ "$LOCAL" -eq 1 ] || [ "$BUNDLE_PROTOCOL" = "link" ]; then
    REPO_ROOT="$SOURCE_ROOT"
    say "install: 使用本地 checkout $REPO_ROOT（--local/--link，不拉取）"
    return 0
  fi
  if [ "${DSH_ASSISTANT_SKIP_REPO_SYNC:-0}" = "1" ]; then
    REPO_ROOT="$REPO_CACHE"
    say "install: 复用已同步的本地缓存 $REPO_ROOT"
    return 0
  fi
  REPO_ROOT="$REPO_CACHE"
  if [ "$OFFLINE" -eq 1 ]; then
    if [ ! -f "$REPO_ROOT/deploy/install.sh" ]; then
      echo "install: --offline 需要已有的本地缓存 $REPO_ROOT；先联网安装一次，或改用 --local" >&2
      exit 1
    fi
    say "install: --offline 复用本地缓存 $REPO_ROOT（跳过 Git 同步）"
    return 0
  fi
  # 版本化部署的 repo 指向当前运行代，不能在其目录里 fetch/checkout。
  # 也拦住断开的链接；要部署新版本应走带回滚的升级事务。
  if [ -L "$REPO_ROOT" ]; then
    echo "install: repo 是已安装版本的符号链接；更新请使用 dsh-assistant upgrade --maintenance --sync" >&2
    exit 1
  fi
  if [ "$DRY_RUN" -eq 1 ] && [ ! -d "$REPO_ROOT" ]; then
    say "  + 同步 $REPO_URL（$REPO_REF）到 $REPO_ROOT（dry-run 不执行；后续计划按当前 checkout 打印）"
    REPO_ROOT="$SOURCE_ROOT"
    return 0
  fi
  command -v git >/dev/null 2>&1 || {
    echo "install: 需要 git 才能同步 $REPO_URL；或改用 --local（当前 checkout）" >&2
    exit 1
  }
  if [ -d "$REPO_ROOT/.git" ]; then
    say "install: 更新本地缓存 $REPO_ROOT（$REPO_URL $REPO_REF）"
    # 直接按目标 URL 拉取而不是 fetch origin：缓存目录里的 origin 可能是上一次安装的仓库，
    # 改用 --repo-url 换仓库时必须真的从新地址取代码，不能静默沿用旧 remote。
    run git -C "$REPO_ROOT" fetch --depth 1 "$REPO_URL" "$REPO_REF"
    # 缓存目录归安装器所有：强制对齐到远端 ref，绝不留本地改动（改代码请用 --link/--local）。
    run git -C "$REPO_ROOT" checkout --force --detach FETCH_HEAD
  elif [ -e "$REPO_ROOT" ]; then
    echo "install: $REPO_ROOT 已存在但不是 git 仓库；移走它，或改用 --local" >&2
    exit 1
  else
    say "install: 首次克隆 $REPO_URL（$REPO_REF）到 $REPO_ROOT"
    run git clone --depth 1 --branch "$REPO_REF" "$REPO_URL" "$REPO_ROOT"
  fi
  if [ "$DRY_RUN" -eq 0 ] && [ ! -f "$REPO_ROOT/deploy/install.sh" ]; then
    echo "install: $REPO_ROOT 不是有效的项目 checkout（缺少 deploy/install.sh）" >&2
    exit 1
  fi
  # 缓存已同步到最新代码：立即重载新版 install.sh，避免内存中的旧版脚本渲染新版模板或漏掉新逻辑。
  if [ "$DRY_RUN" -eq 0 ] && [ "${DSH_ASSISTANT_REEXECED:-0}" != "1" ]; then
    require_native_source
    say "install: 切换到同步后的新版安装脚本继续执行"
    DSH_ASSISTANT_SKIP_REPO_SYNC=1 DSH_ASSISTANT_REEXECED=1 exec bash "$REPO_ROOT/deploy/install.sh" "${ORIG_ARGS[@]}"
  fi
}
sync_repository
require_native_source
say "install: 代码来源 $REPO_ROOT"

# ── 0. 前置检查 ────────────────────────────────────────────────────────────────
# pnpm 12 的全局命令在 PNPM_HOME/bin，旧布局的 pnpm 启动器也可能在 PNPM_HOME 本身。
# 仅补显式配置的目录；已有 PATH 的工具优先，绝不猜用户目录或另装一个版本。
if [ -n "${PNPM_HOME:-}" ]; then
  [[ "$PNPM_HOME" == /* ]] || { echo "install: PNPM_HOME 必须是绝对路径" >&2; exit 1; }
  for dir in "$PNPM_HOME/bin" "$PNPM_HOME"; do
    if [ -d "$dir" ]; then export PATH="$PATH:$dir"; fi
  done
fi
NODE_BIN="$(command -v node || true)"
[ -n "$NODE_BIN" ] || { echo "install: 找不到 node" >&2; exit 1; }
PNPM_BIN="$(type -P pnpm || true)"
[ -n "$PNPM_BIN" ] || { echo "install: 找不到 pnpm：请先安装 pnpm 12+，并把启动器目录加入 PATH" >&2; exit 1; }

# 受管实例（已存在 run/active.json 或显式传入 --runtime-root）绝不回退到 PATH 搜索全局 dsh。
MANAGED_INSTANCE=0
if [ -f "$ASSISTANT_HOME/run/active.json" ]; then
  MANAGED_INSTANCE=1
fi
if [ -n "$RUNTIME_ROOT" ]; then
  runtime_info="$("$NODE_BIN" "$REPO_ROOT/deploy/upgrade-lib.mjs" private-runtime-tree --runtime-dir "$RUNTIME_ROOT")" || exit 1
  RESOLVED_ENTRY="$(printf '%s\n' "$runtime_info" | awk -F'\t' '$1=="entry"{print $2}')"
  if [ -n "$EXPLICIT_DSH_BIN" ]; then
    if [ "$(realpath -m -- "$EXPLICIT_DSH_BIN" 2>/dev/null || printf '%s' "$EXPLICIT_DSH_BIN")" != "$(realpath -m -- "$RESOLVED_ENTRY" 2>/dev/null || printf '%s' "$RESOLVED_ENTRY")" ]; then
      echo "install: 传入的 DSH_BIN=$EXPLICIT_DSH_BIN 与私有运行时入口 $RESOLVED_ENTRY 冲突（受管实例禁止混用全局 dsh）" >&2
      exit 1
    fi
  fi
  DSH_BIN="$RESOLVED_ENTRY"
elif [ "$MANAGED_INSTANCE" -eq 1 ]; then
  managed_json=""
  if [ -n "${DSH_ASSISTANT_RESOLVED_RUNTIME_JSON:-}" ]; then
    managed_json="$DSH_ASSISTANT_RESOLVED_RUNTIME_JSON"
  else
    cli_resolver="${DSH_ASSISTANT_UPGRADE_PROBE:-$(command -v dsh-assistant || true)}"
    if [ -n "$cli_resolver" ] && [ -x "$cli_resolver" ] && managed_json="$("$cli_resolver" __resolve-runtime --home "$ASSISTANT_HOME" --json 2>/dev/null)"; then
      :
    else
      managed_json="$("$NODE_BIN" "$REPO_ROOT/deploy/upgrade-lib.mjs" managed-runtime --home "$ASSISTANT_HOME" --json)" || exit 1
    fi
  fi
  RESOLVED_ENTRY="$("$NODE_BIN" -e 'const d=JSON.parse(process.argv[1]); if(!d.managed||!d.entry){process.exit(1);} process.stdout.write(d.entry);' "$managed_json")" \
    || { echo "install: 受管实例 active.json 无法解析有效私有运行时入口，拒绝回退到 PATH" >&2; exit 1; }
  RUNTIME_ROOT="$("$NODE_BIN" -e 'const d=JSON.parse(process.argv[1]); process.stdout.write(d.runtimeDir||"");' "$managed_json")"
  if [ -n "$EXPLICIT_DSH_BIN" ]; then
    if [ "$(realpath -m -- "$EXPLICIT_DSH_BIN" 2>/dev/null || printf '%s' "$EXPLICIT_DSH_BIN")" != "$(realpath -m -- "$RESOLVED_ENTRY" 2>/dev/null || printf '%s' "$RESOLVED_ENTRY")" ]; then
      echo "install: 受管实例拒绝矛盾的 DSH_BIN=$EXPLICIT_DSH_BIN（活动私有运行时入口为 $RESOLVED_ENTRY）" >&2
      exit 1
    fi
  fi
  DSH_BIN="$RESOLVED_ENTRY"
else
  DSH_BIN="${EXPLICIT_DSH_BIN:-$(command -v dsh || true)}"
  [ -n "$DSH_BIN" ] || { echo "install: 找不到 dsh（请使用 dsh-assistant install 安装私有运行时，或显式提供 --runtime-root / DSH_BIN）" >&2; exit 1; }
fi

# 单元 PATH 用 fnm 的默认别名目录（跟随默认版本），而不是解析后的版本目录：
# 版本目录在升级 node 后失效；systemd 里的 sh 脚本不读 shell 初始化，裸 node 找不到。
FNM_NODE_BIN_DIR="${FNM_DIR:-$HOME/.local/share/fnm}/aliases/default/bin"
if [ -x "$FNM_NODE_BIN_DIR/node" ]; then
  NODE_BIN_DIR="$FNM_NODE_BIN_DIR"
else
  NODE_BIN_DIR="$(dirname "$(readlink -f "$NODE_BIN")")"
fi
# pnpm 常是 bin/pnpm -> ../lib/.../pnpm.cjs。解析目录而不是文件，保留名为 pnpm 的入口。
PNPM_BIN_DIR="$(cd -P -- "$(dirname -- "$PNPM_BIN")" && pwd -P)"
if [ "$NODE_BIN_DIR/pnpm" -ef "$PNPM_BIN" ]; then
  PNPM_BIN_DIR="$NODE_BIN_DIR"
fi
# 合并并净化服务 PATH：
#   1. 置顶 NODE_BIN_DIR、PNPM_BIN_DIR、~/.local/bin（保证运行时与标准 CLI 分发目录优先且稳定）；
#   2. 继承安装时当前用户的 $PATH，过滤空项、相对路径及会话临时目录（/run/user/*、/tmp/*、fnm_multishells）；
#   3. 末尾兜底 /usr/local/bin、/usr/bin、/bin，按出现顺序去重；
#   4. 按 systemd Environment= 语法转义 % 与含空白/引号的路径。
SERVICE_PATH="$(node -e '
const [nodeDir, pnpmDir, localBin, userPath, pnpmHome] = process.argv.slice(1);
const seen = new Set();
const out = [];
const push = (entry, filterVolatile) => {
  if (!entry || !entry.startsWith("/")) return;
  const normalized = entry.length > 1 ? entry.replace(/\/+$/u, "") : entry;
  if (filterVolatile) {
    if (/^\/run\/user(?:\/|$)/u.test(normalized)) return;
    if (/^\/(?:var\/)?tmp(?:\/|$)/u.test(normalized)) return;
    if (/(?:^|\/)fnm_multishells(?:\/|$)/u.test(normalized)) return;
  }
  if (seen.has(normalized)) return;
  seen.add(normalized);
  out.push(normalized);
};
// 若 Node 工具目录还带另一份旧 pnpm，确保用安装时选中的那份。
const fs = require("node:fs");
const shadowed = nodeDir !== pnpmDir && fs.existsSync(nodeDir + "/pnpm");
if (shadowed) push(pnpmDir, true);
push(nodeDir, false);
push(pnpmDir, true);
push(localBin, false);
if (pnpmHome) push(pnpmHome + "/bin", true);
for (const entry of String(userPath || "").split(":")) push(entry, true);
for (const entry of ["/usr/local/bin", "/usr/bin", "/bin"]) push(entry, false);
process.stdout.write(out.join(":"));
' "$NODE_BIN_DIR" "$PNPM_BIN_DIR" "$HOME/.local/bin" "${PATH:-}" "${PNPM_HOME:-}")"

# 与安装器/升级器的子命令共用同一个入口；若只在会话临时目录可见，不生成有问题的单元。
if [ "$USE_SYSTEMD" -eq 1 ] && command -v systemctl >/dev/null 2>&1; then
  if ! service_pnpm="$(PATH="$SERVICE_PATH" type -P pnpm)" || ! [ "$service_pnpm" -ef "$PNPM_BIN" ]; then
    echo "install: 后台服务 PATH 找不到安装时的 pnpm；请将 pnpm 12+ 安装在持久的 bin 目录后重试" >&2
    exit 1
  fi
  service_node="$(PATH="$SERVICE_PATH" type -P node || true)"
  if ! [ "$service_node" -ef "$NODE_BIN_DIR/node" ]; then
    echo "install: pnpm 启动器目录遮蔽了服务 Node；请将 node 和 pnpm 放在同一工具链，或配置独立的 PNPM_HOME/bin" >&2
    exit 1
  fi
  export PATH="$SERVICE_PATH"
fi

# 沿用升级器的 assistant 角色校验，不另定版本策略；离线安装不允许 Corepack 下载。
export npm_config_manage_package_manager_versions=false NPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS=false
if [ "$OFFLINE" -eq 1 ]; then export COREPACK_ENABLE_NETWORK=0; fi
if [ "$DRY_RUN" -eq 0 ]; then
  "$NODE_BIN" "$REPO_ROOT/deploy/upgrade-lib.mjs" pnpm-binding >/dev/null
fi

unit_env() {
  "$NODE_BIN" -e '
const [key, input] = process.argv.slice(1);
if (/[\r\n]/u.test(input)) { console.error("install: " + key + " 不能含有换行"); process.exit(1); }
const value = input.replaceAll("%", "%%");
const assignment = key + "=" + value;
if (/[\s"\x27\\]/u.test(value)) {
  process.stdout.write("\"" + assignment.replace(/\\/gu, "\\\\").replace(/"/gu, "\\\"") + "\"");
} else {
  process.stdout.write(assignment);
}
' "$1" "$2"
}
SERVICE_PATH_ENV="$(unit_env PATH "$SERVICE_PATH")"
PNPM_HOME_LINE=""
if [ -n "${PNPM_HOME:-}" ]; then
  PNPM_HOME_LINE="Environment=$(unit_env PNPM_HOME "$PNPM_HOME")"
fi

# gen-preset.mjs 依赖 js-yaml；首次从 GitHub 克隆的缓存没有 node_modules，按需补齐。
if [ "$DRY_RUN" -eq 0 ] && { [ ! -d "$REPO_ROOT/node_modules/js-yaml" ] ||
    { [ "$BUNDLE_PROTOCOL" = link ] && [ ! -d "$REPO_ROOT/packages/assistant-native-im/node_modules/@deepseek-ai/cordis-plugin-im-core" ]; }; }; then
  say "install: 准备 $REPO_ROOT 的部署脚本依赖"
  if [ "$OFFLINE" -eq 1 ]; then
    run "$PNPM_BIN" --dir "$REPO_ROOT" install --frozen-lockfile --offline
  else
    run "$PNPM_BIN" --dir "$REPO_ROOT" install --frozen-lockfile
  fi
fi

# ── 0.1 基线核对：安装、校验、运行必须是同一份 DSH ──────────────────────────────
# 基线只写在 gen-preset.mjs 一处，这里读出来，避免两处版本号漂移。
if [ -f "$REPO_ROOT/deploy/upgrade-lib.mjs" ]; then
  "$NODE_BIN" "$REPO_ROOT/deploy/upgrade-lib.mjs" node-check --dsh-bin "$DSH_BIN" --repo "$REPO_ROOT" >/dev/null \
    || exit 1
fi
BASELINE_VERSION="$(sed -n "s/^const BASELINE_VERSION = '\([^']*\)'.*$/\1/p" "$REPO_ROOT/deploy/gen-preset.mjs" | head -n 1)"
[ -n "$BASELINE_VERSION" ] || { echo "install: 无法从 deploy/gen-preset.mjs 读出 BASELINE_VERSION" >&2; exit 1; }
DSH_VERSION="$("$DSH_BIN" --version 2>/dev/null | tail -n 1 | tr -d '[:space:]' || true)"
[ -n "$DSH_VERSION" ] || { echo "install: 无法执行 `$DSH_BIN --version`；请确认 DSH_BIN 指向可用的 dsh" >&2; exit 1; }
if [ "$DSH_VERSION" != "$BASELINE_VERSION" ]; then
  cat >&2 <<EOF
install: DSH 版本不匹配，拒绝继续（安装/校验/运行必须用同一套 DSH）
  DSH_BIN       = $DSH_BIN
  dsh --version = $DSH_VERSION
  项目基线      = $BASELINE_VERSION（deploy/gen-preset.mjs）

两种解决方式：
  1. 升级全局 dsh：pnpm add -g @deepseek-ai/dsh@$BASELINE_VERSION
  2. 指向已安装的匹配版本：
     DSH_BIN=/path/to/dsh@$BASELINE_VERSION $0 ...
EOF
  exit 1
fi
# preset 校验也必须用同一棵树：优先按私有运行时根目录校验，否则按 DSH_BIN 同树校验。
if [ -n "$RUNTIME_ROOT" ]; then
  if ! WEB_APP_DIR="$("$NODE_BIN" "$REPO_ROOT/deploy/gen-preset.mjs" --print-web-app --runtime-root "$RUNTIME_ROOT")"; then
    echo "install: 无法定位私有运行时 $RUNTIME_ROOT 内的同树 dsh-web-app（需要 @deepseek-ai/dsh-web-app@$BASELINE_VERSION）" >&2
    exit 1
  fi
elif ! WEB_APP_DIR="$("$NODE_BIN" "$REPO_ROOT/deploy/gen-preset.mjs" --print-web-app --dsh-bin "$DSH_BIN")"; then
  echo "install: 无法定位 $DSH_BIN 所属安装树里的 dsh-web-app（需要 @deepseek-ai/dsh-web-app@$BASELINE_VERSION）" >&2
  exit 1
fi

say "install: DSH_HOME=$DSH_HOME"
say "install: dsh=$DSH_BIN（$DSH_VERSION）"
say "install: dsh-web-app=$WEB_APP_DIR"
say "install: node=$NODE_BIN_DIR"

# 先只读核对实际参与组合的用户层；不自动改写旧 Profile。
node "$REPO_ROOT/deploy/profile-preflight.mjs" "$PROFILE_DIR" "$DSH_HOME"

# ── 1. 目录骨架 ────────────────────────────────────────────────────────────────
for dir in "$DSH_HOME" "$DSH_HOME/identity" "$DSH_HOME/identity-history" "$DSH_HOME/skills" \
           "$DSH_HOME/memory" "$DSH_HOME/runtimes" "$DSH_HOME/releases" "$DSH_HOME/deployments" \
           "$DSH_HOME/staging" "$DSH_HOME/rollback" \
           "$DSH_HOME/sessions" "$DSH_HOME/storages" "$DSH_HOME/workspace" "$DSH_HOME/workspace/inbox" \
           "$DSH_HOME/run" "$DSH_HOME/audit" "$DSH_HOME/logs" "$CONFIG_DIR"; do
  run mkdir -p "$dir"
done
run chmod 700 "$DSH_HOME" "$CONFIG_DIR"

# ── 2. 身份文件与 env（只在缺失时落地）────────────────────────────────────────
copy_if_missing() {
  local source="$1" target="$2" mode="${3:-600}"
  if [ -f "$target" ]; then
    say "install: 保留已有 $target"
    return
  fi
  run install -m "$mode" "$source" "$target"
}
copy_if_missing "$REPO_ROOT/deploy/templates/SOUL.md.tmpl" "$DSH_HOME/identity/SOUL.md" 600
copy_if_missing "$REPO_ROOT/deploy/templates/SYSTEM.md.tmpl" "$DSH_HOME/identity/SYSTEM.md" 600
copy_if_missing "$REPO_ROOT/deploy/templates/AGENTS.md.tmpl" "$DSH_HOME/AGENTS.md" 600
# 长期记忆：只创建空的模板，绝不覆盖 —— 里面是助理自己攒下来的事实与用户偏好。
copy_if_missing "$REPO_ROOT/deploy/templates/MEMORY.md.tmpl" "$DSH_HOME/memory/MEMORY.md" 600
copy_if_missing "$REPO_ROOT/deploy/templates/USER.md.tmpl" "$DSH_HOME/memory/USER.md" 600
copy_if_missing "$REPO_ROOT/deploy/templates/env.example" "$CONFIG_DIR/env" 600
# 已有 env 不受 copy_if_missing 的权限约束：手工建的 644 文件会让同机其它用户读到 token。
if [ -f "$CONFIG_DIR/env" ] && [ "$(stat -c '%a' "$CONFIG_DIR/env")" != "600" ]; then
  say "install: 收紧 $CONFIG_DIR/env 权限为 600"
  run chmod 600 "$CONFIG_DIR/env"
fi

# 内置 skills 模板：只在缺失时落地，保留用户在本机对 skill 的自定义修改。
if [ -d "$REPO_ROOT/deploy/templates/skills" ]; then
  for skill_dir in "$REPO_ROOT/deploy/templates/skills"/*; do
    [ -d "$skill_dir" ] || continue
    skill_name="$(basename "$skill_dir")"
    [ -f "$skill_dir/SKILL.md" ] || continue
    run mkdir -p "$DSH_HOME/skills/$skill_name"
    copy_if_missing "$skill_dir/SKILL.md" "$DSH_HOME/skills/$skill_name/SKILL.md" 600
  done
fi

# ── 3. preset 快照 ────────────────────────────────────────────────────────────
say "install: 生成 preset 快照并核对 row 引用（--web-app $WEB_APP_DIR）"
# --strict：本 bundle 引用的 row id / 包名必须全部命中（安装时不允许"悄悄失效"的补丁）。
if [ "$DRY_RUN" -eq 1 ]; then
  say "  + node $REPO_ROOT/deploy/gen-preset.mjs --strict --web-app $WEB_APP_DIR"
else
  node "$REPO_ROOT/deploy/gen-preset.mjs" --strict --web-app "$WEB_APP_DIR"
fi

# ── 4. profile ────────────────────────────────────────────────────────────────
if [ -z "$BUNDLE_FLAVOR" ]; then
  BUNDLE_FLAVOR="$(node -e 'const fs=require("node:fs");try{const p=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));console.log(p.dependencies?.["@junjiangao/assistant-core-bundle"] && !p.dependencies?.["@junjiangao/assistant-bundle"] ? "core":"full");}catch{console.log("full");}' "$PROFILE_DIR/package.json")"
fi
case "$BUNDLE_FLAVOR" in
  core) BUNDLE_PACKAGE="assistant-core-bundle" ;;
  full) BUNDLE_PACKAGE="assistant-bundle" ;;
  *) echo "install: --bundle 仅支持 core 或 full" >&2; exit 2 ;;
esac
BUNDLE_DIR="$REPO_ROOT/packages/$BUNDLE_PACKAGE"
BUNDLE_NAME="@junjiangao/$BUNDLE_PACKAGE"
# Source closure must be complete before package-manager or Profile mutations.
LOCAL_PACKAGES="$(node "$REPO_ROOT/deploy/local-packages.mjs" "$BUNDLE_DIR")"
BUNDLE_SPEC="$BUNDLE_PROTOCOL:$BUNDLE_DIR"
if [ ! -f "$PROFILE_DIR/package.json" ]; then
  say "install: 初始化 profile assistant（首次会创建 package.json 与 pnpm 工作区设置）"
  run "$DSH_BIN" plugin --profile assistant add "$BUNDLE_SPEC"
else
  # 与子依赖同一条口径：协议要对（--link 要求 link:、默认要求 file:），
  # 且声明目标必须指向**当前仓库**的 packages/assistant-bundle —— 指向旧 checkout 时重新 add 收敛。
  # （link 模式再核对 node_modules 里的实际链接；file: 是 pnpm 快照，不必同路径。）
  if ! node -e '
const fs = require("node:fs");
const path = require("node:path");
const manifestPath = process.argv[1];
const protocol = process.argv[2];
const wanted = process.argv[3];
const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
const spec = manifest.dependencies?.[process.argv[4]];
if (typeof spec !== "string" || !spec.startsWith(protocol + ":")) process.exit(1);
const real = (target) => {
  try { return fs.realpathSync.native(target); } catch { return undefined; }
};
const expected = real(wanted);
if (expected === undefined) process.exit(1);
const declared = real(path.resolve(path.dirname(manifestPath), spec.slice(protocol.length + 1)));
if (declared !== expected) process.exit(1);
const installed = path.join(path.dirname(manifestPath), "node_modules", process.argv[4]);
// 恢复备份会保留 profile 清单，但需要重新安装被排除的依赖。
if (!fs.existsSync(path.join(installed, "package.json"))) process.exit(1);
if (protocol === "link") {
  if (real(installed) !== expected) process.exit(1);
}
' "$PROFILE_DIR/package.json" "$BUNDLE_PROTOCOL" "$BUNDLE_DIR" "$BUNDLE_NAME" 2>/dev/null; then
    say "install: assistant-bundle 缺失或与当前仓库不一致，重新安装（$BUNDLE_PROTOCOL:$REPO_ROOT/packages/assistant-bundle）"
    run "$DSH_BIN" plugin --profile assistant add "$BUNDLE_SPEC"
  fi
fi

# `link:` 安装不会展开 bundle 包的依赖（pnpm 只链接它本身），因此开发模式要把
# **bundle 声明为本地依赖的全部同级包**显式 link 进 profile。
# 清单从 assistant-bundle/package.json 的 file:/link: 依赖推导：新增通道/工具包不会再漏（reviewer #1）。
if [ "$BUNDLE_PROTOCOL" = "link" ]; then
  [ -n "$LOCAL_PACKAGES" ] || { echo "install: assistant-bundle 没有声明任何本地依赖，link 模式无事可做" >&2; exit 1; }
  while IFS=$'\t' read -r package_name package_dir; do
    [ -n "$package_name" ] || continue
    if [ ! -f "$package_dir/package.json" ]; then
      echo "install: bundle 依赖 $package_name 指向 $package_dir，但那里没有 package.json" >&2
      exit 1
    fi
    # 不只看"包名在不在"：协议必须是 link:，且声明目标与 node_modules 里的实际链接
    # 都要指向**当前仓库**——否则会静默用着旧仓库/旧协议（file: 快照）跑开发模式。
    if ! node -e '
const fs = require("node:fs");
const path = require("node:path");
const manifestPath = process.argv[1];
const name = process.argv[2];
const wanted = process.argv[3];
const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
const spec = manifest.dependencies?.[name];
if (typeof spec !== "string" || !spec.startsWith("link:")) process.exit(1);
const real = (target) => {
  try { return fs.realpathSync.native(target); } catch { return undefined; }
};
const expected = real(wanted);
if (expected === undefined) process.exit(1);
if (real(path.resolve(path.dirname(manifestPath), spec.slice("link:".length))) !== expected) process.exit(1);
if (real(path.join(path.dirname(manifestPath), "node_modules", name)) !== expected) process.exit(1);
' "$PROFILE_DIR/package.json" "$package_name" "$package_dir" 2>/dev/null; then
      say "install: link 模式收敛 $package_name → $package_dir"
      run "$DSH_BIN" plugin --profile assistant add "link:$package_dir"
    fi
  done <<< "$LOCAL_PACKAGES"
fi

say "install: 对齐 $BUNDLE_FLAVOR 组合，基础层唯一插入、能力层按需启用"
if [ "$DRY_RUN" -eq 1 ]; then
  say "  + node deploy/profile-bundles.mjs --bundle $BUNDLE_FLAVOR"
else
  node "$REPO_ROOT/deploy/profile-bundles.mjs" --manifest "$PROFILE_DIR/package.json" --repo "$REPO_ROOT" --protocol "$BUNDLE_PROTOCOL" --bundle "$BUNDLE_FLAVOR"
fi
run "$DSH_BIN" plugin --profile assistant install
run "$NODE_BIN" "$REPO_ROOT/deploy/profile-preflight.mjs" --native-installed "$PROFILE_DIR" "$BASELINE_VERSION"

# ── 5. systemd ────────────────────────────────────────────────────────────────
render() {
  local template="$1" target="$2"
  if [ "$DRY_RUN" -eq 1 ]; then
    say "  + 渲染 $target"
    return
  fi
  local temporary
  temporary="$(mktemp -- "$target.tmp-XXXXXXXX")" || return
  if ! node -e '
const fs = require("node:fs");
const [templatePath, outPath, repoRoot, dshBin, assistantHome, dshHome, configDir, nodeBinDir, pnpmBinDir, servicePathEnv, pnpmHomeLine, recoveryCli, guarded, managedUnit] = process.argv.slice(1);
let content = fs.readFileSync(templatePath, "utf8");
const recoveryHome = require("node:path").resolve(assistantHome).replaceAll("%", "%%");
const execArg = value => JSON.stringify(value.replaceAll("$", () => "$$"));
const serviceExecStart = managedUnit === "1" && recoveryCli
  ? execArg(recoveryCli.replaceAll("%", "%%")) + " run --home " + execArg(recoveryHome)
  : dshBin + " --profile assistant";
const replacements = [
  ["@REPO_ROOT@", repoRoot],
  ["@SERVICE_EXEC_START@", serviceExecStart],
  ["@DSH_BIN@", dshBin],
  ["@ASSISTANT_HOME@", assistantHome],
  ["@DSH_HOME@", dshHome],
  ["@CONFIG_DIR@", configDir],
  ["@NODE_BIN_DIR@", nodeBinDir],
  ["@PNPM_BIN_DIR@", pnpmBinDir],
  ["@SERVICE_PATH_ENV@", servicePathEnv],
  ["@RECOVERY_HOME@", recoveryHome],
  // Source-only units have no installed gate. Without a capable CLI they
  // cannot prove even a leftover lease file is vacant.
  ["@UNGUARDED_WRITER_LIMITS@", guarded === "1" ? "" :
    ["native-writer.json", "native-writer.sqlite", "upgrade-transaction/native-handover.json"]
      .map(name => "ConditionPathExists=!" + recoveryHome + "/run/" + name).join("\n")],
  ["@RECOVERY_HOME_ARG@", execArg(recoveryHome)],
  ["@RECOVERY_CLI_ARG@", execArg(recoveryCli.replaceAll("%", "%%"))],
  ["@RECOVERY_HOME_ENV@", JSON.stringify("ASSISTANT_HOME=" + recoveryHome)],
  ["@PNPM_HOME_LINE@", pnpmHomeLine],
];
for (const [token, value] of replacements) {
  content = content.replaceAll(token, () => value);
}
fs.writeFileSync(outPath, content, "utf8");
' "$template" "$temporary" "$REPO_ROOT" "$DSH_BIN" "$ASSISTANT_HOME" "$DSH_HOME" "$CONFIG_DIR" "$NODE_BIN_DIR" "$PNPM_BIN_DIR" "$SERVICE_PATH_ENV" "$PNPM_HOME_LINE" "${service_cli:-}" "$guarded" "${managed_unit:-0}" \
      || ! chmod 644 "$temporary" || ! mv -fT -- "$temporary" "$target"; then
    rm -f -- "$temporary"
    return 1
  fi
}

if [ "$USE_SYSTEMD" -eq 1 ] && command -v systemctl >/dev/null 2>&1; then
  run mkdir -p "$UNIT_DIR"
  # Direct shell/source installs may not have the Rust CLI. An older CLI must
  # not install a gate it cannot satisfy, especially during migration rollback.
  guarded=0
  managed_unit=0
  service_cli="$(PATH="$SERVICE_PATH" type -P dsh-assistant || true)"
  cli_protocol() { [ -n "$1" ] && "$1" __upgrade-admit --protocol 2>/dev/null || true; }
  supports_recovery() {
    local p
    p="$(cli_protocol "$1")"
    [ "$p" = 1 ] || [ "$p" = 2 ]
  }
  supports_managed_run() {
    local p
    p="$(cli_protocol "$1")"
    [ "$p" = 2 ]
  }
  if supports_recovery "$service_cli" && {
    [ -z "${DSH_ASSISTANT_UPGRADE_PROBE:-}" ] || supports_recovery "$DSH_ASSISTANT_UPGRADE_PROBE";
  }; then
    guarded=1
    if supports_managed_run "$service_cli" && {
      [ -z "${DSH_ASSISTANT_UPGRADE_PROBE:-}" ] || supports_managed_run "$DSH_ASSISTANT_UPGRADE_PROBE";
    }; then
      managed_unit=1
    fi
  elif [ -f "$UNIT_DIR/dsh-assistant-reconcile.service" ]; then
    echo "install: 已安装事务守护，但服务 PATH 或本次控制器的 CLI 不兼容；请先 self-update" >&2
    exit 1
  else
    say "install: 未启用升级事务守护；请先更新服务 PATH 中的 dsh-assistant CLI，再运行 install"
  fi
  render "$REPO_ROOT/deploy/systemd/dsh-assistant.service.in" "$UNIT_DIR/dsh-assistant.service"
  if [ "$guarded" = 1 ]; then
    run mkdir -p "$UNIT_DIR/dsh-assistant.service.d"
    render "$REPO_ROOT/deploy/systemd/upgrade-gate.conf.in" "$UNIT_DIR/dsh-assistant.service.d/50-upgrade-gate.conf"
    for name in dsh-assistant-reconcile dsh-assistant-reconcile-boot; do
      render "$REPO_ROOT/deploy/systemd/$name.service.in" "$UNIT_DIR/$name.service"
    done
  fi
  run systemctl --user daemon-reload
  if [ "$guarded" = 1 ]; then
    # A user-manager startup trigger, not an enabled daemon or health timer.
    run systemctl --user enable dsh-assistant-reconcile-boot.service
    # This can be the first guard-capable install inside an existing transaction.
    if [ -n "${DSH_ASSISTANT_UPGRADE_TRANSACTION:-}" ] && [ -f "$DSH_ASSISTANT_UPGRADE_TRANSACTION/request.json" ]; then
      run systemctl --user --no-block start dsh-assistant-reconcile.service
    fi
  fi
  if [ "${DSH_ASSISTANT_PRESERVE_ENABLE:-0}" != 1 ]; then
    run systemctl --user enable dsh-assistant.service
  fi
  if [ "$START" -eq 1 ]; then
    run systemctl --user restart dsh-assistant.service
  else
    say "install: 未重启服务；看门狗（Restart=on-failure + DSH_ASSISTANT_WATCHDOG=1）重启后生效"
  fi
else
  say "install: 跳过 systemd（--no-systemd 或系统没有 systemctl）"
fi

# ── 6. 身份快照 ───────────────────────────────────────────────────────────────
say "install: 身份快照"
if [ "$DRY_RUN" -eq 1 ]; then
  say "  + $REPO_ROOT/deploy/bin/identity-snapshot.sh"
else
  ASSISTANT_HOME="$ASSISTANT_HOME" DSH_HOME="$DSH_HOME" "$REPO_ROOT/deploy/bin/identity-snapshot.sh"
fi

cat <<EOF

安装完成。下一步：
  1. 在 DSH 中配置模型供应商，或在 $CONFIG_DIR/env 中设置 DEEPSEEK_API_KEY。
     Web 手动新建 IM 机器人默认不限制用户或聊天；私用请先按安装文档设置 $DSH_HOME/im-provision.json。
     可选：直接编辑 $DSH_HOME/memory/{MEMORY,USER}.md 预置长期记忆（助理也会用 memory_update 自己维护）
  2. 诊断：$REPO_ROOT/deploy/bin/doctor.sh
  3. 一次性自检：DSH_HOME=$DSH_HOME $DSH_BIN --profile assistant --once "报一下今天的日期"
  4. 常驻：systemctl --user restart dsh-assistant.service
  5. 无登录也常驻：sudo loginctl enable-linger "\$(id -un)"
  6. Web 控制台默认监听 http://127.0.0.1:18080/，可在 $CONFIG_DIR/env 设置 DSH_ASSISTANT_WEB_PORT。
     远程访问时，使用诊断输出中的 SSH 端口转发命令。
EOF
