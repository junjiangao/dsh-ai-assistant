//! Isolated integration: two real Git objects, staged Profile directory,
//! current pointer, native supervisor and child processes. The exercised
//! host, bootstraps, platform and receipt are fixtures, not a DSH build.
use super::*;
use super::super::{read_journal_file, serve_locked, NATIVE_HANDOVER};
use std::io::{self, BufReader, Write};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::{SystemTime, UNIX_EPOCH};

pub(in super::super) struct Temp(pub(in super::super) PathBuf);

impl Drop for Temp {
    fn drop(&mut self) { let _ = fs::remove_dir_all(&self.0); }
}

fn git(dir: &Path, args: &[&str]) -> Vec<u8> {
    let output = Command::new("git").current_dir(dir)
        .env_clear().env("PATH", std::env::var_os("PATH").unwrap())
        .env("GIT_CONFIG_NOSYSTEM", "1").env("HOME", dir)
        .args(["-c", "user.name=fixture", "-c", "user.email=offline@example.invalid"])
        .args(args).output().unwrap();
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    output.stdout
}

pub(in super::super) fn prepare(source: &Path, profile: &Path, casing: &str) -> Value {
    let pin = channel::extract_baseline(include_str!("../../../../deploy/gen-preset.mjs")).unwrap();
    fs::create_dir_all(source.join("deploy")).unwrap();
    fs::create_dir_all(profile).unwrap();
    fs::write(source.join("deploy/gen-preset.mjs"), format!("const BASELINE_VERSION = '{pin}';\n")).unwrap();
    let entry = r#"
import {boot as start} from './host.mjs';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
export async function boot(input) {
  const host=await start(input);
  const manifest=JSON.parse(readFileSync(new URL('./package.json',import.meta.url),'utf8'));
  host.assistant=manifest.assistant;
  host.dsh=manifest.dependencies['@deepseek-ai/dsh-im-bundle'];
  host.build=createHash('sha256').update(readFileSync(new URL('./host.mjs',import.meta.url))).digest('hex');
  if (input.mode==='claim') process.on('message',frame=>{
    if (host.held || host.connectorHeld) throw Error('not yet open');
    process.send({id:frame.eventId,generation:input.generation,text:frame.text.CASE()});
  });
  return host;
}
"#.replace("CASE", casing);
    fs::write(source.join("entry.mjs"), entry).unwrap();
    fs::write(source.join("host.mjs"), include_bytes!("../../../../deploy/test/support/native-supervisor-worker.mjs")).unwrap();
    git(source, &["init", "-q"]);
    git(source, &["add", "."]);
    git(source, &["commit", "-qm", "offline build"]);
    let sha = app_commit(source).unwrap();
    let assistant = format!("commit:{sha}");
    for file in ["entry.mjs", "host.mjs"] {
        let blob = git(source, &["show", &format!("{sha}:{file}")]);
        assert_eq!(blob, fs::read(source.join(file)).unwrap());
        fs::write(profile.join(file), blob).unwrap();
    }
    let manifest = json!({"name":"offline", "assistant":assistant,
        "dependencies":{(IM):pin}, "dsh":{"profile":{"bundles":[IM]}}});
    fs::write(profile.join("package.json"), manifest.to_string()).unwrap();
    fs::write(profile.join("cordis.patch.yml"), "[]\n").unwrap();
    json!({
        "assistant":assistant, "dsh":pin, "build":channel::sha256_file(&source.join("host.mjs")).unwrap(),
        "entrySha256":channel::sha256_file(&source.join("entry.mjs")).unwrap(),
        "pinSha256":channel::sha256_file(&source.join(PIN)).unwrap(),
        "configSha256":channel::sha256_file(&profile.join("cordis.patch.yml")).unwrap(),
        "manifestSha256":install_intent::manifest(profile).unwrap(),
        "source":install_intent::source(source).unwrap(), "profile":install_intent::source(profile).unwrap()
    })
}

struct Ack {
    pipe: std::process::ChildStdin,
    lose: Option<&'static str>,
    line: Vec<u8>,
}
impl Write for Ack {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.line.write(bytes)
    }
    fn flush(&mut self) -> io::Result<()> {
        let reply: Value = serde_json::from_slice(&self.line).unwrap();
        if self.lose == reply["phase"].as_str() { return Err(io::ErrorKind::BrokenPipe.into()); }
        self.pipe.write_all(&self.line)?;
        self.line.clear();
        self.pipe.flush()
    }
}

pub(in super::super) fn temporary(scenario: &str) -> Temp {
    let stamp = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
    let temp = Temp(std::env::temp_dir().join(format!("native-{}-{scenario}-{stamp}", std::process::id())));
    fs::create_dir(&temp.0).unwrap();
    temp
}

fn pair(guard: &UpgradeLock, retained: bool) -> (Candidate<'_>, Value, Value) {
    let home = &guard.home;
    let old = if retained {
        let previous = home.join("assistant-releases/retained/repo");
        let mut id = prepare(&previous, &home.join(PROFILE), "toLowerCase");
        std::os::unix::fs::symlink(&previous, home.join("repo")).unwrap();
        id["retainedRepo"] = json!(previous);
        id
    } else {
        prepare(&home.join("repo"), &home.join(PROFILE), "toLowerCase")
    };
    let state = channel::ChannelState {
        current_commit:app_commit(&home.join("repo")), ..Default::default()
    };
    channel::save_state(home, &state).unwrap();
    let mut candidate = guard.stage().unwrap();
    let next = prepare(&candidate.root().join("repo"), &candidate.root().join("ready"), "toUpperCase");
    candidate.bind_install(None, None).unwrap();
    assert_ne!(old["entrySha256"], next["entrySha256"]);
    assert_eq!(candidate.intent["candidate"], next["source"]);
    assert_eq!(candidate.intent["previous"], old["source"]);
    assert_eq!(candidate.intent["previousManifest"], old["manifestSha256"]);
    assert_eq!(candidate.intent["dshPin"], next["dsh"]);
    assert_eq!(format!("commit:{}",candidate.intent["commit"].as_str().unwrap()), next["assistant"]);
    (candidate, old, next)
}

fn run(scenario: &str) {
    let temp = temporary(scenario);
    let home = &temp.0;
    let guard = UpgradeLock::for_handover(home).unwrap();
    let (candidate, old, next) = pair(&guard, scenario == "restored");
    let plan = Installation::preflight(&guard, &candidate).unwrap();
    assert_eq!(plan.evidence()["old"], old);
    assert_eq!(plan.evidence()["next"], next);
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("deploy/test/support/native-install-control.mjs");
    let mut child = Command::new("node").arg(script).arg(scenario)
        .arg(candidate.root()).arg(plan.evidence().to_string()).current_dir(home)
        .env_clear().env("HOME", home).env("TMPDIR", home)
        .env("PATH", std::env::var_os("PATH").unwrap())
        .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::inherit()).spawn().unwrap();
    assert!(UpgradeLock::for_handover(home).is_err());
    let lose = match scenario {
        "lost-first" => Some("pausing"),
        "lost-swap" => Some("claiming"),
        _ => None,
    };
    let ack = Ack { pipe: child.stdin.take().unwrap(), lose, line: Vec::new() };
    let outcome = serve_locked(&guard, Some(&plan), BufReader::new(child.stdout.take().unwrap()), ack);
    let status = child.wait().unwrap();
    let refused = matches!(scenario, "released-early" | "unmeasured");
    assert_eq!(outcome.is_err(), refused || lose.is_some(), "{outcome:?}");
    assert!(status.success(), "{scenario}: {status}");
    if refused {
        plan.check_paths(&guard, false).unwrap();
        assert!(!guard.journal.exists());
        assert!(!home.join("run/native-handover-last.json").exists());
        assert!(!home.join("run/upgrade-result.json").exists());
        return;
    }
    let unknown = scenario.starts_with("lost-");
    let selected = scenario != "lost-first" && scenario != "restored";
    plan.check_paths(&guard, selected).unwrap();
    let run = home.join("run");
    let journal = &guard.journal;
    assert_eq!(journal.join(NATIVE_HANDOVER).exists(), unknown);
    assert!(!run.join("upgrade-result.json").exists());
    let last = read_journal_file(&run, "native-handover-last").unwrap();
    if unknown {
        assert!(last.is_none());
        let marker = read_journal_file(journal, "native-handover").unwrap().unwrap();
        assert_eq!(marker["installation"], *plan.evidence());
        assert_eq!(marker["lastObservation"]["phase"], lose.unwrap_or("opening-activated"));
        if scenario == "lost-swap" {
            assert!(marker["lastObservation"]["pid"].is_null());
            assert!(!run.join("native-writer.json").exists());
        }
        assert!(guard.recover_if_pending(None).is_err());
        assert!(journal.join(NATIVE_HANDOVER).exists());
    } else {
        let record = last.unwrap();
        assert_eq!(record["phase"], scenario);
        assert_eq!(record["installation"], *plan.evidence());
        let active = if selected { &next } else { &old };
        for key in ["assistant","entrySha256","manifestSha256","configSha256","build"] {
            assert_eq!(record["activation"][key], active[key]);
        }
    }
}

#[test]
fn staged_entry_activates_under_one_joint_lock() { run("activated"); }

#[test]
fn refused_standby_restores_both_pointers_before_open() { run("restored"); }

#[test]
fn lost_open_keeps_new_build_and_unresolved_marker() { run("lost-open"); }

#[test]
fn lost_initial_ack_keeps_current_build_and_unresolved_marker() { run("lost-first"); }

#[test]
fn lost_swap_ack_leaves_both_new_pointers_without_claim_or_restart() { run("lost-swap"); }

#[test]
fn supervisor_without_probe_measurement_gets_no_marker_or_swap() { run("unmeasured"); }

#[test]
fn released_writer_cannot_authorize_the_first_checkpoint() { run("released-early"); }

#[test]
fn inherited_maintenance_lock_cannot_start_a_handover() {
    let temp = temporary("maintenance");
    let guard = UpgradeLock::acquire(&temp.0, false).unwrap();
    let (stage, _, _) = pair(&guard, false);
    assert!(Installation::preflight(&guard, &stage).is_err());
    assert!(!guard.journal.exists());
}

#[test]
fn local_preflight_checks_effective_install_and_bound_intent() {
    let temp = temporary("intent");
    let guard = UpgradeLock::for_handover(&temp.0).unwrap();
    let (stage, _, _) = pair(&guard, false);
    let mut state = channel::load_state(&guard.home);
    let current = state.current_commit.take();
    channel::save_state(&guard.home, &state).unwrap();
    assert!(Installation::preflight(&guard, &stage).is_err());
    state.current_commit = current;
    channel::save_state(&guard.home, &state).unwrap();
    assert!(Installation::preflight(&guard, &stage).is_ok());
    let repo = stage.root().join("repo");
    git(&repo, &["commit", "-q", "--allow-empty", "-m", "later target"]);
    assert!(Installation::preflight(&guard, &stage).is_err());
    assert!(!guard.journal.exists());
}

#[test]
fn identical_local_edits_to_both_bootstraps_are_not_the_git_blob() {
    let temp = temporary("local-edits");
    let guard = UpgradeLock::for_handover(&temp.0).unwrap();
    let (stage, _, _) = pair(&guard, false);
    for copy in ["repo", "ready"] {
        fs::write(stage.root().join(copy).join("entry.mjs"), "// local development build\n").unwrap();
    }
    assert!(Installation::preflight(&guard, &stage).is_err());
    assert!(!guard.journal.exists());
}

#[test]
fn same_pin_does_not_make_a_different_host_build_eligible() {
    let temp = temporary("host");
    let guard = UpgradeLock::for_handover(&temp.0).unwrap();
    let (mut stage, _, _) = pair(&guard, false);
    let repo = stage.root().join("repo");
    let host = repo.join("host.mjs");
    let update = fs::read_to_string(&host).unwrap() + "// rebuilt\n";
    fs::write(&host, &update).unwrap();
    git(&repo, &["commit", "-qam", "new host build"]);
    fs::write(stage.root().join("ready/host.mjs"), update).unwrap();
    stage.bind_install(None, None).unwrap();
    assert!(Installation::preflight(&guard, &stage).is_err());
    assert!(!guard.journal.exists());
}

#[test]
fn profile_layer_must_be_preserved_and_stay_fixed_after_preflight() {
    let temp = temporary("profile");
    let guard = UpgradeLock::for_handover(&temp.0).unwrap();
    let (stage, _, _) = pair(&guard, false);
    let plan = Installation::preflight(&guard, &stage).unwrap();
    fs::write(stage.root().join("ready/cordis.patch.yml"), "# pending edit\n[]\n").unwrap();
    assert!(Installation::preflight(&guard, &stage).is_err());
    fs::write(guard.home.join(PROFILE).join("cordis.patch.yml"), "# pending edit\n[]\n").unwrap();
    assert!(plan.revalidate(&guard).is_err());
    assert!(plan.check_paths(&guard, false).is_err());
    assert!(!guard.journal.exists());
}
