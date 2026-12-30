//! Online prepare phase (P2): materializes immutable assistant artifact and private DSH runtime,
//! prepares an isolated movable candidate Profile in `staging/<planId>/`, checks space budget,
//! fingerprints user config, evaluates directional compatibility, and verifies rollback eligibility
//! without touching `run/active.json`, `profiles/assistant/`, or the running service.

use crate::channel;
use crate::private_runtime::hash::{
    compute_generation_id, compute_git_artifact_id, compute_local_artifact_id,
    compute_release_artifact_id, sha256_dir, sha256_file, sha256_str,
};
use crate::private_runtime::model::{
    atomic_write_json, evaluate_compatibility, generation_manifest_path, now_secs, plan_dir,
    profile_dir, read_json_file, release_dir, ActivePointer, CLI_PROTOCOL_VERSION,
    DEFAULT_PLAN_TTL_SECS, SCHEMA_VERSION,
};
use crate::private_runtime::resolver::{check_conflicting_dsh_overrides, resolve_managed_runtime};
use crate::private_runtime::runtime_store::{
    find_reusable_runtime, install_private_runtime, probe_toolchain,
};
use serde_json::{json, Value};
use std::env;
use std::ffi::CString;
use std::fs;
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::process::Command;

#[repr(C)]
struct Statvfs {
    f_bsize: LibcUlong,
    f_frsize: LibcUlong,
    f_blocks: u64,
    f_bfree: u64,
    f_bavail: u64,
    f_files: u64,
    f_ffree: u64,
    f_favail: u64,
    f_fsid: LibcUlong,
    #[cfg(target_pointer_width = "32")]
    __f_unused: i32,
    f_flag: LibcUlong,
    f_namemax: LibcUlong,
    __f_spare: [i32; 6],
}

#[cfg(target_pointer_width = "64")]
type LibcUlong = u64;
#[cfg(target_pointer_width = "32")]
type LibcUlong = u32;

extern "C" {
    fn statvfs(path: *const std::os::raw::c_char, buf: *mut Statvfs) -> i32;
}

pub fn available_disk_bytes(path: &Path) -> Result<u64, String> {
    let existing = path
        .ancestors()
        .find(|p| p.exists())
        .ok_or_else(|| format!("无法定位路径 {} 所在文件系统", path.display()))?;
    let c_path = CString::new(existing.as_os_str().as_bytes())
        .map_err(|_| "路径包含非法 NUL 字节".to_owned())?;
    let mut stat: Statvfs = unsafe { std::mem::zeroed() };
    let rc = unsafe { statvfs(c_path.as_ptr(), &mut stat) };
    if rc != 0 {
        return Err(format!(
            "无法查询 {} 可用磁盘空间：{}",
            existing.display(),
            std::io::Error::last_os_error()
        ));
    }
    let unit = if stat.f_frsize > 0 {
        stat.f_frsize as u64
    } else {
        stat.f_bsize as u64
    };
    Ok(stat.f_bavail.saturating_mul(unit))
}

pub fn check_space_budget(home: &Path, required_bytes: u64) -> Result<Value, String> {
    let available = available_disk_bytes(home)?;
    if available < required_bytes {
        return Err(format!(
            "磁盘空间不足：{} 可用 {} 字节，准备候选组合及备份至少需要 {} 字节",
            home.display(),
            available,
            required_bytes
        ));
    }
    Ok(json!({
        "availableBytes": available,
        "requiredBytes": required_bytes,
        "sufficient": true,
    }))
}

pub fn default_required_space_bytes() -> u64 {
    env::var("DSH_ASSISTANT_MIN_FREE_BYTES")
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(64 * 1024 * 1024)
}

/// Computes a non-secret fingerprint of user-editable configuration files (`cordis.patch.yml`
/// in `profiles/assistant/` and `<home>/`, plus extra non-managed plugins in `package.json`).
/// Used to detect config drift between `--prepare` and `--maintenance --plan`.
pub fn compute_user_config_fingerprint(home: &Path) -> Result<String, String> {
    let prof = profile_dir(home);
    let profile_patch = prof.join("cordis.patch.yml");
    let home_patch = home.join("cordis.patch.yml");
    let pkg_json = prof.join("package.json");

    let p_hash = if profile_patch.is_file() {
        sha256_file(&profile_patch)?
    } else {
        "none".into()
    };
    let h_hash = if home_patch.is_file() {
        sha256_file(&home_patch)?
    } else {
        "none".into()
    };
    let extra_plugins = if pkg_json.is_file() {
        let v = read_json_file(&pkg_json)?;
        serde_json::to_string(&v).map_err(|e| e.to_string())?
    } else {
        String::new()
    };

    Ok(sha256_str(&format!(
        "cfg-v1\0profile:{p_hash}\0home:{h_hash}\0extra:{extra_plugins}"
    )))
}

#[derive(Clone, Debug)]
pub struct PrepareRequest {
    pub home: PathBuf,
    pub source_repo: PathBuf,
    pub source_kind: String, // "release" | "git" | "local"
    pub tag: Option<String>,
    pub commit: Option<String>,
    pub repo_url: Option<String>,
    pub tarball_sha256: Option<String>,
    pub dirty: bool,
    pub bundle: String, // "full" | "core"
    pub no_upgrade_dsh: bool,
    pub explicit_node: Option<PathBuf>,
    pub explicit_pnpm: Option<PathBuf>,
    pub plan_ttl_secs: Option<u64>,
}

#[derive(Clone, Debug)]
#[allow(dead_code)]
pub struct PrepareOutcome {
    pub plan_id: String,
    pub plan_path: PathBuf,
    pub plan: Value,
    pub report: Value,
}

/// Executes online preparation (P2): creates immutable artifact, private runtime, movable candidate
/// Profile, generation manifest, and bound `staging/<planId>/plan.json`.
pub fn prepare_upgrade(req: &PrepareRequest) -> Result<PrepareOutcome, String> {
    check_conflicting_dsh_overrides(&req.home, None)?;
    let home = if req.home.exists() {
        req.home
            .canonicalize()
            .map_err(|e| format!("无法解析实例根 {}：{e}", req.home.display()))?
    } else {
        fs::create_dir_all(&req.home)
            .map_err(|e| format!("无法创建实例根 {}：{e}", req.home.display()))?;
        req.home
            .canonicalize()
            .map_err(|e| format!("无法解析实例根 {}：{e}", req.home.display()))?
    };

    if !matches!(req.bundle.as_str(), "core" | "full") {
        return Err("无效的助手组合".into());
    }
    if req
        .source_repo
        .canonicalize()
        .is_ok_and(|p| home.starts_with(&p))
    {
        return Err("数据根不得位于源码目录内".into());
    }
    let initial_config = compute_user_config_fingerprint(&home)?;
    let initial_channel = channel::load_state(&home);
    let space_budget = check_space_budget(&home, default_required_space_bytes())?;
    let toolchain = probe_toolchain(req.explicit_node.as_deref(), req.explicit_pnpm.as_deref())?;

    // Read target DSH baseline strictly from target source_repo (never from running assistant).
    let gen_preset = req.source_repo.join("deploy/gen-preset.mjs");
    let gen_preset_src = fs::read_to_string(&gen_preset)
        .map_err(|e| format!("目标源码缺少 {}：{e}", gen_preset.display()))?;
    let target_dsh = channel::extract_baseline(&gen_preset_src)
        .ok_or_else(|| format!("无法从 {} 解析目标 DSH 基线版本", gen_preset.display()))?;

    // Determine current active generation & DSH version if managed.
    let current_resolved = super::resolver::is_managed_instance(&home)
        .then(|| resolve_managed_runtime(&home, None))
        .transpose()?;
    let from_generation_id = current_resolved.as_ref().map(|r| r.generation_id.clone());
    let from_dsh = current_resolved
        .as_ref()
        .map(|r| r.runtime.version.clone())
        .or_else(|| {
            read_json_file(&profile_dir(&home).join("package.json"))
                .ok()
                .and_then(|v| {
                    v["dependencies"]["@deepseek-ai/dsh-im-bundle"]
                        .as_str()
                        .map(str::to_owned)
                })
        });

    // Strict --no-upgrade-dsh gate (Section 5.1): reject even if target DSH is already cached!
    if req.no_upgrade_dsh {
        if let Some(cur) = from_dsh.as_deref() {
            if cur != target_dsh {
                return Err(format!(
                    "已指定 --no-upgrade-dsh：目标要求 DSH {target_dsh}，当前为 {cur}，拒绝切换（即使该版本已缓存）"
                ));
            }
        }
    }

    let compatibility = evaluate_compatibility(from_dsh.as_deref(), &target_dsh, None);
    if compatibility["allowsActivation"] != true {
        return Err(format!(
            "拒绝准备从 DSH {} 降级到 {} 的维护计划：{}；如需降级请使用升级前离线备份执行 restore",
            from_dsh.as_deref().unwrap_or("unknown"),
            target_dsh,
            compatibility["reason"]
                .as_str()
                .unwrap_or("跨代际存储不兼容")
        ));
    }

    // Materialize immutable assistant artifact under `releases/<artifactId>/`.
    let (artifact_id, artifact_dir, profile_inputs_digest, reproducible) =
        materialize_artifact(&home, req, &target_dsh, &toolchain.pnpm)?;

    // Reuse or install private DSH runtime under `runtimes/<runtimeId>/`.
    let (runtime, runtime_reused) =
        if let Some(existing) = find_reusable_runtime(&home, &target_dsh, &toolchain) {
            (existing, true)
        } else {
            let installed =
                install_private_runtime(&home, &target_dsh, &toolchain, Some(&artifact_dir), None)?;
            (installed, false)
        };

    let generated_preset = artifact_dir
        .join("packages/assistant-core-bundle/generated/preset-standard.patch.yml");
    if !generated_preset.is_file() {
        return Err(format!(
            "目标制品缺少生成的预设快照：{}；不能跳过预设检查",
            generated_preset.display()
        ));
    }
    let preset_generator = artifact_dir.join("deploy/gen-preset.mjs");
    if !preset_generator.is_file() {
        return Err(format!(
            "目标制品缺少预设生成器：{}；不能跳过预设检查",
            preset_generator.display()
        ));
    }
    if runtime_reused {
        let check = Command::new(&toolchain.node)
            .arg(&preset_generator)
            .args(["--check", "--runtime-root"])
            .arg(&runtime.dir)
            .output()
            .map_err(|e| e.to_string())?;
        if !check.status.success() {
            return Err(format!(
                "目标制品预设与复用宿主不兼容：{}",
                String::from_utf8_lossy(&check.stderr)
            ));
        }
    }
    // Create staging/<planId>/ and prepare an isolated movable Profile.
    let created_at = now_secs()?;
    let expires_at = created_at + req.plan_ttl_secs.unwrap_or(DEFAULT_PLAN_TTL_SECS);
    let plan_seed = format!(
        "{}:{}:{}:{}:{}",
        home.display(),
        artifact_id,
        runtime.runtime_id,
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|e| e.to_string())?
            .as_nanos(),
        std::process::id()
    );
    let plan_id = format!("plan-{}-{}", created_at, &sha256_str(&plan_seed)[..10]);
    let p_dir = plan_dir(&home, &plan_id);
    let staged_profile = p_dir.join("profile");
    let verify_home = p_dir.join("verify-home");
    fs::create_dir_all(&staged_profile).map_err(|e| {
        format!(
            "无法创建候选 Profile 目录 {}：{e}",
            staged_profile.display()
        )
    })?;
    fs::create_dir_all(&verify_home)
        .map_err(|e| format!("无法创建隔离验证目录 {}：{e}", verify_home.display()))?;

    let (profile_lock_digest, profile_managed_digest, extra_plugins) = prepare_isolated_profile(
        &home,
        &artifact_dir,
        &staged_profile,
        &target_dsh,
        &req.bundle,
        &toolchain.pnpm,
    )?;

    // Verify movability: zero temp/staging path leakage in candidate Profile.
    verify_profile_movability(&staged_profile, &p_dir)?;
    // 由目标制品选择对应宿主 API，老制品沿用原预检。
    let check_bundles = artifact_dir.join("deploy/check-profile-bundles.mjs");
    if check_bundles.is_file() {
        let check = Command::new(&toolchain.node)
            .arg(check_bundles)
            .arg(&runtime.entry)
            .arg(&target_dsh)
            .arg(&staged_profile)
            .arg(&verify_home)
            .arg(&home)
            .current_dir(&verify_home)
            .env("DSH_HOME", &verify_home)
            .env("ASSISTANT_HOME", &verify_home)
            .output()
            .map_err(|e| format!("执行 Bundle 预检失败：{e}"))?;
        if !check.status.success() {
            return Err(format!(
                "候选 Profile 装配失败：{}",
                String::from_utf8_lossy(&check.stderr).trim()
            ));
        }
    }

    // Q9.1 只读预览不阻断程序升级；预览不可用时保留空列表并报告不可用。
    let bot_preset_migration = preview_bot_preset_migration(&home).unwrap_or_else(|reason| {
        json!({"schema": 1, "source": null, "unavailable": true, "reason": reason, "affected": [], "skipped": []})
    });
    let user_config_fingerprint = compute_user_config_fingerprint(&home)?;
    if user_config_fingerprint != initial_config {
        return Err("准备期间用户配置发生变化，请重新准备".into());
    }
    let extra_plugins_digest = sha256_str(&extra_plugins.join(","));
    let target_generation_id = compute_generation_id(
        &artifact_id,
        &runtime.runtime_id,
        &req.bundle,
        &target_dsh,
        &profile_lock_digest,
        &profile_managed_digest,
        &extra_plugins_digest,
    );

    // 重复准备同一代不能改写已被 active.json 绑定的清单。
    if from_generation_id.as_deref() == Some(&target_generation_id) {
        let _ = fs::remove_dir_all(&p_dir);
        return Err(format!(
            "目标代 {target_generation_id} 已生效，无需重复切换"
        ));
    }

    // Check rollback eligibility of current active generation (Section 6.2.4).
    let rollback_eligibility = check_rollback_eligibility(&home, current_resolved.as_ref());

    // Write immutable generation manifest to `deployments/<targetGenerationId>/manifest.json`.
    let manifest = json!({
        "schemaVersion": SCHEMA_VERSION,
        "generationId": target_generation_id,
        "minCliProtocol": CLI_PROTOCOL_VERSION,
        "platform": {
            "os": toolchain.os,
            "arch": toolchain.arch,
        },
        "installerProtocol": "file",
        "buildPolicy": "pinned-private-runtime",
        "assistant": {
            "kind": req.source_kind,
            "localRepo": (req.source_kind == "local").then_some(&req.source_repo),
            "dirty": req.dirty,
            "tag": req.tag,
            "commit": req.commit,
            "repoUrl": req.repo_url,
            "artifactId": artifact_id,
            "tarballSha256": req.tarball_sha256,
            "profileInputs": profile_inputs_digest,
            "reproducible": reproducible,
        },
        "runtime": {
            "id": runtime.runtime_id,
            "package": "@deepseek-ai/dsh",
            "version": runtime.version,
            "lockDigest": runtime.lock_digest,
            "entry": runtime.relative_entry,
            "webVersion": runtime.web_version,
            "baseVersion": runtime.base_version,
        },
        "profile": {
            "name": "assistant",
            "bundle": req.bundle,
            "imBundle": target_dsh,
            "lockDigest": profile_lock_digest,
            "managedDigest": profile_managed_digest,
            "extraPlugins": extra_plugins,
            "userConfigFingerprint": user_config_fingerprint,
        },
        "tools": {
            "node": toolchain.node.to_string_lossy(),
            "nodeVersion": toolchain.node_version,
            "nodeAbi": toolchain.node_abi,
            "pnpm": toolchain.pnpm.to_string_lossy(),
            "pnpmVersion": toolchain.pnpm_version,
        },
        "compatibility": {
            "from": from_generation_id,
            "class": compatibility["class"],
            "evidence": compatibility["evidence"],
            "domains": compatibility["domains"],
        },
    });
    let manifest_path = generation_manifest_path(&home, &target_generation_id);
    if super::model::rollback_dir(&home, &target_generation_id)
        .join("profile")
        .exists()
    {
        return Err(format!(
            "目标代已有回滚材料，请使用 upgrade --rollback --to-generation {target_generation_id}"
        ));
    }
    atomic_write_json(&manifest_path, &manifest, 0o644)?;
    let manifest_digest = sha256_file(&manifest_path)?;

    let pinned_state = initial_channel.pinned;
    let plan = json!({
        "schemaVersion": SCHEMA_VERSION,
        "planId": plan_id,
        "status": "prepared",
        "home": home.to_string_lossy(),
        "fromGenerationId": from_generation_id,
        "targetGenerationId": target_generation_id,
        "targetManifestDigest": manifest_digest,
        "targetArtifactId": artifact_id,
        "assistant": manifest["assistant"],
        "runtimeId": runtime.runtime_id,
        "runtimeReused": runtime_reused,
        "dshVersion": runtime.version,
        "fromDshVersion": from_dsh,
        "profileInputsDigest": profile_inputs_digest,
        "userConfigFingerprint": user_config_fingerprint,
        "channelPinned": pinned_state,
        "channel":initial_channel.channel,
        "localRepo":initial_channel.local_repo,
        "protocol": CLI_PROTOCOL_VERSION,
        "envConstraints": {
            "os": toolchain.os,
            "arch": toolchain.arch,
            "node": toolchain.node.to_string_lossy(),
            "nodeAbi": toolchain.node_abi,
            "pnpm": toolchain.pnpm.to_string_lossy(),
        },
        "compatibility": compatibility,
        "spaceBudget": space_budget,
        "rollbackEligibility": rollback_eligibility,
        "createdAt": created_at,
        "expiresAt": expires_at,
    });
    let plan_path = p_dir.join("plan.json");
    atomic_write_json(&plan_path, &plan, 0o644)?;

    let report = json!({
        "schemaVersion": SCHEMA_VERSION,
        "planId": plan_id,
        "targetGenerationId": target_generation_id,
        "runtimeReused": runtime_reused,
        "movabilityVerified": true,
        "offlineSwitchReady": true,
        "rollbackEligibility": rollback_eligibility,
        "compatibility": compatibility,
        "spaceBudget": space_budget,
        "botPresetMigration": bot_preset_migration,
        "preparedAt": created_at,
    });
    atomic_write_json(&p_dir.join("prepare-report.json"), &report, 0o644)?;

    Ok(PrepareOutcome {
        plan_id,
        plan_path,
        plan,
        report,
    })
}

/// Read-only preview of connector bots whose dispatch uses standard (Q9.1).
/// Secrets live in the credential store and are never read here.
fn preview_bot_preset_migration(home: &Path) -> Result<Value, String> {
    let file = home.join("storages/im_connector.json");
    if !file.exists() {
        return Ok(json!({"schema": 1, "source": null, "affected": [], "skipped": []}));
    }
    let meta = fs::symlink_metadata(&file)
        .map_err(|e| format!("无法检查 {}：{e}", file.display()))?;
    if !meta.file_type().is_file() || meta.len() > 4 * 1024 * 1024 {
        return Err("im_connector 存储文件类型异常或过大".into());
    }
    let data = read_json_file(&file)?;
    if data["unit"]["name"] != "im_connector" || data["unit"]["version"] != 1 {
        return Err("im_connector 存储格式或版本不支持".into());
    }
    let bots = data["tables"]["bots"]
        .as_object()
        .ok_or("im_connector 存储缺少 bots 表")?;
    let mut affected = Vec::new();
    let mut skipped = Vec::new();
    for (id, bot) in bots {
        if bot["id"].as_str() != Some(id.as_str()) || bot["satoriId"].as_str().is_none() {
            continue;
        }
        let preset = bot["access"]["dispatch"]["agentPreset"].as_str();
        if preset == Some("standard") {
            affected.push(json!({
                "botId": id,
                "platform": bot["platform"],
                "label": bot["label"],
                "satoriId": bot["satoriId"],
                "from": "standard",
                "to": "ptc",
            }));
        } else {
            skipped.push(json!({
                "botId": id,
                "platform": bot["platform"],
                "label": bot["label"],
                "satoriId": bot["satoriId"],
                "reason": if preset.is_none() { "no-dispatch" } else { "other-mode" },
                "agentPreset": preset,
            }));
        }
    }
    Ok(json!({
        "schema": 1,
        "source": "storages/im_connector.json",
        "affected": affected,
        "skipped": skipped,
    }))
}

fn materialize_artifact(
    home: &Path,
    req: &PrepareRequest,
    dsh_baseline: &str,
    pnpm: &Path,
) -> Result<(String, PathBuf, String, bool), String> {
    let content_digest = super::hash::source_digest(&req.source_repo)?;
    let profile_inputs_digest = compute_profile_inputs_digest(&req.source_repo)?;
    let reproducible = req.source_kind == "release"
        || (req.source_kind == "git" && !req.dirty)
        || (!req.dirty && req.commit.is_some());

    let artifact_id = match req.source_kind.as_str() {
        "release" => compute_release_artifact_id(
            req.tag.as_deref().unwrap_or("unknown"),
            req.tarball_sha256.as_deref().unwrap_or(&content_digest),
            &profile_inputs_digest,
        ),
        "git" => compute_git_artifact_id(
            req.repo_url.as_deref().unwrap_or(""),
            req.commit.as_deref().unwrap_or("unknown"),
            &content_digest,
            &profile_inputs_digest,
        ),
        _ => compute_local_artifact_id(
            req.commit.as_deref(),
            req.dirty,
            &content_digest,
            &profile_inputs_digest,
        ),
    };

    let target_dir = release_dir(home, &artifact_id);
    if !target_dir.join("artifact.json").is_file() {
        let releases_root = target_dir.parent().ok_or("无效的 releases 路径")?;
        fs::create_dir_all(releases_root).map_err(|e| format!("无法创建 releases 目录：{e}"))?;
        let tmp = releases_root.join(format!(".artifact-{}-{}", std::process::id(), now_secs()?));
        if tmp.exists() {
            let _ = fs::remove_dir_all(&tmp);
        }
        if tmp.starts_with(&req.source_repo) {
            return Err("实例目录不能位于候选源码目录内部".into());
        }
        copy_tree_filtered(&req.source_repo, &tmp)?;
        // 远端 Git 与 Release 不携带 node_modules，预设校验依赖 js-yaml。
        if tmp.join("pnpm-lock.yaml").is_file() && tmp.join("package.json").is_file() {
            let result = Command::new(pnpm)
                .current_dir(&tmp)
                .args(["install", "--frozen-lockfile", "--ignore-scripts"])
                .env("npm_config_manage_package_manager_versions", "false")
                .output()
                .map_err(|e| e.to_string())?;
            if !result.status.success() {
                let _ = fs::remove_dir_all(&tmp);
                return Err(format!(
                    "候选部署脚本依赖安装失败：{}",
                    String::from_utf8_lossy(&result.stderr)
                ));
            }
        }
        let record = json!({
            "schemaVersion": SCHEMA_VERSION,
            "artifactId": artifact_id,
            "kind": req.source_kind,
            "localRepo": (req.source_kind == "local").then_some(&req.source_repo),
            "dirty": req.dirty,
            "tag": req.tag,
            "commit": req.commit,
            "repoUrl": req.repo_url,
            "tarballSha256": req.tarball_sha256,
            "contentDigest": content_digest,
            "dshBaseline": dsh_baseline,
            "profileInputsDigest": profile_inputs_digest,
            "reproducible": reproducible,
            "createdAt": now_secs()?,
        });
        atomic_write_json(&tmp.join("artifact.json"), &record, 0o644)?;
        if target_dir.exists() {
            let _ = fs::remove_dir_all(&tmp);
        } else {
            fs::rename(&tmp, &target_dir)
                .map_err(|e| format!("无法将助手制品就位到 {}：{e}", target_dir.display()))?;
        }
    }
    Ok((artifact_id, target_dir, profile_inputs_digest, reproducible))
}

fn compute_profile_inputs_digest(repo: &Path) -> Result<String, String> {
    let list_path = repo.join("deploy/release-profile-inputs.json");
    if list_path.is_file() {
        let files: Vec<String> = serde_json::from_value(read_json_file(&list_path)?)
            .map_err(|e| format!("解析 release-profile-inputs.json 失败：{e}"))?;
        let mut parts = Vec::with_capacity(files.len());
        for rel in files {
            let p = repo.join(&rel);
            let h = if p.is_file() {
                sha256_file(&p)?
            } else {
                "missing".into()
            };
            parts.push(format!("{rel}:{h}"));
        }
        Ok(sha256_str(&parts.join("\n")))
    } else {
        sha256_dir(repo, true)
    }
}

fn prepare_isolated_profile(
    home: &Path,
    artifact_dir: &Path,
    staged_profile: &Path,
    target_dsh: &str,
    bundle: &str,
    pnpm_bin: &Path,
) -> Result<(String, String, Vec<String>), String> {
    let current_profile = profile_dir(home);
    let mut extra_plugins: Vec<String> = Vec::new();
    let mut deps = serde_json::Map::new();
    let mut extra_bundles: Vec<String> = Vec::new();

    // Preserve user extra plugins & extra enabled bundles from existing profile if present.
    if let Ok(existing_pkg) = read_json_file(&current_profile.join("package.json")) {
        if let Some(existing_deps) = existing_pkg["dependencies"].as_object() {
            for (k, v) in existing_deps {
                if !matches!(
                    k.as_str(),
                    "@junjiangao/assistant-core-bundle"
                        | "@junjiangao/assistant-bundle"
                        | "@deepseek-ai/dsh-im-bundle"
                        | "@deepseek-ai/dsh-base"
                        | "@deepseek-ai/dsh-web-app"
                ) {
                    if let Some(relative) = v
                        .as_str()
                        .and_then(|s| s.strip_prefix("file:").or_else(|| s.strip_prefix("link:")))
                    {
                        if !Path::new(relative).is_absolute() {
                            return Err(format!(
                                "额外插件 {k} 使用相对路径，请先固定为绝对路径，避免换位失效"
                            ));
                        }
                    }
                    deps.insert(k.clone(), v.clone());
                    extra_plugins.push(k.clone());
                }
            }
        }
        if let Some(existing_bundles) = existing_pkg["dsh"]["profile"]["bundles"].as_array() {
            for b in existing_bundles.iter().filter_map(Value::as_str) {
                if !matches!(
                    b,
                    "@deepseek-ai/dsh-base"
                        | "@deepseek-ai/dsh-web-app"
                        | "@deepseek-ai/dsh-im-bundle"
                        | "@junjiangao/assistant-core-bundle"
                        | "@junjiangao/assistant-bundle"
                ) {
                    let builtin = matches!(
                        b,
                        "@junjiangao/assistant-roles" | "@junjiangao/assistant-memory"
                    ) || (bundle == "full"
                        && matches!(
                            b,
                            "@junjiangao/assistant-tasks"
                                | "@junjiangao/assistant-stt"
                                | "@junjiangao/channel-telegram"
                                | "@junjiangao/channel-wecom"
                                | "@junjiangao/channel-discord"
                        ));
                    if !builtin && !extra_bundles.iter().any(|v| v == b) {
                        extra_bundles.push(b.to_owned());
                    }
                }
            }
        }
    }
    extra_plugins.sort();

    // Copy user files in profiles/assistant/ (cordis.patch.yml, cordis.yml, mcp.json, .plugin-manager, etc.),
    // skipping node_modules, pnpm-lock.yaml, and package.json (which are rebuilt cleanly below).
    if current_profile.is_dir() {
        if let Ok(entries) = fs::read_dir(&current_profile) {
            for entry in entries.flatten() {
                let name = entry.file_name();
                let name_str = name.to_string_lossy();
                if matches!(
                    name_str.as_ref(),
                    "node_modules" | "pnpm-lock.yaml" | "package.json" | "pnpm-workspace.yaml"
                ) {
                    continue;
                }
                let src = entry.path();
                let dst = staged_profile.join(&name);
                if src.is_symlink() {
                    return Err(format!(
                        "用户 Profile 含可变链接，请先固定来源：{}",
                        src.display()
                    ));
                }
                if src.is_dir() {
                    copy_tree_filtered(&src, &dst)?;
                } else if src.is_file() {
                    fs::copy(&src, &dst).map_err(|e| {
                        format!("复制用户 Profile 文件 {} 失败：{e}", src.display())
                    })?;
                    if let Ok(meta) = fs::metadata(&src) {
                        let _ = fs::set_permissions(&dst, meta.permissions());
                    }
                }
            }
        }
    }

    // Pin IM bundle and immutable file: references to `releases/<artifactId>/packages/...`.
    deps.insert("@deepseek-ai/dsh-im-bundle".into(), json!(target_dsh));
    let core_pkg = artifact_dir.join("packages/assistant-core-bundle");
    deps.insert(
        "@junjiangao/assistant-core-bundle".into(),
        json!(format!("file:{}", core_pkg.display())),
    );
    let mut bundles: Vec<String> = vec![
        "@deepseek-ai/dsh-base".into(),
        "@deepseek-ai/dsh-web-app".into(),
        "@deepseek-ai/dsh-im-bundle".into(),
        "@junjiangao/assistant-core-bundle".into(),
    ];
    if bundle == "full" {
        let full_pkg = artifact_dir.join("packages/assistant-bundle");
        deps.insert(
            "@junjiangao/assistant-bundle".into(),
            json!(format!("file:{}", full_pkg.display())),
        );
        bundles.push("@junjiangao/assistant-bundle".into());
    }
    bundles.extend(extra_bundles);

    let mut profile_pkg = json!({
        "name": "dsh-profile-assistant",
        "private": true,
        "dependencies": Value::Object(deps),
        "dsh": {
            "profile": {
                "bundles": bundles
            }
        }
    });
    if current_profile.join("package.json").is_file() {
        let mut original = read_json_file(&current_profile.join("package.json"))?;
        original["dependencies"] = profile_pkg["dependencies"].clone();
        original["dsh"]["profile"]["bundles"] = profile_pkg["dsh"]["profile"]["bundles"].clone();
        profile_pkg = original;
    }
    let pkg_path = staged_profile.join("package.json");
    atomic_write_json(&pkg_path, &profile_pkg, 0o600)?;

    let ws_yaml = format!(
        "packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\nallowBuilds:\n  '@deepseek-ai/dsh-subprocess-local': true\n  koffi: true\n  node-pty: true\n  protobufjs: true\n  esbuild: true\n  better-sqlite3: true\n  sharp: true\nminimumReleaseAgeExclude:\n  - '@deepseek-ai/*'\n"
    );
    fs::write(staged_profile.join("pnpm-workspace.yaml"), ws_yaml)
        .map_err(|e| format!("写入候选 Profile pnpm-workspace.yaml 失败：{e}"))?;

    // Install candidate Profile dependencies online inside staging/<planId>/profile/
    // so downtime switch requires zero network or package installation.
    let install_out = Command::new(pnpm_bin)
        .arg("install")
        .current_dir(staged_profile)
        .env("npm_config_manage_package_manager_versions", "false")
        .output()
        .map_err(|e| format!("无法调用 pnpm 安装候选 Profile 依赖：{e}"))?;
    if !install_out.status.success() {
        return Err(format!(
            "候选 Profile 依赖安装失败：{}",
            String::from_utf8_lossy(&install_out.stderr).trim()
        ));
    }

    let lock_path = staged_profile.join("pnpm-lock.yaml");
    let profile_lock_digest = if lock_path.is_file() {
        sha256_file(&lock_path)?
    } else {
        sha256_file(&pkg_path)?
    };
    let profile_managed_digest = sha256_dir(staged_profile, true)?;
    Ok((profile_lock_digest, profile_managed_digest, extra_plugins))
}

/// Verifies that the candidate Profile contains zero references to its temporary staging path,
/// proving it can be moved offline to `profiles/assistant/`.
pub fn verify_profile_movability(staged_profile: &Path, staging_root: &Path) -> Result<(), String> {
    let staging_str = staging_root.to_string_lossy();
    let pkg_path = staged_profile.join("package.json");
    if pkg_path.is_file() {
        let content = fs::read_to_string(&pkg_path)
            .map_err(|e| format!("读取候选 package.json 失败：{e}"))?;
        if content.contains(staging_str.as_ref()) {
            return Err(format!(
                "候选 Profile 的 package.json 残留临时路径 {}，无法离线换位",
                staging_root.display()
            ));
        }
    }
    let lock_path = staged_profile.join("pnpm-lock.yaml");
    if lock_path.is_file() {
        let content = fs::read_to_string(&lock_path)
            .map_err(|e| format!("读取候选 pnpm-lock.yaml 失败：{e}"))?;
        if content.contains(staging_str.as_ref()) {
            return Err(format!(
                "候选 Profile 的 pnpm-lock.yaml 残留临时路径 {}，无法离线换位",
                staging_root.display()
            ));
        }
    }
    check_symlinks_no_staging_leak(staged_profile, staging_str.as_ref())?;
    Ok(())
}

fn check_symlinks_no_staging_leak(dir: &Path, staging_str: &str) -> Result<(), String> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Ok(());
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            if let Ok(target) = fs::read_link(&path) {
                if target.to_string_lossy().contains(staging_str) {
                    return Err(format!(
                        "候选 Profile 符号链接 {} 指向临时目录 {}，无法离线换位",
                        path.display(),
                        target.display()
                    ));
                }
            }
        } else if meta.is_dir() && entry.file_name() != "node_modules" {
            check_symlinks_no_staging_leak(&path, staging_str)?;
        }
    }
    Ok(())
}

fn check_rollback_eligibility(
    home: &Path,
    current: Option<&crate::private_runtime::resolver::ResolvedInstance>,
) -> Value {
    let Some(cur) = current else {
        return json!({
            "eligible": false,
            "reason": "首次安装或未托管实例，无已提交旧代",
        });
    };
    let manifest_ok = generation_manifest_path(home, &cur.generation_id).is_file();
    let runtime_ok = cur.runtime.entry.is_file();
    let artifact_ok = cur.artifact_dir.as_ref().is_some_and(|p| p.is_dir());
    let eligible = manifest_ok && runtime_ok;
    json!({
        "eligible": eligible,
        "previousGenerationId": cur.generation_id,
        "previousRuntimeId": cur.runtime.runtime_id,
        "manifestPresent": manifest_ok,
        "runtimeVerified": runtime_ok,
        "artifactPresent": artifact_ok,
        "reason": if eligible { Value::Null } else { json!("旧代运行时或清单不完整") },
    })
}

fn copy_tree_filtered(src: &Path, dst: &Path) -> Result<(), String> {
    fs::create_dir_all(dst).map_err(|e| format!("无法创建目录 {}：{e}", dst.display()))?;
    for entry in fs::read_dir(src).map_err(|e| format!("无法读取目录 {}：{e}", src.display()))?
    {
        let entry = entry.map_err(|e| e.to_string())?;
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if matches!(name_str.as_ref(), ".git" | "node_modules" | "target") {
            continue;
        }
        let from = entry.path();
        let to = dst.join(&name);
        let meta = fs::symlink_metadata(&from).map_err(|e| e.to_string())?;
        if meta.is_dir() {
            copy_tree_filtered(&from, &to)?;
        } else if meta.is_file() {
            fs::copy(&from, &to)
                .map_err(|e| format!("复制 {} 到 {} 失败：{e}", from.display(), to.display()))?;
        }
    }
    Ok(())
}

/// Helper to validate that a bound plan is still valid, unexpired, and free of drift before switch.
pub fn verify_plan_binding(home: &Path, plan_id: &str) -> Result<Value, String> {
    let home = home
        .canonicalize()
        .map_err(|e| format!("无法解析实例根 {}：{e}", home.display()))?;
    if !super::model::is_valid_id(plan_id) {
        return Err("无效的计划编号".into());
    }
    let p_dir = plan_dir(&home, plan_id);
    let plan_path = p_dir.join("plan.json");
    if !plan_path.is_file() {
        return Err(format!(
            "未找到升级计划 {plan_id}（{}）",
            plan_path.display()
        ));
    }
    let plan = read_json_file(&plan_path)?;
    if plan["planId"].as_str() != Some(plan_id) {
        return Err(format!("计划文件 planId 与请求 {plan_id} 不一致"));
    }
    if plan["home"].as_str() != Some(home.to_string_lossy().as_ref()) {
        return Err("升级计划绑定的实例根目录与当前实例不一致".into());
    }
    let now = now_secs()?;
    let expires_at = plan["expiresAt"].as_u64().unwrap_or(0);
    if now > expires_at {
        return Err(format!(
            "升级计划 {plan_id} 已过期（expiresAt={expires_at}），请重新运行 upgrade --prepare"
        ));
    }
    // Verify starting generation has not drifted.
    let current_gen = ActivePointer::load(&home)?.map(|a| a.generation_id);
    let expected_from = plan["fromGenerationId"].as_str().map(str::to_owned);
    if current_gen != expected_from {
        return Err(format!(
            "起始代已漂移（计划绑定 {:?}，当前 {:?}），请重新准备计划",
            expected_from, current_gen
        ));
    }
    // Channel pin and plan status must still match before switching.
    let channel = channel::load_state(&home);
    if plan["channel"] != channel.channel
        || (channel.channel == "local" && plan["localRepo"] != json!(channel.local_repo))
        || plan["status"] != "prepared"
    {
        return Err("通道或计划状态已变化，请重新准备".into());
    }
    let current_pin = channel.pinned;
    let plan_pin = plan["channelPinned"].as_str().map(str::to_owned);
    if current_pin != plan_pin {
        return Err(format!(
            "版本锁已变更（计划准备时 {:?}，当前 {:?}），请重新准备计划",
            plan_pin, current_pin
        ));
    }
    // Verify user config fingerprint has not drifted (e.g., Web UI edits during prepare).
    let current_cfg = compute_user_config_fingerprint(&home)?;
    if plan["userConfigFingerprint"].as_str() != Some(current_cfg.as_str()) {
        return Err(
            "准备后检测到用户配置或额外插件变更，已阻止切换；请重新运行 upgrade --prepare".into(),
        );
    }
    // Verify target manifest digest still matches.
    let target_gen = plan["targetGenerationId"]
        .as_str()
        .ok_or("计划缺少 targetGenerationId")?;
    if !super::model::is_valid_id(target_gen) {
        return Err("无效的部署代".into());
    }
    let manifest_path = generation_manifest_path(&home, target_gen);
    let actual_manifest_digest = sha256_file(&manifest_path)?;
    if plan["targetManifestDigest"].as_str() != Some(actual_manifest_digest.as_str()) {
        return Err("目标部署清单摘要已变化，请重新准备计划".into());
    }
    // Verify candidate profile still exists and is movable.
    let staged_profile = p_dir.join("profile");
    if !staged_profile.is_dir() {
        return Err(format!(
            "候选 Profile 目录缺失：{}",
            staged_profile.display()
        ));
    }
    verify_profile_movability(&staged_profile, &p_dir)?;
    let manifest = read_json_file(&manifest_path)?;
    if manifest["profile"]["managedDigest"] != sha256_dir(&staged_profile, true)?
        || manifest["assistant"] != plan["assistant"]
        || manifest["runtime"]["id"] != plan["runtimeId"]
    {
        return Err("候选 Profile 或目标身份变化，请重新准备".into());
    }
    // Verify toolchain ABI matches plan constraints.
    let node_str = plan["envConstraints"]["node"]
        .as_str()
        .ok_or("计划缺少 envConstraints.node")?;
    let expected_abi = plan["envConstraints"]["nodeAbi"]
        .as_str()
        .ok_or("计划缺少 envConstraints.nodeAbi")?;
    let (_, actual_abi) =
        crate::private_runtime::runtime_store::query_node_info(Path::new(node_str))?;
    if actual_abi != expected_abi {
        return Err(format!(
            "系统 Node ABI 已变化（计划要求 {expected_abi}，当前 {actual_abi}），请重新准备计划"
        ));
    }
    Ok(plan)
}
