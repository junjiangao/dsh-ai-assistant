#!/usr/bin/env bash
# 升级个人 AI 助理所用的 DSH 与助手 bundle（设计文档 9.7）。
#
# 为什么需要它：DSH 的版本、安装来源（宿主机 npm 12 / pnpm 12 全局安装）与 profile 里的
# bundle 快照必须保持精确匹配。本脚本严格按「环境与 Node/包管理器检查 -> 只读预检 ->
# 停服务 -> 按宿主机包管理器先升级 DSH 并校验版本 -> 重装 profile -> 拉起并验收」执行。
#
# 三种失败结果，含义不同：
#   预检/DSH 门禁失败 —— 不进入应用更新，原来在跑的服务照旧。
#   安装失败          —— 已进入维护窗口但不完整，**保持停机**，修好后重跑本脚本。
#   验收失败          —— 已经拉起但自检不过，返回非零并保留现场（受管事务自动回滚）。
#
# 用法：
#   deploy/upgrade.sh [--dry-run] [--maintenance] [--plan <planId>] [--offline-switch]
#                     [--home <dir>] [--dsh-bin <path>]
#                     [--no-upgrade-dsh] [--no-restart] [--no-systemd]
#
#   --dry-run        预检并打印计划，跳过安装、Git/registry 联网和 doctor
#   --maintenance    授权进入维护窗口（服务正在运行却没传它，会在任何写入/停服之前失败）
#   --plan <planId>  执行已在线准备好的候选计划（来自 staging/<planId>/）
#   --offline-switch 离线联合切换模式：停机期间禁止任何下载、构建或全局包安装
#   --home <dir>     助理数据根（默认 ~/.dsh-assistant；与 install.sh 同源）
#   --dsh-bin        要升级的那一份 dsh（等价于 DSH_BIN；与检测结果矛盾时报错）
#   --no-upgrade-dsh 禁止自动升级宿主机全局 DSH（本地 DSH 版本与基线不匹配时直接拒绝更新）
#   --no-restart     升级后保持停机（只能在服务已停止时使用）
#   dsh-assistant upgrade --recover [--home <dir>] 恢复中断的 Rust 升级事务
#   --no-systemd     没有可用的 systemd --user：不读也不碰 systemd（第一版不切系统级 systemctl，
#                    也不提权）；运行中的实例靠数据根里的 run/host.pid 兜底拒绝。
#
# 环境变量：DSH_BIN 指定要升级的那一份 dsh（与检测结果矛盾时报错）。
# 退出码：0 成功（或 dry-run 打印完计划）；1 预检/执行/验收失败；2 用法错误。
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")/.." && pwd)"
ASSISTANT_HOME="${ASSISTANT_HOME:-$HOME/.dsh-assistant}"
CONFIG_DIR="${ASSISTANT_CONFIG_DIR:-$HOME/.config/dsh-assistant}"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
UNIT_FILE="$UNIT_DIR/dsh-assistant.service"
UNIT_NAME="dsh-assistant.service"

# 拉起与验收的等待上限：慢机器/慢盘可以调大，测试用 2 秒避免空等。
WAIT_SECONDS="${UPGRADE_WAIT_SECONDS:-60}"
DRY_RUN=0
CHECK_TARGET_BASELINE=""
REPORT_PROBE_V1=0
EXPECTED_CURRENT_DSH=""
MAINTENANCE=0
NO_RESTART=0
NO_SYSTEMD=0
NO_UPGRADE_DSH=0
PLAN_ID=""
OFFLINE_SWITCH=0
DSH_BIN_ARG="${DSH_BIN:-}"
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
    --report-probe-v1) REPORT_PROBE_V1=1 ;;
    --check-target-baseline)
      [ "$#" -ge 2 ] && [ -n "$2" ] || die "--check-target-baseline 缺少目标版本"
      CHECK_TARGET_BASELINE="$2"; shift ;;
    --expected-current-dsh)
      [ "$#" -ge 2 ] && [ -n "$2" ] || die "--expected-current-dsh 缺少预检版本"
      EXPECTED_CURRENT_DSH="$2"; shift ;;
    --maintenance) MAINTENANCE=1 ;;
    --plan)
      [ "$#" -ge 2 ] && [ -n "$2" ] || die "--plan 缺少计划 ID"
      PLAN_ID="$2"; shift ;;
    --plan=*) PLAN_ID="${1#--plan=}" ;;
    --offline-switch) OFFLINE_SWITCH=1 ;;
    --no-restart) NO_RESTART=1 ;;
    --no-systemd) NO_SYSTEMD=1 ;;
    --no-upgrade-dsh) NO_UPGRADE_DSH=1 ;;
    --home)
      [ "$#" -ge 2 ] || die "--home 需要目录参数"
      ASSISTANT_HOME="$2"; shift ;;
    --home=*) ASSISTANT_HOME="${1#--home=}" ;;
    --dsh-source|--dsh-source=*)
      die "已移除 --dsh-source（DSH 官方源码构建模式）：仅支持宿主机 npm 12 / pnpm 12 全局安装的 @deepseek-ai/dsh" ;;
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
  # 旧 CLI 在执行本脚本前已替换缓存，但不传已验证的 Release 标记。
  # 不把无 .git 的目录当成可信发布包，也不让它触发依赖安装或停服。
  if [ ! -e "$REPO_ROOT/.git" ] && [ -z "${DSH_ASSISTANT_VERIFIED_RELEASE_PIN:-}" ]; then
    die "未收到 CLI 的 Release 校验标记，未停服。请先在本机执行 dsh-assistant self-update --from-release，确认使用新版 CLI 后，在维护窗口内运行 dsh-assistant upgrade --channel stable --maintenance --sync"
  fi
fi

# 旧的直接 Shell 入口没有 Rust 实例锁，也不能证明原生写入者已
# 释放。仅对未出现原生交接痕迹的老实例保留此路径；不按 host.pid
# 缺失猜测两代切换空窗安全。不影响只读预检。
require_legacy_native_absent() {
  [ "$DRY_RUN" -eq 0 ] && [ "$NATIVE_TRANSACTION" -eq 0 ] || return 0
  local item
  for item in run/native-writer.json run/native-writer.sqlite run/upgrade-transaction/native-handover.json; do
    if [ -e "$ASSISTANT_HOME/$item" ] || [ -L "$ASSISTANT_HOME/$item" ]; then
      die "检测到原生写入者或交接痕迹，旧维护入口不能核实归属；未继续写入，请使用 Rust CLI 核对"
    fi
  done
}
require_legacy_native_absent

# 从 lib 的 key<TAB>value 输出里取一个字段（缺失时给空串）。
kv() { printf '%s\n' "$1" | awk -F'\t' -v k="$2" '$1==k{print $2; found=1} END{if(!found) print ""}'; }

# 助理侧的 pnpm（仓库依赖与 Profile 刷新）：major >= 12，且必须 manage=false，
# 否则 pnpm 会按 packageManager 去下载另一个版本（离线/无 TTY 时直接失败）。
assistant_pnpm() {
  local dir="$1"; shift
  ( cd "$dir" && env npm_config_manage_package_manager_versions=false NPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS=false \
      "$ASSISTANT_PNPM_BIN" "$@" )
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

if [ "$REPORT_PROBE_V1" -eq 1 ] && [ -z "$CHECK_TARGET_BASELINE" ]; then
  die "--report-probe-v1 仅用于目标预检"
fi
REPO_BASELINE="$BASELINE"
if [ -n "$CHECK_TARGET_BASELINE" ]; then
  [ "$DRY_RUN" -eq 1 ] || die "--check-target-baseline 只允许在只读预检中使用"
  BASELINE="$CHECK_TARGET_BASELINE"
fi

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
  require_legacy_native_absent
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

# ── 0.5 离线联合切换路径（--plan <planId> / --offline-switch）──────────────────
# 私有运行时模式下，所有下载、依赖解析和候选构建已在 prepare 阶段完成；
# 停机窗口内只做复核、同文件系统换位、单元校验、拉起与运行证据验收，绝不联网或调用 pnpm/npm 安装。
if [ -n "$PLAN_ID" ] || [ "$OFFLINE_SWITCH" -eq 1 ]; then
  [ -n "$PLAN_ID" ] || die "--offline-switch 需要指定 --plan <planId>"
  STAGING_DIR="$ASSISTANT_HOME/staging/$PLAN_ID"
  STAGED_PROFILE="$STAGING_DIR/profile"
  PLAN_JSON="$STAGING_DIR/plan.json"
  [ -d "$STAGED_PROFILE" ] && [ -f "$STAGED_PROFILE/package.json" ] \
    || die "候选计划 $PLAN_ID 缺少已准备的可移动 Profile：$STAGED_PROFILE"

  # 解析由 Rust 提供的唯一运行时契约（禁止回退到 PATH）。
  RESOLVED_JSON="${DSH_ASSISTANT_RESOLVED_RUNTIME_JSON:-}"
  if [ -z "$RESOLVED_JSON" ] && [ -n "${DSH_ASSISTANT_UPGRADE_PROBE:-}" ] && [ -x "${DSH_ASSISTANT_UPGRADE_PROBE:-}" ]; then
    RESOLVED_JSON="$("$DSH_ASSISTANT_UPGRADE_PROBE" __resolve-runtime --home "$ASSISTANT_HOME" --json 2>/dev/null || true)"
  fi
  if [ -z "$RESOLVED_JSON" ] && [ -f "$PLAN_JSON" ]; then
    RESOLVED_JSON="$("$NODE_BIN" -e '
      const fs = require("node:fs");
      const path = require("node:path");
      const home = process.argv[1];
      const plan = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
      const runtimeId = plan.runtimeId || plan.runtime?.id || "";
      const runtimeDir = plan.runtimeDir || (runtimeId ? path.join(home, "runtimes", runtimeId) : "");
      const metaPath = runtimeDir ? path.join(runtimeDir, "runtime.json") : "";
      const meta = metaPath && fs.existsSync(metaPath) ? JSON.parse(fs.readFileSync(metaPath, "utf8")) : {};
      const relEntry = meta.entry || plan.runtime?.entry || "";
      const entry = relEntry ? path.resolve(runtimeDir, relEntry) : "";
      process.stdout.write(JSON.stringify({
        managed: true,
        generationId: plan.targetGenerationId || plan.toGenerationId || "",
        runtimeId,
        runtimeDir,
        node: meta.node || plan.tools?.node || process.execPath,
        entry,
        dshVersion: meta.version || plan.dshBaseline || "",
        profileDir: path.join(home, "profiles", "assistant"),
        artifactDir: plan.targetArtifactId ? path.join(home, "releases", plan.targetArtifactId) : ""
      }));
    ' "$ASSISTANT_HOME" "$PLAN_JSON")" || die "无法从计划 $PLAN_JSON 解析目标运行时"
  fi
  [ -n "$RESOLVED_JSON" ] || die "离线联合切换缺少 Rust 解析的运行时契约（DSH_ASSISTANT_RESOLVED_RUNTIME_JSON）"

  TARGET_GEN_ID="$("$NODE_BIN" -e 'const d=JSON.parse(process.argv[1]); process.stdout.write(d.generationId||"");' "$RESOLVED_JSON")"
  TARGET_RUNTIME_ID="$("$NODE_BIN" -e 'const d=JSON.parse(process.argv[1]); process.stdout.write(d.runtimeId||"");' "$RESOLVED_JSON")"
  TARGET_RUNTIME_DIR="$("$NODE_BIN" -e 'const d=JSON.parse(process.argv[1]); process.stdout.write(d.runtimeDir||"");' "$RESOLVED_JSON")"
  TARGET_ENTRY="$("$NODE_BIN" -e 'const d=JSON.parse(process.argv[1]); process.stdout.write(d.entry||"");' "$RESOLVED_JSON")"
  TARGET_DSH_VER="$("$NODE_BIN" -e 'const d=JSON.parse(process.argv[1]); process.stdout.write(d.dshVersion||"");' "$RESOLVED_JSON")"
  TARGET_ARTIFACT_DIR="$("$NODE_BIN" -e 'const d=JSON.parse(process.argv[1]); process.stdout.write(d.artifactDir||"");' "$RESOLVED_JSON")"
  [ -n "$TARGET_RUNTIME_DIR" ] && [ -d "$TARGET_RUNTIME_DIR" ] || die "目标私有运行时目录不存在：$TARGET_RUNTIME_DIR"
  [ -n "$TARGET_ENTRY" ] && [ -e "$TARGET_ENTRY" ] || die "目标私有运行时入口不存在：$TARGET_ENTRY"

  # 校验计划绑定：到期时间、起始代一致性、配置漂移。
  FROM_GEN_ID="legacy"
  if [ -f "$PLAN_JSON" ]; then
    plan_check_out="$("$NODE_BIN" -e '
      const fs = require("node:fs");
      const path = require("node:path");
      const home = process.argv[1];
      const plan = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
      if (plan.home && fs.realpathSync.native(path.resolve(plan.home)) !== fs.realpathSync.native(path.resolve(home))) {
        console.error("计划绑定的实例根与当前 --home 不一致");
        process.exit(1);
      }
      if (plan.expiresAt) {
        const exp = Date.parse(plan.expiresAt);
        if (Number.isFinite(exp) && Date.now() > exp) {
          console.error("计划已过期（expiresAt=" + plan.expiresAt + "），请重新执行 upgrade --prepare");
          process.exit(1);
        }
      }
      const activePath = path.join(home, "run", "active.json");
      const activeGen = fs.existsSync(activePath) ? (JSON.parse(fs.readFileSync(activePath, "utf8")).generationId || "") : "";
      if (Object.hasOwn(plan, "fromGenerationId") && (plan.fromGenerationId || "") !== activeGen) {
        console.error("实例当前活动代已变更（计划=" + (plan.fromGenerationId || "无") + "，当前=" + (activeGen || "无") + "），请重新准备");
        process.exit(1);
      }
      process.stdout.write(activeGen || plan.fromGenerationId || "legacy");
    ' "$ASSISTANT_HOME" "$PLAN_JSON")" || exit 1
    FROM_GEN_ID="$plan_check_out"
    case "$FROM_GEN_ID" in
      ''|[!A-Za-z0-9]*|*[!A-Za-z0-9._-]*) die "无效的起始代标识（FROM_GEN_ID=$FROM_GEN_ID），拒绝构造回滚目录" ;;
    esac
    if [ "${#FROM_GEN_ID}" -gt 128 ]; then
      die "无效的起始代标识（长度超限），拒绝构造回滚目录"
    fi

    # 若计划记录了用户配置指纹，切换前必须复核无漂移。
    if "$NODE_BIN" -e 'const p=JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")); process.exit(p.userConfigFingerprint && typeof p.userConfigFingerprint === "object" ? 0 : 1);' "$PLAN_JSON" 2>/dev/null; then
      fp_tmp="$STAGING_DIR/.expected-fingerprint.json"
      "$NODE_BIN" -e 'const fs=require("node:fs"); const p=JSON.parse(fs.readFileSync(process.argv[1],"utf8")); fs.writeFileSync(process.argv[2], JSON.stringify(p.userConfigFingerprint));' "$PLAN_JSON" "$fp_tmp"
      drift_out="$("$NODE_BIN" "$REPO_ROOT/deploy/profile-preflight.mjs" --check-drift "$ASSISTANT_HOME" "$fp_tmp" 2>&1)" || {
        rm -f "$fp_tmp"
        die "准备后用户配置发生漂移，拒绝切换（请重新 prepare）：$drift_out"
      }
      rm -f "$fp_tmp"
    fi
  fi

  # 校验候选 Profile 可移动性（无 staging 路径残留、无断链、无 dev link:）。
  movability_args=(--verify-movable "$STAGED_PROFILE" "$STAGING_DIR")
  if [ -n "$TARGET_ARTIFACT_DIR" ] && [ -d "$TARGET_ARTIFACT_DIR" ]; then
    movability_args+=("$TARGET_ARTIFACT_DIR")
  fi
  movability_out="$("$NODE_BIN" "$REPO_ROOT/deploy/profile-preflight.mjs" "${movability_args[@]}" 2>&1)" \
    || die "候选 Profile 可移动性复核失败：$movability_out"

  # 校验目标私有运行时树完整且无跨树拼凑。
  lib private-runtime-tree --runtime-dir "$TARGET_RUNTIME_DIR" ${TARGET_DSH_VER:+--expected-version "$TARGET_DSH_VER"} >/dev/null \
    || die "目标私有运行时树校验失败：$TARGET_RUNTIME_DIR"

  say "upgrade: 离线联合切换计划 $PLAN_ID"
  say "upgrade: 数据根      $ASSISTANT_HOME"
  say "upgrade: 起始代      $FROM_GEN_ID"
  say "upgrade: 目标代      ${TARGET_GEN_ID:-未指定}"
  say "upgrade: 私有运行时  ${TARGET_RUNTIME_ID:-$TARGET_RUNTIME_DIR}（DSH ${TARGET_DSH_VER:-未知}）"
  say "upgrade: 候选Profile $STAGED_PROFILE（可移动性已通过）"
  if [ "$DRY_RUN" -eq 1 ]; then
    say "upgrade: [dry-run] 离线联合切换计划复核通过；未停服、未移动文件、未联网"
    exit 0
  fi

  # 停服并确认无残留进程。
  if [ "$NATIVE_TRANSACTION" -eq 1 ]; then
    managed=no
    if [ "$SYSTEMD_AVAILABLE" -eq 1 ] && [ "$NO_SYSTEMD" -eq 0 ]; then managed=yes; fi
    "$DSH_ASSISTANT_UPGRADE_PROBE" __upgrade-checkpoint "$REPO_ROOT" "$ASSISTANT_HOME" "$UNIT_FILE" "$managed" \
      "$([ "$UNIT_RUNNING" -eq 1 ] && echo yes || echo no)" "$WAIT_SECONDS" || exit 1
    require_stopped "离线切换回滚点"
  elif [ "$UNIT_RUNNING" -eq 1 ]; then
    say "upgrade: 停服务 $UNIT_NAME"
    systemctl --user stop "$UNIT_NAME" || die "无法停止 $UNIT_NAME"
    deadline=$(( $(date +%s) + WAIT_SECONDS ))
    while [ "$(date +%s)" -lt "$deadline" ]; do
      if out="$(lib unit-state --unit "$UNIT_NAME" 2>/dev/null)" \
        && [ "$(kv "$out" safe)" = "yes" ] && pid_lock_stopped; then
        break
      fi
      sleep 1
    done
    require_stopped "离线切换停服后"
  else
    require_stopped "离线切换确认停稳"
  fi

  # 停服后再次复核配置漂移，防止停服窗口前最后时刻被改配。
  if [ -f "$PLAN_JSON" ] && "$NODE_BIN" -e 'const p=JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")); process.exit(p.userConfigFingerprint && typeof p.userConfigFingerprint === "object" ? 0 : 1);' "$PLAN_JSON" 2>/dev/null; then
    fp_tmp="$STAGING_DIR/.expected-fingerprint.json"
    "$NODE_BIN" -e 'const fs=require("node:fs"); const p=JSON.parse(fs.readFileSync(process.argv[1],"utf8")); fs.writeFileSync(process.argv[2], JSON.stringify(p.userConfigFingerprint));' "$PLAN_JSON" "$fp_tmp"
    drift_out="$("$NODE_BIN" "$REPO_ROOT/deploy/profile-preflight.mjs" --check-drift "$ASSISTANT_HOME" "$fp_tmp" 2>&1)" || {
      rm -f "$fp_tmp"
      die "停服后复核发现用户配置漂移，中止切换：$drift_out"
    }
    rm -f "$fp_tmp"
  fi

  # 离线换位：旧 Profile -> rollback/<fromGenId>/profile，候选 -> profiles/assistant。
  ROLLBACK_GEN_DIR="$ASSISTANT_HOME/rollback/${FROM_GEN_ID:-legacy}"
  mkdir -p "$ASSISTANT_HOME/profiles" "$ROLLBACK_GEN_DIR"
  if [ -d "$ASSISTANT_HOME/profiles/assistant" ]; then
    rm -rf "$ROLLBACK_GEN_DIR/profile"
    mv -T "$ASSISTANT_HOME/profiles/assistant" "$ROLLBACK_GEN_DIR/profile" \
      || die "无法将旧 Profile 移入回滚目录 $ROLLBACK_GEN_DIR/profile"
  fi
  mv -T "$STAGED_PROFILE" "$ASSISTANT_HOME/profiles/assistant" \
    || die "无法将候选 Profile 移入正式路径 $ASSISTANT_HOME/profiles/assistant"

  DSH_TARGET="$TARGET_ENTRY"
  if [ "$NO_RESTART" -eq 1 ] || [ "$NO_SYSTEMD" -eq 1 ] || [ "$UNIT_RUNNING" -eq 0 ]; then
    if [ "$NATIVE_TRANSACTION" -eq 1 ]; then commit_transaction || exit 1; fi
    say "upgrade: 离线联合切换完成，服务保持停机（无联网/无构建）"
    exit 0
  fi

  STARTED_AT_MS="$("$NODE_BIN" -e 'process.stdout.write(String(Date.now()))')"
  say "upgrade: 拉起 $UNIT_NAME（离线切换后候选验收）"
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
  [ -n "$MAINPID" ] || die "服务 ${WAIT_SECONDS}s 内没有变成 active/拿到 MainPID"

  HEARTBEAT_MAX_AGE_MS="${UPGRADE_HEARTBEAT_MAX_AGE_MS:-90000}"
  HEARTBEAT_STATE=""
  hb_args=(heartbeat --home "$ASSISTANT_HOME" --pid "$MAINPID" --since "$STARTED_AT_MS" --max-age "$HEARTBEAT_MAX_AGE_MS")
  [ -n "$TARGET_GEN_ID" ] && hb_args+=(--generation "$TARGET_GEN_ID")
  [ -n "$TARGET_RUNTIME_ID" ] && hb_args+=(--runtime-id "$TARGET_RUNTIME_ID")
  deadline=$(( $(date +%s) + WAIT_SECONDS ))
  while [ "$(date +%s)" -lt "$deadline" ]; do
    HEARTBEAT_STATE="$(lib "${hb_args[@]}" | awk -F'\t' '$1=="state"{print $2}')"
    if [ "$HEARTBEAT_STATE" = "ok" ]; then break; fi
    sleep 1
  done
  [ "$HEARTBEAT_STATE" = "ok" ] || die "验收失败：心跳或运行代际证据未通过（state=${HEARTBEAT_STATE:-unknown}）"

  say "upgrade: 跑 deploy/bin/doctor.sh 验收（使用已解析私有运行时）"
  if ! DSH_ASSISTANT_RESOLVED_RUNTIME_JSON="$RESOLVED_JSON" ASSISTANT_HOME="$ASSISTANT_HOME" DSH_HOME="$ASSISTANT_HOME" \
       ASSISTANT_CONFIG_DIR="$CONFIG_DIR" "$REPO_ROOT/deploy/bin/doctor.sh"; then
    die "验收失败：doctor.sh 返回非零"
  fi

  if [ "$NATIVE_TRANSACTION" -eq 1 ]; then commit_transaction || exit 1; fi
  say "upgrade: 离线联合切换完成（plan=$PLAN_ID，gen=${TARGET_GEN_ID:-未知}，MainPID=$MAINPID）"
  exit 0
fi
# systemd 不读取登录 shell 的初始化。老单元遗漏了 pnpm 的 bin 目录时，兼容
# pnpm 的两个用户级布局；只使用已安装的可执行文件，不加载 shell 配置或下载工具。
if ! command -v pnpm >/dev/null 2>&1; then
  pnpm_home="${PNPM_HOME:-${XDG_DATA_HOME:-$HOME/.local/share}/pnpm}"
  for dir in "$pnpm_home/bin" "$pnpm_home"; do
    if [[ "$dir" = /* ]] && [ -f "$dir/pnpm" ] && [ -x "$dir/pnpm" ]; then
      export PATH="$dir:$PATH"
      break
    fi
  done
fi
# --dry-run 只检查能否找到命令，不执行 pnpm/Corepack；正式升级另有版本门禁。
if ! command -v pnpm >/dev/null 2>&1; then
  if [ "$NATIVE_TRANSACTION" -eq 1 ]; then printf '%s' missing > "$DSH_ASSISTANT_UPGRADE_TRANSACTION/pnpm-preflight"; fi
  die "找不到 pnpm：请安装 pnpm 12+，并将其启动器目录加入助手服务的 PATH，或设置 PNPM_HOME。尚未停服。"
fi

# ── 1. 只读预检 ──────────────────────────────────────────────────────────────
# --no-systemd 时不传 --unit：库在拿不到 systemd 时会退回读磁盘单元文件，隔离演练里那可能是
# 宿主机真实单元（ExecStart/DSH_HOME 都会污染判定）。
plan_args=(plan --baseline "$BASELINE" --unit-name "$UNIT_NAME"
  --systemd "$([ "$SYSTEMD_AVAILABLE" -eq 1 ] && echo yes || echo no)")
[ "$NO_SYSTEMD" -eq 0 ] && plan_args+=(--unit "$UNIT_FILE")
[ -n "$DSH_BIN_ARG" ] && plan_args+=(--dsh-bin "$DSH_BIN_ARG")
[ "$DRY_RUN" -eq 1 ] && plan_args+=(--dry-run)

if ! plan_out="$(lib "${plan_args[@]}")"; then
  exit 1
fi
KIND="$(kv "$plan_out" kind)"
DSHBIN="$(kv "$plan_out" dshbin)"
DSHVERSION="$(kv "$plan_out" dshversion)"
if [ -n "$EXPECTED_CURRENT_DSH" ] && [ "$DSHVERSION" != "$EXPECTED_CURRENT_DSH" ]; then
  die "当前服务的 DSH 版本已变化；请重新预检并确认"
fi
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
export DSH_ASSISTANT_UPGRADE_FROM_BIN="$DSHBIN"

[ -n "$DSHBIN" ] || die "预检没有给出 dsh 路径"
case "$KIND" in
  pnpm|npm) ;;
  *) die "不支持的 DSH 安装来源：$KIND（仅支持宿主机 npm 12 / pnpm 12 全局安装）" ;;
esac

# 校验 Node.js 最低版本（对齐 DSH engines.node）
if ! node_check_out="$(lib node-check --dsh-bin "$DSHBIN" --repo "$REPO_ROOT")"; then
  exit 1
fi
NODE_VERSION_CHECKED="$(kv "$node_check_out" node)"
NODE_REQUIRED_RANGE="$(kv "$node_check_out" required)"

# 严格 DSH 版本门禁：若禁止自动升级 DSH 且本地版本不匹配，直接拒绝进入维护窗口
if [ "$NO_UPGRADE_DSH" -eq 1 ] && [ "$VERSIONMATCH" != "yes" ]; then
  die "本地 DSH 版本 $DSHVERSION 与项目锁定基线 $BASELINE 不一致（已指定 --no-upgrade-dsh）：请先用 $KIND 升级 @deepseek-ai/dsh@$BASELINE 再更新本项目"
fi

# ── 1.0 pnpm 角色绑定（停服之前完成）─────────────────────────────────────────
# 助理侧：major >= 12，manage=false，并把确认过的目录置顶 PATH（install.sh 与 lib 的子进程
# 都按 PATH 找 pnpm）。源码构建那份在源码分支里单独绑定。
ASSISTANT_PNPM_BIN=""
ASSISTANT_PNPM_BINDIR=""
if [ "$DRY_RUN" -eq 0 ]; then
  if ! pnpm_out="$(lib pnpm-binding)"; then
    if [ "$NATIVE_TRANSACTION" -eq 1 ]; then printf '%s' version > "$DSH_ASSISTANT_UPGRADE_TRANSACTION/pnpm-preflight"; fi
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
if [ -n "$WRITEPATH" ] && [ "$VERSIONMATCH" != "yes" ]; then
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

# 只有候选自身才能判定 Profile 是否适配目标基线。旧脚本桥接或纯预检时
# 不下载候选或安装依赖；正式升级必须通过此门禁才允许 checkpoint、停服和更换 DSH。
if [ "$DRY_RUN" -eq 0 ] || { [ "$BASELINE" = "$REPO_BASELINE" ] &&
    [ -f "$REPO_ROOT/deploy/profile-preflight.mjs" ] && [ -d "$REPO_ROOT/node_modules/js-yaml" ]; }; then
  "$NODE_BIN" "$REPO_ROOT/deploy/profile-preflight.mjs" "$ASSISTANT_HOME/profiles/assistant" "$ASSISTANT_HOME"
fi

# 生成的 preset 是否被本地手改：用 Git 判断，与当前 DSH 版本无关（版本不匹配时同样要查）。
if [ -n "${DSH_ASSISTANT_VERIFIED_RELEASE_PIN:-}" ] && [ ! -e "$REPO_ROOT/.git" ] && [ "$REPO_BASELINE" = "$DSH_ASSISTANT_VERIFIED_RELEASE_PIN" ]; then
  PRESET_CHECK="通过（Rust 已校验 Release 压缩包 SHA256 和 pin）"
elif [ -n "$CHECK_TARGET_BASELINE" ] && [ ! -e "$REPO_ROOT/.git" ]; then
  PRESET_CHECK="本机无 Git 工作树"
else
  if ! preset_git="$(lib preset-clean --repo "$REPO_ROOT")"; then
    exit 1
  fi
  if [ "$(kv "$preset_git" clean)" != "yes" ] || [ "$(kv "$preset_git" tracked)" != "yes" ]; then
    die "生成的 preset 快照被本地改过（或未被跟踪）：$(kv "$preset_git" status)
upgrade: 先在仓库里跑 node deploy/gen-preset.mjs 并 review diff，把生成文件恢复到与仓库一致"
  fi
  PRESET_CHECK="通过（Git 校验）"
fi
if [ "$VERSIONMATCH" = "yes" ] && [ "$BASELINE" = "$REPO_BASELINE" ]; then
  if ! preset_message="$(gen_preset --check --dsh-bin "${PRESET_BIN:-$DSHBIN}" 2>&1)"; then
    die "$preset_message
upgrade: 生成的 preset 快照与仓库不一致（本地手改或引用缺失）：先在仓库里跑 node deploy/gen-preset.mjs 并 review diff"
  fi
  PRESET_CHECK="${PRESET_CHECK}；生成器通过"
fi
if [ -n "$CHECK_TARGET_BASELINE" ]; then
  PRESET_CHECK="$PRESET_CHECK（本地检查；目标内容在升级时校验）"
fi

# link 模式的仓库就是运行中的代码：预检阶段确认它与 profile 声明的目标一致。
if [ "$PROTOCOL" = "link" ]; then
  repo_bundle="$(realpath -m -- "$REPO_ROOT/packages/$PROFILE_BUNDLE" 2>/dev/null || printf '%s' "$REPO_ROOT/packages/$PROFILE_BUNDLE")"
  target_real="$(realpath -m -- "$PROFILE_TARGET" 2>/dev/null || printf '%s' "$PROFILE_TARGET")"
  [ "$repo_bundle" = "$target_real" ] || die "profile 的 link: 目标 $PROFILE_TARGET 不是当前仓库的 packages/$PROFILE_BUNDLE：请先在当前仓库跑 deploy/install.sh --link 收敛"
fi

# ── 2. 目标运行时解析 ───────────────────────────────────────
DSH_TARGET="$DSHBIN"
WEBAPP_TARGET="$WEBAPP"
# 全新 checkout 里 plan 运行时 js-yaml 还没装好，WEBAPP 可能是空的：ensure_repo_deps 补齐依赖后
# 在这里重算一次，否则要等到 Profile 重装之后才发现拿不到同树 dsh-web-app。
if [ -z "$WEBAPP_TARGET" ] && [ "$VERSIONMATCH" = "yes" ] && [ "$BASELINE" = "$REPO_BASELINE" ]; then
  WEBAPP_TARGET="$(resolve_webapp "$DSH_TARGET")"
fi

# ── 3. 打印计划（dry-run 到此为止）────────────────────────────────────────────
say "upgrade: 数据根      $ASSISTANT_HOME"
say "upgrade: Node.js     v${NODE_VERSION_CHECKED:-未知}（要求 ${NODE_REQUIRED_RANGE:-未知}）"
say "upgrade: 项目基线    $BASELINE"
say "upgrade: DSH 来源    $KIND（$DSHBIN）"
if [ "$VERSIONMATCH" = "yes" ]; then
  say "upgrade: 当前版本    $DSHVERSION（已匹配，跳过 DSH 包安装）"
else
  say "upgrade: 当前版本    $DSHVERSION（将先通过 $KIND 升级至 $BASELINE）"
fi
say "upgrade: 目标 dsh    $DSH_TARGET"
if [ -n "$WEBAPP_TARGET" ]; then
  say "upgrade: dsh-web-app $WEBAPP_TARGET"
else
  say "upgrade: dsh-web-app （在目标版本上解析并校验）"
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
  say "upgrade: [dry-run] 计划如上；未安装、未停启服务、脚本未联网查询 Git、未调用 doctor"
  # 仅供 Rust 读取，沿用部署库的 TAB 分隔字段；不传路径、环境或日志。
  if [ "$REPORT_PROBE_V1" -eq 1 ]; then
    printf 'upgrade: probe-v1\t%s\t%s\t%s\t%s\n' "$DSHVERSION" "$BASELINE" "$KIND" "$UNIT_RUNNING"
  fi
  exit 0
fi

# ── 4. 维护窗口 ──────────────────────────────────────────────────────────────
require_legacy_native_absent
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

# 4.2 全局 DSH：只有版本不匹配才装；按宿主机原有包管理器（pnpm 12 / npm 12）升级并严格校验版本。
if [ "$VERSIONMATCH" != "yes" ]; then
  require_stopped "全局 DSH 升级前"
  case "$KIND" in
    pnpm)
      say "upgrade: pnpm add -g @deepseek-ai/dsh@$BASELINE"
      pnpm add -g "@deepseek-ai/dsh@$BASELINE" || die "pnpm 全局升级 DSH 失败；未进入本项目更新，服务保持停机"
      DSH_TARGET="$DSHBIN"
      ;;
    npm)
      # prefix 来自预检的读盘推算（预检不调用 npm：那会初始化缓存目录），这里只负责写入。
      [ -n "$NPM_PREFIX" ] || die "预检没有给出 npm 全局 prefix（npm 全局安装目录不见了？）"
      npm_install_args=(install -g --prefix "$NPM_PREFIX")
      if [ -n "${tool_npm_major:-}" ] && [ "${tool_npm_major:-0}" -ge 12 ] 2>/dev/null; then
        npm_install_args+=(
          --allow-scripts=@deepseek-ai/dsh-subprocess-local
          --allow-scripts=koffi
          --allow-scripts=node-pty
          --allow-scripts=protobufjs
        )
      fi
      say "upgrade: npm ${npm_install_args[*]} @deepseek-ai/dsh@$BASELINE"
      npm "${npm_install_args[@]}" "@deepseek-ai/dsh@$BASELINE" || die "npm 全局升级 DSH 失败；未进入本项目更新，服务保持停机"
      DSH_TARGET="$NPM_PREFIX/bin/dsh"
      ;;
  esac
  upgraded_version="$("$DSH_TARGET" --version 2>/dev/null | tail -n 1 | tr -d '[:space:]' || true)"
  [ "$upgraded_version" = "$BASELINE" ] \
    || die "升级后 $DSH_TARGET --version 是 $upgraded_version，期望 $BASELINE；未进入本项目更新，服务保持停机"
  if ! lib node-check --dsh-bin "$DSH_TARGET" --repo "$REPO_ROOT" >/dev/null; then
    die "升级后的 DSH 要求的 Node.js 版本高于当前环境；未进入本项目更新，服务保持停机"
  fi
  WEBAPP_TARGET="$(resolve_webapp "$DSH_TARGET")" \
    || die "升级后仍无法定位同树的 dsh-web-app；未进入本项目更新，服务保持停机（真实原因见上）"
  gen_preset --check --web-app "$WEBAPP_TARGET" \
    || die "升级后新 DSH 树的 preset 校验失败；未进入本项目更新，服务保持停机"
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
