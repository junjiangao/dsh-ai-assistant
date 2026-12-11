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

pub(crate) fn inspect() -> Result<Value, String> {
    let socket = env::var("DSH_ASSISTANT_CHANNEL_GATEWAY_SOCKET")
        .map_err(|_| "分离模式缺少网关 socket；未进入停机维护")?;
    let text = transition("snapshot", &json!({"socket":socket}), Duration::ZERO, None)?;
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
