//! Optional offline acceptance: two real archives and full pnpm file:
//! installations. The packaged two-module worker and platform are doubles.
use super::*;
use std::os::unix::fs::{symlink, OpenOptionsExt};
use std::path::PathBuf;

fn tool(env: &str) -> PathBuf {
    PathBuf::from(std::env::var_os(env).unwrap_or_else(|| panic!("missing {env}"))).canonicalize().unwrap()
}

fn execute(command: &mut Command) {
    let result = command.output().unwrap();
    assert!(result.status.success(), "{}\n{}", String::from_utf8_lossy(&result.stdout),
        String::from_utf8_lossy(&result.stderr));
}

fn package(root: &Path, tag: &str, operation: &str) -> channel::ReleaseBundle {
    let repo = Path::new(env!("CARGO_MANIFEST_DIR"));
    let source = root.join(tag);
    let assets = root.join(format!("assets-{tag}"));
    let archive = root.join("sources.tar");
    fs::create_dir(&source).unwrap();
    // Only committed project inputs, not the environment, caches or credentials.
    execute(Command::new("git").arg("-C").arg(repo).args(["archive","-o"]).arg(&archive)
        .args(["HEAD","package.json","packages","deploy"]).env("GIT_NO_LAZY_FETCH","1"));
    execute(Command::new("tar").arg("-xf").arg(archive).arg("-C").arg(&source));
    let image = source.join("deploy/resident");
    fs::create_dir(&image).unwrap();
    fs::copy(source.join("deploy/test/support/native-supervisor-worker.mjs"), image.join("host.mjs")).unwrap();
    // Give each real plugin entry a distinct digest. The two-module worker
    // reads it at prepare and claim; it does not execute a DSH plugin.
    let plugin = source.join("packages/assistant-native-im/src/index.js");
    writeln!(fs::OpenOptions::new().append(true).open(&plugin).unwrap(), "\n// local build {tag}").unwrap();
    let entry = r#"
import {boot as start} from './host.mjs';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
export async function boot(input) {
  const read=file=>readFileSync(new URL(file,import.meta.url));
  const sha=file=>createHash('sha256').update(read(file)).digest('hex');
  if (sha('./node_modules/@junjiangao/assistant-native-im/src/index.js')!=='PLUGIN_SHA') {
    throw Error('installed plugin entry mismatch');
  }
  const host=await start(input);
  host.assistant=JSON.parse(read('./resident-release.json')).assistant;
  host.dsh=JSON.parse(read('./package.json')).dependencies['@deepseek-ai/dsh-im-bundle'];
  host.build=sha('./host.mjs');
  if (input.mode==='claim') process.on('message',frame=>{
    if (host.held || host.connectorHeld) throw Error('not yet open');
    process.send({id:frame.eventId,generation:input.generation,text:frame.text.CASE()});
  });
  return host;
}
"#.replace("CASE", operation).replace("PLUGIN_SHA", &channel::sha256_file(&plugin).unwrap());
    fs::write(image.join("entry.mjs"), entry).unwrap();
    execute(Command::new("node").arg(source.join("deploy/build-release.mjs"))
        .arg("--repo").arg(&source).args(["--version",tag,"--out-dir"]).arg(&assets));
    let asset = |name: &str| json!({"name":name,"browser_download_url":format!("file://{}",assets.join(name).display())});
    channel::parse_release_bundle(&json!({"tag_name":tag,"assets":[
        asset("release-manifest.json"),asset(&format!("dsh-ai-assistant-{tag}.tar.gz"))
    ]})).unwrap()
}

fn materialize(repo: &Path, profile: &Path, bundle: &channel::ReleaseBundle) {
    let private = tool("DSH_TEST_PNPM_HOME");
    fs::copy(tool("DSH_TEST_WORKSPACE"),profile.join("pnpm-workspace.yaml")).unwrap();
    execute(Command::new(tool("DSH_TEST_PNPM")).env_clear()
        .env("HOME",&private).env("XDG_CACHE_HOME",private.join(".cache"))
        .env("PATH",std::env::var_os("PATH").unwrap())
        .arg("--dir").arg(profile).args(["install","--offline","--ignore-scripts","--store-dir"])
        .arg(private.join("store")));
    for file in ["entry.mjs","host.mjs"] {
        fs::copy(repo.join("deploy/resident").join(file),profile.join(file)).unwrap();
    }
    let (id,_) = bundle.resident_image(repo).unwrap();
    let mut record = fs::OpenOptions::new().create_new(true).write(true).mode(0o400)
        .open(profile.join("resident-release.json")).unwrap();
    writeln!(record,"{id}").unwrap();
    record.sync_all().unwrap();
}

fn run(scenario: &str, lost: &'static str) {
    let root = temporary(&format!("release-{scenario}"));
    let home = &root.0;
    let mut previous = package(home,"v0.1.0-old","toLowerCase");
    let mut target = package(home,"v0.1.1-next","toUpperCase");
    let repo = channel::install_release_tarball(&home.join("assistant-releases/100-1"),&mut previous).unwrap();
    symlink(&repo,home.join("repo")).unwrap();
    let profile = home.join(PROFILE);
    fs::create_dir_all(&profile).unwrap();
    fs::write(profile.join("package.json"),r#"{"name":"assistant","private":true}"#).unwrap();
    fs::write(profile.join("cordis.patch.yml"),"# profile\n[]\n").unwrap();
    fs::write(home.join("cordis.patch.yml"),"# instance\n[]\n").unwrap();
    execute(Command::new("node").arg(repo.join("deploy/profile-bundles.mjs")).arg("--manifest")
        .arg(profile.join("package.json")).arg("--repo").arg(&repo).args(["--protocol","file","--bundle","full"]));
    materialize(&repo,&profile,&previous);
    channel::save_state(home,&channel::ChannelState {
        current_version:Some(previous.version.clone()),current_commit:previous.commit.clone(),
        current_sha256:Some(previous.tarball_sha256.clone()),..Default::default()
    }).unwrap();

    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("deploy/test/support/native-resident-control.mjs");
    let mut child = Command::new("node").arg(fixture).arg(scenario).current_dir(home)
        .env_clear().env("HOME",home).env("TMPDIR",home).env("PATH",std::env::var_os("PATH").unwrap())
        .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::inherit()).spawn().unwrap();
    let mut input = BufReader::new(child.stdout.take().unwrap());
    let mut ready = String::new();
    input.read_line(&mut ready).unwrap();
    assert_eq!(ready,"ready\n");
    assert!(lease(&home.join("run")).unwrap().pid.is_some());
    let guard = UpgradeLock::for_handover(home).unwrap();
    assert!(UpgradeLock::for_handover(home).is_err());
    let mut stage = guard.stage().unwrap();
    let source = channel::install_release_tarball(stage.root(),&mut target).unwrap();
    let expected = json!({"target":{"kind":"release","tag":target.version,"sha256":target.tarball_sha256},
        "dshPin":target.dsh_baseline});
    stage.bind_install(Some(&target),Some(&expected)).unwrap();
    let profile_next = stage.root().join("ready");
    fs::create_dir(&profile_next).unwrap();
    fs::copy(stage.root().join("profile-input/package.json"),profile_next.join("package.json")).unwrap();
    fs::copy(profile.join("cordis.patch.yml"),profile_next.join("cordis.patch.yml")).unwrap();
    assert!(Installation::preflight_release(&guard, &stage, [&previous, &target]).is_err());
    assert!(!guard.journal.exists());
    materialize(&source,&profile_next,&target);
    assert!(Installation::preflight_release(&guard, &stage, [&previous, &previous]).is_err());
    assert!(!guard.journal.exists());
    let plan = Installation::preflight_release(&guard,&stage,[&previous,&target]).unwrap();
    let key = "@junjiangao/assistant-native-im/src/index.js";
    let old = &plan.evidence()["old"];
    let next = &plan.evidence()["next"];
    for image in [old, next] {
        assert_eq!(image["installed"].as_object().unwrap().len(), 11);
        assert!(image["installed"][key].is_string());
    }
    assert_ne!(old["installed"][key], next["installed"][key]);
    assert_ne!(old["entrySha256"],next["entrySha256"]);
    assert_eq!(old["build"],next["build"]);
    let output = Peer { sink:child.stdin.take().unwrap(), lost, message:Vec::new(), first:true };
    let result = serve_resident_locked(&guard,&plan,input,output);
    let status = child.wait().unwrap();
    assert!(status.success(),"{scenario}: {status}, {result:?}");
    assert_eq!(result.is_err(),!lost.is_empty(),"{result:?}");
    let run = home.join("run");
    let audit = read_journal_file(&run,"native-handover-last").unwrap();
    assert!(!run.join("upgrade-result.json").exists());
    if lost.is_empty() {
        let saved = audit.unwrap();
        let active = if scenario == "activated" { next } else { old };
        assert_eq!(saved["phase"],scenario);
        assert_eq!(saved["activation"]["assistant"],active["assistant"]);
        assert_eq!(saved["activation"]["entrySha256"],active["entrySha256"]);
        assert_eq!(&saved["installation"],plan.evidence());
        assert!(!guard.journal.exists());
    } else {
        assert!(audit.is_none());
        let marker = read_journal_file(&guard.journal,"native-handover").unwrap().unwrap();
        assert_eq!(marker["lastObservation"]["phase"],lost);
        assert_eq!(&marker["installation"],plan.evidence());
        assert!(guard.recover_if_pending(None).is_err());
    }
}

#[test]
#[ignore = "requires a local RC4 pnpm store, cache and hoisted workspace template"]
fn paired_release_activation() { run("activated",""); }

#[test]
#[ignore = "requires a local RC4 pnpm store, cache and hoisted workspace template"]
fn paired_release_restore() { run("restored",""); }

#[test]
#[ignore = "requires a local RC4 pnpm store, cache and hoisted workspace template"]
fn paired_release_uncertain_open() { run("lost-opening","opening-activated"); }
