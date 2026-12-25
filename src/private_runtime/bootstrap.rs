//! 新装和跨目录恢复都从独立来源构建第一代，不在 repo 缓存中安装依赖。
use super::{
    model::*,
    prepare::{prepare_upgrade, PrepareRequest},
    repo,
    source::Source,
};
use crate::{channel, flag_value, has_flag};
use std::{ffi::OsString, fs, path::Path, process::Command};

pub fn install(
    home: &Path,
    source: Source,
    args: &[OsString],
    restore: bool,
) -> Result<u8, String> {
    let home = home.canonicalize().map_err(|e| e.to_string())?;
    if let Some(user) = std::env::var_os("HOME") {
        if Path::new(&user).join(".dsh").canonicalize().ok().as_ref() == Some(&home) {
            return Err("拒绝安装到桌面 DSH 数据根".into());
        }
    }
    if active_pointer_path(&home).symlink_metadata().is_ok()
        || home.join("repo").symlink_metadata().is_ok()
    {
        return Err("已有部署入口，请先盘点，禁止覆盖".into());
    }
    crate::upgrade_transaction::require_clear_transaction(&home)?;
    let src = source.checkout()?;
    if home.starts_with(&src.root) {
        return Err("实例目录不能位于安装源码内部".into());
    }
    if !fs::read_to_string(src.root.join("deploy/install.sh"))
        .map_err(|e| e.to_string())?
        .contains("DSH_ASSISTANT_BOOTSTRAP_ONLY")
    {
        // 旧 Git 安装器按原协议接收已固定的独立缓存；绝不改写已有入口。
        if !restore && src.kind == "git" {
            let cache = home.join("repo");
            fs::create_dir(&cache).map_err(|e| e.to_string())?;
            let copied = Command::new("cp")
                .arg("-a")
                .arg(src.root.join("."))
                .arg(&cache)
                .status()
                .map_err(|e| e.to_string())?;
            if !copied.success() {
                return Err("无法保存旧安装器缓存".into());
            }
            return crate::exit_status(
                Command::new("bash")
                    .arg(cache.join("deploy/install.sh"))
                    .args(args)
                    .env("DSH_ASSISTANT_SKIP_REPO_SYNC", "1")
                    .status(),
                "旧版安装器",
            );
        }
        return Err("该版本不支持私有运行时初始化，请使用对应版本的安装工具".into());
    }
    let bundle = flag_value(args, "--bundle")
        .and_then(|s| s.into_string().ok())
        .unwrap_or_else(|| "full".into());
    if !matches!(bundle.as_str(), "core" | "full") {
        return Err("无效 bundle".into());
    }
    let outcome = prepare_upgrade(&PrepareRequest {
        home: home.clone(),
        source_repo: src.root,
        source_kind: src.kind.into(),
        commit: src.commit,
        tag: src.tag,
        repo_url: src.url,
        tarball_sha256: src.sha256,
        dirty: src.dirty,
        bundle,
        no_upgrade_dsh: restore,
        compatibility_evidence: None,
        explicit_node: None,
        explicit_pnpm: None,
        plan_ttl_secs: None,
    })?;
    let plan = &outcome.plan;
    let artifact = release_dir(
        &home,
        plan["targetArtifactId"].as_str().ok_or("缺少助手制品")?,
    );
    let runtime = runtime_dir(&home, plan["runtimeId"].as_str().ok_or("缺少私有运行时")?);
    let mut cmd = Command::new("bash");
    cmd.arg(artifact.join("deploy/install.sh"))
        .arg("--local")
        .arg("--home")
        .arg(&home)
        .arg("--runtime-root")
        .arg(runtime)
        .env("DSH_ASSISTANT_BOOTSTRAP_ONLY", "1")
        .env(
            "DSH_ASSISTANT_BOOTSTRAP_CLI",
            std::env::current_exe().map_err(|e| e.to_string())?,
        );
    if has_flag(args, "--no-systemd") {
        cmd.arg("--no-systemd");
    }
    if !cmd.status().map_err(|e| e.to_string())?.success() {
        return Err("初始化身份或用户单元失败".into());
    }
    let profile = profile_dir(&home);
    let staged = plan_dir(&home, &outcome.plan_id).join("profile");
    fs::create_dir_all(profile.parent().unwrap()).map_err(|e| e.to_string())?;
    if restore {
        fs::rename(
            &profile,
            plan_dir(&home, &outcome.plan_id).join("original-profile"),
        )
        .map_err(|e| e.to_string())?;
    }
    fs::rename(&staged, &profile).map_err(|e| e.to_string())?;
    sync_dir(profile.parent().unwrap())?;
    let active = ActivePointer {
        schema_version: SCHEMA_VERSION,
        transaction_id: outcome.plan_id.clone(),
        generation_id: plan["targetGenerationId"]
            .as_str()
            .ok_or("缺少部署代")?
            .to_owned(),
        manifest_digest: plan["targetManifestDigest"]
            .as_str()
            .ok_or("缺少部署摘要")?
            .to_owned(),
        previous_generation_id: None,
        committed_at: now_secs()?,
        pending_first_start_verification: true,
    };
    active.save_atomic(&home)?;
    repo::publish(&home, &serde_json::Value::Null)?;
    let mut state = channel::load_state(&home);
    state.current_version = plan["assistant"]["tag"].as_str().map(str::to_owned);
    state.current_commit = plan["assistant"]["commit"].as_str().map(str::to_owned);
    state.current_sha256 = plan["assistant"]["tarballSha256"]
        .as_str()
        .map(str::to_owned);
    if let Some(url) = plan["assistant"]["repoUrl"].as_str() {
        state.repo_url = url.into();
    }
    channel::save_state(&home, &state)?;
    let mut consumed = outcome.plan;
    consumed["status"] = serde_json::json!("consumed");
    atomic_write_json(&outcome.plan_path, &consumed, 0o600)?;
    println!("已初始化受管部署代 {}", active.generation_id);
    Ok(0)
}
