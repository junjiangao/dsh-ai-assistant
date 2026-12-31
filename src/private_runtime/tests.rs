use super::gc::{analyze_gc, apply_gc, purge_quarantine};
use super::hash::{compute_generation_id, compute_runtime_id, sha256_file};
use super::model::{
    active_pointer_path, atomic_write_json, generation_manifest_path,
    now_ms, now_secs, plan_dir, profile_dir, release_dir, rollback_dir, runtime_dir,
    ActivePointer, CLI_PROTOCOL_VERSION, SCHEMA_VERSION,
};
use super::prepare::{
    check_space_budget, compute_user_config_fingerprint, prepare_upgrade,
    verify_plan_binding, verify_profile_movability, PrepareRequest,
};
use super::resolver::{check_conflicting_dsh_overrides, resolve_managed_runtime};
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
    fs::write(dir.join("Cargo.toml"), include_str!("../../Cargo.toml")).unwrap();
    fs::create_dir_all(dir.join("packages/assistant-core-bundle/generated")).unwrap();
    fs::create_dir_all(dir.join("packages/assistant-bundle")).unwrap();
    let generator = dir.join("deploy/gen-preset.mjs");
    fs::write(
        &generator,
        format!("#!/bin/sh\nexit 0\nconst BASELINE_VERSION = '{dsh_baseline}';\n// {marker}\n"),
    )
    .unwrap();
    fs::set_permissions(&generator, fs::Permissions::from_mode(0o755)).unwrap();
    fs::write(
        dir.join("packages/assistant-core-bundle/generated/preset-standard.patch.yml"),
        format!("# generated fixture {marker}\n"),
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
    // 停服后归档的 Profile 不允许在回滚前被改写。
    let changed = rollback_dir(&home, &gen1).join("profile/after-save.yml");
    fs::write(&changed, "changed").unwrap();
    assert!(execute_rollback(&home, None, true).unwrap_err().contains("停机快照"));
    fs::remove_file(changed).unwrap();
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
fn e1_prepare_blocks_missing_preset() {
    let root = temp_dir("e1-preset");
    let home = root.join("home");
    fs::create_dir_all(&home).unwrap();
    let node = create_fake_node(&root, "127");
    let pnpm = create_fake_pnpm(&root);
    let (rt, _) = seed_verified_runtime(&home, "0.4.0-rc.1", &node, &pnpm, "127");
    let (_gen, _) = seed_active_generation(&home, &rt, "0.4.0-rc.1", &node, &pnpm, "127", "art-e1");
    let repo = root.join("repo-e1");
    seed_fake_repo(&repo, "0.4.0-rc.1", "e1");
    let req = PrepareRequest {
        home: home.clone(),
        source_repo: repo.clone(),
        source_kind: "local".into(),
        tag: None,
        commit: Some("cccccccccccccccccccccccccccccccccccccccc".into()),
        repo_url: None,
        tarball_sha256: None,
        dirty: false,
        bundle: "full".into(),
        no_upgrade_dsh: true,
        explicit_node: Some(node.clone()),
        explicit_pnpm: Some(pnpm.clone()),
        plan_ttl_secs: Some(3600),
    };
    let prep = prepare_upgrade(&req).unwrap();
    assert!(prep.plan.get("botPresetMigration").is_none());
    let report = super::model::read_json_file(&plan_dir(&home, &prep.plan_id).join("prepare-report.json")).unwrap();
    assert!(report.get("botPresetMigration").is_none());

    // 缺少生成快照或生成器时不能跳过预设检查。
    fs::remove_file(repo.join("packages/assistant-core-bundle/generated/preset-standard.patch.yml")).unwrap();
    let err = prepare_upgrade(&req).unwrap_err();
    assert!(err.contains("不能跳过预设检查"), "unexpected: {err}");
    seed_fake_repo(&repo, "0.4.0-rc.1", "e1b");
    fs::remove_file(repo.join("deploy/gen-preset.mjs")).unwrap();
    let err = prepare_upgrade(&req).unwrap_err();
    assert!(err.contains("目标源码缺少") || err.contains("不能跳过预设检查"), "unexpected: {err}");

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

    // Breakpoint 5b: Candidate touched real data -> still recovers to previous generation cleanly.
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
    assert_eq!(r3.status, "rolled_back");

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

    // Missing required plugin rejected.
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
    let err = validate_runtime_heartbeat(&home, "gen-target", "0.3.0-rc.4", &entry, Some(1234), launch_ms).unwrap_err();
    assert!(err.contains("必需插件缺失"), "unexpected err: {err}");

    // Valid runtime evidence accepted even when an optional plugin is pending.
    atomic_write_json(
        &home.join("run/heartbeat.json"),
        &json!({
            "ts": launch_ms + 100,
            "pid": 1234,
            "runtime": {
                "generationId": "gen-target",
                "dshVersion": "0.3.0-rc.4",
                "dshEntry": entry.to_string_lossy(),
                "plugins": [
                    { "name": "@junjiangao/assistant-startup", "status": "loaded", "error": Value::Null },
                    { "name": "@junjiangao/assistant-runtime", "status": "loaded", "error": Value::Null },
                    { "name": "@junjiangao/assistant-native-im", "status": "loaded", "error": Value::Null },
                    { "name": "@deepseek-ai/dsh-im", "status": "loaded", "error": Value::Null },
                    { "name": "@deepseek-ai/dsh-im-connector", "status": "loaded", "error": Value::Null },
                    { "name": "@junjiangao/assistant-stt", "status": "pending", "error": "waiting for optional stt" }
                ]
            }
        }),
        0o644,
    )
    .unwrap();
    let evidence = validate_runtime_heartbeat(&home, "gen-target", "0.3.0-rc.4", &entry, Some(1234), launch_ms).unwrap();
    assert_eq!(evidence["heartbeatVerified"], true);
    assert_eq!(evidence["pendingOptionalPlugins"].as_array().unwrap().len(), 1);
    assert_eq!(evidence["pendingOptionalPlugins"][0]["name"], "@junjiangao/assistant-stt");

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
fn movability_check_catches_staging_path_leak() {
    let root = temp_dir("movability");
    let home = root.join("home");
    let staging_root = root.join("staging/plan-x");
    let bad_prof = staging_root.join("profile");
    fs::create_dir_all(&bad_prof).unwrap();
    fs::write(
        bad_prof.join("package.json"),
        format!("{{\"dep\":\"file:{}/leak\"}}", staging_root.display()),
    )
    .unwrap();
    assert!(verify_profile_movability(&bad_prof, &staging_root).is_err());

    fs::create_dir_all(profile_dir(&home)).unwrap();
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
    let version = "0.4.0-alpha.2";
    let node = create_fake_node(&root, "147");
    let pnpm = create_fake_pnpm(&root);
    let (rt, _) = seed_verified_runtime(&home, version, &node, &pnpm, "147");
    let (old, _) = seed_active_generation(&home, &rt, version, &node, &pnpm, "147", "old");
    seed_fake_repo(&repo, version, "new");
    fs::create_dir_all(repo.join("deploy/bin")).unwrap();
    for file in [
        "deploy/install.sh",
        "deploy/runtime-utils.mjs",
        "deploy/bin/doctor.sh",
    ] {
        fs::write(repo.join(file), "exit 1").unwrap();
    }
    for args in [
        &["init", "-q", "-b", "main"][..],
        &["add", "."],
        &[
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.invalid",
            "commit",
            "--no-gpg-sign",
            "-qm",
            "new",
        ],
    ] {
        assert!(Command::new("git")
            .current_dir(&repo)
            .args(args)
            .status()
            .unwrap()
            .success());
    }
    let sha = crate::channel::read_git_commit(&repo, "HEAD").unwrap();
    let state = crate::channel::ChannelState {
        channel: "dev".into(),
        repo_url: repo.display().to_string(),
        current_version: Some("old-tag".into()),
        current_commit: Some("old-commit".into()),
        ..Default::default()
    };
    crate::channel::save_state(&home, &state).unwrap();
    let args = [
        "--home",
        home.to_str().unwrap(),
        "--dry-run",
        "--sync",
        "--no-systemd",
    ];
    assert_eq!(crate::run_upgrade(None, &args.map(Into::into)).unwrap(), 0);
    assert!(!home.join("staging").exists());
    let source =
        |reference| super::source::Source::configured(&home, None, None, reference, None).unwrap();
    assert_eq!(source(None).inspect().unwrap().commit(), Some(sha.as_str()));
    assert!(source(Some("missing-ref".into())).checkout().is_err());
    let check = ["--home", home.to_str().unwrap(), "--check"].map(Into::into);
    assert_eq!(crate::run_upgrade(None, &check).unwrap(), 0);
    assert!(!home.join("staging").exists());
    let checkout = source(Some(sha[..12].into())).checkout().unwrap();
    prepare_upgrade(&PrepareRequest {
        home: home.clone(), source_repo: checkout.root.clone(), source_kind: "git".into(),
        tag: None, commit: checkout.commit, repo_url: checkout.url, tarball_sha256: None,
        dirty: false, bundle: "full".into(), no_upgrade_dsh: true,
        explicit_node: Some(node.clone()), explicit_pnpm: Some(pnpm.clone()), plan_ttl_secs: None,
    }).unwrap();
    let dir = fs::read_dir(home.join("staging"))
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    let plan: Value = serde_json::from_slice(&fs::read(dir.join("plan.json")).unwrap()).unwrap();
    assert_eq!(plan["assistant"]["commit"], sha);
    assert_eq!(plan["assistant"]["kind"], "git");
    assert_eq!(plan["runtimeReused"], true);
    let artifact = release_dir(&home, plan["targetArtifactId"].as_str().unwrap());
    assert!(fs::read_to_string(artifact.join("deploy/gen-preset.mjs"))
        .unwrap()
        .contains("// new"));
    assert_eq!(
        ActivePointer::load(&home).unwrap().unwrap().generation_id,
        old
    );
    assert_eq!(
        crate::channel::load_state(&home).unwrap().current_commit,
        state.current_commit
    );
    let result = execute_plan_switch(
        &home,
        plan["planId"].as_str().unwrap(),
        &SwitchOptions {
            no_systemd: true,
            was_running: false,
        },
    )
    .unwrap();
    assert_eq!(result.status, "committed");
    let receipt = super::model::read_json_file(&home.join("run/upgrade-result.json")).unwrap();
    assert_eq!(receipt["planId"], plan["planId"]);
    assert_eq!(receipt["effectiveAppCommit"], sha);
    let updated = crate::channel::load_state(&home).unwrap();
    assert_eq!(updated.current_commit.as_deref(), Some(sha.as_str()));
    assert_eq!(updated.current_version, None);
    let default_args = ["--home", home.to_str().unwrap(), "--no-systemd"].map(Into::into);
    assert_eq!(crate::run_upgrade(None, &default_args).unwrap(), 0);
    assert_eq!(fs::read_link(home.join("repo")).unwrap(), artifact);
    fs::write(repo.join("marker"), "C").unwrap();
    assert!(Command::new("git")
        .current_dir(&repo)
        .args(["add", "marker"])
        .status()
        .unwrap()
        .success());
    assert!(Command::new("git")
        .current_dir(&repo)
        .args([
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.invalid",
            "commit",
            "--no-gpg-sign",
            "-qm",
            "C"
        ])
        .status()
        .unwrap()
        .success());
    let sync = [
        "--home",
        home.to_str().unwrap(),
        "--maintenance",
        "--sync",
        "--no-systemd",
    ]
    .map(Into::into);
    assert_eq!(crate::run_upgrade(None, &sync).unwrap(), 0);
    assert_eq!(fs::read_to_string(home.join("repo/marker")).unwrap(), "C");
    assert_eq!(
        execute_rollback(&home, None, true).unwrap().status,
        "committed"
    );
    assert_eq!(fs::read_link(home.join("repo")).unwrap(), artifact);
    assert_eq!(
        source(Some(sha.clone())).inspect().unwrap().commit(),
        Some(sha.as_str())
    );
    assert!(source(Some("000000000000".into())).inspect().is_err());
    let prior = crate::channel::read_git_commit(&repo, "HEAD").unwrap();
    fs::write(repo.join("README.md"), "documentation").unwrap();
    for args in [&["add", "README.md"][..], &["-c", "user.name=Test", "-c", "user.email=test@example.invalid",
        "commit", "--no-gpg-sign", "-qm", "docs"]] {
        assert!(Command::new("git").current_dir(&repo).args(args).status().unwrap().success());
    }
    let target = source(None).inspect_for(Some(&prior)).unwrap();
    assert_eq!(target.change(&json!({"kind":"git","commit":prior}), version), "docs");
    assert_eq!(target.change(&json!({"kind":"git","commit":target.commit()}), version), "current");
    assert!(!source(None).inspect_for(Some(&sha)).unwrap().docs_only);
    assert!(dir.join("plan.json").is_file());
    assert!(resolve_managed_runtime(&home, None).is_ok());

    fs::remove_dir_all(root).unwrap();
}

#[test]
fn repo_repair_only_replaces_managed_links_and_recovers_after_commit() {
    use super::{model::read_json_file, repo};
    use std::os::unix::fs::symlink;
    let root = temp_dir("repo-recovery");
    let home = root.join("home");
    fs::create_dir_all(&home).unwrap();
    let node = create_fake_node(&root, "147");
    let pnpm = create_fake_pnpm(&root);
    let (rt, _) = seed_verified_runtime(&home, "0.4.0-alpha.2", &node, &pnpm, "147");
    let (gen, _) =
        seed_active_generation(&home, &rt, "0.4.0-alpha.2", &node, &pnpm, "147", "current");
    let link = home.join("repo");
    let prev = release_dir(&home, "previous");
    fs::create_dir_all(&prev).unwrap();
    atomic_write_json(&prev.join("artifact.json"), &json!({"artifactId": "previous"}), 0o644)
        .unwrap();
    symlink("releases/previous", &link).unwrap();
    let txn = home.join("run/upgrade-transaction/private-state.json");
    atomic_write_json(&txn,&json!({"phase":"validating","transactionId":"txn-init","maintenance":true,"toGenerationId":gen,"repoBefore":repo::snapshot(&home).unwrap()}),0o600).unwrap();
    assert_eq!(recover_transaction(&home).unwrap().status, "committed");
    assert_eq!(recover_transaction(&home).unwrap().status, "clean");
    assert_eq!(fs::read_link(&link).unwrap(), release_dir(&home, "current"));
    assert_eq!(
        read_json_file(&home.join("run/upgrade-result.json")).unwrap()["effectiveGenerationId"],
        gen
    );
    fs::remove_file(&link).unwrap();
    symlink(root.join("external"), &link).unwrap();
    assert!(repo::repair(&home).is_err());
    assert_eq!(fs::read_link(&link).unwrap(), root.join("external"));
    fs::remove_file(&link).unwrap();
    repo::repair(&home).unwrap();
    assert_eq!(fs::read_link(&link).unwrap(), release_dir(&home, "current"));
    fs::remove_dir_all(root).unwrap();
}

// 用独立测试进程隔离 PATH 与用户单元目录，不能访问真实用户管理器。
#[test]
fn running_upgrade_and_doctor_failure_restore_service() {
    use std::process::Command;
    let Ok(dir) = std::env::var("ASSISTANT_TEST_SERVICE_ROOT") else {
        let root = temp_dir("service");
        let child = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "private_runtime::tests::running_upgrade_and_doctor_failure_restore_service",
                "--nocapture",
            ])
            .env("ASSISTANT_TEST_SERVICE_ROOT", &root)
            .env("HOME", &root)
            .env("XDG_CONFIG_HOME", root.join("config"))
            .env("PATH", format!("{}:/usr/bin:/bin", root.display()))
            .env_remove("DSH_BIN")
            .env("DBUS_SESSION_BUS_ADDRESS", "unix:path=/nonexistent")
            .output()
            .unwrap();
        fs::remove_dir_all(&root).unwrap();
        assert!(
            child.status.success(),
            "{}",
            String::from_utf8_lossy(&child.stderr)
        );
        return;
    };
    let root = PathBuf::from(dir);
    let home = root.join("home");
    if std::env::var_os("TEST_LAUNCH").is_some() {
        super::resolver::run_command(&["--home".into(), home.into_os_string()]).unwrap();
        return;
    }
    fs::create_dir_all(&home).unwrap();
    let version = "0.4.0-alpha.2";
    let node = create_fake_node(&root, "147");
    let pnpm = create_fake_pnpm(&root);
    let (rt, entry) = seed_verified_runtime(&home, version, &node, &pnpm, "147");
    seed_active_generation(&home, &rt, version, &node, &pnpm, "147", "a");
    let cli = root.join(".local/bin/dsh-assistant");
    fs::create_dir_all(cli.parent().unwrap()).unwrap();
    std::os::unix::fs::symlink(std::env::current_exe().unwrap(), &cli).unwrap();
    fs::write(root.join("cli"), cli.as_os_str().as_encoded_bytes()).unwrap();
    fs::write(&entry,r#"#!/bin/sh
echo 202 > "$DSH_HOME/run/host.pid"
echo "{\"ts\":$(date +%s%3N),\"pid\":202,\"runtime\":{\"generationId\":\"$DSH_ASSISTANT_GENERATION_ID\",\"runtimeId\":\"$DSH_ASSISTANT_RUNTIME_ID\",\"dshVersion\":\"0.4.0-alpha.2\",\"dshEntry\":\"$0\",\"plugins\":[{\"name\":\"@junjiangao/assistant-startup\",\"status\":\"loaded\"},{\"name\":\"@junjiangao/assistant-runtime\",\"status\":\"loaded\"},{\"name\":\"@junjiangao/assistant-native-im\",\"status\":\"loaded\"},{\"name\":\"@deepseek-ai/dsh-im\",\"status\":\"loaded\"},{\"name\":\"@deepseek-ai/dsh-im-connector\",\"status\":\"loaded\"}]}}" > "$DSH_HOME/run/heartbeat.json"
"#).unwrap();
    fs::write(home.join("run/host.pid"), "101").unwrap();
    let ctl = root.join("systemctl");
    fs::write(&ctl,r#"#!/bin/sh
set -eu
h="$HOME/home"
p="$h/run/host.pid"
cli=$(cat "$HOME/cli")
case "$2" in
--no-block) exit 0;;
show)
  case "$5" in
    Environment) echo "ASSISTANT_HOME=$h";;
    ActiveState) if test -f "$p"; then echo active; else echo inactive; fi;;
    MainPID) if test -f "$p"; then cat "$p"; else echo 0; fi;;
    ExecStart) echo "$cli run --home $h";;
    ExecStartPre) echo "$cli __snapshot --home $h";;
    FragmentPath) echo "$XDG_CONFIG_HOME/systemd/user/dsh-assistant.service";;
    EnvironmentFiles) echo "$HOME/env";;
    *) exit 2;;
  esac;;
stop) echo stop >> "$HOME/actions"; if test -f "$p"; then unlink "$p"; fi;;
start) echo start >> "$HOME/actions"; TEST_LAUNCH=1 "$cli" --exact private_runtime::tests::running_upgrade_and_doctor_failure_restore_service;;
daemon-reload) if test -f "$HOME/fail-reload"; then unlink "$HOME/fail-reload"; exit 1; fi;;
*) exit 3;;
esac
"#).unwrap();
    fs::set_permissions(&ctl, fs::Permissions::from_mode(0o755)).unwrap();
    let units = root.join("config/systemd/user");
    fs::create_dir_all(&units).unwrap();
    let main = units.join("dsh-assistant.service");
    fs::write(&main, format!("EnvironmentFile={}/env\n", root.display())).unwrap();
    let verify = root.join("systemd-analyze");
    fs::write(&verify, "#!/bin/sh\ntest ! -e \"$HOME/invalid\"\n").unwrap();
    fs::set_permissions(&verify, fs::Permissions::from_mode(0o755)).unwrap();
    for (name, doctor, status) in [
        ("b", "exit 0", "committed"),
        ("c", "exit 1", "rolled_back"),
        ("d", "exit 0", "rolled_back"),
        ("e", "exit 0", "invalid"),
    ] {
        let src = root.join(name);
        seed_fake_repo(&src, version, name);
        let script = src.join("deploy/systemd/render.mjs");
        fs::create_dir_all(script.parent().unwrap()).unwrap();
        let mut rendered = json!({});
        for unit in [
            "dsh-assistant.service",
            "dsh-assistant-reconcile.service",
            "dsh-assistant-reconcile-boot.service",
            "dsh-assistant.service.d/50-upgrade-gate.conf",
        ] {
            rendered[unit]=json!(format!("# dsh-assistant managed sha256={name}\nEnvironmentFile={}/env\nConditionDirectoryNotEmpty={}/run/upgrade-transaction\n", root.display(), home.display()));
        }
        fs::write(
            &script,
            format!("#!/bin/sh\ncat >/dev/null\nprintf '%s' '{}'\n", rendered),
        )
        .unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
        if name == "d" {
            fs::write(root.join("fail-reload"), "").unwrap();
        }
        if name == "e" {
            fs::write(root.join("invalid"), "").unwrap();
        }
        fs::create_dir_all(src.join("deploy/bin")).unwrap();
        fs::write(src.join("deploy/bin/doctor.sh"), doctor).unwrap();
        fs::write(src.join("deploy/bin/identity-snapshot.sh"), "exit 0").unwrap();
        let outcome = prepare_upgrade(&PrepareRequest {
            home: home.clone(),
            source_repo: src,
            source_kind: "local".into(),
            commit: None,
            tag: None,
            repo_url: None,
            tarball_sha256: None,
            dirty: false,
            bundle: "full".into(),
            no_upgrade_dsh: true,
            explicit_node: Some(node.clone()),
            explicit_pnpm: Some(pnpm.clone()),
            plan_ttl_secs: None,
        })
        .unwrap();
        let switched = execute_plan_switch(&home, &outcome.plan_id, &SwitchOptions::default());
        assert!(fs::read_to_string(&main).unwrap().contains("sha256=b"));
        if status == "invalid" {
            assert!(switched.err().unwrap().contains("systemd-analyze"));
            continue;
        }
        let result = switched.unwrap();
        assert_eq!(result.status, status, "{}", result.summary);
        if name == "c" {
            let receipt =
                super::model::read_json_file(&home.join("run/upgrade-result.json")).unwrap();
            assert_eq!(receipt["phase"], "validating", "{}", result.summary);
            assert!(result.summary.contains("候选验收阶段失败"));
        }
        let active = ActivePointer::load(&home).unwrap().unwrap();
        assert!(!active.pending_first_start_verification);
        let heartbeat = super::model::read_json_file(&home.join("run/heartbeat.json")).unwrap();
        assert_eq!(heartbeat["runtime"]["generationId"], active.generation_id);
        assert_eq!(
            fs::read_to_string(home.join("repo/deploy/bin/doctor.sh")).unwrap(),
            "exit 0"
        );
    }
    assert_eq!(
        fs::read_to_string(root.join("actions")).unwrap(),
        "stop\nstart\nstop\nstart\nstop\nstart\nstop\nstart\n"
    );
}

#[test]
fn first_install_and_managed_restore_bind_the_new_home() {
    use std::os::unix::fs::symlink;
    use std::process::Command;
    let Ok(dir) = std::env::var("ASSISTANT_TEST_BOOTSTRAP_ROOT") else {
        let root = temp_dir("bootstrap");
        let child = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "private_runtime::tests::first_install_and_managed_restore_bind_the_new_home",
                "--nocapture",
            ])
            .env("ASSISTANT_HOME", root.join("install"))
            .env("ASSISTANT_TEST_BOOTSTRAP_ROOT", &root)
            .env("HOME", &root)
            .env("XDG_CONFIG_HOME", root.join("config"))
            .env("PATH", format!("{}:/usr/bin:/bin", root.display()))
            .env_remove("DSH_BIN")
            .env_remove("DSH_ASSISTANT_REPO")
            .env("DBUS_SESSION_BUS_ADDRESS", "unix:path=/nonexistent")
            .output()
            .unwrap();
        fs::remove_dir_all(&root).unwrap();
        assert!(
            child.status.success(),
            "{}",
            String::from_utf8_lossy(&child.stderr)
        );
        return;
    };
    let root = PathBuf::from(dir);
    let version = "0.4.0-alpha.2";
    let node = create_fake_node(&root, "147");
    let pnpm = create_fake_pnpm(&root);
    symlink(&node, root.join("node")).unwrap();
    symlink(&pnpm, root.join("pnpm")).unwrap();
    let src = root.join("source");
    seed_fake_repo(&src, version, "initial");
    fs::create_dir_all(src.join("deploy/bin")).unwrap();
    fs::write(
        src.join("deploy/install.sh"),
        "test \"$DSH_ASSISTANT_BOOTSTRAP_ONLY\" = 1",
    )
    .unwrap();
    fs::write(src.join("deploy/runtime-utils.mjs"), "export {};\n").unwrap();
    fs::write(src.join("deploy/bin/doctor.sh"), "exit 0").unwrap();
    for args in [vec!["init", "-b", "main"], vec!["add", "."],
        vec!["-c","user.name=test","-c","user.email=test@example.invalid","commit","-m","initial"]] {
        assert!(std::process::Command::new("git").current_dir(&src).args(args).status().unwrap().success());
    }
    // 测试运行器不能作为 CLI 发布。
    fs::create_dir_all(root.join(".local/bin")).unwrap();
    fs::write(root.join(".local/bin/dsh-assistant"), "existing").unwrap();
    let backup = root.join("data.tar.gz");
    for mode in ["install", "restore"] {
        let home = root.join(mode);
        fs::create_dir_all(&home).unwrap();
        seed_verified_runtime(&home, version, &node, &pnpm, "147");
        let mut args = vec![
            "--repo",
            src.to_str().unwrap(),
            mode,
            "--home",
            home.to_str().unwrap(),
            "--no-systemd",
        ];
        if mode == "restore" {
            args.extend(["--input", backup.to_str().unwrap()])
        } else {
            args.extend(["--channel", "source"])
        }
        assert_eq!(
            crate::run(args.into_iter().map(Into::into).collect()).unwrap(),
            0
        );
        let r = resolve_managed_runtime(&home, None).unwrap();
        assert_eq!(
            home.join("repo").canonicalize().unwrap(),
            r.artifact_dir.unwrap()
        );
        let pkg = fs::read_to_string(profile_dir(&home).join("package.json")).unwrap();
        assert!(pkg.contains(home.to_str().unwrap()));
        if mode == "install" {
            let state = crate::channel::load_state(&home).unwrap();
            assert_eq!(state.channel, "source");
            assert_eq!(state.local_repo.as_ref(), Some(&home.join("sources")));
            let select = |args: &[&str]| {
                let mut v = vec!["--home".into(), home.clone().into_os_string(), "set".into()];
                v.extend(args.iter().map(Into::into));
                crate::channel::run_channel(None, &v)
            };
            let configured = || super::source::Source::configured(&home, None, None, None, None);
            assert!(select(&["source", home.join("repo").to_str().unwrap()]).is_err());
            select(&["dev"]).unwrap();
            assert!(matches!(
                configured().unwrap(),
                super::source::Source::Git { .. }
            ));
            select(&["stable"]).unwrap();
            assert!(matches!(
                configured().unwrap(),
                super::source::Source::Release { .. }
            ));
            select(&["source"]).unwrap();
            assert_eq!(configured().unwrap().inspect().unwrap().pin, version);
            assert!(super::source::Source::configured(
                &home,
                Some("source"),
                None,
                Some("main".into()),
                None
            )
            .is_err());
            let original = super::hash::source_digest(&src).unwrap();
            fs::create_dir_all(src.join("target")).unwrap();
            fs::write(src.join("target/build"), "ignored").unwrap();
            assert_eq!(original, super::hash::source_digest(&src).unwrap());
            let managed = home.join("sources");
            fs::write(managed.join("local-change"), "new").unwrap();
            let args = ["--home", home.to_str().unwrap(), "--no-systemd"].map(Into::into);
            assert!(crate::run_upgrade(None, &args).unwrap_err().contains("未提交"));
            fs::remove_file(managed.join("local-change")).unwrap();
            let check = ["--home", home.to_str().unwrap(), "--check"].map(Into::into);
            crate::run_upgrade(None, &check).unwrap();
            assert!(!managed.join(".git/FETCH_HEAD").exists());
            let lock = crate::upgrade_transaction::UpgradeLock::acquire_exclusive(&home).unwrap();
            assert!(crate::run_upgrade(None, &args).unwrap_err().contains("升级锁"));
            assert!(!managed.join(".git/FETCH_HEAD").exists());
            drop(lock);
            let src = configured().unwrap().upgrade_checkout(None, false).unwrap();
            assert!(managed.join(".git/FETCH_HEAD").exists());
            let fixed = src.fixed_target(env!("CARGO_PKG_VERSION"));
            fs::remove_file(managed.join(".git/FETCH_HEAD")).unwrap();
            configured().unwrap().upgrade_checkout(Some(&fixed), true).unwrap();
            assert!(!managed.join(".git/FETCH_HEAD").exists());
            assert_eq!(src.kind, "local");
            assert_eq!(src.root, managed);
            fs::write(home.join("data"), "kept").unwrap();
            crate::backup::run(&[
                "--home".into(),
                home.into_os_string(),
                "--output".into(),
                backup.clone().into_os_string(),
            ])
            .unwrap();
        } else {
            assert_eq!(fs::read_to_string(home.join("data")).unwrap(), "kept");
        }
    }
}

#[test]
fn manual_upgrade_options_and_protocol() {
    use crate::upgrade_target::check_protocol;
    assert!(check_protocol(&json!({})).is_ok());
    assert!(check_protocol(&json!({"minCliProtocol":CLI_PROTOCOL_VERSION})).is_ok());
    assert!(check_protocol(&json!({"minCliProtocol":CLI_PROTOCOL_VERSION + 1})).is_ok());
    for args in [["--check","--maintenance"],["--check","--recover"],["--confirm","--sync"]] {
        assert!(crate::run_upgrade(None, &args.map(Into::into)).is_err());
    }
    assert!(super::gc::run_gc_cmd(&["--keep","2","--purge-quarantine"].map(Into::into)).is_err());
    assert!(super::gc::run_gc_cmd(&["--keep","-1"].map(Into::into)).is_err());
}

#[test]
fn manual_gc_keep_protects_newest_snapshot_and_dependencies() {
    let home = temp_dir("keep");
    for (id, saved) in [("gen-z",1), ("gen-a",2)] {
        let dir = rollback_dir(&home, id);
        fs::create_dir_all(dir.join("profile")).unwrap();
        fs::create_dir_all(runtime_dir(&home,id)).unwrap();
        fs::create_dir_all(release_dir(&home,id)).unwrap();
        atomic_write_json(&dir.join("rollback.json"), &json!({"generationId":id,"savedAt":saved}),0o600).unwrap();
        atomic_write_json(&generation_manifest_path(&home,id),
            &json!({"runtime":{"id":id},"assistant":{"artifactId":id}}),0o600).unwrap();
    }
    let preview = super::gc::analyze_with_keep(&home,1).unwrap();
    assert_eq!(preview["reclaimable"].as_array().unwrap().len(),4);
    assert!(rollback_dir(&home,"gen-z").exists());
    let applied = super::gc::apply_with_keep(&home,1).unwrap();
    assert_eq!(applied["reclaimable"],preview["reclaimable"]);
    for cat in ["deployments","rollback","runtimes","releases"] {
        assert!(home.join(cat).join("gen-a").exists());
        assert!(!home.join(cat).join("gen-z").exists());
    }
    fs::remove_dir_all(home).unwrap();
}

#[test]
fn pending_required_plugin_blocks_heartbeat_validation() {
    let home = temp_dir("pending-plugin-hb");
    let entry = home.join("runtimes/rt-1/node_modules/@deepseek-ai/dsh/lib/bin.js");
    fs::create_dir_all(entry.parent().unwrap()).unwrap();
    fs::write(&entry, "#!/usr/bin/env node\n").unwrap();
    let now = now_ms().unwrap();
    atomic_write_json(
        &home.join("run/heartbeat.json"),
        &json!({
            "ts": now,
            "pid": 42,
            "runtime": {
                "dshVersion": "0.4.0-alpha.2",
                "dshEntry": entry.to_string_lossy(),
                "generationId": "gen-1",
                "plugins": [
                    {"name": "@junjiangao/assistant-startup", "status": "loaded", "error": null},
                    {"name": "@deepseek-ai/dsh-im-connector", "status": "pending", "error": "waiting for services: im"}
                ]
            }
        }),
        0o600,
    )
    .unwrap();
    let err = super::switch::validate_runtime_heartbeat(&home, "gen-1", "0.4.0-alpha.2", &entry, Some(42), now - 1000)
        .unwrap_err();
    assert!(err.contains("未激活"), "unexpected err: {err}");
    fs::remove_dir_all(home).unwrap();
}

#[test]
fn b1_dev_and_local_source_paths_inspect_and_checkout_041_and_024() {
    let root = temp_dir("b1-dev-local");
    let home = root.join("home");
    let repo = root.join("repo");
    fs::create_dir_all(&home).unwrap();
    fs::create_dir_all(repo.join("deploy/bin")).unwrap();
    fs::write(repo.join("deploy/install.sh"), "#!/bin/sh\n").unwrap();
    fs::write(repo.join("deploy/runtime-utils.mjs"), "export {};\n").unwrap();
    fs::write(repo.join("deploy/bin/doctor.sh"), "#!/bin/sh\n").unwrap();
    fs::write(
        repo.join("deploy/gen-preset.mjs"),
        "const BASELINE_VERSION = '0.4.1-alpha.1';\n",
    )
    .unwrap();
    fs::write(repo.join("Cargo.toml"), include_str!("../../Cargo.toml")).unwrap();
    fs::write(repo.join("package.json"), include_str!("../../package.json")).unwrap();

    let git = |args: &[&str]| {
        let status = std::process::Command::new("git")
            .arg("-C")
            .arg(&repo)
            .args(args)
            .status()
            .unwrap();
        assert!(status.success(), "git {args:?} failed");
    };
    git(&["init", "-b", "main"]);
    git(&["config", "user.name", "test"]);
    git(&["config", "user.email", "test@example.invalid"]);
    git(&["add", "."]);
    git(&["commit", "-m", "seed"]);

    let repo_canon = repo.canonicalize().unwrap();
    let repo_url = format!("file://{}", repo_canon.display());

    // local 通道路径（同版 CLI 0.2.4 返回 none，跳过重复自更新）
    let local_source = super::source::Source::Local(repo_canon.clone());
    let local_target = local_source.inspect().unwrap();
    assert_eq!(local_target.pin, "0.4.1-alpha.1");
    assert_eq!(local_target.cli_version.as_deref(), Some(env!("CARGO_PKG_VERSION")));
    assert_eq!(local_target.cli_method(), "none");
    let local_co = local_source.checkout().unwrap();
    assert_eq!(local_co.kind, "local");
    assert_eq!(local_co.root, repo_canon);
    assert!(local_co.commit.is_some());

    // dev（git）通道路径（同版 CLI 跳过；更高版本触发 source 自更新）
    let dev_source = super::source::Source::configured(
        &home,
        Some("dev"),
        Some(repo_url.clone()),
        Some("main".into()),
        None,
    )
    .unwrap();
    let dev_target = dev_source.inspect().unwrap();
    assert_eq!(dev_target.pin, "0.4.1-alpha.1");
    assert_eq!(dev_target.cli_version.as_deref(), Some(env!("CARGO_PKG_VERSION")));
    assert_eq!(dev_target.cli_method(), "none");
    let dev_co = dev_source.checkout().unwrap();
    assert_eq!(dev_co.kind, "git");
    assert_eq!(dev_co.commit, local_co.commit);
    let fixed = dev_co.fixed_target(env!("CARGO_PKG_VERSION"));

    // 模拟目标仓库 CLI 版本高于当前（0.2.6）：local 与 dev 均触发 source 自更新
    fs::write(
        repo.join("Cargo.toml"),
        "[package]\nname = \"dsh-assistant\"\nversion = \"0.2.6\"\n",
    )
    .unwrap();
    git(&["add", "Cargo.toml"]);
    git(&["commit", "-m", "bump-cli"]);
    let resumed = super::source::Source::Git { url: repo_url.clone(), reference: "main".into() }
        .upgrade_checkout(Some(&fixed), true).unwrap();
    assert_eq!(resumed.commit, dev_co.commit);
    assert_eq!(resumed.root, dev_co.root);
    let newer = super::source::Source::Local(repo_canon.clone()).checkout().unwrap();
    let (_, _, reentered, _) = crate::parse_upgrade_sync_args(&["--skip-cli-update".into()]).unwrap();
    assert!(crate::self_update::maybe_update_cli_and_exec(&newer, &[], reentered)
        .unwrap_err().contains("版本仍不匹配"));
    let local_newer = super::source::Source::Local(repo_canon.clone()).inspect().unwrap();
    assert_eq!(local_newer.cli_version.as_deref(), Some("0.2.6"));
    assert_eq!(local_newer.cli_method(), "source");
    let dev_newer = super::source::Source::configured(
        &home,
        Some("dev"),
        Some(repo_url),
        Some("main".into()),
        None,
    )
    .unwrap()
    .inspect()
    .unwrap();
    assert_eq!(dev_newer.cli_version.as_deref(), Some("0.2.6"));
    assert_eq!(dev_newer.cli_method(), "source");

    let _ = fs::remove_dir_all(&root);
}
