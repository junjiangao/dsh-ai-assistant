//! The stock release contains Profile inputs, not a resident bootstrap.
//! Admit only a pair of live, independently verified extractions. Neither
//! the worker's sidecar nor the deployment journal can mint such a pair.
use super::*;
use crate::upgrade_transaction::release_inputs;
use std::os::unix::fs::MetadataExt;

type Pair<'a> = [&'a channel::ReleaseBundle; 2];

fn regular(path: &Path) -> Result<(), String> {
    require(fs::symlink_metadata(path).is_ok_and(|m| m.is_file())
        && path.canonicalize().as_deref().ok() == Some(path))
}

fn digest(path: &Path) -> Result<String, String> {
    regular(path)?;
    channel::sha256_file(path)
}

fn read(path: &Path) -> Result<Value, String> {
    regular(path)?;
    serde_json::from_slice(&fs::read(path).map_err(|_| INVALID)?).map_err(|_| INVALID.into())
}

// Deliberately narrow: the standard full, hoisted file: Profile. Local
// installed entries are compared with sealed archive members; the external
// IM declarations must match both generations. Not a dependency closure.
fn measure(bundle: &channel::ReleaseBundle, repo: &Path, profile: &Path) -> Result<Value, String> {
    let (mut id, inputs) = bundle.resident_image(repo)?;
    let sidecar = profile.join("resident-release.json");
    require(read(&sidecar)? == id && fs::metadata(&sidecar).map_err(|_| INVALID)?.mode() & 0o777 == 0o400
        && digest(&profile.join("entry.mjs"))? == id["entrySha256"]
        && digest(&profile.join("host.mjs"))? == id["build"])?;
    let pkg = read(&profile.join("package.json"))?;
    let core = "@junjiangao/assistant-core-bundle";
    let full = "@junjiangao/assistant-bundle";
    require(pkg["dsh"]["profile"]["bundles"] == json!([
        "@deepseek-ai/dsh-base","@deepseek-ai/dsh-web-app",IM,core,full])
        && pkg["dependencies"][IM] == id["dsh"])?;
    for key in [core, full] {
        let name = key.strip_prefix("@junjiangao/").ok_or(INVALID)?;
        require(pkg["dependencies"][key] == format!("file:{}/packages/{name}",repo.display()))?;
    }
    let modules = profile.join("node_modules");
    let mut files = json!({});
    for (name, expected) in inputs["files"].as_object().ok_or(INVALID)? {
        if let Some(file) = name.strip_prefix("packages/") {
            let key = format!("@junjiangao/{file}");
            let actual = digest(&modules.join(&key))?;
            require(actual == *expected)?;
            files[key] = json!(actual);
        }
    }
    let official = modules.join(IM);
    let im = read(&official.join("package.json"))?;
    require(im["name"] == IM && im["version"] == id["dsh"]
        && im["dsh"]["bundle"]["patch"] == "./cordis.patch.yml")?;
    id["imManifestSha256"] = json!(digest(&official.join("package.json"))?);
    id["imPatchSha256"] = json!(digest(&official.join("cordis.patch.yml"))?);
    id["installed"] = files;
    id["source"] = install_intent::source(repo)?;
    id["profile"] = install_intent::source(profile)?;
    id["manifestSha256"] = json!(digest(&profile.join("package.json"))?);
    id["configSha256"] = json!(release_inputs::patch(profile)?);
    Ok(id)
}

pub(super) fn observe(staged: &Candidate, [previous, target]: Pair, promoted: bool) -> Result<Value, String> {
    let home = &staged.guard.home;
    let stage = staged.root();
    let current = home.join("repo");
    let candidate = stage.join("repo");
    let backup = stage.join("previous-repo");
    let prior = fs::read_link(if promoted { &backup } else { &current }).map_err(|_| INVALID)?;
    // Both generation directories must remain stable while the active
    // pointer moves. Older in-place installs cannot be inferred from HEAD.
    require(prior.file_name().is_some_and(|n| n == "repo") && prior != candidate
        && prior.parent().and_then(Path::parent) == Some(home.join("assistant-releases").as_path())
        && prior.canonicalize().as_deref().ok() == Some(prior.as_path())
        && candidate.canonicalize().as_deref().ok() == Some(candidate.as_path())
        && (!promoted || fs::read_link(&current).ok().as_ref() == Some(&candidate)))?;
    let active = home.join(PROFILE);
    let (old, next) = if promoted {
        (measure(previous, &prior, &stage.join("previous-profile"))?, measure(target, &candidate, &active)?)
    } else {
        (measure(previous, &prior, &active)?, measure(target, &candidate, &stage.join("ready"))?)
    };
    let intent = &staged.intent;
    let prepared = &intent["preparedProfile"];
    let instance = json!(release_inputs::patch(home)?);
    require(old["source"] == intent["previous"] && next["source"] == intent["candidate"]
        && old["profile"] != next["profile"] && old["manifestSha256"] == intent["previousManifest"]
        && prepared["flavor"] == "full" && prepared["instancePatchSha256"] == instance
        && prepared["profilePatchSha256"] == next["configSha256"]
        && prepared["profileManifestSha256"] == next["manifestSha256"]
        && digest(&stage.join("profile-input/package.json"))? == next["manifestSha256"]
        && ["build","dsh","configSha256","imManifestSha256","imPatchSha256"].iter().all(|k| old[*k] == next[*k]))?;
    Ok(json!({"candidateRepo":candidate,"retainedRepo":prior,"old":old,"next":next,"instancePatchSha256":instance}))
}

impl<'a> Installation<'a> {
    pub(in crate::upgrade_transaction) fn preflight_release(
        guard: &UpgradeLock, staged: &'a Candidate, pair: Pair<'a>,
    ) -> Result<Self, String> {
        let stage = staged.root();
        let [previous, target] = pair;
        let pin = channel::extract_baseline(include_str!("../../../../deploy/gen-preset.mjs")).ok_or(INVALID)?;
        let state = channel::load_state(&guard.home);
        require(std::ptr::eq(guard, staged.guard) && !guard.inherited && !present(&guard.journal)?
            && !present(&stage.join("previous-repo"))? && !present(&stage.join("previous-profile"))?
            && !present(&stage.join("candidate-repo"))? && state.pinned.is_none()
            && state.current_version.as_ref() == Some(&previous.version)
            && state.current_sha256.as_ref() == Some(&previous.tarball_sha256)
            && state.current_commit == previous.commit && previous.tarball_sha256 != target.tarball_sha256
            && previous.dsh_baseline == pin && target.dsh_baseline == pin)?;
        let proof = observe(staged, pair, false)?;
        let mut intent = install_intent::capture(&guard.home, &stage.join("repo"), Some(target), None)?;
        intent["preparedProfile"] = staged.intent["preparedProfile"].clone();
        require(intent == staged.intent)?;
        Ok(Self { staged, proof, releases: Some(pair) })
    }
}
