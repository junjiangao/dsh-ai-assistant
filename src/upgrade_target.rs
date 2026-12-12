//! 精确预检协议：展示短标识，但确认、传递与校验都使用完整标识。
use crate::channel::{self, ReleaseBundle};
use serde_json::{json, Value};
use std::ffi::OsString;
use std::path::Path;
use std::process::Command;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Target {
    identity: Value,
    pub pin: String,
}

impl Target {
    pub fn release(bundle: &ReleaseBundle) -> Self {
        Self {
            identity: json!({"kind":"release","tag":bundle.version,"sha256":bundle.tarball_sha256}),
            pin: bundle.dsh_baseline.clone(),
        }
    }

    pub fn git(repo: &Path, reference: &str, local: bool) -> Result<Self, String> {
        let commit = channel::read_git_commit(repo, reference)?;
        let pin = channel::read_git_ref_baseline(repo, &commit)?;
        Ok(Self::source(commit, pin, local))
    }

    pub fn source(commit: String, pin: String, local: bool) -> Self {
        let kind = if local { "local" } else { "git" };
        Self { identity: json!({"kind":kind,"commit":commit}), pin }
    }

    pub fn display(&self) -> String {
        if let Some(tag) = self.identity["tag"].as_str() {
            return format!("Release {tag}");
        }
        let commit = self.commit().unwrap_or_default();
        let prefix = if self.identity["kind"] == "local" { "本地源码" } else { "Git" };
        format!("{prefix} {}", &commit[..commit.len().min(12)])
    }

    pub fn commit(&self) -> Option<&str> {
        self.identity["commit"].as_str()
    }

    pub fn verify(&self, expected: &Value) -> Result<(), String> {
        if self.identity != expected["target"] || self.pin != expected["dshPin"] {
            return Err("助手升级目标已变化，未应用升级；请重新预检并确认".into());
        }
        Ok(())
    }

    pub fn plan(&self, current_dsh: &str, active_assistant: Option<&str>) -> Value {
        json!({"schema":1,"target":self.identity,"dshPin":self.pin,"currentDsh":current_dsh,"activeAssistant":active_assistant})
    }
}

/// 复用部署脚本的本地只读预检，确保读取的是服务绑定的安装而非任意 PATH 启动器。
pub(crate) fn inspect(
    repo: &Path, args: &[OsString], pin: &str, print_output: bool,
) -> Result<String, String> {
    let current_exe = std::env::current_exe().map_err(|error| error.to_string())?;
    let script = repo.join("deploy/upgrade.sh");
    let probe = |embedded: bool| {
        let mut cmd = Command::new("bash");
        if embedded {
            // v2026.12.07.1 的脚本不识别目标 pin；用新版 CLI 自带的预检逻辑，
            // $0 指向原脚本以复用本机部署库。只读，不下载、执行候选或改写旧缓存。
            cmd.args(["-c", include_str!("../deploy/upgrade.sh")]);
        }
        cmd.arg(&script).args(args)
            .args(["--check-target-baseline", pin])
            .env("DSH_ASSISTANT_UPGRADE_PROBE", &current_exe)
            .env_remove("DSH_ASSISTANT_UPGRADE_TRANSACTION")
            .env_remove("DSH_ASSISTANT_VERIFIED_RELEASE_PIN")
            .output().map_err(|e| format!("无法执行部署脚本预检：{e}"))
    };
    let mut result = probe(false)?;
    if result.status.code() == Some(2)
        && result.stderr.starts_with("upgrade: 未知参数 --check-target-baseline\n".as_bytes())
    {
        result = probe(true)?;
    }
    let stdout = String::from_utf8_lossy(&result.stdout);
    let stderr = String::from_utf8_lossy(&result.stderr);
    if print_output { print!("{stdout}"); }
    if !result.status.success() {
        return Err(format!("升级预检未通过：{}", stderr.trim()));
    }
    if print_output { eprint!("{stderr}"); }
    stdout.lines().find_map(|line| {
        line.strip_prefix("upgrade: 当前版本")?.split_whitespace().next()
            .map(|v| v.split('（').next().unwrap_or(v).to_owned())
    }).filter(|version| !version.is_empty()).ok_or("部署脚本没有报告当前 DSH 版本".into())
}
