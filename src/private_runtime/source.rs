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
    pub fn remote(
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

    pub fn inspect(&self) -> Result<Target, String> {
        match self {
            Self::Local(root) => Target::git(root, "HEAD", true),
            Self::Git { url, reference } => {
                let (commit, pin) = channel::read_remote_git_target(url, reference)?;
                Ok(Target::source(commit, pin, false))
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

pub fn report(current: &ResolvedInstance, target: &Target, running: bool) {
    let assistant = &current.manifest["assistant"];
    let active = assistant["commit"]
        .as_str()
        .map(|v| format!("commit:{v}"))
        .or_else(|| assistant["tag"].as_str().map(|v| format!("release:{v}")));
    let probe = Probe {
        current: current.runtime.version.clone(),
        source: "private".into(),
        running,
        current_generation_id: Some(current.generation_id.clone()),
        runtime_reuse: Some(current.runtime.version == target.pin),
    };
    println!("upgrade: 目标助手    {}", target.display());
    UpgradePlan {
        target,
        probe: &probe,
        active: active.as_deref(),
    }
    .report();
}
