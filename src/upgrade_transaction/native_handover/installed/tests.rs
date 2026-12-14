//! Isolated integration: two real Git objects, staged Profile directory,
//! current pointer, native supervisor and child processes. The exercised
//! host, bootstraps, platform and receipt are fixtures, not a DSH build.
use super::*;
use super::super::{read_journal_file, serve_locked, NATIVE_HANDOVER};
use std::io::{self, BufReader, Write};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::{SystemTime, UNIX_EPOCH};

struct Temp(PathBuf);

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

fn prepare(source: &Path, profile: &Path, casing: &str) -> Value {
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
  host.dsh=manifest.dsh;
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
    let manifest = json!({"name":"offline", "assistant":assistant, "dsh":pin});
    fs::write(profile.join("package.json"), manifest.to_string()).unwrap();
    json!({
        "assistant":assistant, "dsh":pin, "build":channel::sha256_file(&source.join("host.mjs")).unwrap(),
        "entrySha256":channel::sha256_file(&source.join("entry.mjs")).unwrap(),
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

fn run(scenario: &str) {
    let stamp = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
    let temp = Temp(std::env::temp_dir().join(format!("native-{}-{scenario}-{stamp}", std::process::id())));
    let home = &temp.0;
    fs::create_dir(home).unwrap();
    let guard = UpgradeLock::for_handover(home).unwrap();
    let old = if scenario == "restored" {
        let previous = home.join("assistant-releases/retained/repo");
        let mut id = prepare(&previous, &home.join(PROFILE), "toLowerCase");
        std::os::unix::fs::symlink(&previous, home.join("repo")).unwrap();
        id["retainedRepo"] = json!(previous);
        id
    } else {
        prepare(&home.join("repo"), &home.join(PROFILE), "toLowerCase")
    };
    let mut candidate = guard.stage().unwrap();
    let next = prepare(&candidate.root().join("repo"), &candidate.root().join("ready"), "toUpperCase");
    candidate.bind_install(None, None).unwrap();
    assert_ne!(old["entrySha256"], next["entrySha256"]);
    assert_eq!(candidate.intent["candidate"], next["source"]);
    assert_eq!(candidate.intent["previous"], old["source"]);
    assert_eq!(candidate.intent["previousManifest"], old["manifestSha256"]);
    assert_eq!(candidate.intent["dshPin"], next["dsh"]);
    assert_eq!(format!("commit:{}",candidate.intent["commit"].as_str().unwrap()), next["assistant"]);
    let plan = Installation { staged: &candidate, proof: json!({
        "candidateRepo":candidate.root().join("repo"), "old":old, "next":next
    }) };
    plan.check_paths(&guard, false).unwrap();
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
    assert_eq!(outcome.is_err(), lose.is_some(), "{outcome:?}");
    assert!(status.success(), "{scenario}: {status}");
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
        for key in ["assistant","entrySha256","manifestSha256"] {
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
