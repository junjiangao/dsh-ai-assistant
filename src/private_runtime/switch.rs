//! Phased joint switch (P3), atomic `active.json` commit, runtime evidence validation,
//! idempotent crash recovery across all Section 7.2 breakpoints, and explicit `upgrade --rollback`.

use super::{repo, service};
use crate::channel;
use crate::private_runtime::hash::sha256_file;
pub(crate) use crate::private_runtime::model::dsh_requires_im_sessions_v2;
use crate::private_runtime::model::{
    atomic_write_json, evaluate_compatibility, generation_manifest_path, is_valid_id, now_ms,
    now_secs, plan_dir, profile_dir, quarantine_root, read_json_file, rollback_dir, sync_dir,
    ActivePointer, SCHEMA_VERSION,
};
use crate::private_runtime::prepare::{compute_user_config_fingerprint, verify_plan_binding};
use crate::private_runtime::resolver::{check_conflicting_dsh_overrides, resolve_managed_runtime};
use crate::upgrade_transaction::UpgradeLock;
use serde_json::{json, Value};
use std::collections::BTreeSet;
use std::fs;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};
use std::path::{Component, Path, PathBuf};
use std::process::Command;

#[derive(Clone, Debug)]
pub struct SwitchOptions {
    pub no_systemd: bool,
    pub was_running: bool,
}

impl Default for SwitchOptions {
    fn default() -> Self {
        Self {
            no_systemd: false,
            was_running: false,
        }
    }
}

#[derive(Clone, Debug)]
pub struct SwitchResult {
    pub status: String, // "committed" | "rolled_back" | "failed" | "needs_attention"
    pub transaction_id: String,
    pub effective_generation_id: Option<String>,
    pub summary: String,
}

fn txn_dir(home: &Path) -> PathBuf {
    home.join("run/upgrade-transaction")
}

fn txn_state_path(home: &Path) -> PathBuf {
    txn_dir(home).join("private-state.json")
}

fn data_touched_path(home: &Path) -> PathBuf {
    txn_dir(home).join("data-touched")
}

fn operator_stop_path(home: &Path) -> PathBuf {
    txn_dir(home).join("operator-stop")
}

pub fn has_pending_private_txn(home: &Path) -> bool {
    let p = txn_state_path(home);
    if !p.is_file() {
        return false;
    }
    match read_json_file(&p) {
        Ok(v) => !matches!(v["phase"].as_str(), Some("committed" | "rolled_back")),
        Err(_) => true,
    }
}

/// Validates runtime evidence from `run/heartbeat.json` against expected target generation & runtime
/// (Section 6.4, A07). Never trusts `launchedGenerationId` or active unit status alone.
#[allow(dead_code)]
pub fn validate_runtime_heartbeat(
    home: &Path,
    expected_gen_id: &str,
    expected_dsh_version: &str,
    expected_dsh_entry: &Path,
    expected_pid: Option<u32>,
    min_ts_ms: u64,
) -> Result<Value, String> {
    let hb_path = home.join("run/heartbeat.json");
    if !hb_path.is_file() {
        return Err("候选启动验收失败：缺少 run/heartbeat.json".into());
    }
    let hb = read_json_file(&hb_path)?;
    let ts = hb["ts"].as_u64().ok_or("候选心跳缺少时间戳 ts")?;
    if ts < min_ts_ms {
        return Err(format!(
            "候选心跳已过期（ts={ts} 早于本次启动时间 {min_ts_ms}），拒绝按旧心跳提交"
        ));
    }
    let pid = hb["pid"].as_u64().map(|p| p as u32);
    if let Some(exp_pid) = expected_pid {
        if pid != Some(exp_pid) {
            return Err(format!(
                "候选心跳 PID（{pid:?}）与预期持锁 PID（{exp_pid}）不一致"
            ));
        }
    }

    let rt = hb
        .get("runtime")
        .filter(|v| v.is_object())
        .ok_or("候选心跳缺少 runtime 运行证据字段")?;

    let actual_dsh = rt["dshVersion"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or("候选心跳缺少实际加载的 runtime.dshVersion")?;
    if actual_dsh != expected_dsh_version {
        return Err(format!(
            "候选实际加载的 DSH 版本（{actual_dsh}）与目标（{expected_dsh_version}）不一致"
        ));
    }

    let actual_entry = rt["dshEntry"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or("候选心跳缺少实际加载的 runtime.dshEntry")?;
    let expected_entry_real = expected_dsh_entry
        .canonicalize()
        .unwrap_or_else(|_| expected_dsh_entry.to_path_buf());
    let actual_entry_real = Path::new(actual_entry)
        .canonicalize()
        .unwrap_or_else(|_| PathBuf::from(actual_entry));
    if actual_entry_real != expected_entry_real {
        return Err(format!(
            "候选实际加载的 DSH 入口（{}）与目标私有入口（{}）不一致",
            actual_entry_real.display(),
            expected_entry_real.display()
        ));
    }

    let actual_gen = rt["generationId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or("候选心跳缺少实际验证的 runtime.generationId")?;
    if actual_gen != expected_gen_id {
        return Err(format!(
            "候选实际运行的 generationId（{actual_gen}）与目标（{expected_gen_id}）不一致"
        ));
    }

    // Check plugins reported in heartbeat (reject failed or pending plugins).
    if let Some(plugins) = rt["plugins"].as_array() {
        for plugin in plugins {
            match plugin["status"].as_str() {
                Some("failed") => {
                    let pname = plugin["name"].as_str().unwrap_or("unknown");
                    let perr = plugin["error"].as_str().unwrap_or("未知错误");
                    return Err(format!("候选插件 {pname} 加载失败：{perr}"));
                }
                Some("pending") => {
                    let pname = plugin["name"].as_str().unwrap_or("unknown");
                    let perr = plugin["error"].as_str().unwrap_or("等待依赖服务");
                    return Err(format!("候选插件 {pname} 未激活（{perr}）"));
                }
                _ => {}
            }
        }
    }

    Ok(json!({
        "heartbeatVerified": true,
        "pid": pid,
        "ts": ts,
        "dshVersion": actual_dsh,
        "generationId": actual_gen,
    }))
}

/// Executes an offline joint switch for a previously prepared `planId` (P3).
pub fn execute_plan_switch(
    home: &Path,
    plan_id: &str,
    opts: &SwitchOptions,
) -> Result<SwitchResult, String> {
    check_conflicting_dsh_overrides(home, None)?;
    let _guard = UpgradeLock::acquire_exclusive(home)?;
    let home = home
        .canonicalize()
        .map_err(|e| format!("无法解析实例根 {}：{e}", home.display()))?;

    if has_pending_private_txn(&home) {
        return Err("存在未结束的联合升级事务，请先执行 dsh-assistant upgrade --recover".into());
    }

    crate::upgrade_transaction::require_clear_transaction(&home)?;
    if !is_valid_id(plan_id) {
        return Err("无效的计划 ID".into());
    }
    // Idempotency: never consume the same plan twice (Section 6.1).
    let plan_path = plan_dir(&home, plan_id).join("plan.json");
    if plan_path.is_file() {
        let existing_plan = read_json_file(&plan_path)?;
        if existing_plan["status"].as_str() == Some("consumed") {
            return Err(format!(
                "升级计划 {plan_id} 已执行过，不能重复消费切换授权；如需再次切换请重新准备计划"
            ));
        }
    }

    let plan = verify_plan_binding(&home, plan_id)?;
    let staged_profile = plan_dir(&home, plan_id).join("profile");
    apply(&home, &plan, staged_profile, opts)
}

fn apply(
    home: &Path,
    plan: &Value,
    staged_profile: PathBuf,
    opts: &SwitchOptions,
) -> Result<SwitchResult, String> {
    let home = home.to_path_buf();
    let plan_id = plan["planId"].as_str();
    let target_gen = plan["targetGenerationId"]
        .as_str()
        .ok_or("计划缺少 targetGenerationId")?
        .to_owned();
    let target_manifest_digest = plan["targetManifestDigest"]
        .as_str()
        .ok_or("计划缺少 targetManifestDigest")?
        .to_owned();
    let from_gen = plan["fromGenerationId"].as_str().map(str::to_owned);
    let runtime_id = plan["runtimeId"]
        .as_str()
        .ok_or("计划缺少 runtimeId")?
        .to_owned();
    let active_profile = profile_dir(&home);

    // Verify same-filesystem rename capability before stopping the service (Section 6.3.3).
    verify_same_filesystem(&staged_profile, &home)?;

    let target = resolve_managed_runtime(&home, Some(&target_gen))?;
    let art = target.artifact_dir.as_ref().ok_or("缺少目标助手制品")?;
    if read_json_file(&art.join("artifact.json"))?["artifactId"]
        != target.manifest["assistant"]["artifactId"]
    {
        return Err("目标助手制品身份不匹配".into());
    }
    verify_same_filesystem(&active_profile, &home)?;
    if let Some(id) = from_gen.as_deref() {
        if rollback_dir(&home, id).join("profile").exists() {
            return Err("当前代已有恢复材料，请先核对旧事务".into());
        }
    }
    let before = repo::snapshot(&home)?;
    let running = service::running(&home, opts.no_systemd)?;
    if opts.was_running && !running {
        return Err("已确认的运行状态发生变化，请重新预检".into());
    }
    if from_gen.is_none() && plan["adoption"] != true {
        return Err("旧版实例请使用 legacy adopt --prepare 接管".into());
    }
    if from_gen.is_some() {
        let current = resolve_managed_runtime(&home, None)?;
        let live_compat = evaluate_compatibility(
            Some(&current.runtime.version),
            &target.runtime.version,
            None,
        );
        if plan["compatibility"]["allowsActivation"] == false
            || live_compat["allowsActivation"] != true
        {
            return Err(format!(
                "拒绝将实例从 DSH {} 切换到 {}（目标代 {}）：{}；如需降级请使用升级前离线备份执行 restore",
                current.runtime.version,
                target.runtime.version,
                target_gen,
                live_compat["reason"]
                    .as_str()
                    .or_else(|| plan["compatibility"]["reason"].as_str())
                    .unwrap_or("跨代际存储不兼容")
            ));
        }
    }
    if !opts.no_systemd
        && (!art.join("deploy/bin/doctor.sh").is_file()
            || !art.join("deploy/bin/identity-snapshot.sh").is_file())
    {
        return Err("目标缺少启动或验收脚本".into());
    }
    if !running && home.join("run/host.pid").exists() {
        return Err("实例仍有 host.pid，不能离线切换".into());
    }
    let start_ms = now_ms()?;
    let txn_id = format!("txn-{}-{}", now_ms()?, std::process::id());
    let t_dir = txn_dir(&home);
    fs::create_dir_all(&t_dir).map_err(|e| format!("无法创建事务目录 {}：{e}", t_dir.display()))?;

    let mut state = json!({
        "schemaVersion": SCHEMA_VERSION,
        "transactionId": txn_id,
        "kind": if plan_id.is_some(){"plan-switch"}else{"explicit-rollback"},
        "repoBefore":before,
        "profileSource":staged_profile,
        "maintenance":true,
        "logPath":std::env::var("DSH_ASSISTANT_UPGRADE_LOG").ok(),
        "planId": plan_id,
        "phase": "stopping",
        "home": home.to_string_lossy(),
        "fromGenerationId": from_gen,
        "toGenerationId": target_gen,
        "targetManifestDigest": target_manifest_digest,
        "runtimeId": runtime_id,
        "compatibility": plan["compatibility"],
        "wasRunning": running,
        "noSystemd": opts.no_systemd,
        "oldProfileMoved": false,
        "newProfileMoved": false,
        "dataTouched": false,
        "startedAtMs": start_ms,
        "phaseDurationsMs": {},
    });
    service::record_unit(&home, &mut state)?;
    atomic_write_json(&txn_state_path(&home), &state, 0o600)?;
    let result = (|| -> Result<SwitchResult, String> {
        if !opts.no_systemd {
            crate::upgrade_transaction::arm_recovery(&home)?;
        }
        if running {
            service::stop(&home)?;
        }
        if home.join("run/host.pid").exists() {
            return Err("旧实例尚未停稳，拒绝移动 Profile".into());
        }
        // Re-check userConfigFingerprint after stopping (Section 4.3).
        if !opts.no_systemd && service::running(&home, false)? {
            return Err("旧服务仍在运行".into());
        }
        let post_stop_cfg = compute_user_config_fingerprint(&home)?;
        if plan["userConfigFingerprint"].as_str() != Some(post_stop_cfg.as_str()) {
            return Err("停服后复核发现用户配置已变更，已中止切换；请重新准备计划".into());
        }

        let checkpoint_ms = now_ms()?;
        state["phase"] = json!("checkpointed");
        state["phaseDurationsMs"]["stopping"] = json!(checkpoint_ms.saturating_sub(start_ms));
        atomic_write_json(&txn_state_path(&home), &state, 0o600)?;

        if repo::snapshot(&home)? != before {
            return Err("维护期间 repo 发生变化".into());
        }
        if let Some(id) = plan_id {
            verify_plan_binding(&home, id)?;
        }
        if from_gen.is_none() {
            super::adopt::checkpoint(&home, &plan["legacy"])?;
        }
        service::install_unit(&home, &state, false)?;
        // Transition to `switching`: move old Profile to rollback/<fromGenId>/profile, move candidate in.
        state["phase"] = json!("switching");
        state["oldProfileIdentity"] = profile_identity(&active_profile)?;
        atomic_write_json(&txn_state_path(&home), &state, 0o600)?;

        let rollback_key = from_gen.as_deref().unwrap_or("initial-legacy");
        let rb_dir = rollback_dir(&home, rollback_key);
        let rb_profile = rb_dir.join("profile");
        if active_profile.exists() {
            fs::create_dir_all(&rb_dir)
                .map_err(|e| format!("无法创建回滚目录 {}：{e}", rb_dir.display()))?;
            if rb_profile.exists() {
                return Err("当前代已有恢复材料，拒绝覆盖".into());
            }
            fs::rename(&active_profile, &rb_profile)
                .map_err(|e| format!("将旧 Profile 移入回滚目录失败：{e}"))?;
            if let Some(p) = active_profile.parent() {
                sync_dir(p)?;
            }
            sync_dir(&rb_dir)?;
            let rb_record = json!({
                "schemaVersion": SCHEMA_VERSION,
                "generationId": rollback_key,
                "profileDigest": super::hash::sha256_dir(&rb_profile, true)?,
                "transactionId": txn_id,
                "savedAt": now_secs()?,
            });
            atomic_write_json(&rb_dir.join("rollback.json"), &rb_record, 0o644)?;
            state["oldProfileMoved"] = json!(true);
            state["rollbackDir"] = json!(rb_dir.to_string_lossy());
            atomic_write_json(&txn_state_path(&home), &state, 0o600)?;
        }

        if let Some(p) = active_profile.parent() {
            fs::create_dir_all(p)
                .map_err(|e| format!("无法创建 profiles 目录 {}：{e}", p.display()))?;
        }
        fs::rename(&staged_profile, &active_profile)
            .map_err(|e| format!("将候选 Profile 移入正式路径失败：{e}"))?;
        if let Some(p) = active_profile.parent() {
            sync_dir(p)?;
        }
        state["newProfileMoved"] = json!(true);
        let switch_done_ms = now_ms()?;
        state["phaseDurationsMs"]["switching"] =
            json!(switch_done_ms.saturating_sub(checkpoint_ms));
        state["phase"] = json!("validating");
        atomic_write_json(&txn_state_path(&home), &state, 0o600)?;

        // Offline verification of the newly placed Profile & private runtime.
        let target_resolved = resolve_managed_runtime(&home, Some(&target_gen))?;
        // Automatically migrate v1 im_sessions storage to v2 when upgrading to DSH >= 0.4.0.
        maybe_migrate_im_sessions(&home, &target_resolved, &mut state, &txn_id)?;
        let pending_first_start = !running || operator_stop_path(&home).exists();
        if !pending_first_start {
            service::launch(&home, &mut state, &target_resolved)?;
            if operator_stop_path(&home).exists() {
                return Err("维护期间已请求停服".into());
            }
        }
        let mut unverified_items: Vec<String> = Vec::new();
        if pending_first_start {
            unverified_items.push("live_runtime_start".into());
        }
        unverified_items.push("real_business_im_and_model".into());

        if repo::snapshot(&home)? != before {
            return Err("提交前 repo 已发生变化".into());
        }
        if sha256_file(&generation_manifest_path(&home, &target_gen))? != target_manifest_digest {
            return Err("提交前目标清单已发生变化".into());
        }
        // Atomic commit of `run/active.json` (Section 6.3.6).
        let committed_at = now_secs()?;
        let active_ptr = ActivePointer {
            schema_version: SCHEMA_VERSION,
            transaction_id: txn_id.clone(),
            generation_id: target_gen.clone(),
            manifest_digest: target_manifest_digest,
            previous_generation_id: from_gen.clone(),
            committed_at,
            pending_first_start_verification: pending_first_start,
        };
        active_ptr.save_atomic(&home)?;

        let commit_ms = now_ms()?;
        state["phase"] = json!("committed");
        state["phaseDurationsMs"]["validating"] = json!(commit_ms.saturating_sub(switch_done_ms));
        atomic_write_json(&txn_state_path(&home), &state, 0o600)?;

        // Sync channel display fields and write rich upgrade-result.json.
        finalize_committed_result(
            &home,
            &state,
            &target_resolved.runtime.version,
            &unverified_items,
        )?;

        // Clean up completed transaction directory.
        let _ = fs::remove_dir_all(&t_dir);

        let summary = if pending_first_start {
            format!(
                "已离线提交目标代 {}（DSH {}），原服务未运行或禁用 systemd，已标记待首次启动验证",
                target_gen, target_resolved.runtime.version
            )
        } else {
            format!(
                "已提交目标代 {}（DSH {}）",
                target_gen, target_resolved.runtime.version
            )
        };

        Ok(SwitchResult {
            status: "committed".into(),
            transaction_id: txn_id,
            effective_generation_id: Some(target_gen),
            summary,
        })
    })();
    match result {
        Err(reason) => {
            if ActivePointer::load(&home)?
                .is_some_and(|a| state["transactionId"] == a.transaction_id)
            {
                return Err(format!(
                    "部署已提交，收尾失败：{reason}，请执行 upgrade --recover"
                ));
            }
            if txn_state_path(&home).is_file() {
                let mut saved = read_json_file(&txn_state_path(&home))?;
                let phase = saved["phase"].clone();
                saved["failurePhase"] = phase.clone();
                let stage = match phase.as_str() {
                    Some("stopping") => "停服",
                    Some("checkpointed") => "检查点",
                    Some("switching") => "切换",
                    Some("validating") => "候选验收",
                    _ => "维护",
                };
                let reason = format!("{stage}阶段失败：{reason}");
                saved["failure"] = json!(reason);
                atomic_write_json(&txn_state_path(&home), &saved, 0o600)?;
                return fail_and_recover(&home, "", &reason);
            }
            Err(reason)
        }
        ok => ok,
    }
}

fn profile_identity(path: &Path) -> Result<Value, String> {
    let m = fs::symlink_metadata(path).map_err(|e| e.to_string())?;
    if !m.is_dir() {
        return Err("Profile 必须是实体目录".into());
    }
    Ok(json!([m.dev(), m.ino()]))
}

/// Issues a single-use candidate launch permit and records `data-touched` BEFORE candidate
/// touches real instance data (Section 6.3.5, Section 7.1).
#[allow(dead_code)]
pub fn arm_candidate_launch(
    home: &Path,
    txn_id: &str,
    generation_id: &str,
) -> Result<PathBuf, String> {
    let t_dir = txn_dir(home);
    let mut state = read_json_file(&txn_state_path(home))?;
    if state["transactionId"].as_str() != Some(txn_id) {
        return Err("事务 ID 不匹配，拒绝签发候选启动授权".into());
    }
    // Persist data-touched BEFORE candidate can touch any real instance data.
    atomic_write_json(
        &data_touched_path(home),
        &json!({
            "transactionId": txn_id,
            "generationId": generation_id,
            "markedAt": now_secs()?,
        }),
        0o600,
    )?;
    state["dataTouched"] = json!(true);
    state["candidateLaunched"] = json!(true);
    atomic_write_json(&txn_state_path(home), &state, 0o600)?;

    let permit_path = t_dir.join(format!("candidate-permit-{txn_id}.json"));
    atomic_write_json(
        &permit_path,
        &json!({
            "schemaVersion": SCHEMA_VERSION,
            "transactionId": txn_id,
            "generationId": generation_id,
            "singleUse": true,
            "issuedAt": now_secs()?,
        }),
        0o600,
    )?;
    Ok(permit_path)
}

/// Idempotent crash recovery across all breakpoints in Section 7.2.
pub fn recover_transaction(home: &Path) -> Result<SwitchResult, String> {
    let _guard = UpgradeLock::lock(
        home,
        crate::upgrade_transaction::automatic_recovery(),
        false,
    )?;
    recover_transaction_locked(home)
}

fn recover_transaction_locked(home: &Path) -> Result<SwitchResult, String> {
    let home = home
        .canonicalize()
        .map_err(|e| format!("无法解析实例根 {}：{e}", home.display()))?;
    let t_dir = txn_dir(&home);
    let state_path = txn_state_path(&home);

    if !state_path.is_file() {
        return Ok(SwitchResult {
            status: "clean".into(),
            transaction_id: String::new(),
            effective_generation_id: ActivePointer::load(&home)?.map(|a| a.generation_id),
            summary: "无未决联合升级事务".into(),
        });
    }

    let mut state = read_json_file(&state_path)?;
    let txn_id = state["transactionId"]
        .as_str()
        .unwrap_or("unknown")
        .to_owned();
    let phase = state["phase"].as_str().unwrap_or("unknown").to_owned();
    let from_gen = state["fromGenerationId"].as_str().map(str::to_owned);
    let to_gen = state["toGenerationId"].as_str().map(str::to_owned);

    // Breakpoint 6: `active.json` already committed this exact transaction => finish result & cleanup.
    match ActivePointer::load(&home) {
        Ok(Some(active))
            if active.transaction_id == txn_id
                && to_gen.as_deref() == Some(active.generation_id.as_str()) =>
        {
            let dsh_ver = resolve_managed_runtime(&home, None)?.runtime.version;
            let mut unverified = vec!["real_business_im_and_model".to_owned()];
            if active.pending_first_start_verification {
                unverified.push("live_runtime_start".into());
            }
            finalize_committed_result(&home, &state, &dsh_ver, &unverified)?;
            let _ = fs::remove_dir_all(&t_dir);
            return Ok(SwitchResult {
                status: "committed".into(),
                transaction_id: txn_id,
                effective_generation_id: Some(active.generation_id),
                summary: "活动指针已提交目标代，已补写维护结果并清理事务（未重复切换）".into(),
            });
        }
        Err(corrupt_err) => {
            // Breakpoint 7: corrupt active pointer => never guess or fall back to global DSH.
            let msg = format!(
                "活动指针 active.json 损坏或摘要矛盾（{corrupt_err}），禁止猜测或回退到全局 DSH；已保留恢复材料等待人工处置"
            );
            return enter_needs_attention(&home, &mut state, &txn_id, &msg);
        }
        Ok(active)
            if state["maintenance"] == true
                && active.as_ref().map(|a| &a.generation_id) != from_gen.as_ref() =>
        {
            return enter_needs_attention(
                &home,
                &mut state,
                &txn_id,
                "恢复时活动代与事务不一致，拒绝移动 Profile",
            )
        }
        _ => {}
    }

    // Breakpoint 1: planned / prepared only.
    if matches!(phase.as_str(), "planned" | "prepared") {
        let _ = fs::remove_dir_all(&t_dir);
        return Ok(SwitchResult {
            status: "rolled_back".into(),
            transaction_id: txn_id,
            effective_generation_id: from_gen,
            summary: "仅完成准备阶段，原服务与活动指针未受影响".into(),
        });
    }

    // Check whether candidate touched real data (Section 7.1).
    let data_touched =
        state["dataTouched"].as_bool().unwrap_or(false) || data_touched_path(&home).exists();
    let candidate_launched =
        state["candidateLaunched"].as_bool().unwrap_or(false) || data_touched_path(&home).exists();
    let auto_rollback_allowed = state["compatibility"]["allowsAutomaticRollbackAfterDataTouch"]
        .as_bool()
        .unwrap_or(true);

    if state["maintenance"] == true && phase == "restored" {
        service::restart_old(&home, &mut state)?;
    } else if data_touched {
        if state["wasRunning"] == true && state["noSystemd"] != true {
            service::stop(&home)?;
        }
        // Ensure candidate process is stopped before any recovery (single-writer invariant).
        if home.join("run/host.pid").exists() {
            let msg = "候选进程可能仍在运行（run/host.pid 存在），请先确认停止后再执行 --recover";
            return enter_needs_attention(&home, &mut state, &txn_id, msg);
        }
        if candidate_launched && !auto_rollback_allowed {
            let reason = state["compatibility"]["reason"]
                .as_str()
                .unwrap_or("跨代际前向升级候选宿主已启动，可能已升级其他存储域");
            let msg = format!(
                "候选宿主已启动且不具备自动逆向回退保证（{reason}）：仅还原 im_sessions 无法保证旧版宿主安全读取已升级的 workspace/schedule/sessions 存储；已保留回滚材料与 data-backup 等待人工排查或离线备份恢复"
            );
            return enter_needs_attention(&home, &mut state, &txn_id, &msg);
        }
        // Candidate touched real data before failing: quarantine failed candidate profile
        // and restore the pre-upgrade snapshot so the service returns to a usable state.
    }

    // Breakpoints 2, 3, 4, 5 (bidirectional): restore old Profile if it was moved.
    let active_profile = profile_dir(&home);
    let rollback_key = from_gen.as_deref().unwrap_or("initial-legacy");
    let rb_profile = state["rollbackDir"]
        .as_str()
        .map(|d| PathBuf::from(d).join("profile"))
        .unwrap_or_else(|| rollback_dir(&home, rollback_key).join("profile"));

    let old_moved = if state["maintenance"] == true {
        rb_profile.is_dir() && state["oldProfileIdentity"] == profile_identity(&rb_profile)?
    } else {
        state["oldProfileMoved"] == true || rb_profile.is_dir()
    };

    if state["maintenance"] == true
        && state["oldProfileIdentity"].is_array()
        && !old_moved
        && profile_identity(&active_profile).ok().as_ref() != Some(&state["oldProfileIdentity"])
    {
        return enter_needs_attention(
            &home,
            &mut state,
            &txn_id,
            "无法核实旧 Profile 身份，保留恢复材料",
        );
    }
    if old_moved && rb_profile.is_dir() {
        if home.join("run/host.pid").exists() {
            return Err("仍有写入者，拒绝恢复 Profile".into());
        }
        // If a candidate Profile is currently sitting at `profiles/assistant`, quarantine it first.
        if active_profile.exists() {
            let q_profile = if state["kind"] == "explicit-rollback" {
                rollback_dir(&home, to_gen.as_deref().ok_or("缺少回滚代")?).join("profile")
            } else {
                quarantine_root(&home)
                    .join(format!("failed-{txn_id}"))
                    .join("profile")
            };
            fs::create_dir_all(q_profile.parent().unwrap()).map_err(|e| e.to_string())?;
            if q_profile.exists() {
                return Err("恢复目标已存在，拒绝覆盖".into());
            }
            fs::rename(&active_profile, &q_profile)
                .map_err(|e| format!("隔离失败候选 Profile 失败：{e}"))?;
        }
        fs::rename(&rb_profile, &active_profile)
            .map_err(|e| format!("从回滚目录恢复旧 Profile 失败：{e}"))?;
        if let Some(p) = active_profile.parent() {
            sync_dir(p)?;
        }
    }

    // Verify restored old generation is intact (when managed).
    if let Some(ref fg) = from_gen {
        if let Err(err) = resolve_managed_runtime(&home, Some(fg)) {
            let msg = format!(
                "已还原旧 Profile，但旧代 {fg} 运行时或工具链核验失败（{err}），禁止回退到全局 DSH；请人工修复"
            );
            return enter_needs_attention(&home, &mut state, &txn_id, &msg);
        }
    }

    // Restore pre-migration data files if automatic migration touched user data before failure.
    restore_migrated_data(&home, &state)?;

    if state["maintenance"] == true && state["noSystemd"] != true && phase != "restored" {
        service::restart_old(&home, &mut state)?;
    }
    let summary = if data_touched {
        "候选已接触数据但为双向兼容：已隔离候选并恢复旧组合（保留新增业务记录）".to_owned()
    } else {
        "已离线恢复旧组合，原活动指针与用户数据未受损".to_owned()
    };

    let summary = format!(
        "{}{}",
        state["failure"]
            .as_str()
            .map(|e| format!("{e}；"))
            .unwrap_or_default(),
        summary
    );
    write_private_upgrade_result(
        &home,
        "rolled_back",
        state["planId"].as_str(),
        from_gen.as_deref(),
        to_gen.as_deref(),
        from_gen.as_deref(),
        state["runtimeId"].as_str(),
        &summary,
        if data_touched {
            "bidirectional_program_rollback_preserving_data"
        } else {
            "pre_data_touch_full_restore"
        },
        &[],
    )?;

    let _ = fs::remove_dir_all(&t_dir);
    Ok(SwitchResult {
        status: "rolled_back".into(),
        transaction_id: txn_id,
        effective_generation_id: from_gen,
        summary,
    })
}

fn fail_and_recover(home: &Path, _txn_id: &str, reason: &str) -> Result<SwitchResult, String> {
    let mut rec = recover_transaction_locked(home)?;
    if !rec.summary.starts_with(reason) {
        rec.summary = format!("{reason}；{}", rec.summary);
    }
    Ok(rec)
}

fn enter_needs_attention(
    home: &Path,
    state: &mut Value,
    txn_id: &str,
    reason: &str,
) -> Result<SwitchResult, String> {
    state["phase"] = json!("needs_attention");
    state["lastError"] = json!(reason);
    atomic_write_json(&txn_state_path(home), state, 0o600)?;

    write_private_upgrade_result(
        home,
        "needs_attention",
        state["planId"].as_str(),
        state["fromGenerationId"].as_str(),
        state["toGenerationId"].as_str(),
        None,
        state["runtimeId"].as_str(),
        reason,
        "preserved_for_manual_intervention",
        &["manual_data_and_runtime_audit"],
    )?;

    Ok(SwitchResult {
        status: "needs_attention".into(),
        transaction_id: txn_id.to_owned(),
        effective_generation_id: None,
        summary: reason.to_owned(),
    })
}

/// Explicit downgrade (`dsh-assistant upgrade --rollback [--to-generation <genId>]`).
/// Never edits `active.json` directly: creates a reverse maintenance transaction after
/// re-verifying target generation, toolchain, and directional compatibility.
pub fn execute_rollback(
    home: &Path,
    target_gen_override: Option<&str>,
    no_systemd: bool,
) -> Result<SwitchResult, String> {
    check_conflicting_dsh_overrides(home, None)?;
    let _guard = UpgradeLock::acquire_exclusive(home)?;
    let home = home
        .canonicalize()
        .map_err(|e| format!("无法解析实例根 {}：{e}", home.display()))?;

    if has_pending_private_txn(&home) {
        return Err("存在未结束的升级事务，请先执行 dsh-assistant upgrade --recover".into());
    }

    let active = ActivePointer::load(&home)?
        .ok_or("当前实例尚未初始化私有运行时（缺少 run/active.json），无法执行代际回滚")?;
    let current_resolved = resolve_managed_runtime(&home, None)?;

    let target_gen = match target_gen_override {
        Some(g) => {
            if !is_valid_id(g) {
                return Err(format!("无效的目标 generationId：{g}"));
            }
            g.to_owned()
        }
        None => active.previous_generation_id.clone().ok_or(
            "active.json 未记录可用的上一代 previousGenerationId，请用 --to-generation 显式指定",
        )?,
    };
    if target_gen == active.generation_id {
        return Err(format!("目标代 {target_gen} 已是当前活动代"));
    }

    // Verify target generation manifest, private runtime, and rollback profile material.
    let target_manifest_path = generation_manifest_path(&home, &target_gen);
    let target_manifest_digest = sha256_file(&target_manifest_path)?;
    let target_resolved = resolve_managed_runtime(&home, Some(&target_gen))?;
    let rb_profile = rollback_dir(&home, &target_gen).join("profile");
    if !rb_profile.is_dir() {
        return Err(format!(
            "目标旧代 {target_gen} 缺少离线 Profile 恢复材料（{}），无法执行回滚",
            rb_profile.display()
        ));
    }
    let record = read_json_file(&rollback_dir(&home, &target_gen).join("rollback.json"))?;
    if record["generationId"] != target_gen {
        return Err("回滚记录不属于目标代".into());
    }
    // DSH 首次启动或 doctor 会生成 cordis.yml，实际停机快照才是恢复依据。
    let actual = super::hash::sha256_dir(&rb_profile, true)?;
    if let Some(saved) = record["profileDigest"].as_str() {
        if saved != actual {
            return Err("回滚材料与停机快照不匹配，拒绝切换".into());
        }
    } else {
        let original = target_resolved.manifest["profile"]["managedDigest"]
            .as_str()
            .ok_or("旧清单缺少 Profile 摘要")?;
        if original != actual {
            let config = rb_profile.join("cordis.yml");
            let current = profile_dir(&home).join("cordis.yml");
            if !config.is_file()
                || config.is_symlink()
                || current.is_symlink()
                || sha256_file(&config)? != sha256_file(&current)?
                || super::hash::directory_digest(&rb_profile, true, true)? != original
            {
                return Err("回滚材料与原部署不匹配，拒绝切换".into());
            }
        }
    }

    let compat = evaluate_compatibility(
        Some(&current_resolved.runtime.version),
        &target_resolved.runtime.version,
        None,
    );
    if compat["allowsActivation"] != true {
        let im_v2 = home.join("storages/im_sessions.json").is_file()
            && read_json_file(&home.join("storages/im_sessions.json"))
                .ok()
                .and_then(|v| v["unit"]["version"].as_u64())
                .is_some_and(|ver| ver >= 2);
        let detail = if im_v2 {
            format!(
                "拒绝将实例从 DSH {} 降级回 {}（目标代 {}）：当前 storages/im_sessions.json 已升级至 v2 且升级事务备份已清理，旧宿主无法读取 v2 存储；如需降级请使用升级前离线备份执行 restore",
                current_resolved.runtime.version, target_resolved.runtime.version, target_gen
            )
        } else {
            format!(
                "拒绝将实例从 DSH {} 降级回 {}（目标代 {}）：{}；如需降级请使用升级前离线备份执行 restore",
                current_resolved.runtime.version,
                target_resolved.runtime.version,
                target_gen,
                compat["reason"].as_str().unwrap_or("跨代际存储不兼容")
            )
        };
        return Err(detail);
    }

    crate::upgrade_transaction::require_clear_transaction(&home)?;
    if target_gen == active.generation_id {
        return Err("目标已是活动代".into());
    }
    let plan = json!({
        "fromGenerationId":active.generation_id,
        "targetGenerationId":target_gen,
        "targetManifestDigest":target_manifest_digest,
        "runtimeId":target_resolved.runtime.runtime_id,
        "compatibility":compat,
        "userConfigFingerprint":compute_user_config_fingerprint(&home)?
    });
    apply(
        &home,
        &plan,
        rb_profile,
        &SwitchOptions {
            no_systemd,
            ..Default::default()
        },
    )
}

fn verify_same_filesystem(a: &Path, b: &Path) -> Result<(), String> {
    let dev_a = fs::metadata(a)
        .map_err(|e| format!("无法读取 {} 文件系统信息：{e}", a.display()))?
        .dev();
    let dev_b = fs::metadata(b)
        .map_err(|e| format!("无法读取 {} 文件系统信息：{e}", b.display()))?
        .dev();
    if dev_a != dev_b {
        return Err(format!(
            "候选目录 {} 与实例根 {} 位于不同文件系统，停机阶段禁止跨设备重命名；请将候选准备在同一文件系统下",
            a.display(),
            b.display()
        ));
    }
    Ok(())
}

fn finalize_committed_result(
    home: &Path,
    state: &Value,
    to_dsh_version: &str,
    unverified_items: &[String],
) -> Result<(), String> {
    // Sync channel.json display fields from the newly committed generation manifest.
    {
        let resolved = resolve_managed_runtime(home, None)?;
        if state["maintenance"] == true {
            repo::publish(home, &state["repoBefore"])?;
            if let Some(id) = state["planId"].as_str() {
                let path = plan_dir(home, id).join("plan.json");
                let mut plan = read_json_file(&path)?;
                plan["status"] = json!("consumed");
                plan["consumedByTxn"] = state["transactionId"].clone();
                atomic_write_json(&path, &plan, 0o600)?;
            }
        }
        let mut ch = channel::load_state(home);
        let assistant = &resolved.manifest["assistant"];
        ch.current_version = assistant["tag"].as_str().map(str::to_owned);
        ch.current_commit = assistant["commit"].as_str().map(str::to_owned);
        ch.current_sha256 = assistant["tarballSha256"].as_str().map(str::to_owned);
        channel::save_state(home, &ch)?;
    }

    let unverified_refs: Vec<&str> = unverified_items.iter().map(String::as_str).collect();
    write_private_upgrade_result(
        home,
        "committed",
        state["planId"].as_str(),
        state["fromGenerationId"].as_str(),
        state["toGenerationId"].as_str(),
        state["toGenerationId"].as_str(),
        state["runtimeId"].as_str(),
        &format!(
            "联合切换已提交至 {}（DSH {to_dsh_version}）",
            state["toGenerationId"].as_str().unwrap_or("")
        ),
        "committed",
        &unverified_refs,
    )
}

#[allow(clippy::too_many_arguments)]
fn write_private_upgrade_result(
    home: &Path,
    status: &str,
    plan_id: Option<&str>,
    from_gen: Option<&str>,
    to_gen: Option<&str>,
    effective_gen: Option<&str>,
    runtime_id: Option<&str>,
    summary: &str,
    recovery_scope: &str,
    unverified_items: &[&str],
) -> Result<(), String> {
    let state = read_json_file(&txn_state_path(home)).unwrap_or(Value::Null);
    let payload = json!({
        "schemaVersion": SCHEMA_VERSION,
        "logPath":state["logPath"],
        "phase":state["failurePhase"],
        "toDshVersion":effective_gen.and_then(|g|read_json_file(&generation_manifest_path(home,g)).ok()).map(|m|m["runtime"]["version"].clone()),
        "status": status,
        "planId": plan_id,
        "fromGenerationId": from_gen,
        "previousEffectiveCommit": from_gen.and_then(|g| read_json_file(&generation_manifest_path(home,g)).ok()).map(|m| m["assistant"]["commit"].clone()),
        "toGenerationId": to_gen,
        "effectiveGenerationId": effective_gen,
        "runtimeId":effective_gen.and_then(|g|read_json_file(&generation_manifest_path(home,g)).ok()).map(|m|m["runtime"]["id"].clone()).unwrap_or_else(||json!(runtime_id)),
        "effectiveAppCommit":effective_gen.and_then(|g|read_json_file(&generation_manifest_path(home,g)).ok()).map(|m|m["assistant"]["commit"].clone()),
        "summary": summary,
        "recoveryScope": recovery_scope,
        "unverifiedItems": unverified_items,
        "finishedAt": now_secs()?,
    });
    atomic_write_json(&home.join("run/upgrade-result.json"), &payload, 0o600)
}

pub fn record_unchanged(r: &super::resolver::ResolvedInstance) -> Result<(), String> {
    if let Ok(log) = std::env::var("DSH_ASSISTANT_UPGRADE_LOG") {
        atomic_write_json(
            &r.home.join("run/upgrade-result.json"),
            &json!({
                "status":"skipped","logPath":log,"effectiveGenerationId":r.generation_id,
                "effectiveAppCommit":r.manifest["assistant"]["commit"],
                "toDshVersion":r.runtime.version,"summary":"已是目标代","finishedAt":now_secs()?
            }),
            0o600,
        )?;
    }
    Ok(())
}


// 独立维护单元可能在创建事务前退出。只写本次请求的旁路回执，保留上次已提交结果。
pub fn record_preflight_failure(home: &Path) -> Result<(), String> {
    let Ok(log) = std::env::var("DSH_ASSISTANT_UPGRADE_LOG") else { return Ok(()) };
    let notice = read_json_file(&home.join("run/upgrade-notice.json"))?;
    let id = notice["id"].as_str().ok_or("缺少维护请求编号")?;
    if id.len() != 24 || !id.bytes().all(|b| b.is_ascii_hexdigit())
        || home.join(format!("logs/upgrade-{id}.log")) != Path::new(&log)
        || txn_dir(home).exists()
    {
        return Ok(());
    }
    atomic_write_json(&home.join(format!("logs/upgrade-{id}.result.json")),
        &json!({"status":"failed","logPath":log,"phase":"preflight"}), 0o600)
}

fn collect_relative_files(root: &Path, dir: &Path, out: &mut Vec<PathBuf>) -> Result<(), String> {
    let entries = fs::read_dir(dir)
        .map_err(|e| format!("无法读取迁移输出目录 {}：{e}", dir.display()))?;
    for entry in entries {
        let entry = entry.map_err(|e| e.to_string())?;
        let path = entry.path();
        if path.is_dir() {
            collect_relative_files(root, &path, out)?;
        } else if path.is_file() {
            let rel = path
                .strip_prefix(root)
                .map_err(|e| e.to_string())?
                .to_path_buf();
            out.push(rel);
        }
    }
    Ok(())
}

fn atomic_copy_file(src: &Path, dst: &Path, mode: u32) -> Result<(), String> {
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("无法创建目录 {}：{e}", parent.display()))?;
    }
    let data = fs::read(src).map_err(|e| format!("读取 {} 失败：{e}", src.display()))?;
    let tmp = dst.with_extension(format!("mig-tmp-{}", std::process::id()));
    fs::write(&tmp, &data).map_err(|e| format!("写入临时文件 {} 失败：{e}", tmp.display()))?;
    let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(mode));
    fs::rename(&tmp, dst).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("原子替换 {} 失败：{e}", dst.display())
    })?;
    if let Some(parent) = dst.parent() {
        let _ = sync_dir(parent);
    }
    Ok(())
}

/// Automatically migrates `storages/im_sessions.json` from v1 to v2 during the offline
/// maintenance window when upgrading to DSH >= 0.4.0. Backs up all overwritten files
/// under `run/upgrade-transaction/data-backup` so rollback restores v1 cleanly.
pub(crate) fn maybe_migrate_im_sessions(
    home: &Path,
    target: &super::resolver::ResolvedInstance,
    state: &mut Value,
    txn_id: &str,
) -> Result<(), String> {
    if !dsh_requires_im_sessions_v2(&target.runtime.version) {
        return Ok(());
    }
    let im_sessions_path = home.join("storages/im_sessions.json");
    if !im_sessions_path.is_file() {
        return Ok(());
    }
    let im_sessions = read_json_file(&im_sessions_path)?;
    if im_sessions["unit"]["version"].as_u64() != Some(1) {
        return Ok(());
    }

    let art = target
        .artifact_dir
        .as_ref()
        .ok_or("缺少目标助手制品，无法执行 im_sessions 自动迁移")?;
    let t_dir = txn_dir(home);
    fs::create_dir_all(&t_dir)
        .map_err(|e| format!("无法创建事务目录 {}：{e}", t_dir.display()))?;
    let tmp_out = t_dir.join(format!("migrate-out-{txn_id}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&tmp_out);
    fs::DirBuilder::new()
        .mode(0o700)
        .create(&tmp_out)
        .map_err(|e| format!("创建迁移临时目录失败：{e}"))?;

    let rc4_script = art.join("deploy/migrate-rc4-snapshot.mjs");
    let simple_script = art.join("deploy/migrate-im-sessions.mjs");
    let output = if home.join("assistant/role-sessions.json").is_file() && rc4_script.is_file() {
        Command::new(&target.runtime.node)
            .arg(&rc4_script)
            .arg(home)
            .arg("--output-dir")
            .arg(&tmp_out)
            .output()
            .map_err(|e| format!("启动 im_sessions 迁移脚本失败：{e}"))?
    } else if simple_script.is_file() {
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(tmp_out.join("storages"))
            .map_err(|e| format!("创建迁移临时目录失败：{e}"))?;
        Command::new(&target.runtime.node)
            .arg(&simple_script)
            .arg(home.join("storages"))
            .arg("--output")
            .arg(tmp_out.join("storages/im_sessions.json"))
            .output()
            .map_err(|e| format!("启动 im_sessions 迁移脚本失败：{e}"))?
    } else {
        let _ = fs::remove_dir_all(&tmp_out);
        return Err("目标制品缺少 im_sessions 迁移脚本，无法自动迁移 v1 存储".into());
    };

    if !output.status.success() {
        let _ = fs::remove_dir_all(&tmp_out);
        let detail = String::from_utf8_lossy(&output.stderr).trim().to_owned();
        return Err(format!(
            "im_sessions v1→v2 自动迁移失败：{}",
            if detail.is_empty() {
                "迁移脚本返回非零退出码"
            } else {
                &detail
            }
        ));
    }

    let mut rel_files: Vec<PathBuf> = Vec::new();
    collect_relative_files(&tmp_out, &tmp_out, &mut rel_files)?;
    rel_files.sort();
    if rel_files.is_empty() {
        let _ = fs::remove_dir_all(&tmp_out);
        return Ok(());
    }

    let backup_dir = txn_dir(home).join("data-backup");
    let mut overwritten: Vec<String> = Vec::new();
    let mut created: Vec<String> = Vec::new();
    let mut created_dir_set: BTreeSet<PathBuf> = BTreeSet::new();

    for rel in &rel_files {
        let dst = home.join(rel);
        let rel_str = rel.to_string_lossy().into_owned();
        if dst.is_file() {
            atomic_copy_file(&dst, &backup_dir.join(rel), 0o600)?;
            overwritten.push(rel_str);
        } else {
            created.push(rel_str);
            let mut ancestor = rel.parent();
            while let Some(dir) = ancestor {
                if dir.as_os_str().is_empty() {
                    break;
                }
                if !home.join(dir).exists() {
                    created_dir_set.insert(dir.to_path_buf());
                }
                ancestor = dir.parent();
            }
        }
    }

    // Sort newly created directories deepest-first so rollback removes child dirs before parents.
    let mut created_dirs_vec: Vec<PathBuf> = created_dir_set.into_iter().collect();
    created_dirs_vec.sort_by(|a, b| {
        b.components()
            .count()
            .cmp(&a.components().count())
            .then_with(|| a.cmp(b))
    });
    let created_dirs: Vec<String> = created_dirs_vec
        .into_iter()
        .map(|p| p.to_string_lossy().into_owned())
        .collect();

    // Record backup metadata before mutating any live data files.
    state["dataBackupDir"] = json!(backup_dir.to_string_lossy());
    state["migratedOverwrittenFiles"] = json!(overwritten);
    state["migratedCreatedFiles"] = json!(created);
    state["migratedCreatedDirs"] = json!(created_dirs);
    state["dataTouched"] = json!(true);
    atomic_write_json(&txn_state_path(home), state, 0o600)?;

    for rel in &rel_files {
        atomic_copy_file(&tmp_out.join(rel), &home.join(rel), 0o600)?;
    }
    let _ = fs::remove_dir_all(&tmp_out);
    Ok(())
}

fn is_safe_relative_path(rel: &Path) -> bool {
    !rel.as_os_str().is_empty()
        && rel.is_relative()
        && rel
            .components()
            .all(|c| matches!(c, Component::Normal(_)))
}

fn is_protected_migration_dir(rel: &Path) -> bool {
    matches!(
        rel.to_str(),
        Some("" | "storages" | "assistant" | "memory" | "memory/agents")
    )
}

fn restore_migrated_data(home: &Path, state: &Value) -> Result<(), String> {
    let Some(backup_str) = state["dataBackupDir"].as_str() else {
        return Ok(());
    };
    let backup_dir = PathBuf::from(backup_str);
    if let Some(overwritten) = state["migratedOverwrittenFiles"].as_array() {
        for item in overwritten {
            if let Some(rel) = item.as_str() {
                let rel_path = Path::new(rel);
                if !is_safe_relative_path(rel_path) {
                    continue;
                }
                let src = backup_dir.join(rel_path);
                if src.is_file() {
                    atomic_copy_file(&src, &home.join(rel_path), 0o600)?;
                }
            }
        }
    }
    if let Some(created) = state["migratedCreatedFiles"].as_array() {
        for item in created {
            if let Some(rel) = item.as_str() {
                let rel_path = Path::new(rel);
                if is_safe_relative_path(rel_path) {
                    let _ = fs::remove_file(home.join(rel_path));
                }
            }
        }
    }
    if let Some(created_dirs) = state["migratedCreatedDirs"].as_array() {
        let mut dirs: Vec<PathBuf> = created_dirs
            .iter()
            .filter_map(Value::as_str)
            .map(PathBuf::from)
            .filter(|p| is_safe_relative_path(p) && !is_protected_migration_dir(p))
            .collect();
        dirs.sort_by(|a, b| {
            b.components()
                .count()
                .cmp(&a.components().count())
                .then_with(|| a.cmp(b))
        });
        for rel_dir in dirs {
            let _ = fs::remove_dir(home.join(rel_dir));
        }
    } else if let Some(created) = state["migratedCreatedFiles"].as_array() {
        // Fallback for older transaction state files lacking `migratedCreatedDirs`:
        // prune newly emptied parent directories without crossing protected roots.
        for item in created {
            if let Some(rel) = item.as_str() {
                let rel_path = Path::new(rel);
                if !is_safe_relative_path(rel_path) {
                    continue;
                }
                let mut cur = rel_path.parent();
                while let Some(dir) = cur {
                    if !is_safe_relative_path(dir) || is_protected_migration_dir(dir) {
                        break;
                    }
                    if fs::remove_dir(home.join(dir)).is_err() {
                        break;
                    }
                    cur = dir.parent();
                }
            }
        }
    }
    Ok(())
}
