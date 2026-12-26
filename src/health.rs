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

/// Core daemon plugins that MUST be present and `loaded` in `runtime.plugins`.
pub(crate) const CORE_REQUIRED_PLUGINS: &[(&str, &str)] = &[
    ("@junjiangao/assistant-startup", "assistant-startup"),
    ("@junjiangao/assistant-runtime", "assistant-runtime"),
    ("@junjiangao/assistant-native-im", "assistant-native-im"),
    ("@deepseek-ai/dsh-im", "im"),
    ("@deepseek-ai/dsh-im-connector", "im-connector"),
];

/// Additional `always` plugins from `deploy/plugin-catalog.json`: if reported in
/// `runtime.plugins`, they must be `loaded` (cannot stay `pending` or `disabled`).
const ALWAYS_REQUIRED_PLUGINS: &[(&str, &str)] = &[
    ("@junjiangao/assistant-roles", "assistant-roles"),
    ("@junjiangao/assistant-memory", "assistant-memory"),
    (
        "@junjiangao/assistant-startup/model-fallback",
        "assistant-model-fallback",
    ),
    (
        "@junjiangao/assistant-native-im/provision",
        "assistant-im-provision",
    ),
];

pub(crate) fn matches_plugin_entry(name: &str, canonical: &str, alias: &str) -> bool {
    name == canonical || name == alias
}

pub(crate) fn is_required_plugin(name: &str) -> bool {
    CORE_REQUIRED_PLUGINS
        .iter()
        .chain(ALWAYS_REQUIRED_PLUGINS.iter())
        .any(|(canonical, alias)| matches_plugin_entry(name, canonical, alias))
}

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
    let deployment = build_deployment_evidence(&home, &heartbeat);

    let mut local_issues: Vec<String> = Vec::new();
    let mut external_issues: Vec<String> = Vec::new();
    let mut plugin_diag = PluginDiagnostics::unknown();
    let mut im_diag = ImDiagnostics::empty();
    let is_active = service.available && service.active_state == "active" && service.main_pid > 0;

    if !service.available {
        local_issues.push(format!(
            "systemd 用户服务不可查询：{}",
            service.error.as_deref().unwrap_or("未知错误")
        ));
    } else if service.active_state != "active" {
        local_issues.push(format!(
            "服务未运行（ActiveState={}, SubState={}）",
            service.active_state, service.sub_state
        ));
    } else if service.main_pid == 0 {
        local_issues.push("服务处于 active 但 MainPID 为 0".into());
    }

    if !heartbeat.present {
        local_issues.push("缺少 run/heartbeat.json".into());
    } else if let Some(err) = &heartbeat.parse_error {
        local_issues.push(format!("heartbeat.json 无法解析：{err}"));
    } else {
        if heartbeat.stale {
            local_issues.push(format!(
                "心跳已过期（{}s 前，超过 {}s）",
                heartbeat.age_seconds.unwrap_or(0),
                HEARTBEAT_STALE_SECS
            ));
        }
        if service.main_pid > 0 && !heartbeat.pid_matches {
            local_issues.push(format!(
                "心跳 PID（{:?}）与 MainPID（{}）不一致",
                heartbeat.pid, service.main_pid
            ));
        }
        if let Some(last_err) = heartbeat.last_error.as_deref().filter(|s| !s.is_empty()) {
            local_issues.push(format!("心跳记录最近错误：{last_err}"));
        }
        let (p_diag, i_diag) =
            diagnose_heartbeat_plugins_and_im(&heartbeat, &mut local_issues, &mut external_issues);
        plugin_diag = p_diag;
        im_diag = i_diag;
    }

    if is_active {
        match host_pid {
            None => local_issues.push("缺少 run/host.pid".into()),
            Some(pid) if pid != service.main_pid => {
                local_issues.push(format!(
                    "host.pid（{pid}）与 MainPID（{}）不一致",
                    service.main_pid
                ));
            }
            Some(_) => {}
        }
    }

    if !listeners.non_loopback.is_empty() {
        local_issues.push(format!(
            "检测到未授权的非 loopback 监听端口：{}",
            listeners.non_loopback.join(", ")
        ));
    }

    if service.available && !unit_path.ok {
        local_issues.push(format!(
            "systemd 单元有效 PATH 缺少：{}",
            unit_path.missing.join(", ")
        ));
    }

    if let Some(mismatches) = deployment["mismatches"].as_array() {
        for m in mismatches {
            if let Some(msg) = m.as_str() {
                local_issues.push(msg.to_owned());
            }
        }
    }

    let mut issues: Vec<String> = Vec::with_capacity(local_issues.len() + external_issues.len());
    issues.extend(local_issues.iter().cloned());
    issues.extend(external_issues.iter().cloned());

    let local_ok = local_issues.is_empty();
    let external_ok = external_issues.is_empty();

    let status = if !is_active {
        "down"
    } else if local_ok && external_ok {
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
                "runtime": heartbeat.runtime,
            },
            "deployment": deployment,
            "process": {
                "hostPid": host_pid,
                "hostPidMatches": host_pid.is_some() && service.main_pid > 0 && host_pid == Some(service.main_pid),
                "ssAvailable": listeners.ss_available,
                "listeners": listeners.addresses,
                "nonLoopback": listeners.non_loopback,
                "loopbackOnly": listeners.non_loopback.is_empty(),
            },
            "unitPath": {
                "ok": unit_path.ok,
                "hasNode": unit_path.has_node,
                "hasPnpm": unit_path.has_pnpm,
                "hasLocalBin": unit_path.has_local_bin,
                "missing": unit_path.missing,
            },
            "diagnostics": {
                "localOk": local_ok,
                "externalOk": external_ok,
                "localIssues": local_issues,
                "externalIssues": external_issues,
                "plugins": {
                    "status": plugin_diag.status,
                    "failed": plugin_diag.failed,
                    "requiredNotLoaded": plugin_diag.required_not_loaded,
                    "optionalPending": plugin_diag.optional_pending,
                },
                "im": {
                    "status": im_diag.status,
                    "online": im_diag.online,
                    "unhealthy": im_diag.unhealthy,
                },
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
        if deployment["managed"] == true {
            println!(
                "部署代际：已提交={} 运行中={} DSH(已提交={}/运行中={})",
                deployment["committedGenerationId"].as_str().unwrap_or("-"),
                deployment["runningGenerationId"].as_str().unwrap_or("-"),
                deployment["committedDshVersion"].as_str().unwrap_or("-"),
                deployment["runningDshVersion"].as_str().unwrap_or("-"),
            );
        }
        if let Some(im_list) = heartbeat.adapters.get("im").and_then(Value::as_array) {
            if !im_list.is_empty() {
                let summary: Vec<String> = im_list
                    .iter()
                    .map(|row| {
                        format!(
                            "{}={}",
                            row["platform"].as_str().unwrap_or("unknown"),
                            row["state"].as_str().unwrap_or("unknown")
                        )
                    })
                    .collect();
                println!("IM 通道：{}", summary.join(", "));
            }
        }
        if !plugin_diag.optional_pending.is_empty() {
            let names: Vec<&str> = plugin_diag
                .optional_pending
                .iter()
                .filter_map(|p| p["name"].as_str())
                .collect();
            println!(
                "可选插件诊断（pending，不影响核心装配）：{}",
                names.join(", ")
            );
        }
        if !local_issues.is_empty() {
            println!("本地问题（服务/装配/插件）：");
            for issue in &local_issues {
                println!("  - {issue}");
            }
        }
        if !external_issues.is_empty() {
            println!("外部 IM 异常（平台连接瞬断/未就绪，非本地装配故障）：");
            for issue in &external_issues {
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

pub(crate) fn service_running() -> bool {
    let service = query_service();
    service.available && service.active_state == "active" && service.main_pid > 0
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

pub(crate) struct HeartbeatInfo {
    present: bool,
    pid: Option<u32>,
    pid_matches: bool,
    age_seconds: Option<u64>,
    stale: bool,
    in_flight: Option<u64>,
    queue_depth: Option<u64>,
    last_error: Option<String>,
    adapters: Value,
    runtime: Option<Value>,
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
                runtime: None,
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
                runtime: None,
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
    let runtime = value
        .get("runtime")
        .filter(|v| v.is_object())
        .cloned();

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
        runtime,
        parse_error: None,
    }
}

struct PluginDiagnostics {
    status: &'static str,
    failed: Vec<Value>,
    required_not_loaded: Vec<Value>,
    optional_pending: Vec<Value>,
}

impl PluginDiagnostics {
    fn unknown() -> Self {
        Self {
            status: "unknown",
            failed: Vec::new(),
            required_not_loaded: Vec::new(),
            optional_pending: Vec::new(),
        }
    }
}

struct ImDiagnostics {
    status: &'static str,
    online: Vec<String>,
    unhealthy: Vec<Value>,
}

impl ImDiagnostics {
    fn empty() -> Self {
        Self {
            status: "ok",
            online: Vec::new(),
            unhealthy: Vec::new(),
        }
    }
}

fn diagnose_heartbeat_plugins_and_im(
    heartbeat: &HeartbeatInfo,
    local_issues: &mut Vec<String>,
    external_issues: &mut Vec<String>,
) -> (PluginDiagnostics, ImDiagnostics) {
    let mut plugin_diag = PluginDiagnostics::unknown();

    if let Some(plugins) = heartbeat
        .runtime
        .as_ref()
        .and_then(|rt| rt["plugins"].as_array())
    {
        let mut failed_labels: Vec<String> = Vec::new();
        let mut req_labels: Vec<String> = Vec::new();

        for plugin in plugins {
            let name = plugin["name"].as_str().unwrap_or("unknown");
            let status = plugin["status"].as_str().unwrap_or("unknown");
            let err = plugin["error"].as_str().filter(|s| !s.is_empty());

            match status {
                "failed" => {
                    let detail = err
                        .map(|e| format!("{name}（{e}）"))
                        .unwrap_or_else(|| name.to_owned());
                    failed_labels.push(detail);
                    plugin_diag.failed.push(json!({
                        "name": name,
                        "error": err,
                    }));
                }
                "loaded" => {}
                other => {
                    if is_required_plugin(name) {
                        let detail = err
                            .map(|e| format!("{name}（{other}：{e}）"))
                            .unwrap_or_else(|| format!("{name}（{other}）"));
                        req_labels.push(detail);
                        plugin_diag.required_not_loaded.push(json!({
                            "name": name,
                            "status": other,
                            "error": err,
                        }));
                    } else if other == "pending" {
                        plugin_diag.optional_pending.push(json!({
                            "name": name,
                            "error": err,
                        }));
                    }
                }
            }
        }

        for &(canonical, alias) in CORE_REQUIRED_PLUGINS {
            let present = plugins.iter().any(|p| {
                p["name"]
                    .as_str()
                    .is_some_and(|n| matches_plugin_entry(n, canonical, alias))
            });
            if !present {
                req_labels.push(format!("{canonical}（missing）"));
                plugin_diag.required_not_loaded.push(json!({
                    "name": canonical,
                    "status": "missing",
                    "error": Value::Null,
                }));
            }
        }

        if !failed_labels.is_empty() {
            let preview: Vec<&str> = failed_labels.iter().take(3).map(String::as_str).collect();
            let suffix = if failed_labels.len() > 3 {
                format!(" 等共 {} 个", failed_labels.len())
            } else {
                String::new()
            };
            local_issues.push(format!("本地插件加载失败：{}{}", preview.join(", "), suffix));
        }
        if !req_labels.is_empty() {
            let preview: Vec<&str> = req_labels.iter().take(3).map(String::as_str).collect();
            let suffix = if req_labels.len() > 3 {
                format!(" 等共 {} 个", req_labels.len())
            } else {
                String::new()
            };
            local_issues.push(format!(
                "本地必需插件未就绪：{}{}",
                preview.join(", "),
                suffix
            ));
        }

        plugin_diag.status = if !plugin_diag.failed.is_empty()
            || !plugin_diag.required_not_loaded.is_empty()
        {
            "failed"
        } else if !plugin_diag.optional_pending.is_empty() {
            "degraded"
        } else {
            "ok"
        };
    }

    let mut im_diag = ImDiagnostics::empty();
    if let Some(im_list) = heartbeat.adapters.get("im").and_then(Value::as_array) {
        let mut unhealthy_labels: Vec<String> = Vec::new();
        for row in im_list {
            let platform = row["platform"].as_str().unwrap_or("unknown");
            let state = row["state"].as_str().unwrap_or("unknown");
            if state == "online" {
                im_diag.online.push(platform.to_owned());
            } else {
                let err = row["error"].as_str().filter(|s| !s.is_empty());
                let label = match err {
                    Some(e) => format!("{platform}={state}（{e}）"),
                    None => format!("{platform}={state}"),
                };
                unhealthy_labels.push(label);
                im_diag.unhealthy.push(json!({
                    "platform": platform,
                    "state": state,
                    "error": err,
                }));
            }
        }
        if !unhealthy_labels.is_empty() {
            im_diag.status = "degraded";
            external_issues.push(format!(
                "外部 IM 平台连接异常：{}",
                unhealthy_labels.join(", ")
            ));
        }
    }

    (plugin_diag, im_diag)
}

pub(crate) fn build_deployment_evidence(home: &Path, heartbeat: &HeartbeatInfo) -> Value {
    use crate::private_runtime::{model::ActivePointer, resolver, switch};

    let managed = resolver::is_managed_instance(home);
    let next_start = resolver::describe_next_start_target(home);
    let pending_txn = switch::has_pending_private_txn(home);
    let heartbeat_freshness = if !heartbeat.present {
        "missing"
    } else if heartbeat.stale {
        "stale"
    } else {
        "fresh"
    };

    let running_gen = heartbeat
        .runtime
        .as_ref()
        .and_then(|rt| rt["generationId"].as_str())
        .map(str::to_owned);
    let launched_gen = heartbeat
        .runtime
        .as_ref()
        .and_then(|rt| rt["launchedGenerationId"].as_str())
        .map(str::to_owned);
    let running_dsh = heartbeat
        .runtime
        .as_ref()
        .and_then(|rt| rt["dshVersion"].as_str())
        .map(str::to_owned);
    let running_entry = heartbeat
        .runtime
        .as_ref()
        .and_then(|rt| rt["dshEntry"].as_str())
        .map(str::to_owned);

    let mut committed_gen: Option<String> = None;
    let mut committed_dsh: Option<String> = None;
    let mut committed_entry: Option<String> = None;
    let mut mismatches: Vec<String> = Vec::new();

    if pending_txn {
        mismatches.push("存在未结束的联合升级事务，请执行 dsh-assistant upgrade --recover".into());
    }

    if managed {
        match ActivePointer::load(home) {
            Ok(Some(active)) => {
                committed_gen = Some(active.generation_id.clone());
                match resolver::resolve_managed_runtime(home, None) {
                    Ok(resolved) => {
                        committed_dsh = Some(resolved.runtime.version.clone());
                        committed_entry = Some(resolved.runtime.entry.to_string_lossy().into_owned());
                        if let Some(ref rg) = running_gen {
                            if rg != &resolved.generation_id {
                                mismatches.push(format!(
                                    "运行进程代（{rg}）与已提交代（{}）不一致",
                                    resolved.generation_id
                                ));
                            }
                        }
                        if let (Some(ref lg), Some(ref rg)) = (&launched_gen, &running_gen) {
                            if lg != rg {
                                mismatches.push(format!(
                                    "启动期望代（{lg}）与实际加载代（{rg}）不一致"
                                ));
                            }
                        }
                        if let Some(ref rd) = running_dsh {
                            if rd != &resolved.runtime.version {
                                mismatches.push(format!(
                                    "运行进程 DSH 版本（{rd}）与已提交代（{}）不一致",
                                    resolved.runtime.version
                                ));
                            }
                        }
                        if let Some(ref re) = running_entry {
                            let actual_real = Path::new(re)
                                .canonicalize()
                                .unwrap_or_else(|_| PathBuf::from(re));
                            if actual_real != resolved.runtime.entry {
                                mismatches.push(format!(
                                    "运行进程 DSH 入口（{}）与已提交私有入口（{}）不一致",
                                    actual_real.display(),
                                    resolved.runtime.entry.display()
                                ));
                            }
                        }
                    }
                    Err(err) => {
                        mismatches.push(format!("已提交代 {} 校验失败：{err}", active.generation_id));
                    }
                }
            }
            Ok(None) => {}
            Err(err) => {
                mismatches.push(format!("active.json 损坏：{err}"));
            }
        }
    }

    let legacy_inv = if managed {
        Value::Null
    } else {
        resolver::legacy_inventory(home)
    };

    json!({
        "managed": managed,
        "committedGenerationId": committed_gen,
        "runningGenerationId": running_gen,
        "launchedGenerationId": launched_gen,
        "nextStartTarget": next_start,
        "committedDshVersion": committed_dsh,
        "runningDshVersion": running_dsh,
        "committedDshEntry": committed_entry,
        "runningDshEntry": running_entry,
        "heartbeatFreshness": heartbeat_freshness,
        "mismatches": mismatches,
        "pendingTransaction": pending_txn,
        "legacyInventory": legacy_inv,
    })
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
}

fn query_listeners(pid: Option<u32>) -> ListenerInfo {
    let Some(pid) = pid else {
        return ListenerInfo {
            ss_available: true,
            addresses: Vec::new(),
            non_loopback: Vec::new(),
        };
    };

    let output = match Command::new("ss").arg("-lntpH").output() {
        Ok(out) if out.status.success() => out,
        _ => {
            return ListenerInfo {
                ss_available: false,
                addresses: Vec::new(),
                non_loopback: Vec::new(),
            };
        }
    };

    let stdout = String::from_utf8_lossy(&output.stdout);
    let (addresses, non_loopback) = parse_ss_listeners(&stdout, pid);
    ListenerInfo {
        ss_available: true,
        addresses,
        non_loopback,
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
    fn heartbeat_plugin_and_im_health_detection() {
        let make_hb = |plugins: Value, adapters: Value| HeartbeatInfo {
            present: true,
            pid: Some(123),
            pid_matches: true,
            age_seconds: Some(5),
            stale: false,
            in_flight: Some(0),
            queue_depth: Some(0),
            last_error: None,
            adapters,
            runtime: Some(json!({ "plugins": plugins })),
            parse_error: None,
        };

        let core_loaded = || {
            vec![
                json!({"name": "@junjiangao/assistant-startup", "status": "loaded", "error": null}),
                json!({"name": "@junjiangao/assistant-runtime", "status": "loaded", "error": null}),
                json!({"name": "@junjiangao/assistant-native-im", "status": "loaded", "error": null}),
                json!({"name": "@deepseek-ai/dsh-im", "status": "loaded", "error": null}),
                json!({"name": "@deepseek-ai/dsh-im-connector", "status": "loaded", "error": null}),
            ]
        };

        // 1. Healthy: all core loaded, optional disabled/pending, IM online
        let mut plugins_1 = core_loaded();
        plugins_1.push(json!({"name": "@deepseek-ai/dsh-tool-bash", "status": "disabled", "error": null}));
        plugins_1.push(json!({"name": "@junjiangao/assistant-stt", "status": "pending", "error": "waiting for optional stt"}));
        let mut local_issues = Vec::new();
        let mut external_issues = Vec::new();
        let (p_diag, i_diag) = diagnose_heartbeat_plugins_and_im(
            &make_hb(
                Value::Array(plugins_1),
                json!({"im": [{"platform": "telegram", "state": "online"}, {"platform": "wecom", "state": "online"}]}),
            ),
            &mut local_issues,
            &mut external_issues,
        );
        assert!(local_issues.is_empty(), "expected no local issues, got {local_issues:?}");
        assert!(external_issues.is_empty(), "expected no external issues, got {external_issues:?}");
        assert_eq!(p_diag.status, "degraded");
        assert_eq!(p_diag.optional_pending.len(), 1);
        assert_eq!(i_diag.status, "ok");
        assert_eq!(i_diag.online, vec!["telegram", "wecom"]);

        // 2. External IM transient disconnect only: local_issues stays empty, external_issues populated
        let mut local_issues = Vec::new();
        let mut external_issues = Vec::new();
        let (p_diag, i_diag) = diagnose_heartbeat_plugins_and_im(
            &make_hb(
                Value::Array(core_loaded()),
                json!({"im": [{"platform": "telegram", "state": "reconnecting"}, {"platform": "wecom", "state": "online"}]}),
            ),
            &mut local_issues,
            &mut external_issues,
        );
        assert!(local_issues.is_empty(), "external IM blip must not pollute local_issues: {local_issues:?}");
        assert_eq!(external_issues.len(), 1);
        assert!(external_issues[0].contains("telegram=reconnecting"));
        assert_eq!(p_diag.status, "ok");
        assert_eq!(i_diag.status, "degraded");
        assert_eq!(i_diag.unhealthy.len(), 1);

        // 3. Local fault: failed plugin + required pending plugin + missing required plugin + unavailable IM
        let mut local_issues = Vec::new();
        let mut external_issues = Vec::new();
        let (p_diag, i_diag) = diagnose_heartbeat_plugins_and_im(
            &make_hb(
                json!([
                    {"name": "@junjiangao/assistant-startup", "status": "loaded", "error": null},
                    {"name": "@junjiangao/assistant-runtime", "status": "loaded", "error": null},
                    {"name": "@junjiangao/assistant-native-im", "status": "loaded", "error": null},
                    {"name": "@deepseek-ai/dsh-im", "status": "failed", "error": "fiber state 3"},
                    {"name": "@deepseek-ai/dsh-im-connector", "status": "pending", "error": "waiting for services: im"},
                    {"name": "@junjiangao/channel-telegram/native", "status": "pending", "error": "waiting for services: imConnector"}
                ]),
                json!({"im": [{"platform": "telegram", "state": "unavailable"}, {"platform": "wecom", "state": "online"}]}),
            ),
            &mut local_issues,
            &mut external_issues,
        );
        assert_eq!(local_issues.len(), 2, "expected 2 local issues, got {local_issues:?}");
        assert!(local_issues[0].contains("本地插件加载失败") && local_issues[0].contains("@deepseek-ai/dsh-im"));
        assert!(local_issues[1].contains("本地必需插件未就绪") && local_issues[1].contains("@deepseek-ai/dsh-im-connector"));
        assert_eq!(external_issues.len(), 1, "expected 1 external issue, got {external_issues:?}");
        assert!(external_issues[0].contains("外部 IM 平台连接异常") && external_issues[0].contains("telegram=unavailable"));
        assert_eq!(p_diag.status, "failed");
        assert_eq!(p_diag.failed.len(), 1);
        assert_eq!(p_diag.required_not_loaded.len(), 1);
        assert_eq!(p_diag.optional_pending.len(), 1);
        assert_eq!(i_diag.status, "degraded");
    }
}
