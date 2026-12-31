//! Real packager, file:// release assets, Rust extraction and actual
//! profile-bundles CLI. No npm install, service, network or host startup.
use super::*;
use std::path::PathBuf;
use std::process::Command;

struct Fixture(PathBuf);
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn package(label: &str, full: bool) -> (Fixture, channel::ReleaseBundle) {
    let temp = Fixture(std::env::temp_dir().join(format!(
        "release-inputs-{label}-{}",
        std::process::id()
    )));
    let home = &temp.0;
    fs::create_dir(home).unwrap();
    let repo = home.join("repo");
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    // Package only the real declared files, never a developer's checkout,
    // untracked configuration, platform fixtures or installation data.
    let files: Vec<&str> = serde_json::from_str(FILES).unwrap();
    for name in files.into_iter().chain([
        "Cargo.toml",
        "package.json",
        "deploy/bin/doctor.sh",
        "packages/assistant-bundle/generated/preset-standard.patch.yml",
    ]) {
        let dest = repo.join(name);
        fs::create_dir_all(dest.parent().unwrap()).unwrap();
        fs::copy(root.join(name), dest).unwrap();
    }
    let assets = home.join("assets");
    let version = concat!("v", env!("CARGO_PKG_VERSION"));
    let output = Command::new("node")
        .arg(root.join("deploy/build-release.mjs"))
        .arg("--repo")
        .arg(&repo)
        .arg("--out-dir")
        .arg(&assets)
        .args(["--version", version])
        .current_dir(home)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let asset = |name: &str| {
        json!({"name":name, "browser_download_url":format!("file://{}",assets.join(name).display())})
    };
    let bundle = channel::parse_release_bundle(&json!({"tag_name":version,"assets":[
        asset("release-manifest.json"),asset(&format!("dsh-ai-assistant-{version}.tar.gz"))
    ]}))
    .unwrap();
    let profile = home.join("profiles/assistant");
    fs::create_dir_all(&profile).unwrap();
    fs::write(
        profile.join("package.json"),
        r#"{"private":true,"name":"assistant"}"#,
    )
    .unwrap();
    fs::write(profile.join("cordis.patch.yml"), "# profile\n[]\n").unwrap();
    fs::write(home.join("cordis.patch.yml"), "# instance\n[]\n").unwrap();
    let output = Command::new("node")
        .arg(repo.join("deploy/profile-bundles.mjs"))
        .arg("--manifest")
        .arg(profile.join("package.json"))
        .arg("--repo")
        .arg(&repo)
        .args(["--protocol", "file", "--bundle", if full { "full" } else { "core" }])
        .current_dir(home)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    (temp, bundle)
}

#[test]
fn release_inputs_verify_extracted_files_and_reject_tampered_entry() {
    let (temp, mut bundle) = package("verify", true);
    let target = crate::upgrade_target::Target::release(&bundle);
    assert_eq!(target.cli_version.as_deref(), Some(env!("CARGO_PKG_VERSION")));
    assert_eq!(target.cli_method(), "none");
    assert_ne!(bundle.version, env!("CARGO_PKG_VERSION"));
    let stage_root = temp.0.join("stage");
    fs::create_dir_all(&stage_root).unwrap();
    let repo = channel::install_release_tarball(&stage_root, &mut bundle).unwrap();
    let manifest: Value = serde_json::from_slice(
        &fs::read(temp.0.join("assets/release-manifest.json")).unwrap(),
    )
    .unwrap();
    let inputs = manifest.get("profileInputs").expect("profileInputs");
    verify(&repo, inputs).unwrap();

    let file = repo.join("packages/assistant-startup/src/index.js");
    fs::write(&file, fs::read_to_string(&file).unwrap() + "\n// local rebuild\n").unwrap();
    assert!(verify(&repo, inputs).is_err());
}

#[test]
fn release_inputs_accept_041_ptc_snapshot_at_legacy_path_and_reject_missing_or_tampered() {
    let (temp, mut bundle) = package("041-ptc", true);
    let stage_root = temp.0.join("stage");
    fs::create_dir_all(&stage_root).unwrap();
    let repo = channel::install_release_tarball(&stage_root, &mut bundle).unwrap();
    let manifest: Value = serde_json::from_slice(
        &fs::read(temp.0.join("assets/release-manifest.json")).unwrap(),
    )
    .unwrap();
    let inputs = manifest.get("profileInputs").expect("profileInputs");
    // 固定发布布局保留两处 preset-standard.patch.yml 兼容路径，内容指向 PTC。
    let core_preset = repo.join("packages/assistant-core-bundle/generated/preset-standard.patch.yml");
    let full_preset = repo.join("packages/assistant-bundle/generated/preset-standard.patch.yml");
    let core_text = fs::read_to_string(&core_preset).unwrap();
    let full_text = fs::read_to_string(&full_preset).unwrap();
    assert!(core_text.contains("presets/ptc.patch.yml"));
    assert!(core_text.contains("- id: preset-ptc"));
    assert_eq!(core_text, full_text);
    // 旧 CLI 0.2.3 编译的固定输入契约可校验通过。
    verify(&repo, inputs).unwrap();
    // 篡改与缺失都必须被拒绝。
    fs::write(&core_preset, format!("{core_text}\n# tampered\n")).unwrap();
    assert!(verify(&repo, inputs).is_err());
    fs::remove_file(&core_preset).unwrap();
    assert!(verify(&repo, inputs).is_err());
}
