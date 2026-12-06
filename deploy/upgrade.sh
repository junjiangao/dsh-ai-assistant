#!/usr/bin/env bash
# 升级个人 AI 助理所用的 DSH 与助手 bundle（设计文档 9.7）。
#
# 为什么需要它：DSH 的版本、安装来源（pnpm 全局 / npm 全局 / 官方源码树）与 profile 里的
# bundle 快照必须一起换，任何一个"换了一半"的组合都会让助手在启动后悄悄跑错版本。所以这里
# 把「识别来源 -> 只读预检 -> 停服务 -> 换 DSH -> 重装 profile -> 拉起并验收」做成一条链路。
#
# 三种失败结果，含义不同：
#   预检失败   —— 不进入安装阶段，原来在跑的服务照旧。
#   安装失败   —— 已进入维护窗口但不完整，**保持停机**，修好后重跑本脚本。
#   验收失败   —— 已经拉起但自检不过，返回非零并保留现场（不做重启循环），按提示看 journalctl。
#
# 用法：
#   deploy/upgrade.sh [--dry-run] [--maintenance] [--home <dir>] [--dsh-source <dir>]
#                     [--no-restart] [--no-systemd]
#
#   --dry-run        预检并打印计划，跳过安装、Git 联网和 doctor（Rust CLI 仅从磁盘识别 DSH）
#   --maintenance    授权进入维护窗口（服务正在运行却没传它，会在任何写入/停服之前失败）
#   --home <dir>     助理数据根（默认 ~/.dsh-assistant；与 install.sh 同源）
#   --dsh-source     官方 deepseek-harness 源码仓库目录（也可用 DSH_SOURCE_DIR）
#   --dsh-bin        要升级的那一份 dsh（等价于 DSH_BIN；与检测结果矛盾时报错）
#   --no-restart     升级后保持停机（只能在服务已停止时使用）
#   dsh-assistant upgrade --recover [--home <dir>] 恢复中断的 Rust 升级事务
#   --no-systemd     没有可用的 systemd --user：不读也不碰 systemd（第一版不切系统级 systemctl，
#                    也不提权）；运行中的实例靠数据根里的 run/host.pid 兜底拒绝。
#
# 环境变量：DSH_BIN 指定要升级的那一份 dsh（与检测结果矛盾时报错）。
#           DSH_SOURCE_PNPM_BIN 指定源码构建用的 pnpm（默认用 PATH 上的；必须精确等于目标 tag
#           声明的 packageManager，与助理侧要求的 major >= 12 是两个角色，不能混用）。
# 退出码：0 成功（或 dry-run 打印完计划）；1 预检/执行/验收失败；2 用法错误。
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ASSISTANT_HOME="${ASSISTANT_HOME:-$HOME/.dsh-assistant}"
CONFIG_DIR="${ASSISTANT_CONFIG_DIR:-$HOME/.config/dsh-assistant}"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
UNIT_FILE="$UNIT_DIR/dsh-assistant.service"
UNIT_NAME="dsh-assistant.service"

# 拉起与验收的等待上限：慢机器/慢盘可以调大，测试用 2 秒避免空等。
WAIT_SECONDS="${UPGRADE_WAIT_SECONDS:-60}"
DRY_RUN=0
MAINTENANCE=0
NO_RESTART=0
NO_SYSTEMD=0
DSH_SOURCE_ARG="${DSH_SOURCE_DIR:-}"
DSH_BIN_ARG="${DSH_BIN:-}"
# 源码构建用的 pnpm（source 角色）：可以显式指定，也可以留在 PATH 上由 pnpm-binding 解析。
SOURCE_PNPM_BIN="${DSH_SOURCE_PNPM_BIN:-}"
# 提交事务时核实出的目标运行时版本（由 "$DSH_TARGET" --version 得到）。
TARGET_DSH_VERSION=""

say() { printf '%s\n' "$*"; }
warn() { printf 'upgrade: %s\n' "$*" >&2; }
die() { printf 'upgrade: %s\n' "$*" >&2; exit 1; }
# 用法说明就是文件头的注释块：按"到 set -euo pipefail 为止"截取，加参数时不用同步改行号。
usage() { sed -n '2,/^set -euo pipefail$/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; }

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=1 ;;
    --maintenance) MAINTENANCE=1 ;;
    --no-restart) NO_RESTART=1 ;;
    --no-systemd) NO_SYSTEMD=1 ;;
    --home)
      [ "$#" -ge 2 ] || die "--home 需要目录参数"
      ASSISTANT_HOME="$2"; shift ;;
    --home=*) ASSISTANT_HOME="${1#--home=}" ;;
    --dsh-source)
      [ "$#" -ge 2 ] || die "--dsh-source 需要目录参数"
      DSH_SOURCE_ARG="$2"; shift ;;
    --dsh-source=*) DSH_SOURCE_ARG="${1#--dsh-source=}" ;;
    --dsh-bin)
      [ "$#" -ge 2 ] || die "--dsh-bin 需要可执行文件路径"
      DSH_BIN_ARG="$2"; shift ;;
    --dsh-bin=*) DSH_BIN_ARG="${1#--dsh-bin=}" ;;
    -h|--help) usage; exit 0 ;;
    *) warn "未知参数 $1"; usage >&2; exit 2 ;;
  esac
  shift
done

[ -f "$REPO_ROOT/deploy/upgrade-lib.mjs" ] || die "缺少 deploy/upgrade-lib.mjs（仓库不完整）"
command -v node >/dev/null 2>&1 || die "找不到 node"
NODE_BIN="$(command -v node)"

# 助理数据根必须是绝对路径：install.sh / doctor.sh / identity-snapshot.sh 只认 ASSISTANT_HOME，
# DSH 只认 DSH_HOME，这里一次导出，避免自定义 --home 时两边分叉。
case "$ASSISTANT_HOME" in
  /*) ;;
  *) ASSISTANT_HOME="$(pwd)/$ASSISTANT_HOME" ;;
esac
# 发布 worktree 放在数据根下，按 <baseline>-<commit> 固定：同版本不同 commit 不会互相踩。
RELEASES_ROOT="$ASSISTANT_HOME/dsh-releases"
export ASSISTANT_HOME
export DSH_HOME="$ASSISTANT_HOME"
if [ "$DRY_RUN" -eq 1 ]; then
  export GIT_OPTIONAL_LOCKS=0 GIT_NO_LAZY_FETCH=1 NODE_DISABLE_COMPILE_CACHE=1
fi

lib() { "$NODE_BIN" "$REPO_ROOT/deploy/upgrade-lib.mjs" "$@"; }
gen_preset() { "$NODE_BIN" "$REPO_ROOT/deploy/gen-preset.mjs" "$@"; }
NATIVE_TRANSACTION=0
if [ "$DRY_RUN" -eq 0 ] && [ -n "${DSH_ASSISTANT_UPGRADE_TRANSACTION:-}" ] \
    && [ -x "${DSH_ASSISTANT_UPGRADE_PROBE:-}" ]; then
  NATIVE_TRANSACTION=1
fi
# 从 lib 的 key<TAB>value 输出里取一个字段（缺失时给空串）。
kv() { printf '%s\n' "$1" | awk -F'\t' -v k="$2" '$1==k{print $2; found=1} END{if(!found) print ""}'; }

# 助理侧的 pnpm（仓库依赖与 Profile 刷新）：major >= 12，且必须 manage=false，
# 否则 pnpm 会按 packageManager 去下载另一个版本（离线/无 TTY 时直接失败）。
assistant_pnpm() {
  local dir="$1"; shift
  ( cd "$dir" && env npm_config_manage_package_manager_versions=false NPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS=false \
      "$ASSISTANT_PNPM_BIN" "$@" )
}

# 源码构建用的 pnpm：同一绝对路径 + 大小写两份 manage=true（尊重源码树自己的 packageManager）。
source_pnpm() {
  local dir="$1"; shift
  ( cd "$dir" && env npm_config_manage_package_manager_versions=true NPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS=true \
      "$SOURCE_PNPM_BIN" "$@" )
}

# 目标 DSH 同树的 dsh-web-app：生成器的真实报错必须原样带出来（缺依赖与结构不匹配的差别全在
# stderr 里，统一说成"缺少同树 dsh-web-app"会把 ERR_MODULE_NOT_FOUND 藏掉）。
resolve_webapp() {
  local out
  if ! out="$(gen_preset --print-web-app --dsh-bin "$1" 2>&1)"; then
    die "无法定位 $1 同树的 dsh-web-app：
$out"
  fi
  printf '%s\n' "$out" | tail -n 1
}

# 生成器依赖 js-yaml：全新 checkout（或 worktree）里直接调用会报 ERR_MODULE_NOT_FOUND。
# 只在非 dry-run 补齐（dry-run 承诺零写盘），且必须在停服之前完成。
ensure_repo_deps() {
  [ "$DRY_RUN" -eq 0 ] || return 0
  if ( cd "$REPO_ROOT" && "$NODE_BIN" -e 'import("js-yaml").then(() => {}, () => process.exit(1))' ) 2>/dev/null; then
    return 0
  fi
  [ -f "$REPO_ROOT/pnpm-lock.yaml" ] || return 0
  # link 模式下仓库就是运行中的代码：停服之前绝不在这里动它的 node_modules。
  [ "$PROTOCOL" != "link" ] \
    || die "仓库依赖缺失（js-yaml 不可导入），且当前是 link 模式（仓库就是运行中的代码）：请先手工在 $REPO_ROOT 跑 pnpm install --frozen-lockfile"
  say "upgrade: 仓库依赖缺失（js-yaml 不可导入）：先安装 $REPO_ROOT"
  assistant_pnpm "$REPO_ROOT" install --frozen-lockfile \
    || die "仓库依赖安装失败（js-yaml 仍不可导入）；升级未开始，服务未被触碰"
}

# 提交事务：把本次真实生效的目标运行时交给 Rust。它会把 --target-dsh-bin/--target-dsh-version
# 写进 journal，结果文件里的 toDshVersion/effectiveDshBin 都来自这里——不再盲探 DSH_BIN/PATH
# （全局 pnpm 安装与隔离运行时可以不是同一个版本）。
commit_transaction() {
  TARGET_DSH_VERSION="$("$DSH_TARGET" --version 2>/dev/null | tail -n 1 | tr -d '[:space:]')"
  "$DSH_ASSISTANT_UPGRADE_PROBE" __upgrade-commit \
    --target-dsh-bin "$DSH_TARGET" --target-dsh-version "$TARGET_DSH_VERSION"
}

BASELINE="$(sed -n "s/^const BASELINE_VERSION = '\([^']*\)'.*$/\1/p" "$REPO_ROOT/deploy/gen-preset.mjs" | head -n 1)"
[ -n "$BASELINE" ] || die "无法从 deploy/gen-preset.mjs 读出 BASELINE_VERSION"

# ── 0. systemd 与服务状态（只读）─────────────────────────────────────────────
# --no-systemd 是"完全不碰 systemd"：连探测都不做。隔离演练/CI 里 systemctl 往往连得到宿主机的
# 真实会话，读它的单元（ExecStart/EnvironmentFile）会把宿主机的生产实例当成被升级对象，
# 拿它的 dsh 去交叉校验；这种情况下"服务还在跑"由 run/host.pid 兜底拒绝。
SYSTEMD_AVAILABLE=0
if [ "$NO_SYSTEMD" -eq 0 ] && command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
  SYSTEMD_AVAILABLE=1
fi
if [ "$SYSTEMD_AVAILABLE" -eq 0 ] && [ "$NO_SYSTEMD" -eq 0 ]; then
  die "没有可用的 systemd --user：请显式传 --no-systemd（第一版不切系统级 systemctl，也不提权）"
fi

# 生效单元的运行状态：写入前必须拿到 safe=yes（inactive/dead 且没有 MainPID、ControlPID）。
# 任何过渡态（activating / auto-restart / deactivating …）都拒绝继续；查询异常同样拒绝。
UNIT_STATE=""
PID_LOCK="${ASSISTANT_HOME}/run/host.pid"
PID_LOCK_DETAIL=""

# 不论是否由 systemd 管理，pid 锁都必须不存在，或锁里的进程已经退出。
# 锁读不出来（格式坏了/权限不足）一律当成异常：宁可拒绝写入，也不要在手工实例还在跑时动安装树。
# 返回值：0=锁文件不存在或进程已退出，1=进程还在跑，2=锁存在但读不出来/内容不合法/无法判定。
# 只有"锁不存在"与"严格纯数字 pid 的 ESRCH"算停：其它一律按异常，由调用方拒写。
pid_lock_stopped() {
  local out state code
  PID_LOCK_DETAIL=""
  out="$(lib pid --file "$PID_LOCK" 2>/dev/null)" || return 2
  state="$(kv "$out" state)"
  code="$(kv "$out" code)"
  case "$state" in
    gone) return 0 ;;
    running) PID_LOCK_DETAIL="running/$(kv "$out" pid)"; return 1 ;;
    *) PID_LOCK_DETAIL="${state:-error}/${code:-unknown}"; return 2 ;;
  esac
}

require_pid_lock_stopped() {
  local stage="$1" lock=0
  pid_lock_stopped || lock=$?
  if [ "$lock" -eq 1 ]; then
    die "检测到助理进程仍在运行（pid 锁 $PID_LOCK：${PID_LOCK_DETAIL:-未知}，$stage）：先停掉它并确认锁文件消失后重跑"
  fi
  if [ "$lock" -ne 0 ]; then
    die "pid 锁 $PID_LOCK 无法判定（${PID_LOCK_DETAIL:-未知}，$stage）：锁文件读不出来或内容不是纯数字 pid，拒绝在这些情况下写入"
  fi
}

require_stopped() {
  local stage="$1" out state
  if [ "$SYSTEMD_AVAILABLE" -eq 1 ]; then
    if ! out="$(lib unit-state --unit "$UNIT_NAME")"; then
      die "无法读取 $UNIT_NAME 的运行状态（$stage）：拒绝在状态未知时写入"
    fi
    state="$(kv "$out" safe)"
    UNIT_STATE="$(kv "$out" activeState)/$(kv "$out" subState) main=$(kv "$out" mainPid) control=$(kv "$out" controlPid)"
    if [ "$state" != "yes" ]; then
      die "服务未停稳（$stage）：ActiveState=$(kv "$out" activeState) SubState=$(kv "$out" subState) MainPID=$(kv "$out" mainPid) ControlPID=$(kv "$out" controlPid)；过渡状态或残留进程一律不写入（pid 缺失或非纯数字同样按异常处理）"
    fi
  fi
  # 不论有没有 systemd，都再核对一次 pid 锁：预检之后被手工拉起的实例同样会踩踏安装树。
  require_pid_lock_stopped "$stage"
}

UNIT_RUNNING=0
if [ "$SYSTEMD_AVAILABLE" -eq 1 ] && systemctl --user is-active --quiet "$UNIT_NAME"; then
  UNIT_RUNNING=1
fi
if [ "$UNIT_RUNNING" -eq 0 ]; then
  # systemd 说没跑，但 pid 锁还在：可能是手工起的实例，同样必须先停。
  require_pid_lock_stopped "预检"
fi

if [ "$UNIT_RUNNING" -eq 1 ] && [ "$DRY_RUN" -eq 0 ] && [ "$MAINTENANCE" -eq 0 ]; then
  die "服务正在运行（$UNIT_NAME），升级会打断它：加 --maintenance 明确授权维护窗口，或先 systemctl --user stop $UNIT_NAME"
fi
if [ "$UNIT_RUNNING" -eq 1 ] && [ "$NO_RESTART" -eq 1 ]; then
  die "--no-restart 只能在服务已停止时使用（当前 $UNIT_NAME 正在运行）"
fi
# ── 1. 只读预检 ──────────────────────────────────────────────────────────────
# --no-systemd 时不传 --unit：库在拿不到 systemd 时会退回读磁盘单元文件，隔离演练里那可能是
# 宿主机真实单元（ExecStart/DSH_HOME 都会污染判定）。
plan_args=(plan --baseline "$BASELINE" --unit-name "$UNIT_NAME"
  --systemd "$([ "$SYSTEMD_AVAILABLE" -eq 1 ] && echo yes || echo no)")
[ "$NO_SYSTEMD" -eq 0 ] && plan_args+=(--unit "$UNIT_FILE")
[ -n "$DSH_BIN_ARG" ] && plan_args+=(--dsh-bin "$DSH_BIN_ARG")
[ -n "$DSH_SOURCE_ARG" ] && plan_args+=(--dsh-source "$DSH_SOURCE_ARG")
[ "$DRY_RUN" -eq 1 ] && plan_args+=(--dry-run)

if ! plan_out="$(lib "${plan_args[@]}")"; then
  exit 1
fi
KIND="$(kv "$plan_out" kind)"
DSHBIN="$(kv "$plan_out" dshbin)"
DSHVERSION="$(kv "$plan_out" dshversion)"
VERSIONMATCH="$(kv "$plan_out" versionmatch)"
TREE="$(kv "$plan_out" tree)"
WEBAPP="$(kv "$plan_out" webapp)"
PRESET_BIN="$(kv "$plan_out" presetbin)"
UNITDSH="$(kv "$plan_out" unitdsh)"
UNITDSHHOME="$(kv "$plan_out" unitdshhome)"
UNITASSISTANTHOME="$(kv "$plan_out" unitassistanthome)"
UNITENVFILES="$(kv "$plan_out" unitenvfiles)"
UNITEFFECTIVE="$(kv "$plan_out" uniteffective)"
WRITEPATH="$(kv "$plan_out" writepath)"
NPM_PREFIX="$(kv "$plan_out" npmprefix)"
SOURCETREE="$(kv "$plan_out" sourcetree)"
SOURCETARGET="$(kv "$plan_out" sourcetarget)"
SOURCETARGETFROM="$(kv "$plan_out" sourcetargetfrom)"

# journal 里的 fromDshVersion 用预检核实过的当前版本：提交、收尾失败与残留事务补全都从
# journal 读，不再等到那时去盲探 DSH_BIN/PATH（隔离运行时与全局安装可以不是同一个版本）。
export DSH_ASSISTANT_UPGRADE_FROM_VERSION="$DSHVERSION"

[ -n "$DSHBIN" ] || die "预检没有给出 dsh 路径"
case "$KIND" in
  pnpm|npm|source) ;;
  *) die "未知的 DSH 安装来源：$KIND" ;;
esac

# ── 1.0 pnpm 角色绑定（停服之前完成）─────────────────────────────────────────
# 助理侧：major >= 12，manage=false，并把确认过的目录置顶 PATH（install.sh 与 lib 的子进程
# 都按 PATH 找 pnpm）。源码构建那份在源码分支里单独绑定。
ASSISTANT_PNPM_BIN=""
ASSISTANT_PNPM_BINDIR=""
if [ "$DRY_RUN" -eq 0 ]; then
  if ! pnpm_out="$(lib pnpm-binding)"; then
    exit 1
  fi
  ASSISTANT_PNPM_BIN="$(kv "$pnpm_out" assistantbin)"
  ASSISTANT_PNPM_BINDIR="$(kv "$pnpm_out" assistantbindir)"
  [ -n "$ASSISTANT_PNPM_BIN" ] || die "PATH 里找不到 pnpm：助理侧无法刷新 Profile 依赖"
  export npm_config_manage_package_manager_versions=false
  export NPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS=false
  case ":$PATH:" in
    *":$ASSISTANT_PNPM_BINDIR:"*) ;;
    *) PATH="$ASSISTANT_PNPM_BINDIR:$PATH"; export PATH ;;
  esac
  say "upgrade: 助理侧 pnpm  $ASSISTANT_PNPM_BIN（$(kv "$pnpm_out" assistantversion)，要求 major >= 12，manage=false）"
fi

# 数据根：单元里生效的 DSH_HOME / ASSISTANT_HOME 必须与本次 --home 一致。
our_home_real="$(realpath -m -- "$ASSISTANT_HOME" 2>/dev/null || printf '%s' "$ASSISTANT_HOME")"
check_home_var() {
  local name="$1" value="$2" actual
  [ -n "$value" ] || return 0
  actual="$(realpath -m -- "$value" 2>/dev/null || printf '%s' "$value")"
  [ "$actual" = "$our_home_real" ] || die "生效单元里的 $name=$value 与本次 --home=$ASSISTANT_HOME 不一致：先把两者对齐再升级（重跑 deploy/install.sh --home <同一个目录>）"
}
check_home_var DSH_HOME "$UNITDSHHOME"
check_home_var ASSISTANT_HOME "$UNITASSISTANTHOME"

# 生效单元用的 env 文件路径必须被原样保留（install.sh 重新渲染单元时不能改回默认路径）。
# 即使文件当前不存在也照样沿用：运行中的单元指向哪里，重装后就该还是哪里。
if [ -n "$UNITENVFILES" ]; then
  first_env="${UNITENVFILES%%,*}"
  CONFIG_DIR="$(dirname "$first_env")"
  export ASSISTANT_CONFIG_DIR="$CONFIG_DIR"
  if [ -f "$first_env" ]; then
    say "upgrade: env 文件   $first_env（沿用生效单元的路径）"
  else
    warn "生效单元声明的 env 文件 $first_env 当前不存在；仍沿用该路径（重启前请确认它存在）"
  fi
fi
export ASSISTANT_CONFIG_DIR="$CONFIG_DIR"

# 目标全局安装目录的写权限：别等停完服务才发现写不进去。
if [ "$NATIVE_TRANSACTION" -eq 0 ] && [ -n "$WRITEPATH" ] && [ "$KIND" != "source" ] && [ "$VERSIONMATCH" != "yes" ]; then
  if ! lib writable --path "$WRITEPATH" >/dev/null; then
    exit 1
  fi
fi

# 插件安装模式必须保持不变（link: 开发 / file: 生产快照）。
if ! profile_out="$(lib profile --home "$ASSISTANT_HOME")"; then
  exit 1
fi
PROTOCOL="$(kv "$profile_out" protocol)"
PROFILE_TARGET="$(kv "$profile_out" target)"
PROFILE_BUNDLE="$(kv "$profile_out" bundle)"
PROFILE_BUNDLE="${PROFILE_BUNDLE:-assistant-bundle}"
case "$PROFILE_BUNDLE" in assistant-bundle|assistant-core-bundle) ;; *) die "未知组合包 $PROFILE_BUNDLE" ;; esac
case "$PROTOCOL" in
  link|file) ;;
  *) die "无法确定 profile 的安装模式（protocol=$PROTOCOL）" ;;
esac

# 生成器要 import js-yaml：全新 checkout/worktree 里先补齐依赖，否则真实报错会被
# 后续提示掩盖成"Cordis 结构不匹配"。
ensure_repo_deps

# 生成的 preset 是否被本地手改：用 Git 判断，与当前 DSH 版本无关（版本不匹配时同样要查）。
if ! preset_git="$(lib preset-clean --repo "$REPO_ROOT")"; then
  exit 1
fi
if [ "$(kv "$preset_git" clean)" != "yes" ] || [ "$(kv "$preset_git" tracked)" != "yes" ]; then
  die "生成的 preset 快照被本地改过（或未被跟踪）：$(kv "$preset_git" status)
upgrade: 先在仓库里跑 node deploy/gen-preset.mjs 并 review diff，把生成文件恢复到与仓库一致"
fi
PRESET_CHECK="通过（Git 校验）"
# 当前 DSH 就是目标版本时，再让生成器核对一遍 row 引用（版本不同时它只能比较"另一棵树"的快照）。
if [ "$VERSIONMATCH" = "yes" ]; then
  if ! preset_message="$(gen_preset --check --dsh-bin "${PRESET_BIN:-$DSHBIN}" 2>&1)"; then
    die "$preset_message
upgrade: 生成的 preset 快照与仓库不一致（本地手改或引用缺失）：先在仓库里跑 node deploy/gen-preset.mjs 并 review diff"
  fi
  PRESET_CHECK="通过（Git + 生成器校验）"
fi

# link 模式的仓库就是运行中的代码：预检阶段确认它与 profile 声明的目标一致。
if [ "$PROTOCOL" = "link" ]; then
  repo_bundle="$(realpath -m -- "$REPO_ROOT/packages/$PROFILE_BUNDLE" 2>/dev/null || printf '%s' "$REPO_ROOT/packages/$PROFILE_BUNDLE")"
  target_real="$(realpath -m -- "$PROFILE_TARGET" 2>/dev/null || printf '%s' "$PROFILE_TARGET")"
  [ "$repo_bundle" = "$target_real" ] || die "profile 的 link: 目标 $PROFILE_TARGET 不是当前仓库的 packages/$PROFILE_BUNDLE：请先在当前仓库跑 deploy/install.sh --link 收敛"
fi

# ── 2. 源码模式：停服务前完成校验、worktree 与构建 ────────────────────────────
DSH_TARGET="$DSHBIN"
WEBAPP_TARGET="$WEBAPP"
RELEASE_DIR=""
RELEASE_IN_USE=0
# 全新 checkout 里 plan 运行时 js-yaml 还没装好，WEBAPP 可能是空的：ensure_repo_deps 补齐依赖后
# 在这里重算一次，否则要等到 Profile 重装之后才发现拿不到同树 dsh-web-app。
# 只有"同版本 + 非源码"能在这里解析：手上这份树就是目标基线，重算才有意义。
# 其它路径一律不在这里解析（旧树里根本不存在目标基线的 dsh-web-app，硬解会拿旧树去报版本不符）：
#  - 源码模式：目标树在第 2 步构建出来之后由构建产物给出；
#  - 跨版本（无论是否受管事务、是否 dry-run）：受管事务由第 3 步的暂存运行时给出，
#    其余由 4.2 全局升级完成后解析。
if [ -z "$WEBAPP_TARGET" ] && [ "$KIND" != "source" ] && [ "$VERSIONMATCH" = "yes" ]; then
  WEBAPP_TARGET="$(resolve_webapp "$DSH_TARGET")"
fi
if [ "$KIND" = "source" ]; then
  SOURCE_DIR="$SOURCETARGET"
  [ -n "$SOURCE_DIR" ] || die "源码模式的预检没有给出目标源码树"
  if [ "$SOURCETARGETFROM" = "main-checkout" ]; then
    say "upgrade: 当前跑的是 $SOURCETREE 里的发布 worktree，目标源码树取同仓库主 checkout $SOURCE_DIR"
  fi
  if [ "$DRY_RUN" -eq 1 ]; then
    # --no-remote：只读预检完全不联网（不 ls-remote、不 fetch、不写 index）。
    lib source-verify --source "$SOURCE_DIR" --baseline "$BASELINE" --no-remote >/dev/null || exit 1
    say "upgrade: [dry-run] 源码树只读校验通过（不 fetch/worktree/build）：$SOURCE_DIR"
  else
    say "upgrade: 校验目标源码树（origin / 干净工作区 / master 或 release tag / tag $BASELINE）"
    if ! source_out="$(lib source-verify --source "$SOURCE_DIR" --baseline "$BASELINE")"; then
      exit 1
    fi
    SOURCE_TAG="$(kv "$source_out" tag)"
    SOURCE_COMMIT="$(kv "$source_out" commit)"
    [ -n "$SOURCE_COMMIT" ] || die "源码校验没有给出 tag 对应的 commit"
    # 源码构建的 pnpm（source 角色）：默认用 PATH 上的那份，可用 DSH_SOURCE_PNPM_BIN 覆盖；
    # 两种解析都必须精确等于目标 tag 的 packageManager（与助理侧的 major >= 12 互不替代）。
    binding_args=(pnpm-binding --source "$SOURCE_DIR" --tag "$SOURCE_TAG")
    [ -n "$SOURCE_PNPM_BIN" ] && binding_args+=(--source-bin "$SOURCE_PNPM_BIN")
    if ! binding_out="$(lib "${binding_args[@]}")"; then
      exit 1
    fi
    SOURCE_PNPM_BIN="$(kv "$binding_out" sourcebin)"
    SOURCE_PNPM_EXPECTED="$(kv "$binding_out" sourceexpected)"
    [ -n "$SOURCE_PNPM_BIN" ] || die "源码构建用的 pnpm 解析失败（没有给出可执行文件）"
    say "upgrade: 源码 pnpm    $SOURCE_PNPM_BIN（$(kv "$binding_out" sourceversion)，目标 tag 要求 $SOURCE_PNPM_EXPECTED，manage=true）"
    # 工具链锁定到目标 tag 声明的那一套（Node / pnpm），避免用错版本构建。
    say "upgrade: 核对工具链（$SOURCE_TAG 声明的 Node/pnpm）"
    if ! toolchain_out="$(lib toolchain --source "$SOURCE_DIR" --tag "$SOURCE_TAG" --pnpm-bin "$SOURCE_PNPM_BIN")"; then
      exit 1
    fi
    SOURCE_SHORT="${SOURCE_COMMIT:0:12}"
    RELEASE_DIR="$RELEASES_ROOT/$BASELINE-$SOURCE_SHORT"
    # "正在使用"必须按 realpath 比对：--home 传符号链接别名时，字面路径前缀匹配会漏判，
    # 结果就是把正在跑的代码目录当空闲目录重建（构建中途会破坏运行实例）。
    release_real="$(realpath -m -- "$RELEASE_DIR" 2>/dev/null || printf '%s' "$RELEASE_DIR")"
    if [ -n "$UNITDSH" ]; then
      unit_dsh_real="$(realpath -m -- "$UNITDSH" 2>/dev/null || printf '%s' "$UNITDSH")"
      case "$unit_dsh_real" in
        "$release_real"/*) RELEASE_IN_USE=1 ;;
      esac
    fi
    RELEASE_DIR="$release_real"
    # 运行中的实例正在用这个目录时只读校验（--in-use）：commit 一致就复用、不一致就报错，
    # 绝不重建、绝不 worktree remove，也不在别人正在跑的目录里重新构建。
    worktree_args=(source-worktree --source "$SOURCE_DIR" --release "$RELEASE_DIR" --commit "$SOURCE_COMMIT")
    [ "$RELEASE_IN_USE" -eq 1 ] && worktree_args+=(--in-use)
    if [ "$RELEASE_IN_USE" -eq 1 ]; then
      say "upgrade: $RELEASE_DIR 正被运行中的实例使用：只读校验，不重建"
      lib "${worktree_args[@]}" >/dev/null || exit 1
    else
      say "upgrade: 准备发布 worktree $RELEASE_DIR（detach 到 $SOURCE_COMMIT）"
      lib "${worktree_args[@]}" >/dev/null || exit 1
      say "upgrade: 在 $RELEASE_DIR 安装依赖并构建（停服务之前完成，失败不会影响运行中的实例）"
      # 用同一绝对路径 + 同一份 manage=true 环境：先验版本再装/构建，避免"验证用一个 pnpm、
      # 构建用另一个"（packageManager 自动切换会悄悄换版本）。
      release_pnpm_version="$(source_pnpm "$RELEASE_DIR" --version 2>/dev/null | tail -n 1 | tr -d '[:space:]')"
      [ "$release_pnpm_version" = "$SOURCE_PNPM_EXPECTED" ] \
        || die "发布 worktree 里的 pnpm 版本是 ${release_pnpm_version:-（读不到）}，期望 $SOURCE_PNPM_EXPECTED（未开始构建，服务未被触碰）"
      source_pnpm "$RELEASE_DIR" install --frozen-lockfile \
        || die "源码依赖安装失败（服务未被触碰，仍在原版本运行）"
      source_pnpm "$RELEASE_DIR" run build \
        || die "源码构建失败（服务未被触碰，仍在原版本运行）"
    fi
    if ! build_out="$(lib source-build-verify --release "$RELEASE_DIR" --baseline "$BASELINE")"; then
      exit 1
    fi
    DSH_TARGET="$(kv "$build_out" bin)"
    WEBAPP_TARGET="$(kv "$build_out" webapp)"
    if [ -z "$DSH_TARGET" ] || [ -z "$WEBAPP_TARGET" ]; then
      die "源码构建校验没有给出可执行文件或 dsh-web-app"
    fi
    say "upgrade: 构建产物 $DSH_TARGET（dsh-web-app=$WEBAPP_TARGET）"
  fi
fi

# ── 3. 打印计划（dry-run 到此为止）────────────────────────────────────────────
if [ "$NATIVE_TRANSACTION" -eq 1 ] && [ "$KIND" != "source" ] && [ "$VERSIONMATCH" != "yes" ]; then
  say "upgrade: 在独立发布目录准备 DSH $BASELINE"
  DSH_TARGET="$("$DSH_ASSISTANT_UPGRADE_PROBE" __upgrade-stage-runtime "$ASSISTANT_HOME" "$BASELINE")" \
    || die "目标 DSH 准备失败"
  [ "$("$DSH_TARGET" --version 2>/dev/null | tail -n 1)" = "$BASELINE" ] || die "隔离运行时版本与基线不一致"
  WEBAPP_TARGET="$(resolve_webapp "$DSH_TARGET")"
  gen_preset --check --web-app "$WEBAPP_TARGET" || die "隔离运行时的 preset 校验失败"
fi
say "upgrade: 数据根      $ASSISTANT_HOME"
say "upgrade: 项目基线    $BASELINE"
say "upgrade: DSH 来源    $KIND（$DSHBIN）"
if [ "$VERSIONMATCH" = "yes" ]; then
  say "upgrade: 当前版本    $DSHVERSION（已匹配，跳过 DSH 包安装）"
else
  say "upgrade: 当前版本    $DSHVERSION（需要安装 $BASELINE）"
fi
say "upgrade: 目标 dsh    $DSH_TARGET"
if [ -n "$WEBAPP_TARGET" ]; then
  say "upgrade: dsh-web-app $WEBAPP_TARGET"
else
  say "upgrade: dsh-web-app （待升级后解析：当前安装里没有基线版本的 dsh-web-app）"
fi
say "upgrade: 插件模式    $PROTOCOL（$PROFILE_TARGET）"
if [ "$UNIT_RUNNING" -eq 1 ]; then
  say "upgrade: 服务状态    运行中"
else
  say "upgrade: 服务状态    已停止"
fi
say "upgrade: 单元来源    $([ "$UNITEFFECTIVE" = "yes" ] && echo "systemctl 生效属性" || echo "磁盘模板")"
say "upgrade: preset 校验 $PRESET_CHECK"
# pnpm 现场：升级事故里最常见的是"以为用的 pnpm 与实际子进程用的不是一个版本"。
# 三者都如实打印（PATH 的、仓库 package.json 声明的、profile 目录里实跑出来的），
# 子进程带 manage-package-manager-versions=false，预检不会为此去下载另一个 pnpm。
toolinfo_args=(toolinfo --home "$ASSISTANT_HOME" --repo "$REPO_ROOT")
tool_missing="未知"
if [ "$DRY_RUN" -eq 1 ]; then
  toolinfo_args+=(--dry-run)
  tool_missing="dry-run 未执行"
fi
if toolinfo="$(lib "${toolinfo_args[@]}")"; then
  tool_pnpm_path="$(kv "$toolinfo" pnpmpath)"
  tool_pnpm_version="$(kv "$toolinfo" pnpmversion)"
  tool_pnpm_major="$(kv "$toolinfo" pnpmmajor)"
  tool_profile_pnpm="$(kv "$toolinfo" profilepnpm)"
  repo_pnpm="$(kv "$toolinfo" repopm)"
  profile_pm="$(kv "$toolinfo" profilepm)"
  tool_npm_path="$(kv "$toolinfo" npmpath)"
  tool_npm_version="$(kv "$toolinfo" npmversion)"
  tool_npm_major="$(kv "$toolinfo" npmmajor)"
  tool_http_proxy="$(kv "$toolinfo" httpproxy)"
  tool_https_proxy="$(kv "$toolinfo" httpsproxy)"
  tool_no_proxy="$(kv "$toolinfo" noproxy)"
  tool_registry="$(kv "$toolinfo" registry)"
  say "upgrade: pnpm        ${tool_pnpm_path:-（PATH 里没有 pnpm）}（禁止自动切换时可用版本 ${tool_pnpm_version:-$tool_missing}）"
  say "upgrade: 仓库 pnpm   ${repo_pnpm:-（未声明）}（根 package.json 的 packageManager；依赖版本由 pnpm-lock.yaml 锁定）"
  say "upgrade: Profile pnpm ${tool_profile_pnpm:-$tool_missing}（在 profile 目录实跑；禁止自动切换时的可用版本）"
  say "upgrade: Profile 声明 ${profile_pm:-（未声明）}（profile package.json 的 packageManager，不覆盖）"
  say "upgrade: npm        ${tool_npm_path:-（PATH 里没有 npm）}（版本 ${tool_npm_version:-$tool_missing}）"
  say "upgrade: 仓库 commit $(kv "$toolinfo" repocommit)"
  # 代理 / registry 只报告"配了什么"：lib 已抹掉 userinfo，绝不回显用户名/密码/token。
  say "upgrade: 代理        HTTP_PROXY=${tool_http_proxy:-未设置}｜HTTPS_PROXY=${tool_https_proxy:-未设置}｜NO_PROXY=${tool_no_proxy:-未设置}"
  say "upgrade: registry    ${tool_registry:-未设置}"
  # pnpm 的版本不再"告警放行"：助理侧 major < 12 在 1.0 的 pnpm-binding 里已经硬失败，
  # 源码构建那一份由源码分支单独核验（精确等于目标 tag 的 packageManager）。
  if [ -n "$tool_npm_path" ]; then
    case "$tool_npm_major" in
      ''|*[!0-9]*) ;;
      *)
        if [ "$tool_npm_major" -lt 12 ]; then
          npm_hint=""
          if [ "$KIND" = "npm" ]; then npm_hint="：本次从 npm 全局安装升级，建议先把 npm 升到 12+"; fi
          warn "检测到可用 npm 主版本是 $tool_npm_major（< 12）$npm_hint（仓库 engines.npm 要求 >= 12；依赖版本由锁文件锁定，不锁补丁号）"
        fi ;;
    esac
  fi
else
  warn "读不到 pnpm / 仓库 commit / 代理的预检信息（不影响继续，但排障时缺少现场）"
fi

if [ "$DRY_RUN" -eq 1 ]; then
  say "upgrade: [dry-run] 计划如上；未安装、未停启服务、未联网查询 Git、未调用 doctor"
  exit 0
fi

# ── 4. 维护窗口 ──────────────────────────────────────────────────────────────
if [ "$NATIVE_TRANSACTION" -eq 1 ]; then
  if [ -f "$REPO_ROOT/pnpm-lock.yaml" ] && [ "$PROTOCOL" = "file" ]; then
    assistant_pnpm "$REPO_ROOT" install --frozen-lockfile || die "切换前仓库依赖准备失败"
  fi
  managed=no
  if [ "$SYSTEMD_AVAILABLE" -eq 1 ] && [ "$NO_SYSTEMD" -eq 0 ]; then managed=yes; fi
  "$DSH_ASSISTANT_UPGRADE_PROBE" __upgrade-checkpoint "$REPO_ROOT" "$ASSISTANT_HOME" "$UNIT_FILE" "$managed" \
    "$([ "$UNIT_RUNNING" -eq 1 ] && echo yes || echo no)" "$WAIT_SECONDS" || exit 1
  require_stopped "Rust 升级回滚点"
elif [ "$UNIT_RUNNING" -eq 1 ]; then
  say "upgrade: 停服务 $UNIT_NAME"
  systemctl --user stop "$UNIT_NAME" || die "无法停止 $UNIT_NAME"
  # 等到"确实停稳"：inactive/dead 且 MainPID、ControlPID 都为 0；过渡态一律继续等。
  deadline=$(( $(date +%s) + WAIT_SECONDS ))
  while [ "$(date +%s)" -lt "$deadline" ]; do
    if out="$(lib unit-state --unit "$UNIT_NAME" 2>/dev/null)" \
      && [ "$(kv "$out" safe)" = "yes" ] && pid_lock_stopped; then
      break
    fi
    sleep 1
  done
  require_stopped "停服务后"
  say "upgrade: 维护窗口开始（服务已停且无残留进程：$UNIT_STATE）"
else
  # 本来没在跑：仍要确认"确实停止"（可能有人手工起过），尤其源码构建期间可能被别人拉起。
  require_stopped "确认没有残留实例"
  say "upgrade: 维护窗口开始（服务本来就没在运行）"
fi

# 4.1 仓库依赖：profile 安装要用到本仓库的包，必须在维护窗口内做完（它可能正被运行实例引用）。
# 源码构建可能耗时几分钟，期间服务可能被重启（Restart=on-failure / 手工操作）：每次写入前重新核对。
if [ -f "$REPO_ROOT/pnpm-lock.yaml" ] && { [ "$NATIVE_TRANSACTION" -eq 0 ] || [ "$PROTOCOL" = "link" ]; }; then
  # 源码构建已经跑过一轮（可能几分钟）：动仓库依赖之前再确认一次服务确实停着。
  require_stopped "安装仓库依赖前"
  say "upgrade: 安装仓库依赖（pnpm install --frozen-lockfile）"
  assistant_pnpm "$REPO_ROOT" install --frozen-lockfile \
    || die "仓库依赖安装失败；服务保持停机，修好后重跑本脚本"
fi

# 4.2 全局 DSH：只有版本不匹配才装；同版本只校验同树的 dsh-web-app。
if [ "$NATIVE_TRANSACTION" -eq 0 ] && [ "$KIND" != "source" ] && [ "$VERSIONMATCH" != "yes" ]; then
  require_stopped "全局 DSH 升级前"
  case "$KIND" in
    pnpm)
      say "upgrade: pnpm add -g @deepseek-ai/dsh@$BASELINE"
      pnpm add -g "@deepseek-ai/dsh@$BASELINE" || die "pnpm 全局升级失败；服务保持停机"
      DSH_TARGET="$DSHBIN"
      ;;
    npm)
      # prefix 来自预检的读盘推算（预检不调用 npm：那会初始化缓存目录），这里只负责写入。
      [ -n "$NPM_PREFIX" ] || die "预检没有给出 npm 全局 prefix（npm 全局安装目录不见了？）"
      say "upgrade: npm install -g --prefix $NPM_PREFIX @deepseek-ai/dsh@$BASELINE"
      npm install -g --prefix "$NPM_PREFIX" "@deepseek-ai/dsh@$BASELINE" || die "npm 全局升级失败；服务保持停机"
      DSH_TARGET="$NPM_PREFIX/bin/dsh"
      ;;
  esac
  upgraded_version="$("$DSH_TARGET" --version 2>/dev/null | tail -n 1 | tr -d '[:space:]' || true)"
  [ "$upgraded_version" = "$BASELINE" ] \
    || die "升级后 $DSH_TARGET --version 是 $upgraded_version，期望 $BASELINE；服务保持停机"
  WEBAPP_TARGET="$(resolve_webapp "$DSH_TARGET")" \
    || die "升级后仍无法定位同树的 dsh-web-app；服务保持停机（真实原因见上）"
fi

# 4.3 重装/刷新 profile（绝不传 --start：拉起由第 5 步统一负责）。
require_stopped "重装 profile 前"
# --local：升级管理的是当前 checkout 自己（预检、源码构建与单元都按它核对），
# 不允许重装阶段再按远端 main 拉一份缓存把刚验过的东西换掉。
install_args=(--home "$ASSISTANT_HOME" --local)
if [ "$NO_SYSTEMD" -eq 1 ]; then install_args+=(--no-systemd); fi
if [ "$PROTOCOL" = "link" ]; then install_args+=(--link); fi
say "upgrade: deploy/install.sh ${install_args[*]}（DSH_BIN=$DSH_TARGET）"
DSH_BIN="$DSH_TARGET" ASSISTANT_CONFIG_DIR="$CONFIG_DIR" DSH_ASSISTANT_PRESERVE_ENABLE="$NATIVE_TRANSACTION" \
  "$REPO_ROOT/deploy/install.sh" "${install_args[@]}" \
  || die "install.sh 失败；服务保持停机，不要手工拉起半升级的实例"

# 4.4 安装后校验：同树、版本、preset、生效单元、file: 快照是否真的刷新。
require_stopped "安装后校验前"
if ! install_tree_out="$(lib install-tree --webapp "$WEBAPP_TARGET" --expected-version "$BASELINE")"; then
  die "安装后的 DSH 树不一致（跨树链接或版本不符）；服务保持停机"
fi
INSTALLED_WEBAPP="$(kv "$install_tree_out" webAppDir)"
INSTALLED_BASE="$(kv "$install_tree_out" baseDir)"
# gen-preset 自己也会做同树校验，这里再跑一次 --check 确认快照与引用都对得上。
if ! preset_check="$(gen_preset --check --web-app "$WEBAPP_TARGET" 2>&1)"; then
  die "$preset_check
upgrade: 新树上的 preset 快照校验失败；服务保持停机"
fi
# 生效单元必须真的指向本次目标：install.sh 写对还不够，drop-in 可能覆盖，daemon-reload 也可能没生效。
if [ "$SYSTEMD_AVAILABLE" -eq 1 ]; then
  systemctl --user daemon-reload || die "systemctl --user daemon-reload 失败；服务保持停机（单元未重新加载，拉起会跑旧配置）"
  unit_match_args=(unit-match --unit "$UNIT_NAME" --dsh-bin "$DSH_TARGET" --home "$ASSISTANT_HOME")
  # 源码模式下单元里的 node 必须是本次构建校验用的那一份，否则构建产物可能根本跑不起来。
  if [ "$KIND" = "source" ]; then unit_match_args+=(--node-bin "$NODE_BIN"); fi
  if ! unit_match_out="$(lib "${unit_match_args[@]}")"; then
    exit 1
  fi
  say "upgrade: 生效单元已指向 $DSH_TARGET（$(kv "$unit_match_out" unitFile)）"
fi
if [ "$PROTOCOL" = "file" ]; then
  # 只接受两种明确结论：fresh 放行；stale/missing 走冷重建。读不动（权限/坏清单）直接失败，
  # 绝不把"读不出来"当成"陈旧"去动 node_modules。
  if ! freshness="$(lib freshness --home "$ASSISTANT_HOME" --repo "$REPO_ROOT")"; then
    die "无法比对 file: 快照与仓库（权限/清单读取失败）：本次没有动 node_modules，先修好再升级"
  fi
  if [ "$(kv "$freshness" state)" != "fresh" ]; then
    detail="缺失 $(kv "$freshness" missing)｜残留 $(kv "$freshness" extra)｜内容陈旧 $(kv "$freshness" changed)｜未装本地包 $(kv "$freshness" absent)"
    if [ "$NATIVE_TRANSACTION" -eq 0 ]; then
      die "file: 快照与仓库不一致（$detail）
upgrade: 当前不是受管升级入口：不会移动/删除 node_modules（移走后无法自动回滚）。
upgrade: 改用 dsh-assistant upgrade（Rust 事务，失败可离线恢复旧 Profile），
upgrade: 或人工停服后移走 $ASSISTANT_HOME/profiles/assistant/node_modules 再重跑本脚本"
    fi
    # pnpm 的 file: 依赖是硬链接快照：同路径升级时可能整体停在旧内容（pnpm 10 甚至会在无 TTY 时
    # 直接 abort 删除 modules 目录）。唯一确定有效的做法是整份移走 node_modules 再装一次。
    say "upgrade: file: 快照与仓库不一致（$detail）：冷重建 Profile 依赖"
    reason="state=$(kv "$freshness" state) missing=$(kv "$freshness" missing) changed=$(kv "$freshness" changed) extra=$(kv "$freshness" extra) absent=$(kv "$freshness" absent)"
    if ! "$DSH_ASSISTANT_UPGRADE_PROBE" __upgrade-cold-rebuild-prepare "$reason"; then
      die "无法把旧的 node_modules 移进事务目录（跨文件系统或权限问题）：已停在安装前，升级事务会离线恢复旧 Profile"
    fi
    require_stopped "冷重建 profile 依赖前"
    say "upgrade: 重新安装 profile 依赖（node_modules 已由事务移走）"
    DSH_BIN="$DSH_TARGET" ASSISTANT_CONFIG_DIR="$CONFIG_DIR" \
      "$DSH_TARGET" plugin --profile assistant install \
      || die "冷重建后重装 profile 失败：升级事务会离线恢复旧 Profile"
    "$DSH_ASSISTANT_UPGRADE_PROBE" __upgrade-cold-rebuild-done \
      || die "冷重建状态未落盘：升级事务会离线恢复旧 Profile"
    if ! freshness="$(lib freshness --home "$ASSISTANT_HOME" --repo "$REPO_ROOT")"; then
      die "冷重建后无法比对新快照：升级事务会离线恢复旧 Profile"
    fi
    if [ "$(kv "$freshness" state)" != "fresh" ]; then
      die "冷重建后 file: 快照仍与仓库不一致（缺失 $(kv "$freshness" missing)｜残留 $(kv "$freshness" extra)｜内容陈旧 $(kv "$freshness" changed)｜未装本地包 $(kv "$freshness" absent)）
upgrade: 本次不再重试（pnpm 12.25.1 实测冷重建可刷新；仍不一致说明安装没写进 profile），升级事务会离线恢复旧 Profile"
    fi
    say "upgrade: 冷重建完成，file: 快照已与仓库一致"
  fi
fi
say "upgrade: 安装后校验通过（dsh-web-app=$INSTALLED_WEBAPP，dsh-base=$INSTALLED_BASE）"

# ── 5. 拉起与验收 ────────────────────────────────────────────────────────────
if [ "$NO_RESTART" -eq 1 ] || [ "$NO_SYSTEMD" -eq 1 ] || [ "$UNIT_RUNNING" -eq 0 ]; then
  if [ "$NATIVE_TRANSACTION" -eq 1 ]; then commit_transaction || exit 1; fi
  say "upgrade: 升级完成，服务保持停机"
  say "upgrade: 需要时手动拉起：systemctl --user start $UNIT_NAME"
  exit 0
fi

STARTED_AT_MS="$("$NODE_BIN" -e 'process.stdout.write(String(Date.now()))')"
say "upgrade: 拉起 $UNIT_NAME"
if [ "$NATIVE_TRANSACTION" -eq 1 ]; then
  "$DSH_ASSISTANT_UPGRADE_PROBE" __upgrade-start || exit 1
else
  systemctl --user start "$UNIT_NAME" \
    || die "systemctl --user start 失败；排查：journalctl --user -u $UNIT_NAME -n 100 --no-pager"
fi
deadline=$(( $(date +%s) + WAIT_SECONDS ))
MAINPID=""
while [ "$(date +%s)" -lt "$deadline" ]; do
  if systemctl --user is-active --quiet "$UNIT_NAME"; then
    candidate="$(systemctl --user show -p MainPID --value "$UNIT_NAME" 2>/dev/null || true)"
    if [ -n "$candidate" ] && [ "$candidate" != "0" ]; then MAINPID="$candidate"; break; fi
  fi
  sleep 1
done
if [ -z "$MAINPID" ]; then
  die "服务 ${WAIT_SECONDS}s 内没有变成 active/拿到 MainPID；排查：journalctl --user -u $UNIT_NAME -n 100 --no-pager"
fi
say "upgrade: 新进程 MainPID=$MAINPID，等待本次启动写出的新心跳"

# 心跳验收：既要"本次启动的新进程写出"，也要"足够新"（不超过 2 个心跳周期）。
# 只看 ts>=启动时刻的话，进程写完首个心跳后卡住时复查会一直通过。
HEARTBEAT_MAX_AGE_MS="${UPGRADE_HEARTBEAT_MAX_AGE_MS:-90000}"
HEARTBEAT_STATE=""
deadline=$(( $(date +%s) + WAIT_SECONDS ))
while [ "$(date +%s)" -lt "$deadline" ]; do
  HEARTBEAT_STATE="$(lib heartbeat --home "$ASSISTANT_HOME" --pid "$MAINPID" --since "$STARTED_AT_MS" \
    --max-age "$HEARTBEAT_MAX_AGE_MS" | awk -F'\t' '$1=="state"{print $2}')"
  if [ "$HEARTBEAT_STATE" = "ok" ]; then break; fi
  sleep 1
done
if [ "$HEARTBEAT_STATE" != "ok" ]; then
  die "验收失败：心跳未通过（state=${HEARTBEAT_STATE:-unknown}，期望 pid=$MAINPID、ts>=$STARTED_AT_MS 且年龄<=${HEARTBEAT_MAX_AGE_MS}ms）；排查：journalctl --user -u $UNIT_NAME -n 100 --no-pager"
fi

say "upgrade: 跑 deploy/bin/doctor.sh 验收"
if ! DSH_BIN="$DSH_TARGET" ASSISTANT_HOME="$ASSISTANT_HOME" DSH_HOME="$ASSISTANT_HOME" \
     ASSISTANT_CONFIG_DIR="$CONFIG_DIR" "$REPO_ROOT/deploy/bin/doctor.sh"; then
  if [ "$NATIVE_TRANSACTION" -eq 1 ]; then
    die "验收失败：doctor.sh 返回非零；升级事务将恢复此前的服务"
  fi
  die "验收失败：doctor.sh 返回非零（服务保持在本次启动，不做重启循环）；排查：journalctl --user -u $UNIT_NAME -n 100 --no-pager"
fi

# 后置复查：doctor 期间 daemon 可能退出或被替换，必须确认还是同一个实例、心跳仍新鲜。
post_pid="$(systemctl --user show -p MainPID --value "$UNIT_NAME" 2>/dev/null || true)"
if [ "$post_pid" != "$MAINPID" ]; then
  die "验收失败：doctor 跑完后 MainPID 从 $MAINPID 变成了 ${post_pid:-未知}（实例被替换或退出）；排查：journalctl --user -u $UNIT_NAME -n 100 --no-pager"
fi
if ! systemctl --user is-active --quiet "$UNIT_NAME"; then
  die "验收失败：doctor 跑完后 $UNIT_NAME 不再是 active；排查：journalctl --user -u $UNIT_NAME -n 100 --no-pager"
fi
POST_HEARTBEAT="$(lib heartbeat --home "$ASSISTANT_HOME" --pid "$MAINPID" --since "$STARTED_AT_MS" \
  --max-age "$HEARTBEAT_MAX_AGE_MS" | awk -F'\t' '$1=="state"{print $2}')"
if [ "$POST_HEARTBEAT" != "ok" ]; then
  die "验收失败：doctor 跑完后心跳不再新鲜（state=${POST_HEARTBEAT:-unknown}，要求年龄<=$HEARTBEAT_MAX_AGE_MS ms）；进程可能写完首个心跳后就卡住了：journalctl --user -u $UNIT_NAME -n 100 --no-pager"
fi

if [ "$NATIVE_TRANSACTION" -eq 1 ]; then commit_transaction || exit 1; fi
say "upgrade: 完成（$BASELINE，来源 $KIND，MainPID=$MAINPID，post-check ok）"
