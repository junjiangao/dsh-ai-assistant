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
    pub docs_only: bool,
}

impl Target {
    pub fn release(bundle: &ReleaseBundle) -> Self {
        Self {
            identity: json!({"kind":"release","tag":bundle.version,"sha256":bundle.tarball_sha256}),
            docs_only: false,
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
        Self { identity: json!({"kind":kind,"commit":commit}), pin, docs_only: false }
    }

    pub fn change(&self, app: &Value, dsh: &str) -> &'static str {
        if self.identity["kind"] == "local" { return "local"; }
        if dsh != self.pin || app["kind"] != self.identity["kind"] || app["dirty"] == true {
            return "different";
        }
        if self.identity["kind"] == "git" {
            if self.identity["commit"] == app["commit"] { return "current"; }
            if self.docs_only { return "docs"; }
        } else if self.identity["tag"] == app["tag"] && self.identity["sha256"] == app["tarballSha256"] {
            return "current";
        }
        "different"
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
    pub source: String,
    pub running: bool,
    pub current_generation_id: Option<String>,
    pub runtime_reuse: Option<bool>,
}

pub(crate) fn refuse_online() -> String {
    let plan = json!({
        "schema": 1, "mode": "channel-online", "executable": false,
        "reason": "native_im_handover_unsupported",
    });
    println!("upgrade: target-plan {plan}");
    "DSH 原生 IM 不支持在线热切换，未停服。请在本机执行 dsh-assistant upgrade --maintenance --sync（服务将短暂停止）".into()
}

pub(crate) fn verify_maintenance(plan: &Value) -> Result<(), String> {
    if plan["mode"] != "maintenance"
        || plan["executable"] != true
        || plan.get("reason") != Some(&Value::Null)
    {
        return Err("预检未放行或升级模式已变化，请重新预检并确认".into());
    }
    Ok(())
}

pub(crate) struct UpgradePlan<'a> {
    pub target: &'a Target,
    pub probe: &'a Probe,
    pub active: Option<&'a str>,
}

impl UpgradePlan<'_> {
    pub fn report(&self) {
        self.report_with_config(None, None);
    }
    pub fn report_with_config(&self, config: Option<&str>, change: Option<&str>) {
        let compatibility = crate::private_runtime::model::evaluate_compatibility(
            Some(&self.probe.current),
            &self.target.pin,
            None,
        );
        let plan = json!({
            "schema": 1,
            "target": self.target.identity,
            "configuration":config,
            "change":change,
            "dshPin": self.target.pin,
            "currentDsh": self.probe.current,
            "activeAssistant": self.active,
            "mode": "maintenance",
            "executable": true,
            "reason": null,
            "source": self.probe.source,
            "unitRunning": self.probe.running,
            "currentGenerationId": self.probe.current_generation_id,
            "compatibility": compatibility,
            "crossHost": self.probe.current != self.target.pin,
            "runtimeReuse": self.probe.runtime_reuse.unwrap_or(self.probe.current == self.target.pin),
            "downtimeRequired": true,
        });
        println!("upgrade: target-plan {plan}");
    }
}

/// 复用部署脚本的本地只读预检，确保读取的是服务绑定的安装而非任意 PATH 启动器。
pub(crate) fn inspect(
    repo: &Path, args: &[OsString], pin: &str, print_output: bool,
) -> Result<Probe, String> {
    let current_exe = std::env::current_exe().map_err(|error| error.to_string())?;
    crate::require_native_checkout(repo)?;
    let result = Command::new("bash")
        .arg(repo.join("deploy/upgrade.sh")).args(args)
        .args(["--check-target-baseline", pin, "--report-probe-v1"])
        .env("DSH_ASSISTANT_UPGRADE_PROBE", &current_exe)
        .env_remove("DSH_ASSISTANT_UPGRADE_TRANSACTION")
        .env_remove("DSH_ASSISTANT_VERIFIED_RELEASE_PIN")
        .output().map_err(|e| format!("无法执行部署脚本预检：{e}"))?;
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
        [version, baseline, source @ ("private" | "npm" | "pnpm"), running @ ("0" | "1")]
            if records.next().is_none() && *baseline == pin && !version.is_empty()
                && !version.contains(char::is_whitespace) =>
            Ok(Probe {
                current: version.to_string(),
                source: source.to_string(),
                running: *running == "1",
                current_generation_id: None,
                runtime_reuse: None,
            }),
        _ => Err("部署脚本没有返回唯一、有效的 DSH 目标预检记录".into()),
    }
}

pub(crate) fn check_protocol(package: &Value) -> Result<(), String> {
    let Some(value) = package.get("minCliProtocol") else { return Ok(()) };
    let min = value.as_u64().ok_or("目标 minCliProtocol 无效")?;
    let current = crate::private_runtime::model::CLI_PROTOCOL_VERSION;
    if min > u64::from(current) {
        return Err(format!("目标要求 CLI 协议 {min}，当前为 {current}，请先执行 dsh-assistant self-update 更新 CLI"));
    }
    Ok(())
}

pub(crate) fn check_source_protocol(root: &Path) -> Result<(), String> {
    let path = root.join("package.json");
    if path.try_exists().map_err(|e| e.to_string())? {
        check_protocol(&crate::private_runtime::model::read_json_file(&path)?)?;
    }
    Ok(())
}
