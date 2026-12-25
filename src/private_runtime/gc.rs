//! Reference-counted retention and recoverable quarantine garbage collection (P5, Section 9, A10).

use crate::private_runtime::model::{
    deployments_dir, generation_manifest_path, now_secs, quarantine_root, read_json_file,
    releases_dir, rollback_root, runtimes_dir, staging_dir, ActivePointer,
};
use crate::upgrade_transaction::UpgradeLock;
use crate::home_dir;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::ffi::OsString;
use std::fs;
use std::path::Path;

const GC_HELP: &str = "\
用法：dsh-assistant gc [--home <数据根>] [--apply] [--purge-quarantine] [--json]

默认以只读干跑模式计算引用并列出可回收对象与受保护原因：
  --apply             获取实例锁后将未引用对象移入 quarantine/<gcId>/（可恢复）
  --purge-quarantine  清理 quarantine/ 下已隔离的旧对象
  --json              输出 JSON 报告";

#[derive(Default)]
struct RefSet {
    generations: BTreeMap<String, Vec<String>>,
    runtimes: BTreeMap<String, Vec<String>>,
    artifacts: BTreeMap<String, Vec<String>>,
    plans: BTreeMap<String, Vec<String>>,
    rollbacks: BTreeMap<String, Vec<String>>,
}

impl RefSet {
    fn protect_gen(&mut self, home: &Path, gen_id: &str, reason: &str) {
        self.generations
            .entry(gen_id.to_owned())
            .or_default()
            .push(reason.to_owned());
        self.rollbacks
            .entry(gen_id.to_owned())
            .or_default()
            .push(reason.to_owned());
        if let Ok(manifest) = read_json_file(&generation_manifest_path(home, gen_id)) {
            if let Some(rt) = manifest["runtime"]["id"].as_str() {
                self.runtimes
                    .entry(rt.to_owned())
                    .or_default()
                    .push(format!("{reason} ({gen_id})"));
            }
            if let Some(art) = manifest["assistant"]["artifactId"].as_str() {
                self.artifacts
                    .entry(art.to_owned())
                    .or_default()
                    .push(format!("{reason} ({gen_id})"));
            }
        }
    }
}

fn collect_references(home: &Path, now: u64) -> RefSet {
    let mut refs = RefSet::default();
    refs.rollbacks
        .entry("initial-legacy".into())
        .or_default()
        .push("legacy_adoption".into());
    if let Ok(path) = home.join("repo").canonicalize() {
        if let Ok(rel) = path.strip_prefix(releases_dir(home)) {
            if let Some(id) = rel.iter().next().and_then(|n| n.to_str()) {
                refs.artifacts
                    .entry(id.into())
                    .or_default()
                    .push("repo".into());
            }
        }
    }

    // 1 & 2: Active generation & latest recoverable previous generation.
    if let Ok(Some(active)) = ActivePointer::load(home) {
        refs.protect_gen(home, &active.generation_id, "active_generation");
        if let Some(prev) = active.previous_generation_id.as_deref() {
            refs.protect_gen(home, prev, "latest_recoverable_previous");
        }
    }

    // 3: Pending transaction references.
    let txn_state = home.join("run/upgrade-transaction/private-state.json");
    if let Ok(state) = read_json_file(&txn_state) {
        if let Some(g) = state["fromGenerationId"].as_str() {
            refs.protect_gen(home, g, "pending_transaction_from");
        }
        if let Some(g) = state["toGenerationId"].as_str() {
            refs.protect_gen(home, g, "pending_transaction_to");
        }
        if let Some(rt) = state["runtimeId"].as_str() {
            refs.runtimes
                .entry(rt.to_owned())
                .or_default()
                .push("pending_transaction".into());
        }
        if let Some(pid) = state["planId"].as_str() {
            refs.plans
                .entry(pid.to_owned())
                .or_default()
                .push("pending_transaction".into());
        }
    }

    // 4: Unexpired staging plans.
    if let Ok(entries) = fs::read_dir(staging_dir(home)) {
        for entry in entries.flatten() {
            let plan_id = entry.file_name().to_string_lossy().into_owned();
            let p_file = entry.path().join("plan.json");
            if let Ok(plan) = read_json_file(&p_file) {
                let expires_at = plan["expiresAt"].as_u64().unwrap_or(0);
                let consumed = plan["status"].as_str() == Some("consumed");
                if !consumed && now <= expires_at {
                    refs.plans
                        .entry(plan_id.clone())
                        .or_default()
                        .push("unexpired_plan".into());
                    if let Some(g) = plan["targetGenerationId"].as_str() {
                        refs.protect_gen(home, g, &format!("unexpired_plan:{plan_id}"));
                    }
                    if let Some(rt) = plan["runtimeId"].as_str() {
                        refs.runtimes
                            .entry(rt.to_owned())
                            .or_default()
                            .push(format!("unexpired_plan:{plan_id}"));
                    }
                    if let Some(art) = plan["targetArtifactId"].as_str() {
                        refs.artifacts
                            .entry(art.to_owned())
                            .or_default()
                            .push(format!("unexpired_plan:{plan_id}"));
                    }
                }
            }
        }
    }

    // 5: Live running process references from heartbeat.json (if PID is still alive).
    if let Ok(hb) = read_json_file(&home.join("run/heartbeat.json")) {
        let alive = hb["pid"]
            .as_u64()
            .is_some_and(|pid| Path::new(&format!("/proc/{pid}")).exists());
        if alive {
            if let Some(g) = hb["runtime"]["generationId"].as_str() {
                refs.protect_gen(home, g, "live_process");
            }
            if let Some(rt) = hb["runtime"]["runtimeId"].as_str() {
                refs.runtimes
                    .entry(rt.to_owned())
                    .or_default()
                    .push("live_process".into());
            }
        }
    }

    refs
}

fn dir_size_bytes(path: &Path) -> u64 {
    let Ok(meta) = fs::symlink_metadata(path) else {
        return 0;
    };
    if meta.file_type().is_symlink() {
        return meta.len();
    }
    if meta.is_file() {
        return meta.len();
    }
    let mut total = 0u64;
    if let Ok(entries) = fs::read_dir(path) {
        for entry in entries.flatten() {
            total = total.saturating_add(dir_size_bytes(&entry.path()));
        }
    }
    total
}

fn scan_category(
    root: &Path,
    category: &str,
    protected_map: &BTreeMap<String, Vec<String>>,
    protected_out: &mut Vec<Value>,
    reclaimable_out: &mut Vec<(String, String, u64)>,
) {
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    let mut names: BTreeSet<String> = BTreeSet::new();
    for entry in entries.flatten() {
        if entry.file_type().is_ok_and(|t| t.is_dir()) {
            let name = entry.file_name().to_string_lossy().into_owned();
            if !name.starts_with('.') {
                names.insert(name);
            }
        }
    }
    for name in names {
        let dir = root.join(&name);
        let bytes = dir_size_bytes(&dir);
        // Check user `.keep` marker.
        if dir.join(".keep").exists() {
            protected_out.push(json!({
                "category": category,
                "id": name,
                "bytes": bytes,
                "reasons": ["user_keep_marker"],
            }));
            continue;
        }
        if let Some(reasons) = protected_map.get(&name) {
            protected_out.push(json!({
                "category": category,
                "id": name,
                "bytes": bytes,
                "reasons": reasons,
            }));
        } else {
            reclaimable_out.push((category.to_owned(), name, bytes));
        }
    }
}

pub fn analyze_gc(home: &Path) -> Result<Value, String> {
    let now = now_secs()?;
    let refs = collect_references(home, now);
    let mut protected: Vec<Value> = Vec::new();
    let mut reclaimable: Vec<(String, String, u64)> = Vec::new();

    scan_category(&deployments_dir(home), "deployments", &refs.generations, &mut protected, &mut reclaimable);
    scan_category(&runtimes_dir(home), "runtimes", &refs.runtimes, &mut protected, &mut reclaimable);
    scan_category(&releases_dir(home), "releases", &refs.artifacts, &mut protected, &mut reclaimable);
    scan_category(&staging_dir(home), "staging", &refs.plans, &mut protected, &mut reclaimable);
    scan_category(&rollback_root(home), "rollback", &refs.rollbacks, &mut protected, &mut reclaimable);

    let reclaimable_bytes: u64 = reclaimable.iter().map(|(_, _, b)| *b).sum();
    let reclaimable_json: Vec<Value> = reclaimable
        .into_iter()
        .map(|(cat, id, bytes)| {
            json!({
                "category": cat,
                "id": id,
                "bytes": bytes,
            })
        })
        .collect();

    Ok(json!({
        "home": home.to_string_lossy(),
        "dryRun": true,
        "reclaimableBytes": reclaimable_bytes,
        "reclaimable": reclaimable_json,
        "protected": protected,
    }))
}

pub fn apply_gc(home: &Path) -> Result<Value, String> {
    let _guard = UpgradeLock::acquire_exclusive(home)?;
    crate::upgrade_transaction::require_clear_transaction(home)?;
    if let Some(active) = ActivePointer::load(home)? {
        active.load_verified_manifest(home)?;
    }
    let report = analyze_gc(home)?;
    let items = report["reclaimable"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    if items.is_empty() {
        let mut out = report;
        out["dryRun"] = json!(false);
        out["quarantineDir"] = Value::Null;
        out["movedCount"] = json!(0);
        return Ok(out);
    }

    let gc_id = format!("gc-{}-{}", now_secs()?, std::process::id());
    let q_dir = quarantine_root(home).join(&gc_id);
    fs::create_dir_all(&q_dir).map_err(|e| format!("无法创建隔离目录 {}：{e}", q_dir.display()))?;

    let mut moved = 0usize;
    for item in &items {
        let cat = item["category"].as_str().unwrap_or("");
        let id = item["id"].as_str().unwrap_or("");
        if cat.is_empty() || id.is_empty() {
            continue;
        }
        let src = home.join(cat).join(id);
        let dst_cat = q_dir.join(cat);
        fs::create_dir_all(&dst_cat)
            .map_err(|e| format!("无法创建隔离分类目录 {}：{e}", dst_cat.display()))?;
        let dst = dst_cat.join(id);
        if src.exists() {
            fs::rename(&src, &dst).map_err(|e| {
                format!(
                    "移入隔离目录失败（{} -> {}）：{e}",
                    src.display(),
                    dst.display()
                )
            })?;
            moved += 1;
        }
    }

    let mut out = report;
    out["dryRun"] = json!(false);
    out["quarantineDir"] = json!(q_dir.to_string_lossy());
    out["movedCount"] = json!(moved);
    Ok(out)
}

pub fn purge_quarantine(home: &Path) -> Result<Value, String> {
    let _guard = UpgradeLock::acquire_exclusive(home)?;
    let q_root = quarantine_root(home);
    if !q_root.is_dir() {
        return Ok(json!({ "purgedEntries": 0, "freedBytes": 0 }));
    }
    let mut count = 0usize;
    let mut freed = 0u64;
    for entry in fs::read_dir(&q_root).map_err(|e| e.to_string())?.flatten() {
        let path = entry.path();
        freed = freed.saturating_add(dir_size_bytes(&path));
        if path.is_dir() {
            fs::remove_dir_all(&path)
                .map_err(|e| format!("删除隔离目录 {} 失败：{e}", path.display()))?;
        } else {
            fs::remove_file(&path)
                .map_err(|e| format!("删除隔离文件 {} 失败：{e}", path.display()))?;
        }
        count += 1;
    }
    Ok(json!({
        "purgedEntries": count,
        "freedBytes": freed,
    }))
}

pub fn run_gc_cmd(args: &[OsString]) -> Result<u8, String> {
    let mut home_args: Vec<OsString> = Vec::new();
    let mut apply = false;
    let mut purge = false;
    let mut json_out = false;

    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        match arg.to_str() {
            Some("-h" | "--help") => {
                println!("{GC_HELP}");
                return Ok(0);
            }
            Some("--home") => {
                let v = iter.next().filter(|v| !v.is_empty()).ok_or("--home 需要目录路径")?;
                home_args.push(arg.clone());
                home_args.push(v.clone());
            }
            Some(text) if text.starts_with("--home=") => home_args.push(arg.clone()),
            Some("--apply") => apply = true,
            Some("--purge-quarantine") => purge = true,
            Some("--json") => json_out = true,
            _ => return Err(format!("未知 gc 参数：{}", arg.to_string_lossy())),
        }
    }

    let home = home_dir(&home_args)?;
    let result = if purge {
        purge_quarantine(&home)?
    } else if apply {
        apply_gc(&home)?
    } else {
        analyze_gc(&home)?
    };

    if json_out {
        println!(
            "{}",
            serde_json::to_string_pretty(&result).map_err(|e| e.to_string())?
        );
    } else if purge {
        println!(
            "已清理隔离区 {} 项，释放 {} 字节。",
            result["purgedEntries"], result["freedBytes"]
        );
    } else if apply {
        println!(
            "已将 {} 个未引用对象移入可恢复隔离目录：{}",
            result["movedCount"],
            result["quarantineDir"].as_str().unwrap_or("无")
        );
    } else {
        println!(
            "干跑完成：可回收 {} 项（{} 字节），受保护 {} 项。传入 --apply 可移入可恢复隔离区。",
            result["reclaimable"].as_array().map(|a| a.len()).unwrap_or(0),
            result["reclaimableBytes"],
            result["protected"].as_array().map(|a| a.len()).unwrap_or(0),
        );
    }
    Ok(0)
}
