use crate::{home_dir, UNIT};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::env;
use std::ffi::OsString;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};

const HELP: &str = "\
用法：dsh-assistant health [--home <数据根>] [--json]

聚合检查 systemd 用户服务、heartbeat.json、host.pid、loopback 监听及单元有效 PATH。
状态为 healthy 时退出码 0，degraded 或 down 时退出码 1。";

const HEARTBEAT_STALE_SECS: u64 = 90;

pub fn run(args: &[OsString]) -> Result<u8, String> {
    let mut json_output = false;
    let mut home_args: Vec<OsString> = Vec::new();

    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        match arg.to_str() {
            Some("-h" | "--help") => {
                println!("{HELP}");
                return Ok(0);
            }
            Some("--json") => json_output = true,
            Some("--home") => {
                let value = iter
                    .next()
                    .filter(|v| !v.is_empty())
                    .ok_or("--home 需要目录路径")?;
                home_args.push(arg.clone());
                home_args.push(value.clone());
            }
            Some(text) if text.starts_with("--home=") => {
                home_args.push(arg.clone());
            }
            _ => {
                return Err(format!(
                    "未知 health 参数 {}。{HELP}",
                    arg.to_string_lossy()
                ));
            }
        }
    }

    let home = home_dir(&home_args)?;
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|error| format!("无法读取系统时间：{error}"))?
        .as_millis() as u64;

    let service = query_service();
    let heartbeat = read_heartbeat(&home.join("run/heartbeat.json"), service.main_pid, now_ms);
    let host_pid = read_host_pid(&home.join("run/host.pid"));
    let target_pid = if service.main_pid > 0 {
        Some(service.main_pid)
    } else {
        host_pid
    };
    let listeners = query_listeners(target_pid);
    let unit_path = check_unit_path(service.environment.as_deref());

    let mut issues: Vec<String> = Vec::new();
    let is_active = service.available && service.active_state == "active" && service.main_pid > 0;

    if !service.available {
        issues.push(format!(
            "systemd 用户服务不可查询：{}",
            service.error.as_deref().unwrap_or("未知错误")
        ));
    } else if service.active_state != "active" {
        issues.push(format!(
            "服务未运行（ActiveState={}, SubState={}）",
            service.active_state, service.sub_state
        ));
    } else if service.main_pid == 0 {
        issues.push("服务处于 active 但 MainPID 为 0".into());
    }

    if !heartbeat.present {
        issues.push("缺少 run/heartbeat.json".into());
    } else {
        if let Some(err) = &heartbeat.parse_error {
            issues.push(format!("heartbeat.json 无法解析：{err}"));
        } else {
            if heartbeat.stale {
                issues.push(format!(
                    "心跳已过期（{}s 前，超过 {}s）",
                    heartbeat.age_seconds.unwrap_or(0),
                    HEARTBEAT_STALE_SECS
                ));
            }
            if service.main_pid > 0 && !heartbeat.pid_matches {
                issues.push(format!(
                    "心跳 PID（{:?}）与 MainPID（{}）不一致",
                    heartbeat.pid, service.main_pid
                ));
            }
            if let Some(last_err) = heartbeat.last_error.as_deref().filter(|s| !s.is_empty()) {
                issues.push(format!("心跳记录最近错误：{last_err}"));
            }
        }
    }

    if is_active {
        match host_pid {
            None => issues.push("缺少 run/host.pid".into()),
            Some(pid) if pid != service.main_pid => {
                issues.push(format!(
                    "host.pid（{pid}）与 MainPID（{}）不一致",
                    service.main_pid
                ));
            }
            Some(_) => {}
        }
    }

    if !listeners.unexpected_non_loopback.is_empty() {
        issues.push(format!(
            "检测到未授权的非 loopback 监听端口：{}",
            listeners.unexpected_non_loopback.join(", ")
        ));
    }

    if service.available && !unit_path.ok {
        issues.push(format!(
            "systemd 单元有效 PATH 缺少：{}",
            unit_path.missing.join(", ")
        ));
    }

    let status = if !is_active {
        "down"
    } else if issues.is_empty() {
        "healthy"
    } else {
        "degraded"
    };

    if json_output {
        let payload = json!({
            "status": status,
            "home": home.to_string_lossy(),
            "service": {
                "unit": UNIT,
                "available": service.available,
                "activeState": service.active_state,
                "subState": service.sub_state,
                "mainPid": service.main_pid,
                "nRestarts": service.n_restarts,
                "activeEnterTimestamp": service.active_enter_timestamp,
            },
            "heartbeat": {
                "present": heartbeat.present,
                "pid": heartbeat.pid,
                "pidMatches": heartbeat.pid_matches,
                "ageSeconds": heartbeat.age_seconds,
                "stale": heartbeat.stale,
                "inFlight": heartbeat.in_flight,
                "queueDepth": heartbeat.queue_depth,
                "lastError": heartbeat.last_error,
                "adapters": heartbeat.adapters,
            },
            "process": {
                "hostPid": host_pid,
                "hostPidMatches": host_pid.is_some() && service.main_pid > 0 && host_pid == Some(service.main_pid),
                "ssAvailable": listeners.ss_available,
                "listeners": listeners.addresses,
                "nonLoopback": listeners.non_loopback,
                "allowedNonLoopback": listeners.allowed_non_loopback,
                "unexpectedNonLoopback": listeners.unexpected_non_loopback,
                "loopbackOnly": listeners.non_loopback.is_empty(),
            },
            "unitPath": {
                "ok": unit_path.ok,
                "hasNode": unit_path.has_node,
                "hasPnpm": unit_path.has_pnpm,
                "hasLocalBin": unit_path.has_local_bin,
                "missing": unit_path.missing,
            },
            "issues": issues,
        });
        println!(
            "{}",
            serde_json::to_string_pretty(&payload).map_err(|e| e.to_string())?
        );
    } else {
        println!("状态：{status}");
        println!(
            "服务：{} ({}/{}) MainPID={} NRestarts={} 启动时间={}",
            UNIT,
            service.active_state,
            service.sub_state,
            service.main_pid,
            service.n_restarts,
            if service.active_enter_timestamp.is_empty() {
                "-"
            } else {
                &service.active_enter_timestamp
            }
        );
        if heartbeat.present && heartbeat.parse_error.is_none() {
            println!(
                "心跳：pid={} age={}s stale={} inFlight={} queueDepth={} lastError={}",
                heartbeat
                    .pid
                    .map(|p| p.to_string())
                    .unwrap_or_else(|| "-".into()),
                heartbeat
                    .age_seconds
                    .map(|a| a.to_string())
                    .unwrap_or_else(|| "-".into()),
                heartbeat.stale,
                heartbeat.in_flight.unwrap_or(0),
                heartbeat.queue_depth.unwrap_or(0),
                heartbeat.last_error.as_deref().unwrap_or("none"),
            );
        } else {
            println!("心跳：不可用");
        }
        println!(
            "进程：host.pid={} 监听={}",
            host_pid
                .map(|p| p.to_string())
                .unwrap_or_else(|| "-".into()),
            if !listeners.ss_available {
                "ss 不可用".into()
            } else if listeners.addresses.is_empty() {
                "无".into()
            } else {
                listeners.addresses.join(", ")
            }
        );
        println!(
            "单元 PATH：{}",
            if unit_path.ok {
                "正常（含 node、pnpm、~/.local/bin）".into()
            } else {
                format!("缺少 {}", unit_path.missing.join(", "))
            }
        );
        if !issues.is_empty() {
            println!("问题：");
            for issue in &issues {
                println!("  - {issue}");
            }
        }
    }

    Ok(if status == "healthy" { 0 } else { 1 })
}

struct ServiceInfo {
    available: bool,
    active_state: String,
    sub_state: String,
    main_pid: u32,
    n_restarts: u32,
    active_enter_timestamp: String,
    environment: Option<String>,
    error: Option<String>,
}

fn query_service() -> ServiceInfo {
    let output = Command::new("systemctl")
        .args([
            "--user",
            "show",
            UNIT,
            "-p",
            "ActiveState",
            "-p",
            "SubState",
            "-p",
            "MainPID",
            "-p",
            "NRestarts",
            "-p",
            "ActiveEnterTimestamp",
            "-p",
            "Environment",
        ])
        .output();

    let output = match output {
        Ok(out) => out,
        Err(error) => {
            return ServiceInfo {
                available: false,
                active_state: "unknown".into(),
                sub_state: "unknown".into(),
                main_pid: 0,
                n_restarts: 0,
                active_enter_timestamp: String::new(),
                environment: None,
                error: Some(error.to_string()),
            };
        }
    };

    if !output.status.success() {
        return ServiceInfo {
            available: false,
            active_state: "unknown".into(),
            sub_state: "unknown".into(),
            main_pid: 0,
            n_restarts: 0,
            active_enter_timestamp: String::new(),
            environment: None,
            error: Some(String::from_utf8_lossy(&output.stderr).trim().to_owned()),
        };
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let mut map: HashMap<&str, &str> = HashMap::new();
    for line in stdout.lines() {
        if let Some((k, v)) = line.split_once('=') {
            map.insert(k, v);
        }
    }

    ServiceInfo {
        available: true,
        active_state: map.get("ActiveState").copied().unwrap_or("unknown").into(),
        sub_state: map.get("SubState").copied().unwrap_or("unknown").into(),
        main_pid: map
            .get("MainPID")
            .and_then(|v| v.parse::<u32>().ok())
            .unwrap_or(0),
        n_restarts: map
            .get("NRestarts")
            .and_then(|v| v.parse::<u32>().ok())
            .unwrap_or(0),
        active_enter_timestamp: map
            .get("ActiveEnterTimestamp")
            .copied()
            .unwrap_or("")
            .into(),
        environment: map.get("Environment").map(|v| (*v).to_owned()),
        error: None,
    }
}

struct HeartbeatInfo {
    present: bool,
    pid: Option<u32>,
    pid_matches: bool,
    age_seconds: Option<u64>,
    stale: bool,
    in_flight: Option<u64>,
    queue_depth: Option<u64>,
    last_error: Option<String>,
    adapters: Value,
    parse_error: Option<String>,
}

fn read_heartbeat(path: &Path, main_pid: u32, now_ms: u64) -> HeartbeatInfo {
    let bytes = match fs::read(path) {
        Ok(b) => b,
        Err(_) => {
            return HeartbeatInfo {
                present: false,
                pid: None,
                pid_matches: false,
                age_seconds: None,
                stale: true,
                in_flight: None,
                queue_depth: None,
                last_error: None,
                adapters: json!({}),
                parse_error: None,
            };
        }
    };

    let value: Value = match serde_json::from_slice(&bytes) {
        Ok(v) => v,
        Err(error) => {
            return HeartbeatInfo {
                present: true,
                pid: None,
                pid_matches: false,
                age_seconds: None,
                stale: true,
                in_flight: None,
                queue_depth: None,
                last_error: None,
                adapters: json!({}),
                parse_error: Some(error.to_string()),
            };
        }
    };

    let pid = value.get("pid").and_then(Value::as_u64).map(|p| p as u32);
    let ts = value.get("ts").and_then(Value::as_u64);
    let age_seconds = ts.map(|t| now_ms.saturating_sub(t) / 1000);
    let stale = match age_seconds {
        Some(age) => age > HEARTBEAT_STALE_SECS,
        None => true,
    };
    let pid_matches = main_pid > 0 && pid == Some(main_pid);
    let in_flight = value.get("inFlight").and_then(Value::as_u64);
    let queue_depth = value.get("queueDepth").and_then(Value::as_u64);
    let last_error = value
        .get("lastError")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let adapters = value
        .get("adapters")
        .cloned()
        .unwrap_or_else(|| json!({}));

    HeartbeatInfo {
        present: true,
        pid,
        pid_matches,
        age_seconds,
        stale,
        in_flight,
        queue_depth,
        last_error,
        adapters,
        parse_error: None,
    }
}

fn read_host_pid(path: &Path) -> Option<u32> {
    let text = fs::read_to_string(path).ok()?;
    let digits: String = text.chars().filter(|c| c.is_ascii_digit()).collect();
    digits.parse::<u32>().ok().filter(|&p| p > 0)
}

struct ListenerInfo {
    ss_available: bool,
    addresses: Vec<String>,
    non_loopback: Vec<String>,
    allowed_non_loopback: Vec<String>,
    unexpected_non_loopback: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct AllowedCallback {
    host: String,
    port: String,
}

fn load_effective_env() -> std::collections::HashMap<String, String> {
    let mut map: std::collections::HashMap<String, String> = env::vars().collect();
    let config_dir = env::var_os("ASSISTANT_CONFIG_DIR")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            env::var_os("HOME")
                .filter(|v| !v.is_empty())
                .map(|h| PathBuf::from(h).join(".config/dsh-assistant"))
        });
    if let Some(dir) = config_dir {
        if let Ok(text) = fs::read_to_string(dir.join("env")) {
            for line in text.lines() {
                let trimmed = line.trim();
                if trimmed.is_empty() || trimmed.starts_with('#') {
                    continue;
                }
                let trimmed = trimmed.strip_prefix("export ").map(str::trim).unwrap_or(trimmed);
                if let Some((k, v)) = trimmed.split_once('=') {
                    let key = k.trim();
                    if key.is_empty() {
                        continue;
                    }
                    let val = v.trim();
                    let unquoted = val
                        .strip_prefix('"')
                        .and_then(|s| s.strip_suffix('"'))
                        .or_else(|| val.strip_prefix('\'').and_then(|s| s.strip_suffix('\'')))
                        .unwrap_or(val);
                    map.insert(key.to_owned(), unquoted.to_owned());
                }
            }
        }
    }
    map
}

fn resolve_allowed_wecom_callbacks(
    env_map: &std::collections::HashMap<String, String>,
) -> Vec<AllowedCallback> {
    let web_port = env_map
        .get("DSH_ASSISTANT_WEB_PORT")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .unwrap_or("18080");
    let raw_instances = env_map
        .get("DSH_WECOM_INSTANCES")
        .map(|s| s.trim())
        .unwrap_or("");
    let explicit = !raw_instances.is_empty();
    let names: Vec<String> = if explicit {
        let mut seen = std::collections::HashSet::new();
        raw_instances
            .split(|c: char| c == ',' || c.is_whitespace())
            .filter(|s| !s.is_empty())
            .filter(|s| seen.insert((*s).to_owned()))
            .map(str::to_owned)
            .collect()
    } else {
        let single = env_map
            .get("DSH_WECOM_INSTANCE")
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .unwrap_or("wecom");
        vec![single.to_owned()]
    };

    let mut allowed = Vec::new();
    for name in names {
        let use_prefix = explicit || name != "wecom";
        let prefix = format!("DSH_WECOM_{}_", name.to_uppercase().replace('-', "_"));
        let read = |key: &str| -> String {
            if use_prefix {
                if let Some(val) = env_map.get(&format!("{prefix}{key}")) {
                    let t = val.trim();
                    if !t.is_empty() {
                        return t.to_owned();
                    }
                }
            }
            if explicit && key == "MODE" {
                return env_map
                    .get(&format!("{prefix}MODE"))
                    .map(|s| s.trim().to_owned())
                    .unwrap_or_default();
            }
            env_map
                .get(&format!("DSH_WECOM_{key}"))
                .map(|s| s.trim().to_owned())
                .unwrap_or_default()
        };
        let mode = read("MODE");
        if mode != "wecom" && mode != "bridge" {
            continue;
        }
        let host = {
            let h = read("HOST");
            if h.is_empty() { "127.0.0.1".to_owned() } else { h }
        };
        let port = {
            let p = read("PORT");
            if p.is_empty() { "8787".to_owned() } else { p }
        };
        if !port.bytes().all(|b| b.is_ascii_digit()) || port == web_port {
            continue;
        }
        allowed.push(AllowedCallback { host, port });
    }
    allowed
}

fn matches_allowed_callback(addr: &str, spec: &AllowedCallback) -> bool {
    let Some((raw_host, port)) = addr.rsplit_once(':') else {
        return false;
    };
    if port != spec.port {
        return false;
    }
    let host = raw_host
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(raw_host);
    let want = spec
        .host
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(&spec.host);
    match want {
        "0.0.0.0" => host == "0.0.0.0" || host == "*" || host == "::",
        "::" => host == "::" || host == "*",
        _ => host == want,
    }
}

fn query_listeners(pid: Option<u32>) -> ListenerInfo {
    let Some(pid) = pid else {
        return ListenerInfo {
            ss_available: true,
            addresses: Vec::new(),
            non_loopback: Vec::new(),
            allowed_non_loopback: Vec::new(),
            unexpected_non_loopback: Vec::new(),
        };
    };

    let output = match Command::new("ss").arg("-lntpH").output() {
        Ok(out) if out.status.success() => out,
        _ => {
            return ListenerInfo {
                ss_available: false,
                addresses: Vec::new(),
                non_loopback: Vec::new(),
                allowed_non_loopback: Vec::new(),
                unexpected_non_loopback: Vec::new(),
            };
        }
    };

    let stdout = String::from_utf8_lossy(&output.stdout);
    let (addresses, non_loopback) = parse_ss_listeners(&stdout, pid);
    let allowed_specs = resolve_allowed_wecom_callbacks(&load_effective_env());
    let mut allowed_non_loopback = Vec::new();
    let mut unexpected_non_loopback = Vec::new();
    for addr in &non_loopback {
        if allowed_specs
            .iter()
            .any(|spec| matches_allowed_callback(addr, spec))
        {
            allowed_non_loopback.push(addr.clone());
        } else {
            unexpected_non_loopback.push(addr.clone());
        }
    }
    ListenerInfo {
        ss_available: true,
        addresses,
        non_loopback,
        allowed_non_loopback,
        unexpected_non_loopback,
    }
}

fn parse_ss_listeners(stdout: &str, pid: u32) -> (Vec<String>, Vec<String>) {
    let needle = format!("pid={pid},");
    let mut addresses = Vec::new();
    let mut non_loopback = Vec::new();
    for line in stdout.lines() {
        if !line.contains(&needle) {
            continue;
        }
        if let Some(addr) = line.split_whitespace().nth(3) {
            let addr_str = addr.to_owned();
            if !is_loopback_addr(&addr_str) {
                non_loopback.push(addr_str.clone());
            }
            addresses.push(addr_str);
        }
    }
    (addresses, non_loopback)
}

fn is_loopback_addr(addr: &str) -> bool {
    if let Some(rest) = addr.strip_prefix("[::1]:") {
        return !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit());
    }
    if let Some((host, port)) = addr.rsplit_once(':') {
        if port.is_empty() || !port.bytes().all(|b| b.is_ascii_digit()) {
            return false;
        }
        let parts: Vec<&str> = host.split('.').collect();
        if parts.len() == 4
            && parts[0] == "127"
            && parts.iter().all(|p| p.parse::<u8>().is_ok())
        {
            return true;
        }
    }
    false
}

struct UnitPathCheck {
    ok: bool,
    has_node: bool,
    has_pnpm: bool,
    has_local_bin: bool,
    missing: Vec<String>,
}

fn check_unit_path(environment: Option<&str>) -> UnitPathCheck {
    let Some(env_str) = environment else {
        return UnitPathCheck {
            ok: false,
            has_node: false,
            has_pnpm: false,
            has_local_bin: false,
            missing: vec!["node".into(), "pnpm".into(), "~/.local/bin".into()],
        };
    };

    let Some(path_val) = extract_systemd_env_var(env_str, "PATH") else {
        return UnitPathCheck {
            ok: false,
            has_node: false,
            has_pnpm: false,
            has_local_bin: false,
            missing: vec!["node".into(), "pnpm".into(), "~/.local/bin".into()],
        };
    };

    let dirs: Vec<PathBuf> = env::split_paths(&path_val).collect();
    let has_node = dirs.iter().any(|d| is_executable(&d.join("node")));
    let has_pnpm = dirs.iter().any(|d| is_executable(&d.join("pnpm")));

    let local_bin = env::var_os("HOME")
        .filter(|v| !v.is_empty())
        .map(|h| PathBuf::from(h).join(".local/bin"));
    let has_local_bin = match local_bin {
        Some(expected) => dirs.iter().any(|d| same_dir_path(d, &expected)),
        None => dirs
            .iter()
            .any(|d| d.ends_with(".local/bin")),
    };

    let mut missing = Vec::new();
    if !has_node {
        missing.push("node".into());
    }
    if !has_pnpm {
        missing.push("pnpm".into());
    }
    if !has_local_bin {
        missing.push("~/.local/bin".into());
    }

    UnitPathCheck {
        ok: missing.is_empty(),
        has_node,
        has_pnpm,
        has_local_bin,
        missing,
    }
}

fn same_dir_path(a: &Path, b: &Path) -> bool {
    if a == b {
        return true;
    }
    match (a.canonicalize(), b.canonicalize()) {
        (Ok(ca), Ok(cb)) => ca == cb,
        _ => false,
    }
}

fn is_executable(path: &Path) -> bool {
    fs::metadata(path)
        .map(|meta| meta.is_file() && meta.permissions().mode() & 0o111 != 0)
        .unwrap_or(false)
}

/// 解析 `systemctl show -p Environment` 的值，提取指定环境变量。
/// systemd 会对含空格的条目加双引号，例如 `FOO=1 "PATH=/a b:/c" BAR=2`。
fn extract_systemd_env_var(env_line: &str, key: &str) -> Option<String> {
    let prefix = format!("{key}=");
    let mut chars = env_line.chars().peekable();
    while chars.peek().is_some() {
        while chars.peek().is_some_and(|c| c.is_whitespace()) {
            chars.next();
        }
        if chars.peek().is_none() {
            break;
        }
        let mut token = String::new();
        let mut in_quotes = false;
        while let Some(ch) = chars.next() {
            match ch {
                '"' => in_quotes = !in_quotes,
                '\\' if in_quotes => {
                    if let Some(escaped) = chars.next() {
                        token.push(escaped);
                    }
                }
                c if c.is_whitespace() && !in_quotes => break,
                c => token.push(c),
            }
        }
        if let Some(val) = token.strip_prefix(&prefix) {
            return Some(val.to_owned());
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_quoted_and_unquoted_systemd_path() {
        let unquoted = "DSH_HOME=/home/u/.dsh-assistant PATH=/usr/local/bin:/home/u/.local/bin FOO=1";
        assert_eq!(
            extract_systemd_env_var(unquoted, "PATH").as_deref(),
            Some("/usr/local/bin:/home/u/.local/bin")
        );

        let quoted = r#"DSH_HOME=/home/u "PATH=/opt/my node/bin:/home/u/.local/bin" BAR=2"#;
        assert_eq!(
            extract_systemd_env_var(quoted, "PATH").as_deref(),
            Some("/opt/my node/bin:/home/u/.local/bin")
        );
    }

    #[test]
    fn loopback_address_detection() {
        assert!(is_loopback_addr("127.0.0.1:18080"));
        assert!(is_loopback_addr("127.0.1.1:8080"));
        assert!(is_loopback_addr("[::1]:18080"));
        assert!(!is_loopback_addr("0.0.0.0:18080"));
        assert!(!is_loopback_addr("[::]:18080"));
        assert!(!is_loopback_addr("192.168.1.10:18080"));
    }

    #[test]
    fn parses_ss_listeners_for_pid() {
        let sample = "\
LISTEN 0 511 127.0.0.1:18080 0.0.0.0:* users:((\"node\",pid=4242,fd=21))
LISTEN 0 511 0.0.0.0:9999 0.0.0.0:* users:((\"other\",pid=9999,fd=3))
LISTEN 0 511 [::1]:18081 [::]:* users:((\"node\",pid=4242,fd=22))
";
        let (addrs, non_lb) = parse_ss_listeners(sample, 4242);
        assert_eq!(addrs, vec!["127.0.0.1:18080", "[::1]:18081"]);
        assert!(non_lb.is_empty());
    }

    #[test]
    fn allows_configured_wecom_non_loopback_callback_but_blocks_web_and_unconfigured() {
        let mut env_map = std::collections::HashMap::new();
        env_map.insert("DSH_ASSISTANT_WEB_PORT".into(), "18080".into());
        env_map.insert("DSH_WECOM_INSTANCES".into(), "bot,app".into());
        env_map.insert("DSH_WECOM_BOT_MODE".into(), "bot".into());
        env_map.insert("DSH_WECOM_APP_MODE".into(), "wecom".into());
        env_map.insert("DSH_WECOM_APP_HOST".into(), "0.0.0.0".into());
        env_map.insert("DSH_WECOM_APP_PORT".into(), "28790".into());

        let specs = resolve_allowed_wecom_callbacks(&env_map);
        assert_eq!(
            specs,
            vec![AllowedCallback {
                host: "0.0.0.0".into(),
                port: "28790".into(),
            }]
        );
        assert!(matches_allowed_callback("0.0.0.0:28790", &specs[0]));
        assert!(matches_allowed_callback("*:28790", &specs[0]));
        assert!(matches_allowed_callback("[::]:28790", &specs[0]));
        assert!(!matches_allowed_callback("0.0.0.0:18080", &specs[0]));
        assert!(!matches_allowed_callback("0.0.0.0:9999", &specs[0]));
    }
}
