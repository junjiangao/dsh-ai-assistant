//! Only an independently staged maintenance candidate has an installation
//! intent. A supervisor observation (even "activated") never supplies one.
use super::{app_commit, channel, journal_string, present, read_journal_file, requested_release};
use crate::upgrade_target::Target;
use serde_json::{json, Value};
use std::fs;
use std::os::unix::fs::MetadataExt;
use std::path::Path;

const MISMATCH: &str = "受管安装意图与实际候选、基线或活动源码不一致，已停止自动切换，请核对恢复点";

fn require(ok: bool) -> Result<(), String> {
    if ok { Ok(()) } else { Err(MISMATCH.into()) }
}

// Rename preserves this identity. Do not mistake an unrelated checkout
// left at the same path for either half of our interrupted cache swap.
pub(super) fn source(path: &Path) -> Result<Value, String> {
    if !present(path)? { return Ok(Value::Null); }
    let meta = fs::metadata(path).map_err(|_| MISMATCH)?;
    require(meta.is_dir())?;
    Ok(json!({"dev":meta.dev().to_string(), "ino":meta.ino().to_string()}))
}

pub(super) fn manifest(profile: &Path) -> Result<String, String> {
    let path = profile.join("package.json");
    require(path.is_file())?;
    channel::sha256_file(&path)
}

pub(super) fn capture(
    home: &Path, repo: &Path, release: Option<&channel::ReleaseBundle>, expected: Option<&Value>,
) -> Result<Value, String> {
    let target = match release {
        Some(bundle) => Target::release(bundle),
        None => Target::git(repo, "HEAD", false)?,
    };
    if let Some(plan) = expected { target.verify(plan)?; }
    require(repo.canonicalize().as_deref().ok() == Some(repo))?;
    let mut intent = json!({
        "schema":1, "mode":"maintenance", "candidateRepo":repo, "candidate":source(repo)?,
        "previous":source(&home.join("repo"))?, "dshPin":target.pin,
        "previousManifest":manifest(&home.join(super::PROFILE))?,
        "commit":target.commit(), "release":release.map(super::release_journal_fields)
    });
    if let Some(bundle) = release {
        if let Some(inputs) = bundle.verified_inputs(repo)? {
            intent["profileInputs"] = inputs.clone();
        }
    }
    Ok(intent)
}

// Compare the pre-script request, pre-stop checkpoint and actual pointers.
// Old journals without either copy use the existing maintenance protocol.
pub(super) fn verify(home: &Path, journal: &Path, state: Option<&Value>) -> Result<(), String> {
    let request = read_journal_file(journal, "request")?.unwrap_or(Value::Null);
    let intent = &request["installIntent"];
    if let Some(record) = state {
        require(record["installIntent"] == *intent)?;
    }
    if intent.is_null() { return Ok(()); }
    let home = home.canonicalize().map_err(|_| MISMATCH)?;
    let candidate = Path::new(journal_string(intent, "candidateRepo").ok_or(MISMATCH)?);
    let pin = journal_string(intent, "dshPin").ok_or(MISMATCH)?;
    require(intent["schema"] == 1 && intent["mode"] == "maintenance"
        && request["candidateRepo"] == intent["candidateRepo"]
        && candidate.parent().and_then(Path::parent) == Some(home.join("assistant-releases").as_path())
        && candidate.file_name().is_some_and(|n| n == "repo")
        && !intent["candidate"].is_null() && source(candidate)? == intent["candidate"]
        && fs::read_to_string(candidate.join("deploy/gen-preset.mjs")).ok()
            .as_deref().and_then(channel::extract_baseline).as_deref() == Some(pin))?;

    let commit = if let Some(release) = requested_release(Some(&request)) {
        let fixed = &intent["release"];
        // The archive digest was verified before extraction. A persisted
        // optional legacy pin is not part of the artifact or operator policy.
        require(fixed.is_object() && ["tag", "sha256", "commit"].iter()
            .all(|key| fixed[*key] == release[*key]))?;
        if let Some(inputs) = intent.get("profileInputs") {
            super::release_inputs::verify(candidate, inputs)?;
        }
        &fixed["commit"]
    } else {
        require(intent["release"].is_null() && intent["commit"].is_string()
            && app_commit(candidate).as_deref() == intent["commit"].as_str())?;
        &intent["commit"]
    };
    let old = &intent["previous"];
    if let Some(record) = state {
        let repo = Path::new(journal_string(record, "repo").ok_or(MISMATCH)?);
        require(record["candidateRepo"] == intent["candidateRepo"] && record["appCommit"] == *commit
            && record["cacheExisted"] == !old.is_null()
            && repo.canonicalize().as_deref().ok() == Some(candidate))?;
    }
    let active = home.join("repo");
    let current = source(&active)?;
    let saved = source(&journal.join("previous-repo"))?;
    let selected = fs::read_link(&active).ok().as_deref() == Some(candidate)
        && current == intent["candidate"];
    let original = current == *old && saved.is_null();
    let profile = home.join(super::PROFILE);
    match state.and_then(|r| r["phase"].as_str()) {
        Some("committed") => {
            let record = state.ok_or(MISMATCH)?;
            require(selected && (saved.is_null() || saved == *old) && record["targetDshVersion"] == pin
                && record["committedManifest"] == manifest(&profile)?)
        }
        // Before the first rename, between renames, after publication, or
        // the inverse sequence during rollback. No third checkout is valid.
        Some("protected") => require((original || ((current.is_null() || selected) && saved == *old))
            && intent["previousManifest"] == manifest(&journal.join("previous-profile"))?),
        Some("stopping" | "restored" | "recovered") =>
            require(original && intent["previousManifest"] == manifest(&profile)?),
        None if state.is_none() => require(original && intent["previousManifest"] == manifest(&profile)?),
        _ => Err(MISMATCH.into()),
    }
}

// A rollback may observe a gap between the two renames. A boot permit
// may never use that gap, or boot the old pointer with the new Profile.
pub(super) fn verify_start(home: &Path, journal: &Path, state: Option<&Value>) -> Result<(), String> {
    verify(home, journal, state)?;
    if let Some(record) = state.filter(|r| r["installIntent"].is_object() && r["phase"] == "protected") {
        let candidate = Path::new(journal_string(record, "candidateRepo").ok_or(MISMATCH)?);
        require(fs::read_link(home.join("repo")).ok().as_deref() == Some(candidate))?;
    }
    Ok(())
}
