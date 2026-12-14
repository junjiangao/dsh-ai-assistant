//! Release Profile input evidence. This is NOT an installed dependency
//! graph, a resident worker image, or authority to activate a Profile.
use super::{channel, install_intent, present, Candidate, PROFILE};
use serde_json::{json, Value};
use std::fs;
use std::path::Path;
use std::process::Command;

const INVALID: &str = "Release 归档与 Profile 装配输入不一致，未获准继续";
const FILES: &str = include_str!("../../deploy/release-profile-inputs.json");
const CORE: &str = "@junjiangao/assistant-core-bundle";
const FULL: &str = "@junjiangao/assistant-bundle";
const IM: &str = "@deepseek-ai/dsh-im-bundle";

fn require(ok: bool) -> Result<(), String> {
    if ok { Ok(()) } else { Err(INVALID.into()) }
}

fn regular(file: &Path) -> Result<(), String> {
    require(fs::symlink_metadata(file).is_ok_and(|m| m.is_file())
        && file.canonicalize().as_deref().ok() == Some(file))
}

fn manifest(dir: &Path) -> Result<Value, String> {
    let file = dir.join("package.json");
    regular(&file)?;
    serde_json::from_slice(&fs::read(file).map_err(|_| INVALID)?).map_err(|_| INVALID.into())
}

// Never use a manifest-supplied path to choose what to read. This list is
// compiled into the CLI and the packager hashes the same archive members.
pub(crate) fn verify(root: &Path, inputs: &Value) -> Result<(), String> {
    let root = root.canonicalize().map_err(|_| INVALID)?;
    let paths: Vec<&str> = serde_json::from_str(FILES).map_err(|_| INVALID)?;
    let files = inputs["files"].as_object().ok_or(INVALID)?;
    require(inputs["schema"] == 1 && files.len() == paths.len())?;
    for name in paths {
        let path = root.join(name);
        regular(&path)?;
        require(files.get(name).and_then(Value::as_str) == Some(channel::sha256_file(&path)?.as_str()))?;
    }
    // These are the plugin entries the core bundle actually declares.
    let core = manifest(&root.join("packages/assistant-core-bundle"))?;
    let full = manifest(&root.join("packages/assistant-bundle"))?;
    require(core["name"] == CORE && full["name"] == FULL
        && full["dependencies"][CORE] == "file:../assistant-core-bundle"
        && core["dsh"]["bundle"]["patch"] == json!(["./cordis.patch.yml","./generated/preset-standard.patch.yml"])
        && full["dsh"]["bundle"]["patch"] == json!(["./cordis.patch.yml"]))?;
    for name in ["assistant-startup", "assistant-native-im"] {
        let package = manifest(&root.join("packages").join(name))?;
        let key = format!("@junjiangao/{name}");
        require(package["name"] == key && core["dependencies"][&key] == format!("file:../{name}")
            && package["main"] == "./src/index.js" && package["exports"]["."] == "./src/index.js")?;
        if name == "assistant-native-im" {
            require(package["exports"]["./transport"] == "./src/transport.js")?;
        }
    }
    Ok(())
}

pub(super) fn patch(root: &Path) -> Result<Option<String>, String> {
    let path = root.join("cordis.patch.yml");
    if !present(&path)? { return Ok(None); }
    regular(&path)?;
    channel::sha256_file(&path).map(Some)
}

// Internal preparation only. No plugin install, profile load, production
// launch or modification of the active instance. Never put a manifest or
// user patch into a receipt; read the patch as a digest only.
pub(super) fn prepare(stage: &Candidate, intent: &Value) -> Result<Value, String> {
    let home = &stage.guard.home;
    let repo = stage.root().join("repo");
    let current = home.join(PROFILE);
    let pin = channel::extract_baseline(include_str!("../../deploy/gen-preset.mjs")).ok_or(INVALID)?;
    require(!stage.guard.inherited && !present(&stage.guard.journal)?
        && intent["release"].is_object() && intent["profileInputs"].is_object()
        && intent["dshPin"] == pin && intent["candidateRepo"] == json!(repo)
        && channel::load_state(home).pinned.is_none())?;
    let old = manifest(&current)?;
    let active = home.join("repo").canonicalize().map_err(|_| INVALID)?;
    require(active == home.join("repo") || (active.file_name().is_some_and(|name| name == "repo")
        && active.parent().and_then(Path::parent) == Some(home.join("assistant-releases").as_path())))?;
    let generator = active.join("deploy/gen-preset.mjs");
    regular(&generator)?;
    require(fs::read_to_string(generator).ok().as_deref().and_then(channel::extract_baseline).as_deref()
        == Some(pin.as_str()))?;
    let dependencies = old["dependencies"].as_object().ok_or(INVALID)?;
    let full = dependencies.contains_key(FULL);
    let mut layers = vec!["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", IM, CORE];
    if full { layers.push(FULL); }
    require(old["dsh"]["profile"]["bundles"] == json!(layers) && old["dependencies"][IM] == pin)?;
    for &key in &layers[3..] {
        let dir = old["dependencies"][key].as_str().and_then(|s| s.strip_prefix("file:")).ok_or(INVALID)?;
        let name = key.strip_prefix("@junjiangao/").ok_or(INVALID)?;
        require(current.join(dir).canonicalize().map_err(|_| INVALID)? == active.join("packages").join(name))?;
    }
    let config = patch(&current)?;
    let instance = patch(home)?;
    let preview = stage.root().join("profile-input");
    fs::create_dir(&preview).map_err(|_| INVALID)?;
    let output = preview.join("package.json");
    fs::copy(current.join("package.json"), &output).map_err(|_| INVALID)?;
    require(install_intent::manifest(&preview)? == intent["previousManifest"])?;
    let status = Command::new("node").arg(repo.join("deploy/profile-bundles.mjs"))
        .arg("--manifest").arg(&output).arg("--repo").arg(&repo)
        .args(["--protocol", "file", "--bundle", if full { "full" } else { "core" }])
        .current_dir(&preview).env_clear().env("HOME", &preview).env("TMPDIR", &preview)
        .env("PATH", std::env::var_os("PATH").ok_or(INVALID)?)
        .output().map_err(|_| INVALID)?;
    require(status.status.success())?;
    let next = manifest(&preview)?;
    let mut expected = old;
    for &key in &layers[3..] {
        let name = key.strip_prefix("@junjiangao/").ok_or(INVALID)?;
        expected["dependencies"][key] = json!(format!("file:{}", repo.join("packages").join(name).display()));
    }
    require(next == expected && install_intent::manifest(&current)? == intent["previousManifest"]
        && patch(&current)? == config && patch(home)? == instance
        && install_intent::source(&repo)? == intent["candidate"])?;
    verify(&repo, &intent["profileInputs"])?;
    Ok(json!({"flavor":if full { "full" } else { "core" },
        "profileManifestSha256":install_intent::manifest(&preview)?,
        "profilePatchSha256":config, "instancePatchSha256":instance}))
}

#[cfg(test)]
mod tests;
