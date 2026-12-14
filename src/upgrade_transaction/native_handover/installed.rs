//! A plan lives only in the lock owner's memory. The only constructor is
//! in the offline test below. The public CLI cannot request these swaps.
use super::{channel, fs, json, require, sync_directory, Path, UpgradeLock, Value};
use super::super::{activate_cache, app_commit, install_intent, restore_cache, Candidate, PROFILE};

pub(super) struct Installation<'a> {
    staged: &'a Candidate,
    proof: Value,
}

impl Installation<'_> {
    pub(super) fn evidence(&self) -> &Value { &self.proof }

    // Capture both halves before any operation. On each readback recheck
    // the actual directory identities, not just a release label or symlink.
    fn check_paths(&self, guard: &UpgradeLock, selected: bool) -> Result<(), String> {
        let home = &guard.home;
        let stage = self.staged.root();
        require(home == &self.staged.home && guard.journal == self.staged.journal)?;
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
                require(fs::read_link(&source).ok().as_deref() == Some(Path::new(target)))?;
                Path::new(target).to_owned()
            } else {
                source.clone()
            };
            require(source.canonicalize().as_deref().ok() == Some(expected.as_path())
                && install_intent::source(&source)? == id["source"]
                && app_commit(&source).is_some_and(|sha| id["assistant"] == format!("commit:{sha}"))
                && channel::sha256_file(&source.join("entry.mjs"))? == id["entrySha256"]
                && fs::read_to_string(source.join("deploy/gen-preset.mjs")).ok()
                    .as_deref().and_then(channel::extract_baseline).as_deref() == id["dsh"].as_str()
                && profile.canonicalize().as_deref().ok() == Some(profile.as_path())
                && install_intent::source(&profile)? == id["profile"]
                && install_intent::manifest(&profile)? == id["manifestSha256"]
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
mod tests;
