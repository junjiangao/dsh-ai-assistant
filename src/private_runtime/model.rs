//! Canonical JSON models, disk paths, directional compatibility matrix, and atomic persistence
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
    let bytes = serde_json::to_vec_pretty(value)
        .map_err(|e| format!("序列化 JSON 失败：{e}"))?;
    let write_res = (|| -> std::io::Result<()> {
        let mut f = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(mode)
            .open(&tmp)?;
        f.write_all(&bytes)?;
        f.write_all(b"\n")?;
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

/// Directional data compatibility class (Section 7.1).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CompatibilityClass {
    Bidirectional,
    Reversible,
    Irreversible,
    Unknown,
}

impl CompatibilityClass {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Bidirectional => "bidirectional",
            Self::Reversible => "reversible",
            Self::Irreversible => "irreversible",
            Self::Unknown => "unknown",
        }
    }

    pub fn from_str(s: &str) -> Self {
        match s {
            "bidirectional" => Self::Bidirectional,
            "reversible" => Self::Reversible,
            "irreversible" => Self::Irreversible,
            _ => Self::Unknown,
        }
    }

    /// Combines multiple domain classifications conservatively:
    /// irreversible > unknown > reversible > bidirectional.
    pub fn combine(self, other: Self) -> Self {
        use CompatibilityClass::*;
        match (self, other) {
            (Unknown, _) | (_, Unknown) => Unknown,
            (Irreversible, _) | (_, Irreversible) => Irreversible,
            (Reversible, _) | (_, Reversible) => Reversible,
            (Bidirectional, Bidirectional) => Bidirectional,
        }
    }
}

/// Required persistence domains that must be evaluated before claiming full rollbackability.
pub const REQUIRED_DATA_DOMAINS: &[&str] = &[
    "profileRewrite",
    "credentials",
    "sessions",
    // DSH 0.4.0-alpha.1 changes the workspace and schedule schemas and
    // replaces the IM session binding model. Keep each domain explicit so a
    // release cannot claim rollback safety from the DSH version alone.
    "workspaceRegistry",
    "imSessions",
    "imMessages",
    "imReceipts",
    "imCursors",
    "scheduleHistory",
    "assistantTasksMemory",
    "assistantDeliveryState",
];

/// Evaluates directional compatibility across all required data domains.
/// Never guesses compatibility by patch or RC number; if any required domain is missing or unknown,
/// overall class cannot be `bidirectional` or `reversible`.
pub fn evaluate_compatibility(
    from_dsh: Option<&str>,
    to_dsh: &str,
    domain_evidence: Option<&Value>,
) -> Value {
    let same_dsh = from_dsh.is_some_and(|from| !from.is_empty() && from == to_dsh);
    let mut domains = serde_json::Map::new();
    let mut overall = CompatibilityClass::Bidirectional;
    let mut evidence: Vec<Value> = Vec::new();

    for &domain in REQUIRED_DATA_DOMAINS {
        let explicit = domain_evidence
            .and_then(|v| v.get(domain))
            .and_then(|v| v.as_str())
            .map(CompatibilityClass::from_str);
        let cls = match explicit {
            Some(c) => c,
            None if same_dsh => CompatibilityClass::Bidirectional,
            None => CompatibilityClass::Unknown,
        };
        overall = overall.combine(cls);
        domains.insert(domain.to_owned(), json!(cls.as_str()));
    }

    if same_dsh && domain_evidence.is_none() {
        evidence.push(json!({
            "kind": "same_dsh_baseline",
            "dshVersion": to_dsh,
            "note": "同 DSH 基线版本，仅变更助手包"
        }));
    } else if let Some(ev) = domain_evidence.and_then(|v| v.get("evidence")).and_then(Value::as_array) {
        evidence.extend(ev.iter().cloned());
    }

    json!({
        "fromDsh": from_dsh,
        "toDsh": to_dsh,
        "class": overall.as_str(),
        "domains": Value::Object(domains),
        "evidence": evidence,
        "allowsAutomaticRollbackAfterDataTouch": matches!(overall, CompatibilityClass::Bidirectional),
        "allowsActivation": !matches!(overall, CompatibilityClass::Unknown),
    })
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
        if let Some(min_proto) = manifest["minCliProtocol"].as_u64() {
            if min_proto > CLI_PROTOCOL_VERSION as u64 {
                return Err(format!(
                    "活动代 {} 需要 CLI 协议 >= {}，当前 CLI 仅支持 {}",
                    self.generation_id, min_proto, CLI_PROTOCOL_VERSION
                ));
            }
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
    fn compatibility_never_guesses_across_dsh_versions() {
        let same = evaluate_compatibility(Some("0.3.0-rc.4"), "0.3.0-rc.4", None);
        assert_eq!(same["class"], "bidirectional");
        assert_eq!(same["allowsAutomaticRollbackAfterDataTouch"], true);

        let cross = evaluate_compatibility(Some("0.3.0-rc.2"), "0.3.0-rc.4", None);
        assert_eq!(cross["class"], "unknown");
        assert_eq!(cross["allowsAutomaticRollbackAfterDataTouch"], false);
        assert_eq!(cross["allowsActivation"], false);

        let mut partial = serde_json::Map::new();
        for &domain in REQUIRED_DATA_DOMAINS {
            partial.insert(domain.to_owned(), json!("bidirectional"));
        }
        partial.insert("sessions".to_owned(), json!("irreversible"));
        let irrev = evaluate_compatibility(
            Some("0.3.0-rc.2"),
            "0.3.0-rc.4",
            Some(&Value::Object(partial)),
        );
        assert_eq!(irrev["class"], "irreversible");
        assert_eq!(irrev["allowsAutomaticRollbackAfterDataTouch"], false);
        assert_eq!(irrev["allowsActivation"], true);
    }

    #[test]
    fn alpha2_requires_delivery_evidence_even_with_the_same_store_versions() {
        let from = Some("0.4.0-alpha.1");
        let to = "0.4.0-alpha.2";
        let mut domains = json!({});
        for &domain in REQUIRED_DATA_DOMAINS {
            if domain != "assistantDeliveryState" {
                domains[domain] = json!("bidirectional");
            }
        }
        let missing = evaluate_compatibility(from, to, Some(&domains));
        assert_eq!(missing["allowsActivation"], false);
        // 新回执固定原执行主机。旧代码直接读取新版回执会忽略主机信息。
        domains["assistantDeliveryState"] = json!("irreversible");
        let assessed = evaluate_compatibility(from, to, Some(&domains));
        assert_eq!(assessed["allowsActivation"], true);
        assert_eq!(assessed["allowsAutomaticRollbackAfterDataTouch"], false);
        assert_eq!(assessed["class"], "irreversible");
    }

    #[test]
    fn dsh_04_domains_require_explicit_rollback_evidence() {
        let incomplete = json!({
            "profileRewrite": "bidirectional",
            "credentials": "bidirectional",
            "sessions": "bidirectional",
            "imCursors": "bidirectional",
            "scheduleHistory": "bidirectional",
            "assistantTasksMemory": "bidirectional"
        });
        let result = evaluate_compatibility(Some("0.3.0-rc.4"), "0.4.0-alpha.1", Some(&incomplete));
        assert_eq!(result["class"], "unknown");
        assert_eq!(result["allowsActivation"], false);
        assert_eq!(result["domains"]["workspaceRegistry"], "unknown");
        assert_eq!(result["domains"]["imSessions"], "unknown");

        let mut mixed = incomplete.clone();
        mixed["sessions"] = json!("irreversible");
        let blocked = evaluate_compatibility(Some("0.3.0-rc.4"), "0.4.0-alpha.1", Some(&mixed));
        assert_eq!(blocked["allowsActivation"], false);

        let mut complete = serde_json::Map::new();
        for &domain in REQUIRED_DATA_DOMAINS {
            complete.insert(domain.to_owned(), json!("bidirectional"));
        }
        let accepted = evaluate_compatibility(
            Some("0.3.0-rc.4"),
            "0.4.0-alpha.1",
            Some(&Value::Object(complete)),
        );
        assert_eq!(accepted["class"], "bidirectional");
        assert_eq!(accepted["allowsActivation"], true);
    }
}
