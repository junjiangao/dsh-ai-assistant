use super::gc::{analyze_gc, apply_gc, purge_quarantine};
use super::hash::{compute_generation_id, compute_runtime_id, sha256_file};
use super::model::{
    active_pointer_path, atomic_write_json, evaluate_compatibility, generation_manifest_path,
    now_ms, now_secs, plan_dir, profile_dir, release_dir, rollback_dir, runtime_dir,
    ActivePointer, CLI_PROTOCOL_VERSION, SCHEMA_VERSION,
};
use super::prepare::{
    check_space_budget, compute_user_config_fingerprint, prepare_upgrade, validate_compatibility_evidence,
    verify_plan_binding, verify_profile_movability, PrepareRequest,
};
use super::resolver::{
    check_conflicting_dsh_overrides, legacy_inventory, resolve_managed_runtime,
};
use super::runtime_store::{probe_toolchain, verify_runtime_dir};
use super::switch::{
    arm_candidate_launch, execute_plan_switch, execute_rollback, recover_transaction,
    validate_runtime_heartbeat, SwitchOptions,
};
use serde_json::{json, Value};
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

static COUNTER: AtomicU64 = AtomicU64::new(0);

#[test]
fn compatibility_evidence_must_match_both_dsh_versions() {
    let evidence = json!({
        "fromDsh": "0.3.0-rc.4",
        "toDsh": "0.4.0-alpha.1",
        "workspaceRegistry": "reversible"
    });
    assert!(validate_compatibility_evidence(
        Some(&evidence), Some("0.3.0-rc.4"), "0.4.0-alpha.1"
    ).is_ok());
    assert!(validate_compatibility_evidence(
        Some(&evidence), Some("0.3.0-rc.3"), "0.4.0-alpha.1"
    ).is_err());
    assert!(validate_compatibility_evidence(
        Some(&evidence), Some("0.3.0-rc.4"), "0.4.0-alpha.2"
    ).is_err());
    assert!(validate_compatibility_evidence(Some(&evidence), None, "0.4.0-alpha.1").is_err());
}

fn temp_dir(label: &str) -> PathBuf {
    let n = COUNTER.fetch_add(1, Ordering::SeqCst);
    let dir = std::env::temp_dir().join(format!(
        "dsh-priv-rt-{label}-{}-{n}",
        std::process::id()
    ));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

/// Creates a fake executable `node` script that reports a fixed version & ABI and handles `--version`.
fn create_fake_node(dir: &Path, abi: &str) -> PathBuf {
    let bin = dir.join(format!("fake-node-{abi}"));
    let script = format!(
        "#!/bin/sh\nif [ \"$1\" = \"-e\" ]; then\n  printf 'v22.14.0\\n{abi}'\n  exit 0\nfi\nexec \"$@\"\n"
    );
    fs::write(&bin, script).unwrap();
    fs::set_permissions(&bin, fs::Permissions::from_mode(0o755)).unwrap();
    bin
}

fn create_fake_pnpm(dir: &Path) -> PathBuf {
    let bin = dir.join("fake-pnpm");
    fs::write(&bin, "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo '10.6.0'; exit 0; fi\nexit 0\n").unwrap();
    fs::set_permissions(&bin, fs::Permissions::from_mode(0o755)).unwrap();
    bin
}

/// Seeds a verified private runtime directory under `<home>/runtimes/<runtimeId>/` completely offline.
fn seed_verified_runtime(home: &Path, version: &str, node: &Path, pnpm: &Path, abi: &str) -> (String, PathBuf) {
    let lock_content = format!("lockfileVersion: '9.0'\n# {version}\n");
    let pkg_json = json!({
        "name": "@deepseek-ai/dsh",
        "version": version,
        "bin": { "dsh": "./bin/dsh.mjs" }
    });
    let tmp_lock = home.join(format!(".seed-lock-{version}"));
    fs::write(&tmp_lock, &lock_content).unwrap();
    let lock_digest = sha256_file(&tmp_lock).unwrap();
    let _ = fs::remove_file(&tmp_lock);

    let rt_id = compute_runtime_id(
        "@deepseek-ai/dsh",
        version,
        "sha512-offline",
        &lock_digest,
        std::env::consts::OS,
        std::env::consts::ARCH,
        abi,
        "{}",
    );
    let rt_dir = runtime_dir(home, &rt_id);
    let pkg_dir = rt_dir.join("node_modules/@deepseek-ai/dsh");
    fs::create_dir_all(pkg_dir.join("bin")).unwrap();
    fs::write(rt_dir.join("pnpm-lock.yaml"), &lock_content).unwrap();
    atomic_write_json(&pkg_dir.join("package.json"), &pkg_json, 0o644).unwrap();
    let entry = pkg_dir.join("bin/dsh.mjs");
    fs::write(&entry, format!("#!/bin/sh\necho '{version}'\n")).unwrap();
    fs::set_permissions(&entry, fs::Permissions::from_mode(0o755)).unwrap();

    let record = json!({
        "schemaVersion": SCHEMA_VERSION,
        "status": "verified",
        "runtimeId": rt_id,
        "package": "@deepseek-ai/dsh",
        "version": version,
        "integrity": "sha512-offline",
        "lockDigest": lock_digest,
        "entry": "node_modules/@deepseek-ai/dsh/bin/dsh.mjs",
        "node": node.to_string_lossy(),
        "nodeVersion": "v22.14.0",
        "nodeAbi": abi,
        "pnpm": pnpm.to_string_lossy(),
        "pnpmVersion": "10.6.0",
        "os": std::env::consts::OS,
        "arch": std::env::consts::ARCH,
        "buildOptions": "{}",
        "webVersion": version,
        "baseVersion": version,
        "presetCheckPassed": true,
        "verifiedAt": now_secs().unwrap(),
    });
    atomic_write_json(&rt_dir.join("runtime.json"), &record, 0o644).unwrap();
    (rt_id, entry.canonicalize().unwrap())
}

/// Seeds a minimal fake assistant repo checkout with `deploy/gen-preset.mjs`.
fn seed_fake_repo(dir: &Path, dsh_baseline: &str, marker: &str) {
    fs::create_dir_all(dir.join("deploy")).unwrap();
    fs::create_dir_all(dir.join("packages/assistant-core-bundle")).unwrap();
    fs::create_dir_all(dir.join("packages/assistant-bundle")).unwrap();
    fs::write(
        dir.join("deploy/gen-preset.mjs"),
        format!("const BASELINE_VERSION = '{dsh_baseline}';\n// {marker}\n"),
    )
    .unwrap();
    atomic_write_json(
        &dir.join("packages/assistant-core-bundle/package.json"),
        &json!({ "name": "@junjiangao/assistant-core-bundle", "version": "0.1.0", "marker": marker }),
        0o644,
    )
    .unwrap();
    atomic_write_json(
        &dir.join("packages/assistant-bundle/package.json"),
        &json!({ "name": "@junjiangao/assistant-bundle", "version": "0.1.0", "marker": marker }),
        0o644,
    )
    .unwrap();
}

/// Seeds a complete active generation (manifest + active.json + formal profile + artifact).
fn seed_active_generation(
    home: &Path,
    rt_id: &str,
    dsh_version: &str,
    node: &Path,
    pnpm: &Path,
    abi: &str,
    artifact_id: &str,
) -> (String, String) {
    let art_dir = release_dir(home, artifact_id);
    fs::create_dir_all(&art_dir).unwrap();
    atomic_write_json(
        &art_dir.join("artifact.json"),
        &json!({ "schemaVersion": 1, "artifactId": artifact_id, "dshBaseline": dsh_version }),
        0o644,
    )
    .unwrap();

    let prof = profile_dir(home);
    fs::create_dir_all(&prof).unwrap();
    atomic_write_json(
        &prof.join("package.json"),
        &json!({
            "name": "dsh-profile-assistant",
            "dependencies": {
                "@deepseek-ai/dsh-im-bundle": dsh_version,
                "@junjiangao/assistant-core-bundle": format!("file:{}", art_dir.display())
            }
        }),
        0o644,
    )
    .unwrap();
    fs::write(prof.join("cordis.patch.yml"), "# user config v1\n").unwrap();

    let rt = verify_runtime_dir(home, rt_id, Some(dsh_version), None, Some(node)).unwrap();
    let gen_id = compute_generation_id(artifact_id, rt_id, "full", dsh_version, "pl1", "pm1", "ep1");
    let manifest = json!({
        "schemaVersion": SCHEMA_VERSION,
        "generationId": gen_id,
        "minCliProtocol": CLI_PROTOCOL_VERSION,
        "assistant": { "kind": "local", "artifactId": artifact_id },
        "runtime": {
            "id": rt_id,
            "package": "@deepseek-ai/dsh",
            "version": dsh_version,
            "lockDigest": rt.lock_digest,
            "entry": rt.relative_entry,
        },
        "profile": {
            "name": "assistant",
            "bundle": "full",
            "imBundle": dsh_version,
        },
        "tools": {
            "node": node.to_string_lossy(),
            "nodeAbi": abi,
            "pnpm": pnpm.to_string_lossy(),
        },
        "compatibility": { "from": Value::Null, "class": "bidirectional", "evidence": [] },
    });
    let m_path = generation_manifest_path(home, &gen_id);
    atomic_write_json(&m_path, &manifest, 0o644).unwrap();
    let m_digest = sha256_file(&m_path).unwrap();

    let active = ActivePointer {
        schema_version: SCHEMA_VERSION,
        transaction_id: "txn-init".into(),
        generation_id: gen_id.clone(),
        manifest_digest: m_digest.clone(),
        previous_generation_id: None,
        committed_at: now_secs().unwrap(),
        pending_first_start_verification: false,
    };
    active.save_atomic(home).unwrap();
    (gen_id, m_digest)
}

#[test]
fn a01_coexistence_corruption_rejection_and_no_dsh_bin_override() {
    let root = temp_dir("a01");
    let home = root.join("home");
    fs::create_dir_all(&home).unwrap();
    let node = create_fake_node(&root, "127");
    let pnpm = create_fake_pnpm(&root);

    let (rt_rc2, _) = seed_verified_runtime(&home, "0.3.0-rc.2", &node, &pnpm, "127");
    let (rt_rc4, _) = seed_verified_runtime(&home, "0.3.0-rc.4", &node, &pnpm, "127");
    assert_ne!(rt_rc2, rt_rc4);

    let (gen1, _) = seed_active_generation(&home, &rt_rc2, "0.3.0-rc.2", &node, &pnpm, "127", "art-v1");
    let resolved = resolve_managed_runtime(&home, None).unwrap();
    assert_eq!(resolved.generation_id, gen1);
    assert_eq!(resolved.runtime.version, "0.3.0-rc.2");

    // Managed instance rejects explicit --dsh-bin override (never falls back to global/PATH).
    let err = check_conflicting_dsh_overrides(&home, Some(Path::new("/usr/local/bin/dsh"))).unwrap_err();
    assert!(err.contains("--dsh-bin"), "unexpected error: {err}");

    // Corrupting pnpm-lock.yaml causes immediate failure with no PATH fallback.
    fs::write(runtime_dir(&home, &rt_rc2).join("pnpm-lock.yaml"), "tampered").unwrap();
    let corrupt_err = resolve_managed_runtime(&home, None).unwrap_err();
    assert!(corrupt_err.contains("篡改或损坏"), "unexpected error: {corrupt_err}");

    // Meanwhile rc4 runtime remains completely intact.
    assert!(verify_runtime_dir(&home, &rt_rc4, Some("0.3.0-rc.4"), None, Some(&node)).is_ok());
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn a02_a03_a04_a05_prepare_drift_offline_switch_and_rollback() {
    let root = temp_dir("a02-a05");
    let home = root.join("home");
    fs::create_dir_all(&home).unwrap();
    let node = create_fake_node(&root, "127");
    let pnpm = create_fake_pnpm(&root);

    let (rt_rc4, _) = seed_verified_runtime(&home, "0.3.0-rc.4", &node, &pnpm, "127");
    let (gen1, _) = seed_active_generation(&home, &rt_rc4, "0.3.0-rc.4", &node, &pnpm, "127", "art-v1");

    // Seed user data that must survive switch and rollback (A08).
    fs::create_dir_all(home.join("sessions/s1")).unwrap();
    fs::write(home.join("sessions/s1/log.jsonl"), "{\"msg\":\"initial\"}\n").unwrap();

    // A04: Space budget check fails when required exceeds available.
    assert!(check_space_budget(&home, u64::MAX).is_err());

    // A04: --no-upgrade-dsh rejects a different DSH version even if that runtime is cached!
    let (_rt_rc5, _) = seed_verified_runtime(&home, "0.3.0-rc.5", &node, &pnpm, "127");
    let repo_rc5 = root.join("repo-rc5");
    seed_fake_repo(&repo_rc5, "0.3.0-rc.5", "v2-rc5");
    let blocked = prepare_upgrade(&PrepareRequest {
        home: home.clone(),
        source_repo: repo_rc5,
        source_kind: "local".into(),
        tag: None,
        commit: Some("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".into()),
        repo_url: None,
        tarball_sha256: None,
        dirty: false,
        bundle: "full".into(),
        no_upgrade_dsh: true,
        compatibility_evidence: None,
        explicit_node: Some(node.clone()),
        explicit_pnpm: Some(pnpm.clone()),
        plan_ttl_secs: Some(3600),
    });
    assert!(blocked.is_err());
    assert!(blocked.unwrap_err().contains("--no-upgrade-dsh"));
    // Active pointer must be untouched after failed prepare.
    assert_eq!(ActivePointer::load(&home).unwrap().unwrap().generation_id, gen1);

    // A02: Same-DSH assistant upgrade reuses verified rt_rc4 and prepares movable staging profile.
    let repo_v2 = root.join("repo-v2");
    seed_fake_repo(&repo_v2, "0.3.0-rc.4", "v2-same-dsh");
    let prep = prepare_upgrade(&PrepareRequest {
        home: home.clone(),
        source_repo: repo_v2,
        source_kind: "local".into(),
        tag: None,
        commit: Some("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb".into()),
        repo_url: None,
        tarball_sha256: None,
        dirty: false,
        bundle: "full".into(),
        no_upgrade_dsh: true,
        compatibility_evidence: None,
        explicit_node: Some(node.clone()),
        explicit_pnpm: Some(pnpm.clone()),
        plan_ttl_secs: Some(3600),
    })
    .unwrap();
    assert_eq!(prep.plan["runtimeReused"], true);
    assert_eq!(prep.plan["runtimeId"], rt_rc4);
    assert_eq!(prep.plan["compatibility"]["class"], "bidirectional");
    // Prepare must NOT touch active.json.
    assert_eq!(ActivePointer::load(&home).unwrap().unwrap().generation_id, gen1);

    // A05: Modifying user config after prepare causes verify_plan_binding to reject switch!
    fs::write(profile_dir(&home).join("cordis.patch.yml"), "# edited in web UI\n").unwrap();
    let drift_err = verify_plan_binding(&home, &prep.plan_id).unwrap_err();
    assert!(drift_err.contains("用户配置或额外插件变更"), "unexpected: {drift_err}");
    // Restore config so plan matches again.
    fs::write(profile_dir(&home).join("cordis.patch.yml"), "# user config v1\n").unwrap();
    assert!(verify_plan_binding(&home, &prep.plan_id).is_ok());

    // A03 & A09: Offline switch commits active.json atomically and marks pendingFirstStartVerification when stopped.
    let sw = execute_plan_switch(
        &home,
        &prep.plan_id,
        &SwitchOptions {
            no_systemd: true,
            was_running: false,
            allow_unknown_compat: false,
        },
    )
    .unwrap();
    assert_eq!(sw.status, "committed");
    let gen2 = sw.effective_generation_id.clone().unwrap();
    assert_ne!(gen2, gen1);
    let active2 = ActivePointer::load(&home).unwrap().unwrap();
    assert_eq!(active2.generation_id, gen2);
    assert_eq!(active2.previous_generation_id.as_deref(), Some(gen1.as_str()));
    assert!(active2.pending_first_start_verification);

    // A05: Consumed plan cannot be executed a second time.
    let replay_err = execute_plan_switch(&home, &prep.plan_id, &SwitchOptions::default()).unwrap_err();
    assert!(replay_err.contains("已执行过"), "unexpected: {replay_err}");

    // A08: Simulate new user session data written after upgrade, then execute explicit rollback.
    fs::write(home.join("sessions/s1/log.jsonl"), "{\"msg\":\"initial\"}\n{\"msg\":\"new_work\"}\n").unwrap();
    let rb = execute_rollback(&home, None, true).unwrap();
    assert_eq!(rb.status, "committed");
    assert_eq!(rb.effective_generation_id.as_deref(), Some(gen1.as_str()));
    assert_eq!(ActivePointer::load(&home).unwrap().unwrap().generation_id, gen1);
    // New user work must be preserved across rollback!
    let log_text = fs::read_to_string(home.join("sessions/s1/log.jsonl")).unwrap();
    assert!(log_text.contains("new_work"));

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn a06_crash_recovery_breakpoints_are_idempotent_and_respect_compatibility() {
    let root = temp_dir("a06");
    let home = root.join("home");
    fs::create_dir_all(&home).unwrap();
    let node = create_fake_node(&root, "127");
    let pnpm = create_fake_pnpm(&root);
    let (rt_rc4, _) = seed_verified_runtime(&home, "0.3.0-rc.4", &node, &pnpm, "127");
    let (gen1, _) = seed_active_generation(&home, &rt_rc4, "0.3.0-rc.4", &node, &pnpm, "127", "art-v1");

    // Breakpoint 3: Old profile moved to rollback/, formal profile empty.
    let rb_prof = rollback_dir(&home, &gen1).join("profile");
    fs::create_dir_all(rb_prof.parent().unwrap()).unwrap();
    fs::rename(profile_dir(&home), &rb_prof).unwrap();
    assert!(!profile_dir(&home).exists());
    atomic_write_json(
        &home.join("run/upgrade-transaction/private-state.json"),
        &json!({
            "schemaVersion": 1,
            "transactionId": "txn-bp3",
            "phase": "switching",
            "fromGenerationId": gen1,
            "toGenerationId": "gen-target",
            "oldProfileMoved": true,
            "newProfileMoved": false,
            "dataTouched": false,
            "compatibility": { "class": "bidirectional" },
        }),
        0o600,
    )
    .unwrap();

    let r1 = recover_transaction(&home).unwrap();
    assert_eq!(r1.status, "rolled_back");
    assert!(profile_dir(&home).is_dir());
    // Repeated recover is idempotent.
    let r2 = recover_transaction(&home).unwrap();
    assert_eq!(r2.status, "clean");

    // Breakpoint 5b: Candidate touched real data with `irreversible` compatibility -> needs_attention!
    atomic_write_json(
        &home.join("run/upgrade-transaction/private-state.json"),
        &json!({
            "schemaVersion": 1,
            "transactionId": "txn-bp5b",
            "phase": "validating",
            "fromGenerationId": gen1,
            "toGenerationId": "gen-rc5",
            "oldProfileMoved": true,
            "newProfileMoved": true,
            "dataTouched": true,
            "compatibility": { "class": "irreversible" },
        }),
        0o600,
    )
    .unwrap();
    let r3 = recover_transaction(&home).unwrap();
    assert_eq!(r3.status, "needs_attention");
    assert!(r3.summary.contains("irreversible"));

    // Breakpoint 6: active.json already committed matching txnId -> completes cleanly without re-switching.
    let active_now = ActivePointer::load(&home).unwrap().unwrap();
    atomic_write_json(
        &home.join("run/upgrade-transaction/private-state.json"),
        &json!({
            "schemaVersion": 1,
            "transactionId": active_now.transaction_id,
            "phase": "committed",
            "fromGenerationId": "gen-old",
            "toGenerationId": active_now.generation_id,
            "compatibility": { "class": "bidirectional" },
        }),
        0o600,
    )
    .unwrap();
    let r4 = recover_transaction(&home).unwrap();
    assert_eq!(r4.status, "committed");
    assert!(!home.join("run/upgrade-transaction").exists());

    // Breakpoint 7: Corrupt active.json -> enters needs_attention, never falls back.
    fs::write(active_pointer_path(&home), "{corrupt").unwrap();
    atomic_write_json(
        &home.join("run/upgrade-transaction/private-state.json"),
        &json!({
            "schemaVersion": 1,
            "transactionId": "txn-bp7",
            "phase": "switching",
            "fromGenerationId": gen1,
            "toGenerationId": "gen-x",
        }),
        0o600,
    )
    .unwrap();
    let r5 = recover_transaction(&home).unwrap();
    assert_eq!(r5.status, "needs_attention");
    assert!(r5.summary.contains("损坏"));

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn a07_runtime_heartbeat_evidence_and_single_use_candidate_permit() {
    let root = temp_dir("a07");
    let home = root.join("home");
    fs::create_dir_all(home.join("run")).unwrap();
    let node = create_fake_node(&root, "127");
    let pnpm = create_fake_pnpm(&root);
    let (_rt_id, entry) = seed_verified_runtime(&home, "0.3.0-rc.4", &node, &pnpm, "127");

    let launch_ms = now_ms().unwrap();
    // Stale heartbeat rejected.
    atomic_write_json(
        &home.join("run/heartbeat.json"),
        &json!({ "ts": launch_ms - 5000, "pid": 1234, "runtime": { "generationId": "gen-target", "dshVersion": "0.3.0-rc.4", "dshEntry": entry.to_string_lossy() } }),
        0o644,
    )
    .unwrap();
    assert!(validate_runtime_heartbeat(&home, "gen-target", "0.3.0-rc.4", &entry, Some(1234), launch_ms).is_err());

    // Wrong DSH version rejected even if generationId matches.
    atomic_write_json(
        &home.join("run/heartbeat.json"),
        &json!({ "ts": launch_ms + 100, "pid": 1234, "runtime": { "generationId": "gen-target", "dshVersion": "0.3.0-rc.2", "dshEntry": entry.to_string_lossy() } }),
        0o644,
    )
    .unwrap();
    assert!(validate_runtime_heartbeat(&home, "gen-target", "0.3.0-rc.4", &entry, Some(1234), launch_ms).is_err());

    // Failed plugin rejected.
    atomic_write_json(
        &home.join("run/heartbeat.json"),
        &json!({
            "ts": launch_ms + 100,
            "pid": 1234,
            "runtime": {
                "generationId": "gen-target",
                "dshVersion": "0.3.0-rc.4",
                "dshEntry": entry.to_string_lossy(),
                "plugins": [{ "name": "assistant-native-im", "status": "failed", "error": "load err" }]
            }
        }),
        0o644,
    )
    .unwrap();
    assert!(validate_runtime_heartbeat(&home, "gen-target", "0.3.0-rc.4", &entry, Some(1234), launch_ms).is_err());

    // Valid runtime evidence accepted.
    atomic_write_json(
        &home.join("run/heartbeat.json"),
        &json!({
            "ts": launch_ms + 100,
            "pid": 1234,
            "runtime": {
                "generationId": "gen-target",
                "dshVersion": "0.3.0-rc.4",
                "dshEntry": entry.to_string_lossy(),
                "plugins": [{ "name": "assistant-startup", "status": "loaded", "error": Value::Null }]
            }
        }),
        0o644,
    )
    .unwrap();
    assert!(validate_runtime_heartbeat(&home, "gen-target", "0.3.0-rc.4", &entry, Some(1234), launch_ms).is_ok());

    // arm_candidate_launch persists data-touched BEFORE candidate runs.
    atomic_write_json(
        &home.join("run/upgrade-transaction/private-state.json"),
        &json!({ "transactionId": "txn-c1", "phase": "validating", "dataTouched": false }),
        0o600,
    )
    .unwrap();
    let permit = arm_candidate_launch(&home, "txn-c1", "gen-target").unwrap();
    assert!(permit.is_file());
    assert!(home.join("run/upgrade-transaction/data-touched").is_file());

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn a10_gc_protects_referenced_objects_and_quarantines_unreferenced() {
    let root = temp_dir("a10");
    let home = root.join("home");
    fs::create_dir_all(&home).unwrap();
    let node = create_fake_node(&root, "127");
    let pnpm = create_fake_pnpm(&root);

    let (rt_active, _) = seed_verified_runtime(&home, "0.3.0-rc.4", &node, &pnpm, "127");
    let (rt_unused, _) = seed_verified_runtime(&home, "0.3.0-rc.1", &node, &pnpm, "127");
    let (rt_kept, _) = seed_verified_runtime(&home, "0.3.0-rc.0", &node, &pnpm, "127");
    fs::write(runtime_dir(&home, &rt_kept).join(".keep"), "").unwrap();

    let (_gen1, _) = seed_active_generation(&home, &rt_active, "0.3.0-rc.4", &node, &pnpm, "127", "art-v1");

    // Create an expired plan (reclaimable) and an unexpired plan (protected).
    let expired_dir = plan_dir(&home, "plan-expired");
    fs::create_dir_all(&expired_dir).unwrap();
    atomic_write_json(
        &expired_dir.join("plan.json"),
        &json!({ "planId": "plan-expired", "status": "prepared", "expiresAt": 1 }),
        0o644,
    )
    .unwrap();

    let valid_dir = plan_dir(&home, "plan-valid");
    fs::create_dir_all(&valid_dir).unwrap();
    atomic_write_json(
        &valid_dir.join("plan.json"),
        &json!({ "planId": "plan-valid", "status": "prepared", "expiresAt": now_secs().unwrap() + 3600 }),
        0o644,
    )
    .unwrap();

    // Dry-run does not move anything.
    let dry = analyze_gc(&home).unwrap();
    let reclaim_ids: Vec<&str> = dry["reclaimable"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|v| v["id"].as_str())
        .collect();
    assert!(reclaim_ids.contains(&rt_unused.as_str()));
    assert!(reclaim_ids.contains(&"plan-expired"));
    assert!(!reclaim_ids.contains(&rt_active.as_str()));
    assert!(!reclaim_ids.contains(&rt_kept.as_str()));
    assert!(!reclaim_ids.contains(&"plan-valid"));

    // Apply moves unreferenced objects to quarantine/ (recoverable) and leaves protected intact.
    let applied = apply_gc(&home).unwrap();
    assert_eq!(applied["dryRun"], false);
    assert!(!runtime_dir(&home, &rt_unused).exists());
    assert!(runtime_dir(&home, &rt_active).is_dir());
    assert!(runtime_dir(&home, &rt_kept).is_dir());
    assert!(valid_dir.is_dir());
    let q_dir = PathBuf::from(applied["quarantineDir"].as_str().unwrap());
    assert!(q_dir.join("runtimes").join(&rt_unused).is_dir());

    // Purge quarantine frees the quarantined directory.
    let purged = purge_quarantine(&home).unwrap();
    assert!(purged["purgedEntries"].as_u64().unwrap() >= 1);
    assert!(!q_dir.exists());

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn a12_legacy_inventory_is_read_only_and_flags_link_deps() {
    let root = temp_dir("a12");
    let home = root.join("home");
    let prof = profile_dir(&home);
    fs::create_dir_all(&prof).unwrap();
    atomic_write_json(
        &prof.join("package.json"),
        &json!({
            "dependencies": {
                "@deepseek-ai/dsh-im-bundle": "0.3.0-rc.2",
                "@junjiangao/assistant-core-bundle": "link:/tmp/dev-checkout/packages/assistant-core-bundle"
            }
        }),
        0o644,
    )
    .unwrap();

    let inv = legacy_inventory(&home);
    assert_eq!(inv["managed"], false);
    assert_eq!(inv["profileImBundle"], "0.3.0-rc.2");
    let diffs = inv["differences"].as_array().unwrap();
    assert!(diffs.iter().any(|d| d.as_str().unwrap_or("").contains("link:")));
    // Must not create active.json.
    assert!(!active_pointer_path(&home).exists());

    // Movability check catches staging path leak.
    let staging_root = root.join("staging/plan-x");
    let bad_prof = staging_root.join("profile");
    fs::create_dir_all(&bad_prof).unwrap();
    fs::write(
        bad_prof.join("package.json"),
        format!("{{\"dep\":\"file:{}/leak\"}}", staging_root.display()),
    )
    .unwrap();
    assert!(verify_profile_movability(&bad_prof, &staging_root).is_err());

    // Sanity-check toolchain probe & compatibility helper.
    let _ = evaluate_compatibility(Some("0.3.0-rc.2"), "0.3.0-rc.4", None);
    let _ = compute_user_config_fingerprint(&home).unwrap();
    let _ = probe_toolchain(Some(&create_fake_node(&root, "127")), Some(&create_fake_pnpm(&root))).unwrap();

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn managed_dev_upgrade_uses_remote_commit_and_private_runtime() {
    use std::process::Command;
    let root = temp_dir("managed-dev");
    let home = root.join("home");
    let repo = root.join("remote");
    fs::create_dir_all(&home).unwrap();
    let version = "0.4.0-alpha.1";
    let node = create_fake_node(&root, "147");
    let pnpm = create_fake_pnpm(&root);
    let (rt, _) = seed_verified_runtime(&home, version, &node, &pnpm, "147");
    let (old, _) = seed_active_generation(&home, &rt, version, &node, &pnpm, "147", "old");
    seed_fake_repo(&repo, version, "new");
    fs::create_dir_all(repo.join("deploy/bin")).unwrap();
    for file in ["deploy/install.sh", "deploy/upgrade.sh", "deploy/bin/doctor.sh"] {
        fs::write(repo.join(file), "exit 1").unwrap();
    }
    for args in [
        &["init", "-q", "-b", "main"][..], &["add", "."],
        &["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--no-gpg-sign", "-qm", "new"],
    ] {
        assert!(Command::new("git").current_dir(&repo).args(args).status().unwrap().success());
    }
    let sha = crate::channel::read_git_commit(&repo, "HEAD").unwrap();
    let state = crate::channel::ChannelState {
        channel: "dev".into(), repo_url: repo.display().to_string(),
        current_version: Some("old-tag".into()), current_commit: Some("old-commit".into()),
        ..Default::default()
    };
    crate::channel::save_state(&home, &state).unwrap();
    let args = ["--home", home.to_str().unwrap(), "--dry-run", "--sync", "--channel", "dev", "--no-systemd"];
    assert_eq!(crate::run_upgrade(None, &args.map(Into::into)).unwrap(), 0);
    assert!(!home.join("staging").exists());
    let source = |reference| super::source::Source::remote(&home, None, None, reference, None).unwrap();
    assert_eq!(source(None).inspect().unwrap().commit(), Some(sha.as_str()));
    assert!(source(Some("missing-ref".into())).checkout().is_err());
    let args = ["--home", home.to_str().unwrap(), "--prepare", "--channel", "dev",
        "--repo-url", repo.to_str().unwrap(), "--ref", &sha[..12], "--no-upgrade-dsh"].map(Into::into);
    assert_eq!(crate::run_upgrade(None, &args).unwrap(), 0);
    let dir = fs::read_dir(home.join("staging")).unwrap().next().unwrap().unwrap().path();
    let plan: Value = serde_json::from_slice(&fs::read(dir.join("plan.json")).unwrap()).unwrap();
    assert_eq!(plan["assistant"]["commit"], sha);
    assert_eq!(plan["assistant"]["kind"], "git");
    assert_eq!(plan["runtimeReused"], true);
    let artifact = release_dir(&home, plan["targetArtifactId"].as_str().unwrap());
    assert!(fs::read_to_string(artifact.join("deploy/gen-preset.mjs")).unwrap().contains("// new"));
    assert_eq!(ActivePointer::load(&home).unwrap().unwrap().generation_id, old);
    assert_eq!(crate::channel::load_state(&home).current_commit, state.current_commit);
    let result = execute_plan_switch(&home, plan["planId"].as_str().unwrap(), &SwitchOptions {
        no_systemd: true, was_running: false, allow_unknown_compat: false,
    }).unwrap();
    assert_eq!(result.status, "committed");
    let updated = crate::channel::load_state(&home);
    assert_eq!(updated.current_commit.as_deref(), Some(sha.as_str()));
    assert_eq!(updated.current_version, None);
    let default_args = ["--home", home.to_str().unwrap(), "--prepare"].map(Into::into);
    assert!(crate::run_upgrade(None, &default_args).unwrap_err().contains("已生效"));
    assert_eq!(source(Some(sha.clone())).inspect().unwrap().commit(), Some(sha.as_str()));
    assert!(source(Some("000000000000".into())).inspect().is_err());
    assert!(dir.join("plan.json").is_file());
    assert!(resolve_managed_runtime(&home, None).is_ok());

    fs::remove_dir_all(root).unwrap();
}
