//! repo 只投影已提交的制品。禁止通过兼容链接更新源码。
use super::model::{atomic_write_json, read_json_file, sync_dir, ActivePointer};
use super::resolver::resolve_managed_runtime;
use serde_json::{json, Value};
use std::{
    fs,
    os::unix::fs::{symlink, MetadataExt},
    path::{Path, PathBuf},
};

fn marker(home: &Path) -> PathBuf {
    home.join("run/managed-repo.json")
}

pub fn snapshot(home: &Path) -> Result<Value, String> {
    let path = home.join("repo");
    let meta = match fs::symlink_metadata(&path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Value::Null),
        Err(e) => return Err(e.to_string()),
    };
    let id = json!([meta.dev(), meta.ino()]);
    if meta.is_symlink() {
        let raw = fs::read_link(&path).map_err(|e| e.to_string())?;
        let target = home.join(&raw);
        let real = target.canonicalize().unwrap_or(target.clone());
        let owned = read_json_file(&marker(home))
            .ok()
            .is_some_and(|m| m["target"] == json!(target) && m["id"] == id);
        let old = real.file_name().is_some_and(|n| n == "repo")
            && real.parent().and_then(Path::parent)
                == Some(home.join("assistant-releases").as_path())
            && crate::is_checkout(&real);
        let artifact = real.parent() == Some(home.join("releases").as_path())
            && read_json_file(&real.join("artifact.json"))
                .ok()
                .is_some_and(|m| {
                    m["artifactId"].as_str() == real.file_name().and_then(|n| n.to_str())
                });
        if !(owned || old || artifact) {
            return Err(format!("repo 链接归属不明，保留原状：{}", raw.display()));
        }
        return Ok(json!({"kind":"link","raw":raw,"id":id}));
    }
    if meta.is_dir() && crate::is_checkout(&path) {
        let state = crate::channel::load_state(home);
        let commit = crate::upgrade_transaction::app_commit(&path);
        if state.install_mode == "cli" && commit.is_some() && commit == state.current_commit {
            let out = std::process::Command::new("git")
                .args(["--no-optional-locks", "-C"])
                .arg(&path)
                .args(["status", "--porcelain", "--untracked-files=all"])
                .output()
                .map_err(|e| e.to_string())?;
            if out.status.success() && out.stdout.is_empty() {
                return Ok(json!({"kind":"cache","id":id,"commit":commit}));
            }
        }
    }
    Err("repo 是自管目录、未核实的旧缓存或含本地修改，请先保留并移出该入口".into())
}

pub fn publish(home: &Path, before: &Value) -> Result<(), String> {
    let active = resolve_managed_runtime(home, None)?;
    let target = active
        .artifact_dir
        .ok_or("活动代缺少助手制品，无法发布 repo")?;
    if target.canonicalize().map_err(|e| e.to_string())? != target
        || read_json_file(&target.join("artifact.json"))?["artifactId"]
            != active.manifest["assistant"]["artifactId"]
    {
        return Err("助手制品目录身份不符".into());
    }
    let path = home.join("repo");
    let txn = active.active_pointer.ok_or("缺少活动指针")?.transaction_id;
    if !super::model::is_valid_id(&txn) {
        return Err("事务编号无效".into());
    }
    let backup = home.join(format!(".repo-before-{txn}"));
    if fs::read_link(&path).ok().as_ref() != Some(&target) {
        let current = snapshot(home)?;
        let moved = before["kind"] == "cache"
            && current.is_null()
            && fs::symlink_metadata(&backup)
                .is_ok_and(|m| m.is_dir() && json!([m.dev(), m.ino()]) == before["id"]);
        if &current != before && !moved {
            return Err("repo 已被外部修改，保留未决事务".into());
        }
        let next = home.join(format!(".repo-next-{txn}"));
        if fs::read_link(&next).ok().as_ref() != Some(&target) {
            symlink(&target, &next).map_err(|e| e.to_string())?;
        }
        if current["kind"] == "cache" {
            if fs::symlink_metadata(&backup).is_ok() {
                return Err("旧缓存备份路径冲突".into());
            }
            fs::rename(&path, &backup).map_err(|e| e.to_string())?;
            sync_dir(home)?;
        }
        fs::rename(next, &path).map_err(|e| format!("发布 repo 失败：{e}"))?;
        sync_dir(home)?;
    }
    if path.canonicalize().map_err(|e| e.to_string())? != target {
        return Err("repo 发布后指向不符".into());
    }
    let meta = fs::symlink_metadata(path).map_err(|e| e.to_string())?;
    atomic_write_json(
        &marker(home),
        &json!({"target":target,"id":[meta.dev(),meta.ino()]}),
        0o600,
    )
}

pub fn repair(home: &Path) -> Result<(), String> {
    let _lock = crate::upgrade_transaction::UpgradeLock::acquire_exclusive(home)?;
    crate::upgrade_transaction::require_clear_transaction(home)?;
    let home = home.canonicalize().map_err(|e| e.to_string())?;
    ActivePointer::load(&home)?.ok_or("缺少活动代")?;
    let before = snapshot(&home)?;
    if before["kind"] == "cache" {
        return Err("实体缓存须通过维护事务迁移".into());
    }
    publish(&home, &before)
}
