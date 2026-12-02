#!/usr/bin/env bash
# 一页诊断：先跑插件的 --doctor，再补一条"仅监听 loopback"检查（插件看不到端口）。
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# 固定助理数据根：从 dsh 进程里跑这些脚本时环境常带 DSH_HOME=~/.dsh（桌面 Web 的数据根），
# 沿用它会读错/写错目录。--home / --dsh-bin 或同名环境变量可覆盖。
while [ "$#" -gt 0 ]; do
  case "$1" in
    -h|--help)
      printf '%s\n' '用法：doctor.sh [--home <数据根>] [--dsh-bin <dsh 路径>]'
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
if [ -n "$LOCKED_DSH_BIN" ]; then
  DSH_BIN="$LOCKED_DSH_BIN"
else
  DSH_BIN="${DSH_BIN:-$(command -v dsh || true)}"
fi

status=0
if [ ! -f "$DSH_HOME/profiles/assistant/package.json" ]; then
  echo "doctor: $DSH_HOME 下没有 profile assistant；先跑 deploy/install.sh" >&2
  exit 2
fi
if [ -z "$DSH_BIN" ]; then
  echo "doctor: 找不到 dsh；请设置 DSH_BIN" >&2
  status=1
else
  "$DSH_BIN" --profile assistant --doctor || status=$?
fi

# 模型：provider/model 与网关可达性全部来自 env，不在仓库里写死厂商或地址。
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

# Web 控制台：daemon 只监听 127.0.0.1（设计文档 §9.2），远程访问走 SSH 端口转发。
# 端口与 systemd 的 EnvironmentFile 同源（上面已 source 过），默认 18080。
WEB_PORT="${DSH_ASSISTANT_WEB_PORT:-18080}"
echo "  Web 控制台：http://127.0.0.1:${WEB_PORT}（远程访问：ssh -N -L ${WEB_PORT}:127.0.0.1:${WEB_PORT} <本机>）"

# 监听检查：Web 控制台与未声明端口只允许 loopback（127.0.0.1 / [::1]）；
# 按 DSH_WECOM_* 配置显式绑定到非 loopback 的企业微信入站回调（wecom/bridge）允许放行。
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
        if command -v node >/dev/null 2>&1; then
          classify="$(node -e '
            const env = process.env;
            const webPort = String(env.DSH_ASSISTANT_WEB_PORT || "18080").trim();
            const rawInstances = (env.DSH_WECOM_INSTANCES || "").trim();
            const explicit = rawInstances !== "";
            const names = explicit
              ? [...new Set(rawInstances.split(/[\s,]+/u).filter(Boolean))]
              : [(env.DSH_WECOM_INSTANCE || "").trim() || "wecom"];
            const allowed = [];
            for (const name of names) {
              const usePrefix = explicit || name !== "wecom";
              const prefix = "DSH_WECOM_" + name.toUpperCase().replaceAll("-", "_") + "_";
              const read = (key) => {
                if (usePrefix && env[prefix + key] !== undefined && env[prefix + key] !== "") return env[prefix + key].trim();
                if (explicit && key === "MODE") return (env[prefix + key] || "").trim();
                return (env["DSH_WECOM_" + key] || "").trim();
              };
              const mode = read("MODE");
              if (mode !== "wecom" && mode !== "bridge") continue;
              const host = read("HOST") || "127.0.0.1";
              const port = read("PORT") || "8787";
              if (!/^[0-9]+$/u.test(port) || port === webPort) continue;
              allowed.push({ host, port });
            }
            const matches = (addr, spec) => {
              const idx = addr.lastIndexOf(":");
              if (idx <= 0) return false;
              const rawHost = addr.slice(0, idx);
              const port = addr.slice(idx + 1);
              if (port !== spec.port) return false;
              const host = rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;
              const want = spec.host.startsWith("[") && spec.host.endsWith("]") ? spec.host.slice(1, -1) : spec.host;
              if (want === "0.0.0.0") return host === "0.0.0.0" || host === "*" || host === "::";
              if (want === "::") return host === "::" || host === "*";
              return host === want;
            };
            const unexpected = [];
            for (const addr of process.argv[1].split("\n").map((s) => s.trim()).filter(Boolean)) {
              if (!allowed.some((spec) => matches(addr, spec))) unexpected.push(addr);
            }
            process.stdout.write(unexpected.join("\n"));
          ' "$non_loopback" 2>/dev/null || printf '%s' "$non_loopback")"
        else
          classify="$non_loopback"
        fi
        if [ -n "$classify" ]; then
          echo "❌ 监听：进程 $pid 有未授权的非 loopback 监听端口：" >&2
          printf '%s\n' "$classify" >&2
          status=1
        else
          echo "✅ 监听：loopback + 已配置的企业微信回调（$(printf '%s\n' "$addresses" | paste -sd, -)）"
        fi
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

# systemd 单元有效 PATH 检查：确认包含可执行 node、pnpm 及 ~/.local/bin。
if command -v systemctl >/dev/null 2>&1; then
  unit_load="$(systemctl --user show dsh-assistant.service -p LoadState --value 2>/dev/null || true)"
  if [ "$unit_load" = "loaded" ]; then
    unit_env="$(systemctl --user show dsh-assistant.service -p Environment --value 2>/dev/null || true)"
    if command -v node >/dev/null 2>&1; then
      path_check="$(node -e '
        const fs = require("node:fs");
        const path = require("node:path");
        const raw = process.argv[1] || "";
        const targetHome = process.argv[2] || "";
        const fallbackUserHome = process.argv[3] || "";
        const envMap = {};
        let i = 0;
        while (i < raw.length) {
          while (i < raw.length && /\s/.test(raw[i])) i++;
          if (i >= raw.length) break;
          let token = "";
          let inQuotes = false;
          while (i < raw.length) {
            const ch = raw[i++];
            if (ch === "\"") { inQuotes = !inQuotes; continue; }
            if (ch === "\\" && inQuotes && i < raw.length) { token += raw[i++]; continue; }
            if (/\s/.test(ch) && !inQuotes) break;
            token += ch;
          }
          const eq = token.indexOf("=");
          if (eq > 0) envMap[token.slice(0, eq)] = token.slice(eq + 1);
        }
        if (envMap.DSH_HOME && targetHome && path.resolve(envMap.DSH_HOME) !== path.resolve(targetHome)) {
          process.stdout.write("OTHER_INSTANCE\n");
          process.exit(0);
        }
        const pathVal = envMap.PATH || "";
        const dirs = pathVal.split(":").filter(Boolean);
        const isExec = (p) => {
          try {
            const st = fs.statSync(p);
            return st.isFile() && (st.mode & 0o111) !== 0;
          } catch { return false; }
        };
        const hasNode = dirs.some((d) => isExec(path.join(d, "node")));
        const hasPnpm = dirs.some((d) => isExec(path.join(d, "pnpm")));
        const userHome = envMap.HOME || fallbackUserHome;
        const expectedLocalBin = userHome ? path.resolve(path.join(userHome, ".local", "bin")) : "";
        const hasLocalBin = dirs.some((d) => {
          if (expectedLocalBin && path.resolve(d) === expectedLocalBin) return true;
          try {
            return expectedLocalBin && fs.realpathSync(d) === fs.realpathSync(expectedLocalBin);
          } catch { return false; }
        });
        const missing = [];
        if (!hasNode) missing.push("node");
        if (!hasPnpm) missing.push("pnpm");
        if (!hasLocalBin) missing.push("~/.local/bin");
        if (missing.length === 0) process.stdout.write("OK\n");
        else process.stdout.write(`MISSING\t${missing.join(", ")}\n`);
      ' "$unit_env" "$DSH_HOME" "$HOME" 2>/dev/null || echo "SKIP")"
      case "$path_check" in
        OK)
          echo "✅ 单元 PATH：包含 node、pnpm 与 ~/.local/bin" ;;
        OTHER_INSTANCE)
          echo "⚠️ 单元 PATH：已加载的 dsh-assistant.service 指向其他数据根，跳过检查" ;;
        MISSING*)
          missing_items="${path_check#MISSING	}"
          echo "❌ 单元 PATH：缺少 ${missing_items}" >&2
          status=1 ;;
        *)
          echo "⚠️ 单元 PATH：无法解析单元环境，跳过检查" ;;
      esac
    else
      echo "⚠️ 单元 PATH：node 不可用，跳过检查"
    fi
  else
    echo "⚠️ 单元 PATH：未检测到已加载的 dsh-assistant.service，跳过检查"
  fi
else
  echo "⚠️ 单元 PATH：systemctl 不可用，跳过检查"
fi

exit "$status"
