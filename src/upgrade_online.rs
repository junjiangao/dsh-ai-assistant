//! Only the installed CLI inspects staged modules. A candidate is not started as
//! a second daemon: neither platform tokens nor the live Profile are needed.
use std::env;
use std::path::Path;
use std::process::Command;

pub(crate) fn smoke(candidate: &Path) -> Result<(), String> {
    let root = candidate.canonicalize().map_err(|e| e.to_string())?;
    let mut cmd = Command::new("node");
    cmd.env_clear();
    if let Some(path) = env::var_os("PATH") { cmd.env("PATH", path); }
    let output = cmd.current_dir(&root)
        .arg("--permission").arg(format!("--allow-fs-read={}", root.display()))
        .args(["--no-warnings", "--experimental-vm-modules", "--input-type=module", "-e",
            include_str!("../deploy/smoke/link-candidate.mjs"), "--"])
        .arg(&root).output().map_err(|e| format!("无法启动候选静态预检：{e}"))?;
    if !output.status.success() {
        return Err(format!("候选助手静态预检失败（未切换服务）：{}", String::from_utf8_lossy(&output.stderr).trim()));
    }
    print!("{}", String::from_utf8_lossy(&output.stdout));
    Ok(())
}

use serde_json::{json, Value};
use std::time::Duration;

pub(crate) fn inspect(home: &Path) -> Result<Value, (&'static str, String)> {
    let strict = crate::upgrade_transaction::device_required(home)
        .map_err(|err| ("gateway_unavailable", err))?;
    let plan = snapshot(strict).map_err(|err| ("gateway_unavailable", err))?;
    match plan.get("refusal").and_then(Value::as_str) {
        Some("gateway_device_required") => Err(("gateway_device_required", "共享入口未启用设备配对，请先在本机更新并重启独立入口".into())),
        Some("worker_inactive") => Err(("worker_inactive", "共享入口的业务进程尚未激活".into())),
        Some("accounts_not_ready") => Err(("accounts_not_ready", "网关没有证明全部已配置通道/账号就绪".into())),
        Some("handover_pending") => Err(("handover_pending", "网关上次交接仍待处理".into())),
        None if plan["routes"].as_array().is_some_and(|routes| !routes.is_empty()) => Ok(plan),
        _ => Err(("gateway_unavailable", "网关检查没有返回有效计划".into())),
    }
}

fn snapshot(strict: bool) -> Result<Value, String> {
    let socket = env::var("DSH_ASSISTANT_CHANNEL_GATEWAY_SOCKET")
        .map_err(|_| "分离模式缺少网关 socket；未进入停机维护")?;
    let text = transition("snapshot", &json!({"socket":socket,"deviceRequired":strict}), Duration::ZERO, None)?;
    serde_json::from_str(&text).map_err(|e| format!("网关检查没有返回有效计划：{e}"))
}

pub(crate) fn transition(step: &str, plan: &Value, wait: Duration, pid: Option<u32>) -> Result<String, String> {
    let mut cmd = Command::new("node");
    cmd.env_clear();
    if let Some(path) = env::var_os("PATH") { cmd.env("PATH", path); }
    let result = cmd.args(["--input-type=module", "-e", include_str!("../deploy/smoke/relay-transition.mjs"), "--", step])
        .arg(plan.to_string()).arg(wait.as_secs().to_string()).arg(pid.unwrap_or(0).to_string())
        .output().map_err(|e| format!("无法检查消息通道网关：{e}"))?;
    if !result.status.success() { return Err(String::from_utf8_lossy(&result.stderr).trim().to_owned()); }
    Ok(String::from_utf8_lossy(&result.stdout).trim().to_owned())
}
