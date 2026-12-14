//! A plan lives only in the lock owner's memory. Neither the Git trial
//! nor the sealed Release image is selected by the public CLI.
use super::{channel, fs, json, present, require, sync_directory, Path, UpgradeLock, Value, INVALID};
use super::super::{activate_cache, app_commit, install_intent, restore_cache, Candidate, PROFILE};
use std::process::Command;

const PIN: &str = "deploy/gen-preset.mjs";
const IM: &str = "@deepseek-ai/dsh-im-bundle";
mod release;

pub(in crate::upgrade_transaction) struct Installation<'a> {
    staged: &'a Candidate<'a>,
    proof: Value,
    releases: Option<[&'a channel::ReleaseBundle; 2]>,
}

// The only allowed indirection is the exact, absolute managed repo pointer.
// Validate directories and leaves before Git, hashing or manifest reads.
fn layout(source: &Path, expected: &Path, profile: &Path) -> Result<(), String> {
    let regular = |file| fs::symlink_metadata(file).is_ok_and(|m| m.is_file());
    require(source.canonicalize().as_deref().ok() == Some(expected)
        && (source == expected || fs::read_link(source).ok().as_deref() == Some(expected))
        && [".git", "deploy"].iter().all(|dir| fs::symlink_metadata(source.join(dir)).is_ok_and(|m| m.is_dir()))
        && [PIN, "entry.mjs", "host.mjs"].iter().all(|file| regular(source.join(file)))
        && profile.canonicalize().as_deref().ok() == Some(profile)
        && ["package.json", "cordis.patch.yml", "entry.mjs", "host.mjs"].iter().all(|file| regular(profile.join(file))))
}

// The bootstrap and the common host image must actually be the declared
// Git blobs. Comparing the two working copies alone would bless local edits.
fn measure(source: &Path, profile: &Path, commit: &str, pin: &str) -> Result<Value, String> {
    for name in [PIN, "entry.mjs", "host.mjs"] {
        let blob = Command::new("git").arg("-C").arg(source).env("GIT_NO_LAZY_FETCH", "1")
            .args(["--no-replace-objects", "cat-file", "blob", &format!("{commit}:{name}")])
            .output().map_err(|_| INVALID)?;
        require(blob.status.success() && fs::read(source.join(name)).map_err(|_| INVALID)? == blob.stdout)?;
    }
    let manifest: Value = serde_json::from_slice(&fs::read(profile.join("package.json")).map_err(|_| INVALID)?)
        .map_err(|_| INVALID)?;
    require(manifest["dependencies"][IM] == pin
        && manifest["dsh"]["profile"]["bundles"].as_array().is_some_and(|list| list.iter().any(|v| v == IM)))?;
    Ok(json!({
        "assistant":format!("commit:{commit}"), "dsh":pin,
        "build":channel::sha256_file(&source.join("host.mjs"))?,
        "entrySha256":channel::sha256_file(&source.join("entry.mjs"))?,
        "pinSha256":channel::sha256_file(&source.join(PIN))?,
        "configSha256":channel::sha256_file(&profile.join("cordis.patch.yml"))?,
        "manifestSha256":install_intent::manifest(profile)?,
        "source":install_intent::source(source)?, "profile":install_intent::source(profile)?
    }))
}

impl<'a> Installation<'a> {
    // Read-only filesystem preflight. Before the first ACK, the independent
    // supervisor probe and a live, matching kernel lease are also mandatory.
    pub(in crate::upgrade_transaction) fn preflight(guard: &UpgradeLock, staged: &'a Candidate) -> Result<Self, String> {
        let home = &guard.home;
        let stage = staged.root();
        let candidate = stage.join("repo");
        let active = home.join("repo");
        require(std::ptr::eq(staged.guard, guard) && !guard.inherited && !present(&guard.journal)?
            && !present(&stage.join("previous-repo"))? && !present(&stage.join("previous-profile"))?
            && !present(&stage.join("candidate-repo"))? && staged.intent["release"].is_null()
            && staged.intent["commit"].is_string())?;
        let retained = fs::read_link(&active).ok();
        if let Some(path) = &retained {
            require(path.file_name().is_some_and(|n| n == "repo")
                && path.parent().and_then(Path::parent) == Some(home.join("assistant-releases").as_path()))?;
        }
        layout(&active, retained.as_deref().unwrap_or(&active), &home.join(PROFILE))?;
        layout(&candidate, &candidate, &stage.join("ready"))?;
        require(staged.intent == install_intent::capture(home, &candidate, None, None)?)?;
        let state = channel::load_state(home);
        let current = state.current_commit.as_deref().ok_or(INVALID)?;
        let target = staged.intent["commit"].as_str().ok_or(INVALID)?;
        let pin = channel::extract_baseline(include_str!("../../../deploy/gen-preset.mjs")).ok_or(INVALID)?;
        require(state.current_version.is_none() && state.current_sha256.is_none() && state.pinned.is_none()
            && current != target && app_commit(&active).as_deref() == Some(current)
            && staged.intent["dshPin"] == pin)?;
        let mut old = measure(&active, &home.join(PROFILE), current, &pin)?;
        if let Some(path) = retained { old["retainedRepo"] = json!(path); }
        let next = measure(&candidate, &stage.join("ready"), target, &pin)?;
        require(old["build"] == next["build"] && old["configSha256"] == next["configSha256"]
            && old["source"] == staged.intent["previous"] && next["source"] == staged.intent["candidate"]
            && old["manifestSha256"] == staged.intent["previousManifest"])?;
        let plan = Self { staged, releases: None, proof: json!({"candidateRepo":candidate, "old":old, "next":next}) };
        plan.check_paths(guard, false)?;
        Ok(plan)
    }

    pub(in crate::upgrade_transaction) fn evidence(&self) -> &Value { &self.proof }

    pub(super) fn revalidate(&self, guard: &UpgradeLock) -> Result<(), String> {
        let observed = match self.releases {
            Some(pair) => Self::preflight_release(guard, self.staged, pair)?,
            None => Self::preflight(guard, self.staged)?,
        };
        require(observed.proof == self.proof)
    }

    // Capture both halves before any operation. On each readback recheck
    // the actual directory identities, not just a release label or symlink.
    fn check_paths(&self, guard: &UpgradeLock, selected: bool) -> Result<(), String> {
        let home = &guard.home;
        let stage = self.staged.root();
        require(std::ptr::eq(guard, self.staged.guard))?;
        if let Some(pair) = self.releases {
            return require(release::observe(self.staged, pair, selected)? == self.proof);
        }
        let (active, spare) = if selected { ("next", "old") } else { ("old", "next") };
        let repo = home.join("repo");
        let spare_repo = stage.join(if selected { "previous-repo" } else { "repo" });
        let spare_profile = stage.join(if selected { "previous-profile" } else { "ready" });
        for (name, source, profile) in [
            (active, repo, home.join(PROFILE)), (spare, spare_repo, spare_profile),
        ] {
            let id = &self.proof[name];
            // A previous successful install normally leaves a symlink to
            // its retained release. Preserve the link as well as its inode.
            let expected = if name == "next" {
                stage.join("repo")
            } else if let Some(target) = id["retainedRepo"].as_str() {
                Path::new(target).to_owned()
            } else {
                source.clone()
            };
            layout(&source, &expected, &profile)?;
            require(install_intent::source(&source)? == id["source"]
                && app_commit(&source).is_some_and(|sha| id["assistant"] == format!("commit:{sha}"))
                && channel::sha256_file(&source.join("entry.mjs"))? == id["entrySha256"]
                && channel::sha256_file(&source.join("host.mjs"))? == id["build"]
                && channel::sha256_file(&source.join(PIN))? == id["pinSha256"]
                && fs::read_to_string(source.join(PIN)).ok()
                    .as_deref().and_then(channel::extract_baseline).as_deref() == id["dsh"].as_str()
                && install_intent::source(&profile)? == id["profile"]
                && install_intent::manifest(&profile)? == id["manifestSha256"]
                && channel::sha256_file(&profile.join("cordis.patch.yml"))? == id["configSha256"]
                && channel::sha256_file(&profile.join("host.mjs"))? == id["build"]
                && channel::sha256_file(&profile.join("entry.mjs"))? == id["entrySha256"])?;
        }
        Ok(())
    }

    pub(super) fn verify(
        &self, guard: &UpgradeLock, frame: &Value, phase: &str, record: &mut Value,
    ) -> Result<(), String> {
        for key in ["old", "next"] {
            require(["assistant", "dsh", "build"].iter().all(|k| frame[key][*k] == self.proof[key][*k]))?;
        }
        let proof = &frame["proof"];
        if phase == "pausing" {
            require(proof["probeSha256"] == self.proof["next"]["entrySha256"])?;
        }
        let owner = &proof["owner"];
        let selected = owner == &frame["next"] || phase == "restoring";
        if !owner.is_null() {
            let active = &self.proof[if selected { "next" } else { "old" }];
            require(proof["entrySha256"] == active["entrySha256"])?;
            if matches!(phase, "activated" | "restored" | "retained") {
                let writer = &proof["writer"];
                record["activation"] = json!({
                    "generation":owner["generation"], "assistant":active["assistant"],
                    "entrySha256":active["entrySha256"], "manifestSha256":active["manifestSha256"],
                    "build":active["build"], "configSha256":active["configSha256"],
                    "pid":writer["pid"], "nonce":writer["nonce"], "dev":writer["dev"], "ino":writer["ino"]
                });
            }
        }
        self.check_paths(guard, selected)
    }

    pub(super) fn exchange(&self, guard: &UpgradeLock, phase: &str) -> Result<(), String> {
        let stage = self.staged.root();
        let home = &guard.home;
        let active = home.join(PROFILE);
        let ready = stage.join("ready");
        let previous = stage.join("previous-profile");
        let record = json!({"candidateRepo":stage.join("repo"), "cacheExisted":true});
        let promote = phase == "claiming";
        require(promote || phase == "restoring")?;
        self.check_paths(guard, !promote)?;
        let (from, to) = if promote {
            require(!super::present(&stage.join("previous-repo"))? && !super::present(&previous)?)?;
            activate_cache(home, stage, &record)?;
            (ready, previous)
        } else {
            restore_cache(home, stage, &record)?;
            (previous, ready)
        };
        let rename = |src: &Path, dst: &Path| {
            require(!super::present(dst)?)?;
            fs::rename(src, dst).map_err(|e| e.to_string())?;
            sync_directory(stage)?;
            sync_directory(&home.join("profiles"))
        };
        rename(&active, &to)?;
        rename(&from, &active)?;
        self.check_paths(guard, promote)
    }
}

#[cfg(test)]
pub(super) mod tests;
