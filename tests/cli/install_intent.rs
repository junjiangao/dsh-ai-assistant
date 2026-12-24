//! Real upgrade/sync/recover commands. The isolated deployment script pauses
//! at a phase boundary via a temporary manifest mismatch; no systemd, external
//! Git, package installation or real process interruption is used.
use super::{assert_success, git_stdout, init_git, read_upgrade_result, write_executable, Fixture};
use serde_json::Value;
use std::fs;
use std::path::Path;

fn read(path: &Path) -> Value {
    serde_json::from_slice(&fs::read(path).unwrap()).unwrap()
}

fn upgrade(stop: &str) -> Fixture {
    let f = Fixture::new(&format!("intent-{stop}"));
    f.file("assistant data/repo/old-source", "old");
    f.file("assistant data/profiles/assistant/package.json", "previous");
    f.file("assistant data/run/upgrade-result.json", r#"{"effectiveAppCommit":"known-old"}"#);
    f.file("remote/deploy/install.sh", "");
    f.file("remote/deploy/bin/doctor.sh", "");
    f.file("remote/deploy/gen-preset.mjs", "const BASELINE_VERSION = '0.3.0-rc.4';\n");
    f.file("remote/deploy/upgrade-lib.mjs", "console.log('state\\tgone');");
    f.file("remote/deploy/upgrade.sh", r#"
set -eu
repo="$(cd "$(dirname "$0")/.." && pwd)"
echo called >> "$ASSISTANT_HOME/script.log"
"$DSH_ASSISTANT_UPGRADE_PROBE" __upgrade-checkpoint "$repo" "$ASSISTANT_HOME" /tmp/unused no no 2
printf 'new' > "$ASSISTANT_HOME/profiles/assistant/package.json"
if [ "$STOP" = runtime ]; then
  "$DSH_ASSISTANT_UPGRADE_PROBE" __upgrade-commit --target-dsh-version 0.3.0-rc.1
  exit 70
fi
if [ "$STOP" = committed ]; then
  "$DSH_ASSISTANT_UPGRADE_PROBE" __upgrade-commit --target-dsh-version 0.3.0-rc.4
  printf 'paused' > "$ASSISTANT_HOME/profiles/assistant/package.json"
fi
if [ "$STOP" = protected ]; then
  printf 'paused' > "$ASSISTANT_HOME/run/upgrade-transaction/previous-profile/package.json"
fi
"#);
    init_git(&f.0.join("remote"));
    write_executable(&f, "bin/dsh", "#!/bin/sh\necho 0.3.0-rc.4\n");
    let output = f.cli().env("STOP", stop).env("DSH_BIN", f.0.join("bin/dsh"))
        .env("DSH_ASSISTANT_UPGRADE_LOG", "original.log")
        .args(["upgrade", "--maintenance", "--sync", "--no-systemd", "--channel", "dev", "--ref", "master", "--repo-url"])
        .arg(f.0.join("remote")).output().unwrap();
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("受管安装意图"));
    if stop == "runtime" {
        return f;
    }
    let home = f.0.join("assistant data");
    let journal = home.join("run/upgrade-transaction");
    let state = read(&journal.join("state.json"));
    let request = read(&journal.join("request.json"));
    assert_eq!(state["phase"], stop);
    assert_eq!(state["installIntent"], request["installIntent"]);
    let intent = &request["installIntent"];
    assert_eq!(intent["mode"], "maintenance");
    assert_eq!(intent["commit"], git_stdout(&f.0.join("remote"), &["rev-parse", "HEAD"]));
    assert_eq!(intent["dshPin"], "0.3.0-rc.4");
    assert_eq!(intent["candidateRepo"], fs::read_link(home.join("repo")).unwrap().to_str().unwrap());
    assert!(intent.get("writer").is_none());
    assert!(!f.cli().args(["upgrade", "--recover"]).output().unwrap().status.success());
    assert_eq!(read_upgrade_result(&f)["effectiveAppCommit"], "known-old");
    if stop == "committed" {
        fs::write(home.join("profiles/assistant/package.json"), "new").unwrap();
    } else if stop == "protected" {
        fs::write(journal.join("previous-profile/package.json"), "previous").unwrap();
    }
    f
}

#[test]
fn recover_only_finishes_matching_commit_without_reapplying_or_restarting() {
    let f = upgrade("committed");
    let home = f.0.join("assistant data");
    let recover = || f.cli().args(["upgrade", "--recover"]).output().unwrap();
    fs::rename(home.join("repo"), home.join("resolved-repo")).unwrap();
    fs::create_dir(home.join("repo")).unwrap();
    let blocked = || {
        let out = recover();
        assert!(!out.status.success());
        assert!(String::from_utf8_lossy(&out.stderr).contains("受管安装意图"));
        assert!(!home.join("run/channel.json").exists());
        assert_eq!(read_upgrade_result(&f)["effectiveAppCommit"], "known-old");
        assert!(home.join("run/upgrade-transaction/state.json").exists());
    };
    blocked();
    fs::rename(home.join("repo"), home.join("unrelated")).unwrap();
    fs::rename(home.join("resolved-repo"), home.join("repo")).unwrap();
    let manifest = home.join("profiles/assistant/package.json");
    fs::write(&manifest, "different").unwrap();
    blocked();
    fs::write(&manifest, "new").unwrap();
    assert_success(recover());
    let result = read_upgrade_result(&f);
    assert_eq!(result["status"], "committed");
    assert_eq!(result["effectiveAppCommit"], git_stdout(&f.0.join("remote"), &["rev-parse", "HEAD"]));
    assert_eq!(result["logPath"], "original.log");
    assert_success(recover());
    assert_eq!(read_upgrade_result(&f), result);
    assert_eq!(fs::read_to_string(home.join("script.log")).unwrap(), "called\n");
}

#[test]
fn restore_without_active_pointer_requires_the_exact_previous_snapshot() {
    let f = upgrade("protected");
    let home = f.0.join("assistant data");
    let journal = home.join("run/upgrade-transaction");
    // The candidate pointer is withdrawn but the original has not yet
    // been moved back. An unavailable backup is NOT a completed rollback.
    fs::rename(home.join("repo"), journal.join("withdrawn")).unwrap();
    fs::rename(journal.join("previous-repo"), home.join("aside")).unwrap();
    fs::create_dir(journal.join("previous-repo")).unwrap();
    let recover = || f.cli().args(["upgrade", "--recover"]).output().unwrap();
    assert!(!recover().status.success());
    assert!(!home.join("repo").exists());
    assert_eq!(fs::read_to_string(home.join("profiles/assistant/package.json")).unwrap(), "new");
    fs::rename(journal.join("previous-repo"), home.join("unrelated")).unwrap();
    fs::rename(home.join("aside"), journal.join("previous-repo")).unwrap();
    assert_success(recover());
    assert_eq!(fs::read_to_string(home.join("repo/old-source")).unwrap(), "old");
    assert_eq!(fs::read_to_string(home.join("profiles/assistant/package.json")).unwrap(), "previous");
    assert_eq!(read_upgrade_result(&f)["effectiveAppCommit"], "known-old");
    assert_eq!(read_upgrade_result(&f)["status"], "rolled_back");
    assert_eq!(read_upgrade_result(&f)["logPath"], "original.log");
    assert_eq!(fs::read_to_string(home.join("script.log")).unwrap(), "called\n");
    assert!(!journal.exists());
}

#[test]
fn mismatched_runtime_does_not_commit_the_staged_build() {
    let f = upgrade("runtime");
    assert_eq!(read_upgrade_result(&f)["status"], "rolled_back");
    assert_eq!(read_upgrade_result(&f)["effectiveAppCommit"], "known-old");
    assert!(f.0.join("assistant data/repo/old-source").exists());
}

// Exercise --to over real packager output and the normal installer’s
// Profile normalization step. Keep service and package management mocked.
#[test]
fn release_inputs_follow_the_cli_request_through_checkpoint_and_commit() {
    let f = Fixture::new("release-profile-evidence");
    let home = f.0.join("assistant data");
    f.file("assistant data/profiles/assistant/package.json", r#"{"name":"assistant","private":true}"#);
    f.file("assistant data/profiles/assistant/cordis.patch.yml", "# unchanged\n[]\n");
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let files: Vec<String> = serde_json::from_slice(&fs::read(root.join("deploy/release-profile-inputs.json")).unwrap()).unwrap();
    let source = f.0.join("source");
    for file in files.iter().map(String::as_str).chain(["package.json","deploy/bin/doctor.sh"]) {
        let dest = source.join(file);
        fs::create_dir_all(dest.parent().unwrap()).unwrap();
        fs::copy(root.join(file), dest).unwrap();
    }
    f.file("source/deploy/upgrade.sh", r#"
set -eu
repo="$(cd "$(dirname "$0")/.." && pwd)"
"$DSH_ASSISTANT_UPGRADE_PROBE" __upgrade-checkpoint "$repo" "$ASSISTANT_HOME" "$repo/unused" no no 2
cp "$ASSISTANT_HOME/run/upgrade-transaction/request.json" "$ASSISTANT_HOME/request-copy.json"
node "$repo/deploy/profile-bundles.mjs" --repo "$repo" --protocol file --bundle full \
    --manifest "$ASSISTANT_HOME/profiles/assistant/package.json"
"$DSH_ASSISTANT_UPGRADE_PROBE" __upgrade-commit --target-dsh-version 0.4.0-alpha.1
cp "$ASSISTANT_HOME/run/upgrade-transaction/state.json" "$ASSISTANT_HOME/state-copy.json"
"#);
    let tag = "v0.1.0-inputs";
    let out = f.0.join("assets");
    assert_success(std::process::Command::new("node").arg(root.join("deploy/build-release.mjs"))
        .arg("--repo").arg(source).args(["--version",tag,"--out-dir"]).arg(&out).output().unwrap());
    let manifest = read(&out.join("release-manifest.json"));
    let asset = |name: &str| serde_json::json!({"name":name,"browser_download_url":format!("file://{}",out.join(name).display())});
    let release = serde_json::json!({"tag_name":tag,"assets":[
        asset("release-manifest.json"),asset(manifest["tarball"]["name"].as_str().unwrap())
    ]});
    f.file("release.json",&release.to_string());
    write_executable(&f,"bin/dsh","#!/bin/sh\necho 0.4.0-alpha.1\n");
    assert_success(f.cli().env("DSH_BIN",f.0.join("bin/dsh"))
        .env("DSH_ASSISTANT_RELEASE_API_URL",format!("file://{}",f.0.join("release.json").display()))
        .args(["upgrade","--to",tag,"--maintenance","--no-systemd"]).output().unwrap());
    let intent = &read(&home.join("request-copy.json"))["installIntent"];
    assert_eq!(read(&home.join("state-copy.json"))["installIntent"],*intent);
    assert_eq!(intent["profileInputs"],manifest["profileInputs"]);
    assert_eq!(intent["profileInputs"]["files"].as_object().unwrap().len(),files.len());
    assert!(intent.get("preparedProfile").is_none());
    assert_eq!(intent["release"]["sha256"],manifest["tarball"]["sha256"]);
    assert_eq!(read_upgrade_result(&f)["effectiveAssistant"],
        format!("release:{tag}@sha256:{}",manifest["tarball"]["sha256"].as_str().unwrap()));
    let profile = home.join("profiles/assistant");
    let installed = read(&profile.join("package.json"));
    assert_eq!(installed["dependencies"]["@deepseek-ai/dsh-im-bundle"],"0.4.0-alpha.1");
    assert_eq!(installed["dependencies"]["@junjiangao/assistant-bundle"],
        format!("file:{}/packages/assistant-bundle",fs::canonicalize(home.join("repo")).unwrap().display()));
    assert_eq!(fs::read_to_string(profile.join("cordis.patch.yml")).unwrap(),"# unchanged\n[]\n");
    assert!(!home.join("run/upgrade-transaction").exists());
}
