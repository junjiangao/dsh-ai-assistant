//! Release Profile input evidence. This is NOT an installed dependency
//! graph or authority to activate a Profile.
use super::channel;
use serde_json::{json, Value};
use std::fs;
use std::path::Path;

const INVALID: &str = "Release 归档与 Profile 装配输入不一致，未获准继续";
const FILES: &str = include_str!("../../deploy/release-profile-inputs.json");
const CORE: &str = "@junjiangao/assistant-core-bundle";
const FULL: &str = "@junjiangao/assistant-bundle";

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

#[cfg(test)]
mod tests;
