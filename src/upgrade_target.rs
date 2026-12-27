//! 精确预检协议：展示短标识，但确认、传递与校验都使用完整标识。
use crate::channel::ReleaseBundle;
use serde_json::{json, Value};
use std::path::Path;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Target {
    identity: Value,
    pub pin: String,
    pub docs_only: bool,
    pub cli_version: Option<String>,
}

impl Target {
    pub fn release(bundle: &ReleaseBundle) -> Self {
        Self {
            identity: json!({"kind":"release","tag":bundle.version,"sha256":bundle.tarball_sha256}),
            docs_only: false,
            cli_version: Some(bundle.version.clone()),
            pin: bundle.dsh_baseline.clone(),
        }
    }

    pub fn source(commit: String, pin: String, local: bool) -> Self {
        let kind = if local { "local" } else { "git" };
        Self { identity: json!({"kind":kind,"commit":commit}), pin, docs_only: false, cli_version: None }
    }

    pub fn cli_method(&self) -> &'static str {
        crate::self_update::update_method(
            self.identity["kind"].as_str().unwrap_or_default(),
            self.cli_version.as_deref(),
            env!("CARGO_PKG_VERSION"),
        )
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
    pub(crate) fn plan_json(&self, config: Option<&str>, change: Option<&str>) -> Value {
        let compatibility = crate::private_runtime::model::evaluate_compatibility(
            Some(&self.probe.current),
            &self.target.pin,
            None,
        );
        let executable = compatibility["allowsActivation"].as_bool().unwrap_or(true);
        let reason = if executable {
            Value::Null
        } else {
            json!(compatibility["reason"]
                .as_str()
                .unwrap_or("目标版本与当前存储代际不兼容，无法直接激活"))
        };
        json!({
            "schema": 1,
            "target": self.target.identity,
            "configuration": config,
            "change": change,
            "dshPin": self.target.pin,
            "currentDsh": self.probe.current,
            "activeAssistant": self.active,
            "mode": "maintenance",
            "executable": executable,
            "reason": reason,
            "source": self.probe.source,
            "unitRunning": self.probe.running,
            "currentGenerationId": self.probe.current_generation_id,
            "compatibility": compatibility,
            "crossHost": self.probe.current != self.target.pin,
            "runtimeReuse": self.probe.runtime_reuse.unwrap_or(self.probe.current == self.target.pin),
            "downtimeRequired": true,
        })
    }
}

pub(crate) fn check_protocol(_package: &Value) -> Result<(), String> {
    Ok(())
}

pub(crate) fn check_source_protocol(_root: &Path) -> Result<(), String> {
    Ok(())
}
