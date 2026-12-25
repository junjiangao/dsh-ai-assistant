//! 同版接管只接受可与已安装包核对的原生助手源码。
use super::{
    model::*,
    prepare::{prepare_upgrade, PrepareRequest},
    repo, resolver,
};
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
};

pub(super) fn inspect(home: &Path) -> Result<(PathBuf, Value), String> {
    if resolver::is_managed_instance(home) {
        return Err("已托管，请使用 upgrade 或 upgrade --repair-repo".into());
    }
    let profile = profile_dir(home);
    let pkg = read_json_file(&profile.join("package.json"))?;
    let deps = &pkg["dependencies"];
    let version = deps["@deepseek-ai/dsh-im-bundle"]
        .as_str()
        .ok_or("缺少原生 IM 精确版本，旧通道实例请按安装指南手工迁移")?;
    let spec = deps["@junjiangao/assistant-core-bundle"]
        .as_str()
        .and_then(|s| s.strip_prefix("file:"))
        .ok_or("接管需要固定的 file: 核心包，先处理 link: 或未知来源")?;
    let core = profile
        .join(spec)
        .canonicalize()
        .map_err(|e| e.to_string())?;
    let source = core
        .parent()
        .and_then(Path::parent)
        .ok_or("助手来源路径无效")?
        .to_owned();
    if core != source.join("packages/assistant-core-bundle") || !crate::is_checkout(&source) {
        return Err("无法从已安装核心包确定旧助手制品".into());
    }
    crate::require_native_checkout(&source)?;
    if crate::is_git_dirty(&source) {
        return Err("旧助手源码有未提交更改，先固定真实来源".into());
    }
    let full = deps.get("@junjiangao/assistant-bundle").is_some();
    if full
        && deps["@junjiangao/assistant-bundle"]
            .as_str()
            .and_then(|s| s.strip_prefix("file:"))
            .and_then(|s| profile.join(s).canonicalize().ok())
            != Some(source.join("packages/assistant-bundle"))
    {
        return Err("完整组合与核心包来源不一致".into());
    }
    let mut packages = vec![
        "assistant-core-bundle",
        "assistant-startup",
        "assistant-native-im",
        "assistant-runtime",
        "assistant-memory",
        "assistant-roles",
    ];
    if full {
        packages.extend([
            "assistant-bundle",
            "assistant-tasks",
            "assistant-stt",
            "channel-telegram",
            "channel-discord",
            "channel-wecom",
        ])
    }
    for name in packages {
        let installed = profile.join("node_modules/@junjiangao").join(name);
        let src = source.join("packages").join(name);
        for rel in ["package.json", "src", "cordis.patch.yml", "generated"] {
            let path = src.join(rel);
            if rel != "package.json" && !path.exists() && !installed.join(rel).exists() {
                continue;
            }
            let digest = |path: &Path| {
                if path.is_dir() {
                    super::hash::sha256_dir(path, true)
                } else {
                    super::hash::sha256_file(path)
                }
            };
            if digest(&path)? != digest(&installed.join(rel))? {
                return Err(format!(
                    "旧版已安装 {name}/{rel} 与源码不一致，拒绝猜测版本"
                ));
            }
        }
    }
    let im = read_json_file(&profile.join("node_modules/@deepseek-ai/dsh-im-bundle/package.json"))?;
    if im["version"] != version {
        return Err("原生 IM 安装版本和声明不一致".into());
    }
    let heartbeat = home.join("run/heartbeat.json");
    if heartbeat.is_file() {
        let hb = read_json_file(&heartbeat)?;
        if hb["runtime"]["dshVersion"]
            .as_str()
            .is_some_and(|s| s != version)
        {
            return Err("旧版心跳与 IM 基线冲突".into());
        }
    }
    let evidence = json!({"source":source,"version":version,"bundle":if full{"full"}else{"core"},
        "repo":repo::snapshot(home)?,"commit":crate::upgrade_transaction::app_commit(&source),
        "unit":resolver::read_systemd_unit_exec(),"packages":super::hash::sha256_dir(&source.join("packages"),true)?});
    Ok((source, evidence))
}
pub fn prepare(home: &Path, as_json: bool) -> Result<u8, String> {
    let _lock = crate::upgrade_transaction::UpgradeLock::acquire_exclusive(home)?;
    crate::upgrade_transaction::require_clear_transaction(home)?;
    let home = home.canonicalize().map_err(|e| e.to_string())?;
    let (source, legacy) = inspect(&home)?;
    let mut outcome = prepare_upgrade(&PrepareRequest {
        home: home.clone(),
        source_repo: source,
        source_kind: "local".into(),
        tag: None,
        commit: legacy["commit"].as_str().map(str::to_owned),
        repo_url: None,
        tarball_sha256: None,
        dirty: false,
        bundle: legacy["bundle"].as_str().unwrap().to_owned(),
        no_upgrade_dsh: true,
        compatibility_evidence: None,
        explicit_node: None,
        explicit_pnpm: None,
        plan_ttl_secs: None,
    })?;
    outcome.plan["adoption"] = json!(true);
    outcome.plan["legacy"] = legacy;
    atomic_write_json(&outcome.plan_path, &outcome.plan, 0o600)?;
    if as_json {
        println!("{}", outcome.plan)
    } else {
        println!(
            "同版接管计划 {}，维护时将备份到数据根的上级目录",
            outcome.plan_id
        )
    }
    Ok(0)
}

pub fn checkpoint(home: &Path, expected: &Value) -> Result<(), String> {
    if inspect(home)?.1 != *expected {
        return Err("接管来源或单元已变化，重新盘点".into());
    }
    let archive = home.parent().ok_or("无备份目录")?.join(format!(
        "assistant-before-adopt-{}-{}.tar.gz",
        now_ms()?,
        std::process::id()
    ));
    crate::backup::adoption_backup(home, &archive)?;
    let dir = rollback_dir(home, "initial-legacy");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    atomic_write_json(
        &dir.join("adoption.json"),
        &json!({"backup":archive,"legacy":expected}),
        0o600,
    )
}
