#!/usr/bin/env bash
# 一页诊断：先跑插件的 --doctor，再补一条"仅监听 loopback"检查（插件看不到端口）。
set -uo pipefail

# 单元诊断客户端使用初始工具路径，避免被实例的 env 配置遮蔽。
DIAGNOSTIC_PATH="$PATH"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# 固定助理数据根：从 dsh 进程里跑这些脚本时环境常带 DSH_HOME=~/.dsh（桌面 Web 的数据根），
# 沿用它会读错/写错目录。--home / --dsh-bin 或同名环境变量可覆盖。
while [ "$#" -gt 0 ]; do
  case "$1" in
    -h|--help)
      printf '%s\n' '用法：doctor.sh [--home <数据根>] [--dsh-bin <dsh 路径>]（含运行中与下次启动的服务工具链检查）'
      exit 0 ;;
    --home)
      [ "$#" -ge 2 ] || { echo "doctor: --home 需要目录参数" >&2; exit 2; }
      ASSISTANT_HOME="$2"; shift ;;
    --home=*) ASSISTANT_HOME="${1#--home=}" ;;
    --dsh-bin)
      [ "$#" -ge 2 ] || { echo "doctor: --dsh-bin 需要可执行文件路径" >&2; exit 2; }
      DSH_BIN="$2"; shift ;;
    --dsh-bin=*) DSH_BIN="${1#--dsh-bin=}" ;;
  esac
  shift
done
ASSISTANT_HOME="${ASSISTANT_HOME:-$HOME/.dsh-assistant}"
DSH_HOME="$ASSISTANT_HOME"
# 显式传入（或由单元注入）的这两个值**锁定**：下面加载 env 文件时不能被覆盖，
# 否则"验收的目标"会被 env 里的另一套 DSH_HOME / DSH_BIN 换掉，doctor 就是在检查另一个实例。
LOCKED_DSH_HOME="$DSH_HOME"
LOCKED_DSH_BIN="${DSH_BIN:-}"
LOCKED_ASSISTANT_HOME="$ASSISTANT_HOME"
export ASSISTANT_HOME
export DSH_HOME

# 手动跑 doctor 的 shell 不会加载 systemd 的 EnvironmentFile：这里补上，
# 否则通道会被误报成"占位符"，模型 provider 也看不到。
ENV_FILE="${ASSISTANT_CONFIG_DIR:-$HOME/.config/dsh-assistant}/env"
if [ -f "$ENV_FILE" ]; then
  set -a
  . "$ENV_FILE"
  set +a
fi
# env 文件恢复完之后把锁定值放回去（它们是"这次要检查哪一个实例"的唯一依据）。
ASSISTANT_HOME="$LOCKED_ASSISTANT_HOME"
DSH_HOME="$LOCKED_DSH_HOME"
export ASSISTANT_HOME
export DSH_HOME
export DSH_ASSISTANT_WATCHDOG=0

status=0
if [ ! -f "$DSH_HOME/profiles/assistant/package.json" ]; then
  echo "doctor: $DSH_HOME 下没有 profile assistant；先跑 deploy/install.sh" >&2
  exit 2
fi

MANAGED_MODE=0
MANAGED_NODE=""
MANAGED_ENTRY=""
MANAGED_GEN=""
MANAGED_RUNTIME_ID=""
if [ -f "$DSH_HOME/run/active.json" ] || [ -n "${DSH_ASSISTANT_RESOLVED_RUNTIME_JSON:-}" ]; then
  MANAGED_MODE=1
  managed_json=""
  if [ -n "${DSH_ASSISTANT_RESOLVED_RUNTIME_JSON:-}" ]; then
    managed_json="$DSH_ASSISTANT_RESOLVED_RUNTIME_JSON"
  else
    cli_resolver="${DSH_ASSISTANT_BIN:-$(PATH="$DIAGNOSTIC_PATH" command -v dsh-assistant || true)}"
    if [ -n "$cli_resolver" ] && [ -x "$cli_resolver" ] && managed_json="$("$cli_resolver" __resolve-runtime --home "$DSH_HOME" --json 2>/dev/null)"; then
      :
    elif PATH="$DIAGNOSTIC_PATH" command -v node >/dev/null 2>&1; then
      managed_json="$(PATH="$DIAGNOSTIC_PATH" node "$REPO_ROOT/deploy/upgrade-lib.mjs" managed-runtime --home "$DSH_HOME" --json 2>&1)" || {
        echo "doctor: 受管实例运行时解析失败（禁止回退到 PATH）：$managed_json" >&2
        managed_json=""
        status=1
      }
    else
      echo "doctor: 受管实例缺少 dsh-assistant 与 node，无法解析私有运行时（禁止回退到 PATH）" >&2
      status=1
    fi
  fi
  if [ -n "$managed_json" ] && PATH="$DIAGNOSTIC_PATH" command -v node >/dev/null 2>&1; then
    parsed_rt="$(PATH="$DIAGNOSTIC_PATH" node -e '
      const d = JSON.parse(process.argv[1]);
      if (!d.managed || !d.entry || !d.node) process.exit(1);
      process.stdout.write([d.node, d.entry, d.generationId || "", d.runtimeId || ""].join("\t"));
    ' "$managed_json" 2>/dev/null || true)"
    if [ -n "$parsed_rt" ]; then
      MANAGED_NODE="$(printf '%s' "$parsed_rt" | cut -f1)"
      MANAGED_ENTRY="$(printf '%s' "$parsed_rt" | cut -f2)"
      MANAGED_GEN="$(printf '%s' "$parsed_rt" | cut -f3)"
      MANAGED_RUNTIME_ID="$(printf '%s' "$parsed_rt" | cut -f4)"
      if [ -n "$LOCKED_DSH_BIN" ]; then
        if [ "$(realpath -m -- "$LOCKED_DSH_BIN" 2>/dev/null || printf '%s' "$LOCKED_DSH_BIN")" != "$(realpath -m -- "$MANAGED_ENTRY" 2>/dev/null || printf '%s' "$MANAGED_ENTRY")" ]; then
          echo "doctor: 受管实例拒绝矛盾的 --dsh-bin/DSH_BIN=$LOCKED_DSH_BIN（活动私有运行时入口为 $MANAGED_ENTRY）" >&2
          status=1
        fi
      fi
      if [ "$status" -eq 0 ]; then
        echo "  受管运行时：gen=${MANAGED_GEN:-未知} runtime=${MANAGED_RUNTIME_ID:-未知} entry=$MANAGED_ENTRY"
        "$MANAGED_NODE" "$MANAGED_ENTRY" --profile assistant --doctor || status=$?
      fi
    else
      echo "doctor: 受管实例运行时清单无效，拒绝回退到 PATH" >&2
      status=1
    fi
  fi
else
  if [ -n "$LOCKED_DSH_BIN" ]; then
    DSH_BIN="$LOCKED_DSH_BIN"
  else
    DSH_BIN="${DSH_BIN:-$(command -v dsh || true)}"
  fi
  if [ -z "$DSH_BIN" ]; then
    echo "doctor: 找不到 dsh；请设置 DSH_BIN" >&2
    status=1
  else
    "$DSH_BIN" --profile assistant --doctor || status=$?
  fi
fi

# 默认模型由 Profile 内的 Doctor 按 DSH 当前选择检查。仅显式配置的旧环境变量探针另行执行。
if [ "${DSH_ASSISTANT_OFFLINE_DOCTOR:-0}" != 1 ] && { [ -n "${ASSISTANT_MODEL_KEY_ENV:-}" ] || [ -n "${ASSISTANT_MODEL_BASE_URL:-}" ]; }; then
  model_provider="${ASSISTANT_MODEL_PROVIDER:-deepseek-official}"
  model_name="${ASSISTANT_MODEL:-deepseek-flash}"
  model_key_var="${ASSISTANT_MODEL_KEY_ENV:-DEEPSEEK_API_KEY}"
  model_base_url="${ASSISTANT_MODEL_BASE_URL:-}"
  model_key=""
  if [ -n "$model_key_var" ] && [ -n "${!model_key_var:-}" ]; then model_key="${!model_key_var}"; fi
  if [ -z "$model_key" ]; then
    model_detail="密钥 $model_key_var 未设置"
    status=1
  elif [ -z "$model_base_url" ]; then
    model_detail="直连 $model_provider（未配置网关）"
  elif command -v curl >/dev/null 2>&1; then
    code="$(curl -s -o /dev/null --max-time 5 -H "authorization: Bearer $model_key" -w '%{http_code}' "${model_base_url%/}/models" 2>/dev/null || true)"
    if [ "$code" = "200" ]; then
      model_detail="网关 200"
    else
      model_detail="网关不可用（HTTP ${code:-超时}）"
      status=1
    fi
  else
    model_detail="网关（curl 不可用，未检查）"
  fi
  echo "  模型：$model_provider/$model_name（$model_detail）"
fi

# Web 控制台：daemon 只监听 127.0.0.1（设计文档 §9.2），远程访问走 SSH 端口转发。
# 端口与 systemd 的 EnvironmentFile 同源（上面已 source 过），默认 18080。
WEB_PORT="${DSH_ASSISTANT_WEB_PORT:-18080}"
echo "  Web 控制台：http://127.0.0.1:${WEB_PORT}（远程访问：ssh -N -L ${WEB_PORT}:127.0.0.1:${WEB_PORT} <本机>）"

# 监听检查：Web 控制台与未声明端口只允许 loopback（127.0.0.1 / [::1]）；
# Web 与企业微信回调只允许 loopback 监听。
PID_FILE="$DSH_HOME/run/host.pid"
pid=""
pid_alive=0
if [ -f "$PID_FILE" ]; then
  pid="$(tr -dc '0-9' < "$PID_FILE")"
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
    pid_alive=1
    listeners="$(ss -lntpH 2>/dev/null | grep "pid=$pid," || true)"
    if [ -z "$listeners" ]; then
      echo "⚠️ 监听：进程 $pid 没有任何监听端口（Web 控制台没起来？IM 通道不受影响）"
    else
      addresses="$(printf '%s\n' "$listeners" | awk '{print $4}')"
      non_loopback="$(printf '%s\n' "$addresses" | grep -Ev '^(127\.[0-9]+\.[0-9]+\.[0-9]+|\[::1\]):[0-9]+$' || true)"
      if [ -n "$non_loopback" ]; then
        echo "❌ 监听：进程 $pid 有未授权的非 loopback 监听端口：" >&2
        printf '%s\n' "$non_loopback" >&2
        status=1
      else
        echo "✅ 监听：仅 loopback（$(printf '%s\n' "$addresses" | paste -sd, -)）"
      fi
    fi
  else
    echo "⚠️ 监听：pid 锁是陈旧的（进程 $pid 不存在），跳过端口检查"
  fi
else
  echo "⚠️ 监听：没有 pid 锁，进程未运行；跳过端口检查"
fi

# 心跳新鲜度检查：heartbeat.json 时间戳距今不超过 90s，且运行中时 PID 与 host.pid 一致。
HEARTBEAT_FILE="$DSH_HOME/run/heartbeat.json"
if [ -f "$HEARTBEAT_FILE" ]; then
  if command -v node >/dev/null 2>&1; then
    hb_info="$(node -e '
      const fs = require("node:fs");
      try {
        const data = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
        if (typeof data.ts !== "number" || !Number.isFinite(data.ts)) {
          process.stdout.write("INVALID\n");
        } else {
          const ageSec = Math.max(0, Math.floor((Date.now() - data.ts) / 1000));
          const hbPid = typeof data.pid === "number" ? String(data.pid) : "";
          process.stdout.write(`OK\t${ageSec}\t${hbPid}\n`);
        }
      } catch {
        process.stdout.write("INVALID\n");
      }
    ' "$HEARTBEAT_FILE" 2>/dev/null || echo "INVALID")"
    hb_state="$(printf '%s' "$hb_info" | cut -f1)"
    hb_age="$(printf '%s' "$hb_info" | cut -f2)"
    hb_pid="$(printf '%s' "$hb_info" | cut -f3)"
    if [ "$hb_state" != "OK" ]; then
      echo "❌ 心跳：heartbeat.json 格式无效" >&2
      status=1
    elif [ "$pid_alive" -eq 1 ]; then
      if [ -n "$hb_pid" ] && [ "$hb_pid" != "$pid" ]; then
        echo "❌ 心跳：PID 不匹配（heartbeat=${hb_pid}，host.pid=${pid}）" >&2
        status=1
      elif [ "$hb_age" -gt 90 ]; then
        echo "❌ 心跳：已过期（${hb_age}s 前，超过 90s）" >&2
        status=1
      else
        echo "✅ 心跳：新鲜（${hb_age}s 前，pid=${hb_pid:-$pid}）"
      fi
    else
      if [ "$hb_age" -gt 90 ]; then
        echo "⚠️ 心跳：已过期（${hb_age}s 前，进程未运行）"
      else
        echo "✅ 心跳：新鲜（${hb_age}s 前，pid=${hb_pid:-未知}）"
      fi
    fi
  else
    echo "⚠️ 心跳：node 不可用，跳过 heartbeat.json 解析"
  fi
else
  if [ "$pid_alive" -eq 1 ]; then
    echo "❌ 心跳：缺少 heartbeat.json（进程 $pid 运行中）" >&2
    status=1
  else
    echo "⚠️ 心跳：缺少 heartbeat.json（进程未运行）"
  fi
fi

# 只核验工具可执行路径；不启动工具、不引入服务以外的 PATH。
if PATH="$DIAGNOSTIC_PATH" command -v node >/dev/null 2>&1; then
  PATH="$DIAGNOSTIC_PATH" node "$REPO_ROOT/deploy/doctor-toolchain.mjs" "$DSH_HOME" || status=1
else
  echo "⚠️ 单元工具链：诊断端 node 不可用，无法核对服务环境"
fi

exit "$status"
