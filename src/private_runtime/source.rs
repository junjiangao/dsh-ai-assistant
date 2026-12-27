//! 私有运行时的预检与准备共用同一个来源决策。临时源码只保留到制品落盘。
use super::resolver::ResolvedInstance;
use crate::channel::{self, SourceStage};
use crate::upgrade_target::{Probe, Target, UpgradePlan};
use std::path::{Path, PathBuf};

pub enum Source {
    Local(PathBuf),
    Git { url: String, reference: String },
    Release { url: String, tag: Option<String> },
}

pub struct Checkout {
    pub root: PathBuf,
    pub kind: &'static str,
    pub commit: Option<String>,
    pub tag: Option<String>,
    pub sha256: Option<String>,
    pub url: Option<String>,
    pub dirty: bool,
    _stage: Option<SourceStage>,
}

impl Source {
    pub fn configured(
        home: &Path,
        channel: Option<&str>,
        url: Option<String>,
        reference: Option<String>,
        tag: Option<String>,
    ) -> Result<Self, String> {
        let state = channel::load_state(home);
        if let Some(pin) = state.pinned.filter(|_| tag.is_none()) {
            return Err(format!(
                "当前助手已锁定在 {pin}，请使用 --to 指定版本或先解除锁定"
            ));
        }
        if channel == Some("local") && (tag.is_some() || reference.is_some() || url.is_some()) {
            return Err("local 不能与 --to、--repo-url 或 --ref 同用".into());
        }
        if channel.unwrap_or(&state.channel) == "local"
            && tag.is_none()
            && reference.is_none()
            && url.is_none()
        {
            let path = state
                .local_repo
                .as_deref()
                .filter(|p| p.is_absolute())
                .ok_or("未绑定本地源码，请先执行 channel set local <源码目录>")?;
            let root = channel::local_root(home, path)?;
            if root != path {
                return Err("本地源码路径已重定向，请重新绑定".into());
            }
            return Ok(Self::Local(root));
        }
        let env = |key| std::env::var(key).ok().filter(|s| !s.is_empty());
        let url = url
            .or_else(|| env("DSH_ASSISTANT_REPO_URL"))
            .unwrap_or(state.repo_url);
        let reference = reference.or_else(|| env("DSH_ASSISTANT_REPO_REF"));
        if tag.is_some()
            || (channel.unwrap_or(&state.channel) == "stable"
                && reference.is_none()
                && (channel::github_slug(&url).is_some()
                    || env("DSH_ASSISTANT_RELEASE_API_URL").is_some()))
        {
            Ok(Self::Release { url, tag })
        } else {
            Ok(Self::Git {
                url,
                reference: reference.unwrap_or_else(|| crate::DEFAULT_REPO_REF.into()),
            })
        }
    }

    #[cfg(test)]
    pub fn inspect(&self) -> Result<Target, String> {
        self.inspect_for(None)
    }

    pub fn inspect_for(&self, previous: Option<&str>) -> Result<Target, String> {
        match self {
            Self::Local(root) => {
                crate::upgrade_target::check_source_protocol(root)?;
                let script = std::fs::read_to_string(root.join("deploy/gen-preset.mjs"))
                    .map_err(|e| e.to_string())?;
                let pin = channel::extract_baseline(&script).ok_or("本地源码缺少 DSH 基线")?;
                let mut target = Target::source(
                    crate::upgrade_transaction::app_commit(root).unwrap_or_default(),
                    pin,
                    true,
                );
                target.cli_version = crate::self_update::read_cargo_toml_version(root);
                Ok(target)
            }
            Self::Git { url, reference } => {
                let stage = SourceStage::new()?;
                let commit = stage.fetch(url, reference, false)?;
                let pin = channel::read_git_ref_baseline(&stage.0, &commit)?;
                let package = std::process::Command::new("git").arg("-C").arg(&stage.0)
                    .args(["show", &format!("{commit}:package.json")]).output().map_err(|e| e.to_string())?;
                if package.status.success() {
                    crate::upgrade_target::check_protocol(&serde_json::from_slice(&package.stdout)
                        .map_err(|e| format!("目标 package.json 无效：{e}"))?)?;
                }
                let mut target = Target::source(commit.clone(), pin, false);
                let manifest = std::process::Command::new("git").arg("-C").arg(&stage.0)
                    .args(["show", &format!("{commit}:Cargo.toml")]).output().map_err(|e| e.to_string())?;
                if manifest.status.success() {
                    target.cli_version = crate::self_update::cargo_version(&String::from_utf8_lossy(&manifest.stdout));
                }
                if let Some(old) = previous.filter(|v| *v != commit && matches!(v.len(), 40 | 64)
                    && v.bytes().all(|b| b.is_ascii_hexdigit())) {
                    // 浅克隆不一定有旧提交。无法比较时按一般变更处理。
                    if stage.fetch(url, old, false).as_deref() == Ok(old) {
                        target.docs_only = docs_only(&stage.0, old, &commit);
                    }
                }
                Ok(target)
            }
            Self::Release { url, tag } => Ok(Target::release(&channel::fetch_release_manifest(
                url,
                tag.as_deref(),
            )?)),
        }
    }

    pub fn checkout(self) -> Result<Checkout, String> {
        let mut source = Checkout {
            root: PathBuf::new(),
            kind: "local",
            commit: None,
            tag: None,
            sha256: None,
            url: None,
            dirty: false,
            _stage: None,
        };
        match self {
            Self::Local(root) => {
                source.dirty = crate::is_git_dirty(&root);
                source.commit = crate::upgrade_transaction::app_commit(&root);
                source.root = root;
            }
            Self::Git { url, reference } => {
                let stage = SourceStage::new()?;
                source.commit = Some(stage.fetch(&url, &reference, true)?);
                source.root = stage.0.clone();
                source._stage = Some(stage);
                source.kind = "git";
                source.url = Some(url);
            }
            Self::Release { url, tag } => {
                let mut release = channel::fetch_release_manifest(&url, tag.as_deref())?;
                let stage = SourceStage::new()?;
                source.root = channel::install_release_tarball(&stage.0, &mut release)?;
                source._stage = Some(stage);
                source.kind = "release";
                source.tag = Some(release.version);
                source.sha256 = Some(release.tarball_sha256);
                source.commit = release.commit;
                source.url = Some(url);
            }
        }
        if !crate::is_checkout(&source.root) {
            return Err("目标助手源码缺少部署脚本".into());
        }
        crate::require_native_checkout(&source.root)?;
        Ok(source)
    }
}

fn docs_only(repo: &Path, old: &str, new: &str) -> bool {
    std::process::Command::new("git").arg("-C").arg(repo)
        .args(["diff", "--no-ext-diff", "--no-renames", "--name-only", "-z", old, new, "--"])
        .output().is_ok_and(|out| out.status.success() && !out.stdout.is_empty()
            && out.stdout.split(|b| *b == 0).filter(|p| !p.is_empty()).all(|p|
                p == b"README.md" || (p.starts_with(b"docs/") && p.ends_with(b".md"))))
}

pub fn report(
    current: &ResolvedInstance,
    target: &Target,
    running: bool,
    human_only: bool,
) -> Result<(), String> {
    let assistant = &current.manifest["assistant"];
    let active = assistant["tag"]
        .as_str()
        .map(|v| format!("release:{v}"))
        .or_else(|| assistant["commit"].as_str().map(|v| format!("commit:{v}")));
    let probe = Probe {
        current: current.runtime.version.clone(),
        source: "private".into(),
        running,
        current_generation_id: Some(current.generation_id.clone()),
        runtime_reuse: Some(current.runtime.version == target.pin),
    };
    let change = target.change(assistant, &current.runtime.version);
    println!(
        "upgrade: 当前助手    {}",
        active.as_deref().unwrap_or("未记录")
    );
    println!("upgrade: 目标助手    {}", target.display());
    println!(
        "upgrade: DSH         {} → {}",
        current.runtime.version, target.pin
    );
    let method = target.cli_method();
    let missing_tools = !matches!(change, "docs" | "current")
        && current.manifest["tools"]["pnpm"]
            .as_str()
            .map_or(true, |pnpm| {
                super::runtime_store::canonical_executable(Path::new(pnpm), "pnpm").is_err()
                    || super::runtime_store::canonical_executable(&current.runtime.node, "node")
                        .is_err()
            });
    let blocked = match method {
        _ if missing_tools => Some("assistant 角色缺少可执行的 Node 或 pnpm，请核对部署工具路径"),
        "source" => crate::self_update::rust_tools().err(),
        "unknown" => Some("无法识别目标 CLI 版本"),
        _ => None,
    };
    println!(
        "upgrade: CLI         {} → {} ({method})",
        env!("CARGO_PKG_VERSION"),
        target.cli_version.as_deref().unwrap_or("未知")
    );
    println!(
        "upgrade: 检查结果    {}",
        match change {
            _ if blocked.is_some() => blocked.unwrap_or_default(),
            "current" => "已是目标版本，无需重复升级",
            "docs" => "仅 Markdown 文档变化，无需部署",
            "local" => "本地源码可能包含未提交变更，请以准备结果为准",
            _ if current.runtime.version != target.pin =>
                "目标将同时升级助手与 DSH 基座，可执行 dsh-assistant upgrade",
            _ => "目标版本或来源不同，可执行 dsh-assistant upgrade",
        }
    );
    if human_only {
        return blocked.map_or(Ok(()), |reason| Err(reason.to_owned()));
    }
    let mut plan = UpgradePlan {
        target,
        probe: &probe,
        active: active.as_deref(),
    }
    .plan_json(
        Some(&super::prepare::compute_user_config_fingerprint(
            &current.home,
        )?),
        Some(change),
    );
    plan["cliMethod"] = serde_json::json!(method);
    plan["cliVersion"] = serde_json::json!(target.cli_version);
    if let Some(reason) = blocked {
        plan["executable"] = false.into();
        plan["reason"] = if missing_tools {
            "assistant_tools_unavailable"
        } else if method == "source" {
            "rust_toolchain_unavailable"
        } else {
            "cli_version_unknown"
        }
        .into();
        eprintln!("upgrade: {reason}");
    }
    println!("upgrade: target-plan {plan}");
    Ok(())
}
