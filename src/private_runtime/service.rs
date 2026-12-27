//! 私有部署的用户单元维护。单元必须明确属于本数据根。
mod units;
use super::{
    model::*,
    resolver::{resolve_managed_runtime, ResolvedInstance},
    switch,
};
use crate::{upgrade_transaction as tx, UNIT};
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
    thread,
    time::{Duration, Instant},
};

fn property(key: &str) -> Result<String, String> {
    let out = Command::new("systemctl")
        .args(["--user", "show", UNIT, "-p", key, "--value"])
        .output()
        .map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err(format!(
            "无法读取 {UNIT} 的 {key}，离线实例请显式使用 --no-systemd"
        ));
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_owned())
}
fn verify_home(home: &Path) -> Result<(), String> {
    let env = property("Environment")?;
    let expected = format!("ASSISTANT_HOME={}", home.display());
    if !(env.split_whitespace().any(|s| s == expected) || env.contains(&format!("\"{expected}\"")))
    {
        return Err("用户单元未绑定目标 ASSISTANT_HOME，拒绝操作其他实例".into());
    }
    Ok(())
}
pub fn running(home: &Path, offline: bool) -> Result<bool, String> {
    if offline {
        return Ok(false);
    }
    verify_home(home)?;
    match property("ActiveState")?.as_str() {
        "active" => Ok(true),
        "inactive" => Ok(false),
        s => Err(format!("服务状态 {s} 不适合切换")),
    }
}
fn pid(home: &Path) -> Result<u32, String> {
    let main = property("MainPID")?
        .parse::<u32>()
        .map_err(|e| e.to_string())?;
    let lock = fs::read_to_string(home.join("run/host.pid")).map_err(|e| e.to_string())?;
    if main == 0 || lock.trim().parse::<u32>().ok() != Some(main) {
        return Err("MainPID 与持锁者不符".into());
    }
    Ok(main)
}
pub fn stop(home: &Path) -> Result<(), String> {
    verify_home(home)?;
    tx::systemctl("stop")?;
    if property("MainPID")? != "0"
        || property("ActiveState")? != "inactive"
        || home.join("run/host.pid").exists()
    {
        return Err("服务未停稳或 host.pid 尚未释放，保留现场".into());
    }
    Ok(())
}

fn unit_path() -> Result<PathBuf, String> {
    let config = std::env::var_os("XDG_CONFIG_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|s| PathBuf::from(s).join(".config")))
        .ok_or("缺少用户配置目录")?;
    Ok(config.join("systemd/user/dsh-assistant.service.d/90-private-runtime.conf"))
}
fn argument(path: &Path) -> Result<String, String> {
    let s = path.to_str().ok_or("单元路径非 UTF-8")?;
    if s.contains(['\n', '\r']) {
        return Err("单元路径包含换行".into());
    }
    Ok(json!(s.replace('%', "%%").replace('$', "$$")).to_string())
}
pub fn unit_change(home: &Path) -> Result<Value, String> {
    let path = unit_path()?;
    let cli = std::env::current_exe().map_err(|e| e.to_string())?;
    let exe = argument(&cli)?;
    let root = argument(home)?;
    let next=format!("# dsh-assistant managed\n[Service]\nExecStart=\nExecStart={exe} run --home {root}\nExecStartPre=\nExecStartPre={exe} __snapshot --home {root}\n");
    if path.is_symlink() || path.parent().is_some_and(Path::is_symlink) {
        return Err("受管启动覆盖项或目录是软链接，保留原件".into());
    }
    let mode = fs::metadata(&path)
        .map(|m| std::os::unix::fs::PermissionsExt::mode(&m.permissions()) & 0o777)
        .unwrap_or(0o644);
    let old = match fs::read_to_string(&path) {
        Ok(text) if text == next => Some(text),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        _ => return Err("用户单元覆盖文件冲突，未替换".into()),
    };
    Ok(json!({"path":path,"old":old,"next":next,"cli":cli,"mode":mode}))
}
pub fn install_unit(home: &Path, state: &Value, restore: bool) -> Result<(), String> {
    let change = &state["unitChange"];
    if change.is_null() {
        return Ok(());
    }
    let path = unit_path()?;
    if json!(path) != change["path"] {
        return Err("服务配置目录已改变".into());
    }
    if path.is_symlink() || path.parent().is_some_and(Path::is_symlink) {
        return Err("受管覆盖项路径发生变化".into());
    }
    units::apply(&state["unitFiles"], restore)?;
    let actual = match fs::read_to_string(&path) {
        Ok(s) => json!(s),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Value::Null,
        Err(e) => return Err(e.to_string()),
    };
    if actual != change["old"] && actual != change["next"] {
        return Err("维护期间用户单元被修改".into());
    }
    let desired = &change[if restore { "old" } else { "next" }];
    if actual != *desired {
        if let Some(text) = desired.as_str() {
            atomic_write_bytes(
                &path,
                text.as_bytes(),
                change["mode"].as_u64().unwrap_or(0o644) as u32,
            )?;
        } else {
            fs::remove_file(&path).map_err(|e| e.to_string())?;
        }
        sync_dir(path.parent().unwrap())?;
    }
    tx::systemctl("daemon-reload")?;
    verify_home(home)?;
    if !state["unitFiles"].is_null() {
        let unit = &state["unitFiles"];
        let main = unit[if restore { "old" } else { "next" }][UNIT]["text"]
            .as_str()
            .ok_or("缺少主单元")?;
        let env_file = main
            .lines()
            .find_map(|l| l.strip_prefix("EnvironmentFile="))
            .ok_or("缺少环境文件引用")?
            .replace("%%", "%");
        if Path::new(&property("FragmentPath")?)
            != Path::new(unit["dir"].as_str().ok_or("单元目录无效")?).join(UNIT)
            || !property("EnvironmentFiles")?.contains(&env_file)
            || (!restore && !property("ExecStartPre")?.contains(" __snapshot --home "))
        {
            return Err("systemd 实际加载的主单元、环境文件或快照入口不匹配".into());
        }
    }
    let exec = property("ExecStart")?;
    if restore {
        if state["previousExec"] != exec.split(" ; start_time=").next().unwrap_or_default() {
            return Err("原单元启动入口无法核实，保持停止".into());
        }
    } else if !exec.contains(change["cli"].as_str().ok_or("缺少 CLI 路径")?)
        || !exec.contains(" run --home ")
    {
        return Err("用户单元未加载受管启动入口".into());
    }
    Ok(())
}
pub fn record_unit(
    home: &Path,
    state: &mut Value,
    target: &ResolvedInstance,
) -> Result<(), String> {
    if state["noSystemd"] == true {
        return Ok(());
    }
    verify_home(home)?;
    state["unitChange"] = unit_change(home)?;
    units::prepare(target, state)?;
    state["previousExec"] = json!(property("ExecStart")?
        .split(" ; start_time=")
        .next()
        .unwrap_or_default());
    Ok(())
}

pub fn snapshot(home: &Path) -> Result<(), String> {
    let dir = home.join("run/upgrade-transaction");
    let state = dir.join("private-state.json");
    let gen = if state.is_file() {
        let s = read_json_file(&state)?;
        s[if s["phase"] == "validating" {
            "toGenerationId"
        } else {
            "fromGenerationId"
        }]
        .as_str()
        .map(str::to_owned)
    } else {
        None
    };
    let rt = resolve_managed_runtime(home, gen.as_deref())?;
    let script = rt
        .artifact_dir
        .ok_or("缺少活动助手制品")?
        .join("deploy/bin/identity-snapshot.sh");
    if !Command::new("bash")
        .arg(script)
        .arg("--home")
        .arg(home)
        .status()
        .map_err(|e| e.to_string())?
        .success()
    {
        return Err("身份快照失败".into());
    }
    Ok(())
}
fn evidence(r: &ResolvedInstance, start: u64) -> Result<u32, String> {
    let main = pid(&r.home)?;
    let min = start.max(now_ms()?.saturating_sub(90000));
    switch::validate_runtime_heartbeat(
        &r.home,
        &r.generation_id,
        &r.runtime.version,
        &r.runtime.entry,
        Some(main),
        min,
    )?;
    let heartbeat = read_json_file(&r.home.join("run/heartbeat.json"))?;
    if heartbeat["runtime"]["runtimeId"] != r.runtime.runtime_id
        || heartbeat["pid"] != main
        || !heartbeat["runtime"]["plugins"]
            .as_array()
            .is_some_and(|rows| {
                rows.iter().any(|row| {
                    row["status"] == "loaded"
                        && row["name"].as_str().is_some_and(|s| {
                            s == "assistant-startup" || s == "@junjiangao/assistant-startup"
                        })
                })
            })
    {
        return Err("运行时身份或插件加载证据不足".into());
    }
    Ok(main)
}
pub fn validate(r: &ResolvedInstance, start: u64) -> Result<(), String> {
    let deadline = Instant::now() + Duration::from_secs(90);
    let main = loop {
        match evidence(r, start) {
            Ok(id) => break id,
            Err(e) if Instant::now() >= deadline || property("ActiveState")? != "active" => {
                return Err(e)
            }
            Err(_) => thread::sleep(Duration::from_millis(500)),
        }
    };
    let script = r
        .artifact_dir
        .as_ref()
        .ok_or("缺少候选制品")?
        .join("deploy/bin/doctor.sh");
    let result = Command::new("timeout")
        .args(["--kill-after=5", "60", "bash"])
        .arg(script)
        .arg("--home")
        .arg(&r.home)
        .env_remove("DSH_BIN")
        .env(
            "DSH_ASSISTANT_RESOLVED_RUNTIME_JSON",
            r.to_json().to_string(),
        )
        .env("DSH_ASSISTANT_OFFLINE_DOCTOR", "1")
        .stdout(std::process::Stdio::null())
        .status()
        .map_err(|e| e.to_string())?;
    if !result.success() || property("ActiveState")? != "active" || evidence(r, start)? != main {
        return Err("doctor 或同进程心跳复验失败".into());
    }
    Ok(())
}
pub fn launch(home: &Path, state: &mut Value, r: &ResolvedInstance) -> Result<(), String> {
    let id = state["transactionId"]
        .as_str()
        .ok_or("缺少事务号")?
        .to_owned();
    let start = now_ms()?;
    switch::arm_candidate_launch(home, &id, &r.generation_id)?;
    state["dataTouched"] = json!(true);
    let journal = home.join("run/upgrade-transaction");
    tx::with_start_permit(&journal, || {
        tx::systemctl("start")?;
        validate(r, start)
    })
}
pub fn restart_old(home: &Path, state: &mut Value) -> Result<(), String> {
    let dir = home.join("run/upgrade-transaction");
    state["phase"] = json!("restored");
    atomic_write_json(&dir.join("private-state.json"), state, 0o600)?;
    install_unit(home, state, true)?;
    if state["wasRunning"] != true || dir.join("operator-stop").exists() {
        return Ok(());
    }
    tx::with_start_permit(&dir, || {
        if property("ActiveState")? != "active" {
            tx::systemctl("start")?;
        }
        if let Some(g) = state["fromGenerationId"].as_str() {
            validate(&resolve_managed_runtime(home, Some(g))?, 0)
        } else {
            let deadline = Instant::now() + Duration::from_secs(60);
            loop {
                if let Ok(p) = pid(home) {
                    if read_json_file(&home.join("run/heartbeat.json")).is_ok_and(|h| {
                        h["pid"] == p
                            && h["ts"]
                                .as_u64()
                                .is_some_and(|ts| ts >= state["startedAtMs"].as_u64().unwrap_or(0))
                    }) {
                        return Ok(());
                    }
                }
                if Instant::now() >= deadline {
                    return Err("旧服务未通过心跳复验".into());
                }
                thread::sleep(Duration::from_millis(500))
            }
        }
    })
}

pub fn verify_first_start(home: &Path) -> Result<(), String> {
    let _lock = tx::UpgradeLock::acquire_exclusive(home)?;
    tx::require_clear_transaction(home)?;
    let r = resolve_managed_runtime(home, None)?;
    let mut active = r.active_pointer.clone().ok_or("缺少活动指针")?;
    if !active.pending_first_start_verification {
        return Ok(());
    }
    if !running(&r.home, false)? {
        return Err("服务未运行".into());
    }
    validate(&r, active.committed_at.saturating_mul(1000))?;
    let path = home.join("run/upgrade-result.json");
    if path.is_file() {
        let mut result = read_json_file(&path)?;
        if result["effectiveGenerationId"] == r.generation_id {
            if let Some(items) = result["unverifiedItems"].as_array_mut() {
                items.retain(|item| item != "live_runtime_start");
            }
            result["verifiedAt"] = json!(now_secs()?);
            atomic_write_json(&path, &result, 0o600)?;
        }
    }
    active.pending_first_start_verification = false;
    active.save_atomic(home)
}
