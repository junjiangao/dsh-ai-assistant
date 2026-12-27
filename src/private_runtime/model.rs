//! Canonical JSON models, disk paths, and atomic persistence
//! for private DSH runtimes, artifacts, generations, staging plans, and rollback records.

use crate::private_runtime::hash::sha256_file;
use serde_json::{json, Value};
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

pub const CLI_PROTOCOL_VERSION: u32 = 2;
pub const SCHEMA_VERSION: u32 = 1;
pub const DEFAULT_PLAN_TTL_SECS: u64 = 24 * 60 * 60;

pub fn now_secs() -> Result<u64, String> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .map_err(|e| format!("无法读取系统时间：{e}"))
}

pub fn now_ms() -> Result<u64, String> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .map_err(|e| format!("无法读取系统时间：{e}"))
}

pub fn active_pointer_path(home: &Path) -> PathBuf {
    home.join("run/active.json")
}

pub fn runtimes_dir(home: &Path) -> PathBuf {
    home.join("runtimes")
}

pub fn runtime_dir(home: &Path, runtime_id: &str) -> PathBuf {
    runtimes_dir(home).join(runtime_id)
}

pub fn releases_dir(home: &Path) -> PathBuf {
    home.join("releases")
}

pub fn release_dir(home: &Path, artifact_id: &str) -> PathBuf {
    releases_dir(home).join(artifact_id)
}

pub fn deployments_dir(home: &Path) -> PathBuf {
    home.join("deployments")
}

pub fn generation_dir(home: &Path, generation_id: &str) -> PathBuf {
    deployments_dir(home).join(generation_id)
}

pub fn generation_manifest_path(home: &Path, generation_id: &str) -> PathBuf {
    generation_dir(home, generation_id).join("manifest.json")
}

pub fn staging_dir(home: &Path) -> PathBuf {
    home.join("staging")
}

pub fn plan_dir(home: &Path, plan_id: &str) -> PathBuf {
    staging_dir(home).join(plan_id)
}

pub fn rollback_root(home: &Path) -> PathBuf {
    home.join("rollback")
}

pub fn rollback_dir(home: &Path, generation_id: &str) -> PathBuf {
    rollback_root(home).join(generation_id)
}

pub fn quarantine_root(home: &Path) -> PathBuf {
    home.join("quarantine")
}

pub fn profile_dir(home: &Path) -> PathBuf {
    home.join("profiles/assistant")
}

pub fn sync_dir(dir: &Path) -> Result<(), String> {
    let f = File::open(dir).map_err(|e| format!("无法打开目录 {} 同步：{e}", dir.display()))?;
    f.sync_all()
        .map_err(|e| format!("同步目录 {} 失败：{e}", dir.display()))
}

/// Atomically writes JSON to `target` via a same-directory temp file + `fsync` + `rename` + parent dir `fsync`.
pub fn atomic_write_json(target: &Path, value: &Value, mode: u32) -> Result<(), String> {
    let mut bytes = serde_json::to_vec_pretty(value)
        .map_err(|e| format!("序列化 JSON 失败：{e}"))?;
    bytes.push(b'\n');
    atomic_write_bytes(target, &bytes, mode)
}

pub fn atomic_write_bytes(target: &Path, bytes: &[u8], mode: u32) -> Result<(), String> {
    let parent = target
        .parent()
        .ok_or_else(|| format!("路径 {} 缺少父目录", target.display()))?;
    fs::create_dir_all(parent)
        .map_err(|e| format!("无法创建目录 {}：{e}", parent.display()))?;
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let file_name = target
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("file");
    let tmp = parent.join(format!(".{file_name}.{}.{stamp}.tmp", std::process::id()));
    let write_res = (|| -> std::io::Result<()> {
        let mut f = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(mode)
            .open(&tmp)?;
        f.write_all(bytes)?;
        f.set_permissions(std::os::unix::fs::PermissionsExt::from_mode(mode))?;
        f.sync_all()?;
        fs::rename(&tmp, target)?;
        Ok(())
    })();
    if let Err(e) = write_res {
        let _ = fs::remove_file(&tmp);
        return Err(format!("原子写入 {} 失败：{e}", target.display()));
    }
    sync_dir(parent)?;
    Ok(())
}

pub fn read_json_file(path: &Path) -> Result<Value, String> {
    let bytes = fs::read(path)
        .map_err(|e| format!("无法读取 {}：{e}", path.display()))?;
    serde_json::from_slice(&bytes)
        .map_err(|e| format!("无法解析 {}：{e}", path.display()))
}

/// Returns true when the DSH semver uses `im_sessions` storage v2 (`>= 0.4.0-0`).
pub fn dsh_requires_im_sessions_v2(version: &str) -> bool {
    let v = version.trim().trim_start_matches('v');
    let core = v.split(['-', '+']).next().unwrap_or("");
    let mut parts = core.split('.');
    let major = parts.next().and_then(|s| s.parse::<u64>().ok()).unwrap_or(0);
    let minor = parts.next().and_then(|s| s.parse::<u64>().ok()).unwrap_or(0);
    major > 0 || minor >= 4
}

/// Evaluates upgrade compatibility metadata while protecting cross-epoch (`<0.4.0` vs `>=0.4.0`)
/// storage transitions:
/// - Same storage epoch (both `<0.4.0` or both `>=0.4.0`, or initial install): `bidirectional`.
/// - Forward `<0.4.0 -> >=0.4.0`: `forward_only` (`allowsActivation: true`, but once the
///   candidate host starts and may upgrade other storage domains like `workspace`/`schedule`,
///   automatic rollback back to `0.3.x` is disabled).
/// - Downgrade `>=0.4.0 -> <0.4.0`: `incompatible_downgrade` (`allowsActivation: false`),
///   preventing explicit `upgrade --rollback` from launching `0.3.x` against v2 storage.
pub fn evaluate_compatibility(
    from_dsh: Option<&str>,
    to_dsh: &str,
    _domain_evidence: Option<&Value>,
) -> Value {
    let from_v2 = from_dsh.map(dsh_requires_im_sessions_v2);
    let to_v2 = dsh_requires_im_sessions_v2(to_dsh);

    match (from_v2, to_v2) {
        (Some(false), true) => json!({
            "fromDsh": from_dsh,
            "toDsh": to_dsh,
            "class": "forward_only",
            "allowsAutomaticRollbackAfterDataTouch": false,
            "allowsActivation": true,
            "reason": "跨存储代际升级（DSH <0.4.0 → >=0.4.0）：需先手动迁移旧 v1 im_sessions 存储或全新重装；候选宿主启动触达其他存储域后不支持自动回退到 0.3.x",
        }),
        (Some(true), false) => json!({
            "fromDsh": from_dsh,
            "toDsh": to_dsh,
            "class": "incompatible_downgrade",
            "allowsAutomaticRollbackAfterDataTouch": false,
            "allowsActivation": false,
            "reason": "禁止从 DSH >=0.4.0 直接降级到 <0.4.0：缺少 im_sessions v2→v1 及其他存储域逆向迁移，旧宿主无法安全读取已升级存储",
        }),
        _ => json!({
            "fromDsh": from_dsh,
            "toDsh": to_dsh,
            "class": "bidirectional",
            "allowsAutomaticRollbackAfterDataTouch": true,
            "allowsActivation": true,
        }),
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ActivePointer {
    pub schema_version: u32,
    pub transaction_id: String,
    pub generation_id: String,
    pub manifest_digest: String,
    pub previous_generation_id: Option<String>,
    pub committed_at: u64,
    pub pending_first_start_verification: bool,
}

impl ActivePointer {
    pub fn load(home: &Path) -> Result<Option<Self>, String> {
        let path = active_pointer_path(home);
        if !path.exists() {
            return Ok(None);
        }
        let val = read_json_file(&path)?;
        let schema_version = val["schemaVersion"]
            .as_u64()
            .ok_or("active.json 缺少 schemaVersion")? as u32;
        if schema_version != SCHEMA_VERSION {
            return Err(format!(
                "active.json 协议版本 {schema_version} 不受当前 CLI 支持（期望 {SCHEMA_VERSION}）"
            ));
        }
        let transaction_id = val["transactionId"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or("active.json 缺少 transactionId")?
            .to_owned();
        let generation_id = val["generationId"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or("active.json 缺少 generationId")?
            .to_owned();
        let manifest_digest = val["manifestDigest"]
            .as_str()
            .filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
            .ok_or("active.json 缺少有效的 manifestDigest")?
            .to_owned();
        let previous_generation_id = val["previousGenerationId"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let committed_at = val["committedAt"].as_u64().unwrap_or(0);
        let pending_first_start_verification = val["pendingFirstStartVerification"]
            .as_bool()
            .unwrap_or(false);
        Ok(Some(Self {
            schema_version,
            transaction_id,
            generation_id,
            manifest_digest,
            previous_generation_id,
            committed_at,
            pending_first_start_verification,
        }))
    }

    pub fn save_atomic(&self, home: &Path) -> Result<(), String> {
        let payload = json!({
            "schemaVersion": self.schema_version,
            "transactionId": self.transaction_id,
            "generationId": self.generation_id,
            "manifestDigest": self.manifest_digest,
            "previousGenerationId": self.previous_generation_id,
            "committedAt": self.committed_at,
            "pendingFirstStartVerification": self.pending_first_start_verification,
        });
        atomic_write_json(&active_pointer_path(home), &payload, 0o644)
    }

    /// Loads and verifies that the generation manifest on disk matches `manifest_digest`.
    pub fn load_verified_manifest(&self, home: &Path) -> Result<Value, String> {
        let path = generation_manifest_path(home, &self.generation_id);
        if !path.is_file() {
            return Err(format!(
                "活动代 {} 的清单缺失：{}",
                self.generation_id,
                path.display()
            ));
        }
        let actual_digest = sha256_file(&path)?;
        if actual_digest != self.manifest_digest {
            return Err(format!(
                "活动代 {} 的清单摘要不匹配（期望 {}，实际 {}）",
                self.generation_id, self.manifest_digest, actual_digest
            ));
        }
        let manifest = read_json_file(&path)?;
        if manifest["generationId"].as_str() != Some(self.generation_id.as_str()) {
            return Err(format!(
                "清单内部 generationId 与 active.json 不一致（期望 {}）",
                self.generation_id
            ));
        }
        Ok(manifest)
    }
}

pub fn is_valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && !id.starts_with('.')
        && !id.contains("..")
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cross_dsh_versions_are_allowed_without_manual_evidence() {
        let same = evaluate_compatibility(Some("0.4.0-alpha.2"), "0.4.0-alpha.2", None);
        assert_eq!(same["class"], "bidirectional");
        assert_eq!(same["allowsActivation"], true);
        assert_eq!(same["allowsAutomaticRollbackAfterDataTouch"], true);

        let cross = evaluate_compatibility(Some("0.4.0-alpha.2"), "0.4.0-rc.1", None);
        assert_eq!(cross["class"], "bidirectional");
        assert_eq!(cross["allowsActivation"], true);
        assert_eq!(cross["allowsAutomaticRollbackAfterDataTouch"], true);

        let rc = evaluate_compatibility(Some("0.4.0-alpha.2"), "0.4.0", None);
        assert_eq!(rc["class"], "bidirectional");
        assert_eq!(rc["allowsActivation"], true);

        let forward = evaluate_compatibility(Some("0.3.0-rc.4"), "0.4.0-alpha.2", None);
        assert_eq!(forward["class"], "forward_only");
        assert_eq!(forward["allowsActivation"], true);
        assert_eq!(forward["allowsAutomaticRollbackAfterDataTouch"], false);

        let downgrade = evaluate_compatibility(Some("0.4.0-alpha.2"), "0.3.0-rc.4", None);
        assert_eq!(downgrade["class"], "incompatible_downgrade");
        assert_eq!(downgrade["allowsActivation"], false);
        assert_eq!(downgrade["allowsAutomaticRollbackAfterDataTouch"], false);
    }
}
