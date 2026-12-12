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
}

pub(crate) struct Probe {
    pub current: String,
    source: String,
    running: bool,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) enum Mode { Maintenance, ChannelOnline }

impl Mode {
    fn name(self) -> &'static str {
        match self { Self::Maintenance => "maintenance", Self::ChannelOnline => "channel-online" }
    }

    pub fn verify(self, plan: &Value) -> Result<(), String> {
        // 旧版 schema 1 没有决策字段。仍须在实际执行前重查版本、目标和共享入口。
        if ["mode", "executable", "reason"].iter().all(|key| plan.get(*key).is_none()) {
            return Ok(());
        }
        if plan["mode"] != self.name() || plan["executable"] != true || plan.get("reason") != Some(&Value::Null) {
            return Err("预检未放行或升级模式已变化，请重新预检并确认".into());
        }
        Ok(())
    }
}

/// 对外计划不包含 socket、账号、授权或可重放的交接状态。
pub(crate) struct UpgradePlan<'a> {
    pub target: &'a Target,
    pub probe: &'a Probe,
    pub active: Option<&'a str>,
    pub mode: Mode,
}

impl UpgradePlan<'_> {
    pub fn report(&self, home: &Path) -> Result<(), String> {
        let refusal = match self.mode {
            Mode::Maintenance => None,
            Mode::ChannelOnline if self.target.identity["kind"] == "local" =>
                Some(("unmanaged_checkout", "通道在线升级要求受管安装，请执行本地维护".to_owned())),
            Mode::ChannelOnline if self.probe.current != self.target.pin =>
                Some(("dsh_pin_mismatch", "通道在线升级要求 DSH pin 已匹配，请执行本地维护".to_owned())),
            Mode::ChannelOnline => crate::upgrade_online::inspect(home).err(),
        };
        let plan = json!({
            "schema":1, "target":self.target.identity, "dshPin":self.target.pin,
            "currentDsh":self.probe.current, "activeAssistant":self.active,
            "mode":self.mode.name(), "executable":refusal.is_none(),
            "reason":refusal.as_ref().map(|(code,_)| code),
            "source":self.probe.source, "unitRunning":self.probe.running,
        });
        println!("upgrade: target-plan {plan}");
        if let Some((_, message)) = refusal { return Err(message); }
        if self.mode == Mode::ChannelOnline { println!("upgrade: channel-online-ready 1"); }
        Ok(())
    }
}

/// 复用部署脚本的本地只读预检，确保读取的是服务绑定的安装而非任意 PATH 启动器。
pub(crate) fn inspect(
    repo: &Path, args: &[OsString], pin: &str, print_output: bool,
) -> Result<Probe, String> {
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
            .args(["--check-target-baseline", pin, "--report-probe-v1"])
            .env("DSH_ASSISTANT_UPGRADE_PROBE", &current_exe)
            .env_remove("DSH_ASSISTANT_UPGRADE_TRANSACTION")
            .env_remove("DSH_ASSISTANT_VERIFIED_RELEASE_PIN")
            .output().map_err(|e| format!("无法执行部署脚本预检：{e}"))
    };
    let mut result = probe(false)?;
    if result.status.code() == Some(2)
        && ["--check-target-baseline", "--report-probe-v1"].iter()
            .any(|flag| result.stderr.starts_with(format!("upgrade: 未知参数 {flag}\n").as_bytes()))
    {
        result = probe(true)?;
    }
    let stdout = String::from_utf8_lossy(&result.stdout);
    let stderr = String::from_utf8_lossy(&result.stderr);
    const PREFIX: &str = "upgrade: probe-v1\t";
    if print_output {
        for line in stdout.lines().filter(|line| !line.starts_with(PREFIX)) { println!("{line}"); }
    }
    if !result.status.success() {
        return Err(format!("升级预检未通过：{}", stderr.trim()));
    }
    if print_output { eprint!("{stderr}"); }
    let mut records = stdout.lines().filter_map(|line| line.strip_prefix(PREFIX));
    let fields = records.next().unwrap_or_default().split('\t').collect::<Vec<_>>();
    match fields.as_slice() {
        [version, baseline, source @ ("npm" | "pnpm"), running @ ("0" | "1")]
            if records.next().is_none() && *baseline == pin && !version.is_empty()
                && !version.contains(char::is_whitespace) =>
            Ok(Probe {current: version.to_string(), source: source.to_string(), running: *running == "1"}),
        _ => Err("部署脚本没有返回唯一、有效的 DSH 目标预检记录".into()),
    }
}
