#!/usr/bin/env bash
# 安装/更新个人 AI 助理（设计文档 §4/§9/§10）。
#
# 幂等：重复执行只补齐缺失项，不覆盖已有的身份文件与 env。
# 用法：
#   deploy/install.sh [--dry-run] [--start] [--no-systemd] [--link] [--home <dir>]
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
#   4. 建/更新 profile assistant：bundles = [dsh-base, dsh-web-app, assistant-bundle]；
#   5. 渲染并安装唯一的 systemd 用户单元（单主服务 + 进程内看门狗）；
#   6. 跑一次 identity-snapshot。
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# 助理固定用独立数据根。注意：从 dsh 进程里跑本脚本时环境里常常带着 DSH_HOME=~/.dsh
# （桌面 Web 的数据根），直接沿用会把 assistant profile 装进桌面数据根，所以这里只认自己的变量。
ASSISTANT_HOME="${ASSISTANT_HOME:-$HOME/.dsh-assistant}"
CONFIG_DIR="${ASSISTANT_CONFIG_DIR:-$HOME/.config/dsh-assistant}"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
DRY_RUN=0
START=0
USE_SYSTEMD=1
BUNDLE_PROTOCOL="file"

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=1 ;;
    --start) START=1 ;;
    --no-systemd) USE_SYSTEMD=0 ;;
    --link) BUNDLE_PROTOCOL="link" ;;
    --home)
      [ "$#" -ge 2 ] || { echo "install: --home 需要目录参数" >&2; exit 2; }
      ASSISTANT_HOME="$2"; shift ;;
    --home=*) ASSISTANT_HOME="${1#--home=}" ;;
    -h|--help)
      sed -n '2,24p' "$0" | sed 's/^# \{0,1\}//'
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

# ── 0. 前置检查 ────────────────────────────────────────────────────────────────
DSH_BIN="${DSH_BIN:-$(command -v dsh || true)}"
[ -n "$DSH_BIN" ] || { echo "install: 找不到 dsh（pnpm add -g @deepseek-ai/dsh）" >&2; exit 1; }
NODE_BIN="$(command -v node || true)"
[ -n "$NODE_BIN" ] || { echo "install: 找不到 node" >&2; exit 1; }
PNPM_BIN="$(command -v pnpm || true)"
[ -n "$PNPM_BIN" ] || { echo "install: 找不到 pnpm" >&2; exit 1; }

# 单元 PATH 用 fnm 的默认别名目录（跟随默认版本），而不是解析后的版本目录：
# 版本目录在升级 node 后失效；systemd 里的 sh 脚本不读 shell 初始化，裸 node 找不到。
FNM_NODE_BIN_DIR="${FNM_DIR:-$HOME/.local/share/fnm}/aliases/default/bin"
if [ -x "$FNM_NODE_BIN_DIR/node" ]; then
  NODE_BIN_DIR="$FNM_NODE_BIN_DIR"
else
  NODE_BIN_DIR="$(dirname "$(readlink -f "$NODE_BIN")")"
fi
PNPM_BIN_DIR="$(dirname "$(readlink -f "$PNPM_BIN")")"

# ── 0.1 基线核对：安装、校验、运行必须是同一份 DSH ──────────────────────────────
# 基线只写在 gen-preset.mjs 一处，这里读出来，避免两处版本号漂移。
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
# preset 校验也必须用同一棵树：把 DSH_BIN 解析出的 dsh-web-app 显式传下去。
if ! WEB_APP_DIR="$(node "$REPO_ROOT/deploy/gen-preset.mjs" --print-web-app --dsh-bin "$DSH_BIN")"; then
  echo "install: 无法定位 $DSH_BIN 所属安装树里的 dsh-web-app（需要 @deepseek-ai/dsh-web-app@$BASELINE_VERSION）" >&2
  exit 1
fi

say "install: DSH_HOME=$DSH_HOME"
say "install: dsh=$DSH_BIN（$DSH_VERSION）"
say "install: dsh-web-app=$WEB_APP_DIR"
say "install: node=$NODE_BIN_DIR"

# ── 1. 目录骨架 ────────────────────────────────────────────────────────────────
for dir in "$DSH_HOME" "$DSH_HOME/identity" "$DSH_HOME/identity-history" "$DSH_HOME/skills" \
           "$DSH_HOME/memory" \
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

# ── 3. preset 快照 ────────────────────────────────────────────────────────────
say "install: 生成 preset 快照并核对 row 引用（--web-app $WEB_APP_DIR）"
# --strict：本 bundle 引用的 row id / 包名必须全部命中（安装时不允许"悄悄失效"的补丁）。
if [ "$DRY_RUN" -eq 1 ]; then
  say "  + node $REPO_ROOT/deploy/gen-preset.mjs --strict --web-app $WEB_APP_DIR"
else
  node "$REPO_ROOT/deploy/gen-preset.mjs" --strict --web-app "$WEB_APP_DIR"
fi

# ── 4. profile ────────────────────────────────────────────────────────────────
BUNDLE_SPEC="$BUNDLE_PROTOCOL:$REPO_ROOT/packages/assistant-bundle"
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
const spec = manifest.dependencies?.["@junjiangao/assistant-bundle"];
if (typeof spec !== "string" || !spec.startsWith(protocol + ":")) process.exit(1);
const real = (target) => {
  try { return fs.realpathSync.native(target); } catch { return undefined; }
};
const expected = real(wanted);
if (expected === undefined) process.exit(1);
const declared = real(path.resolve(path.dirname(manifestPath), spec.slice(protocol.length + 1)));
if (declared !== expected) process.exit(1);
const installed = path.join(path.dirname(manifestPath), "node_modules", "@junjiangao", "assistant-bundle");
// 恢复备份会保留 profile 清单，但需要重新安装被排除的依赖。
if (!fs.existsSync(path.join(installed, "package.json"))) process.exit(1);
if (protocol === "link") {
  if (real(installed) !== expected) process.exit(1);
}
' "$PROFILE_DIR/package.json" "$BUNDLE_PROTOCOL" "$REPO_ROOT/packages/assistant-bundle" 2>/dev/null; then
    say "install: assistant-bundle 缺失或与当前仓库不一致，重新安装（$BUNDLE_PROTOCOL:$REPO_ROOT/packages/assistant-bundle）"
    run "$DSH_BIN" plugin --profile assistant add "$BUNDLE_SPEC"
  fi
fi

# `link:` 安装不会展开 bundle 包的依赖（pnpm 只链接它本身），因此开发模式要把
# **bundle 声明为本地依赖的全部同级包**显式 link 进 profile。
# 清单从 assistant-bundle/package.json 的 file:/link: 依赖推导：新增通道/工具包不会再漏（reviewer #1）。
if [ "$BUNDLE_PROTOCOL" = "link" ]; then
  LOCAL_PACKAGES="$(node -e '
const fs = require("node:fs");
const path = require("node:path");
const manifestPath = process.argv[1];
const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
const deps = manifest.dependencies ?? {};
for (const [name, spec] of Object.entries(deps)) {
  const text = String(spec);
  if (!/^(file|link):/.test(text)) continue;
  const dir = path.resolve(path.dirname(manifestPath), text.replace(/^(file|link):/, ""));
  process.stdout.write(name + "\t" + dir + "\n");
}
' "$REPO_ROOT/packages/assistant-bundle/package.json")"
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

say "install: 对齐 bundles 顺序为 [dsh-base, dsh-web-app, assistant-bundle]"
if [ "$DRY_RUN" -eq 1 ]; then
  say "  + node (重写 $PROFILE_DIR/package.json 的 dsh.profile.bundles)"
else
  node -e '
const fs = require("node:fs");
const path = process.argv[1];
const manifest = JSON.parse(fs.readFileSync(path, "utf8"));
manifest.dsh = manifest.dsh ?? {};
manifest.dsh.profile = manifest.dsh.profile ?? {};
const core = ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "@junjiangao/assistant-bundle"];
// 保留用户额外启用的 bundle，只对齐基础组合的加载顺序。
const extra = (manifest.dsh.profile.bundles ?? []).filter((name) => !core.includes(name));
manifest.dsh.profile.bundles = [...core, ...extra];
fs.writeFileSync(path, JSON.stringify(manifest, null, 2) + "\n");
' "$PROFILE_DIR/package.json"
fi
run "$DSH_BIN" plugin --profile assistant install

# ── 5. systemd ────────────────────────────────────────────────────────────────
render() {
  local template="$1" target="$2"
  if [ "$DRY_RUN" -eq 1 ]; then
    say "  + 渲染 $target"
    return
  fi
  local temporary
  temporary="$(mktemp -- "$target.tmp-XXXXXXXX")" || return
  if ! sed -e "s#@REPO_ROOT@#$REPO_ROOT#g" \
      -e "s#@DSH_BIN@#$DSH_BIN#g" \
      -e "s#@ASSISTANT_HOME@#$ASSISTANT_HOME#g" \
      -e "s#@DSH_HOME@#$DSH_HOME#g" \
      -e "s#@CONFIG_DIR@#$CONFIG_DIR#g" \
      -e "s#@NODE_BIN_DIR@#$NODE_BIN_DIR#g" \
      -e "s#@PNPM_BIN_DIR@#$PNPM_BIN_DIR#g" \
      "$template" > "$temporary" || ! chmod 644 "$temporary" || ! mv -fT -- "$temporary" "$target"; then
    rm -f -- "$temporary"
    return 1
  fi
}

if [ "$USE_SYSTEMD" -eq 1 ] && command -v systemctl >/dev/null 2>&1; then
  run mkdir -p "$UNIT_DIR"
  # 只有一个单元：存活由单元内的 Restart=on-failure 与 channel-core 的进程内看门狗负责，
  # 不再安装 dsh-assistant-health.service / .timer。
  render "$REPO_ROOT/deploy/systemd/dsh-assistant.service.in" "$UNIT_DIR/dsh-assistant.service"
  run systemctl --user daemon-reload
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
  1. 填 $CONFIG_DIR/env（至少 DEEPSEEK_API_KEY；接真实 Telegram 时填 TELEGRAM_BOT_TOKEN 与 TELEGRAM_OWNER_ID）
     可选：直接编辑 $DSH_HOME/memory/{MEMORY,USER}.md 预置长期记忆（助理也会用 memory_update 自己维护）
  2. 诊断：$REPO_ROOT/deploy/bin/doctor.sh
  3. 一次性自检：DSH_HOME=$DSH_HOME $DSH_BIN --profile assistant --once "报一下今天的日期"
  4. 常驻：systemctl --user restart dsh-assistant.service
  5. 无登录也常驻：sudo loginctl enable-linger "\$(id -un)"
  6. Web 控制台（仅 loopback）：ssh -N -L ${DSH_ASSISTANT_WEB_PORT:-3080}:127.0.0.1:${DSH_ASSISTANT_WEB_PORT:-3080} <本机>
     然后打开 http://127.0.0.1:${DSH_ASSISTANT_WEB_PORT:-3080}/
占位符模式：把一行 JSON 追加到 $DSH_HOME/channels/telegram/sim/inbox.jsonl 即可对话。
EOF
