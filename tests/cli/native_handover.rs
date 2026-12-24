//! Offline coordinator fixture. Each mock worker is a separate Node process
//! holding a real SQLite exclusive transaction, just like native-supervisor.
use super::{app_commit_fixture, assert_success, Fixture};
use serde_json::{json, Value};
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::fs::MetadataExt;
use std::path::PathBuf;
use std::process::{Child, ChildStdout, Command, Stdio};

struct Transfer {
    f: Fixture,
    run: PathBuf,
    cli: Child,
    replies: BufReader<ChildStdout>,
    worker: Option<Child>,
    writer: Value,
    plan: Value,
}

impl Transfer {
    fn new(name: &str) -> Self {
        let f = Fixture::new(name);
        let home = f.0.join("assistant data");
        let run = home.join("run");
        fs::create_dir_all(&run).unwrap();
        let mut cli = f.cli().args(["__native-handover", "--home"]).arg(home)
            .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().unwrap();
        let replies = BufReader::new(cli.stdout.take().unwrap());
        let deploy = |generation: &str, c: &str| json!({
            "generation":generation, "dsh":"0.4.0-alpha.1", "build":"a".repeat(64),
            "assistant":format!("commit:{}", c.repeat(40))
        });
        let plan = json!({"schema":1, "old":deploy("old","a"), "next":deploy("next","b"),
            "restore":deploy("restore","a")});
        let mut t = Self {f,run,cli,replies,worker:None,writer:Value::Null,plan};
        t.claim("old");
        t
    }

    fn claim(&mut self, id: &str) {
        self.mount(id, "exclusive");
    }

    fn mount(&mut self, id: &str, mode: &str) {
        assert!(self.worker.is_none());
        let mut node = Command::new("node").current_dir(&self.run).args(["-e", r#"
            const db = new (require('node:sqlite').DatabaseSync)('native-writer.sqlite');
            db.exec(process.argv[1] === 'exclusive' ? 'BEGIN EXCLUSIVE' : 'BEGIN; SELECT name FROM sqlite_schema;');
            console.log(require('node:crypto').randomUUID());
            process.stdin.resume().on('end',()=>db.close());
        "#, mode]).stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().unwrap();
        let mut line = String::new();
        BufReader::new(node.stdout.take().unwrap()).read_line(&mut line).unwrap();
        let nonce = line.trim();
        let meta = fs::metadata(self.run.join("native-writer.sqlite")).unwrap();
        fs::write(self.run.join("native-writer.json"),
            json!({"schema":1,"generation":id,"nonce":nonce}).to_string()).unwrap();
        self.writer = json!({"pid":node.id(), "dev":meta.dev().to_string(),
            "ino":meta.ino().to_string(), "nonce":nonce});
        self.worker = Some(node);
    }

    fn release(&mut self) {
        assert!(self.worker.take().unwrap().wait().unwrap().success());
        fs::remove_file(self.run.join("native-writer.json")).unwrap();
        self.writer = Value::Null;
    }

    fn frame(&self, phase: &str, owner: &str, generation: &str) -> Value {
        let mut frame = self.plan.clone();
        frame["phase"] = json!(phase);
        let terminal = matches!(phase, "activated" | "retained" | "restored");
        let opening = phase.starts_with("opening-");
        let active = terminal || phase == "pausing";
        let fenced = !(active || phase == "fencing");
        let held = if owner.is_empty() { Value::Null } else { json!(fenced) };
        frame["proof"] = json!({
            "owner":self.plan[owner],"writer":self.writer,"held":held,"connectorHeld":held,"online":true,
            "generation":(!generation.is_empty()).then_some(generation), "uncertain":0,
            "paused":!(active || opening), "drained":fenced, "fenced":fenced,
        });
        frame
    }

    fn send(&mut self, frame: &Value) -> bool {
        writeln!(self.cli.stdin.as_mut().unwrap(), "{frame}").unwrap();
        let mut reply = String::new();
        if self.replies.read_line(&mut reply).unwrap() == 0 {
            assert!(!self.cli.wait().unwrap().success());
            return false;
        }
        assert_eq!(serde_json::from_str::<Value>(&reply).unwrap(),
            json!({"ok":true,"phase":frame["phase"]}));
        true
    }

    fn mark(&mut self, phase: &str, owner: &str, generation: &str) {
        if !self.send(&self.frame(phase, owner, generation)) {
            let mut error = String::new();
            self.cli.stderr.take().unwrap().read_to_string(&mut error).unwrap();
            panic!("{phase}: {error}");
        }
    }

    fn parked(&mut self) {
        for phase in ["pausing", "fencing", "releasing"] { self.mark(phase, "old", "old"); }
    }

    fn standby(&mut self) {
        self.parked();
        self.release();
        self.mark("claiming", "", "old");
        self.claim("next");
        self.mark("resuming-activated", "next", "old");
    }

    fn assert_final(&mut self, phase: &str) {
        assert!(self.cli.wait().unwrap().success());
        let audit = fs::read(self.run.join("native-handover-last.json")).unwrap();
        let mut expected = self.plan.clone();
        expected["phase"] = json!(phase);
        assert_eq!(serde_json::from_slice::<Value>(&audit).unwrap(), expected);
        assert!(!self.run.join("upgrade-transaction").exists());
        assert!(!self.run.join("upgrade-result.json").exists());
    }

    fn assert_pending(&mut self, phase: &str) {
        let path = self.run.join("upgrade-transaction/native-handover.json");
        let mut record = self.plan.clone();
        record["phase"] = json!(phase);
        self.assert_blocked();
        let mut checkpoint: Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
        let proof = checkpoint.as_object_mut().unwrap().remove("lastObservation").unwrap();
        let before = if phase == "reconciliation-required" { "releasing" } else { phase };
        assert_eq!(proof["phase"], before);
        if before != "claiming" {
            assert_eq!(proof["generation"], if before == "opening-activated" { "next" } else { "old" });
            assert!(proof["pid"].is_number() && proof["nonce"].is_string());
        }
        assert_eq!(checkpoint, record);
        assert!(!self.run.join("upgrade-result.json").exists());
    }

    // Run the template condition locally with systemd dollar escaping
    // resolved, never contact a manager or start a real service.
    fn gate(&self, cli: &str) -> bool {
        let script = include_str!("../../deploy/systemd/upgrade-gate.conf.in")
            .lines().find_map(|line| line.strip_prefix("ExecCondition=/bin/sh -c '"))
            .unwrap().split_once("' upgrade-gate ").unwrap().0.replace("$$", "$");
        Command::new("/bin/sh").args(["-c", &script, "upgrade-gate"])
            .arg(self.run.parent().unwrap()).arg(cli).output().unwrap().status.success()
    }

    fn assert_blocked(&self) {
        for args in [&["__upgrade-admit"][..], &["upgrade", "--recover"], &["upgrade", "--maintenance"]] {
            assert!(!self.f.cli().args(args).output().unwrap().status.success(), "{args:?}");
        }
    }
}

impl Drop for Transfer {
    fn drop(&mut self) {
        let _ = self.cli.wait();
        if let Some(mut worker) = self.worker.take() { let _ = worker.wait(); }
    }
}

#[test]
fn activated_audits_only_transport_and_live_writer_still_excludes_start() {
    let mut t = Transfer::new("writer-activate");
    t.standby();
    t.mark("opening-activated", "next", "next");
    t.mark("activated", "next", "next");
    t.assert_final("activated");
    t.assert_blocked();
    // Even without a credential, a still-held kernel lock is not vacant.
    fs::remove_file(t.run.join("native-writer.json")).unwrap();
    t.assert_blocked();
    assert!(t.worker.take().unwrap().wait().unwrap().success());
    assert_success(t.f.cli().arg("__upgrade-admit").output().unwrap());
}

#[test]
fn unit_condition_checks_native_lease_without_a_maintenance_directory() {
    let mut t = Transfer::new("writer-unit-gate");
    let cli = env!("CARGO_BIN_EXE_dsh-assistant");
    let old = t.f.0.join("protocol 1");
    super::write_executable(&t.f, "protocol 1", "#!/bin/sh\n[ \"$1\" = __upgrade-admit ]\n");
    let old = old.to_str().unwrap();
    assert_eq!(t.f.cli().args(["__upgrade-admit", "--protocol"]).output().unwrap().stdout, b"2\n");
    assert!(!t.run.join("upgrade-transaction").exists());
    assert!(!t.gate(cli));
    assert!(!t.gate(old));
    let install = t.f.cli().args(["install", "--local"]).output().unwrap();
    assert!(!install.status.success() && String::from_utf8_lossy(&install.stderr).contains("原生 IM"));
    fs::remove_file(t.run.join("native-writer.json")).unwrap();
    assert!(!t.gate(cli)); // kernel lock alone
    assert!(t.worker.take().unwrap().wait().unwrap().success());
    assert!(t.gate(cli)); // released SQLite file, independently verified
    assert!(!t.gate(old)); // cannot verify a native lease
    fs::remove_file(t.run.join("native-writer.sqlite")).unwrap();
    assert!(t.gate(old));
    assert!(t.gate("/nonexistent-source-only-cli"));
    fs::create_dir(t.run.join("upgrade-transaction")).unwrap();
    assert!(t.gate(old)); // legacy maintenance still calls __upgrade-admit
    assert!(!t.gate("/nonexistent-source-only-cli"));
    fs::write(t.run.join("upgrade-transaction/native-handover.json"), "").unwrap();
    assert!(!t.gate(old));
    assert!(!t.gate(cli));
}

#[test]
fn shared_sqlite_reader_proves_neither_exclusive_ownership_nor_vacancy() {
    let mut t = Transfer::new("writer-shared");
    t.release();
    t.mount("old", "reader");
    assert!(!t.send(&t.frame("pausing", "old", "old")));
    assert!(!t.run.join("upgrade-transaction").exists());
    fs::remove_file(t.run.join("native-writer.json")).unwrap();
    assert!(!t.gate(env!("CARGO_BIN_EXE_dsh-assistant")));
}

#[test]
fn failed_fence_retains_same_process_or_reopens_held_old() {
    for held in [false, true] {
        let mut t = Transfer::new("writer-retain");
        t.mark("pausing", "old", "old");
        t.mark("fencing", "old", "old");
        let mut record = t.frame("resuming-retained", "old", "old");
        record["proof"]["held"] = json!(held);
        record["proof"]["connectorHeld"] = json!(held);
        assert!(t.send(&record));
        if held { t.mark("opening-retained", "old", "old"); }
        t.mark("retained", "old", "old");
        t.assert_final("retained");
    }
}

#[test]
fn pre_open_withdrawal_reloads_previous_artifact_under_fresh_generation() {
    let mut t = Transfer::new("writer-restore");
    t.standby();
    t.mark("releasing-candidate", "next", "next");
    t.release();
    t.mark("restoring", "", "");
    t.claim("restore");
    t.mark("resuming-restored", "restore", "");
    t.mark("opening-restored", "restore", "restore");
    t.mark("restored", "restore", "restore");
    t.assert_final("restored");
}

#[test]
fn ambiguous_open_cannot_fall_back_even_if_transport_is_fenced_again() {
    let mut t = Transfer::new("writer-exposed");
    t.standby();
    t.mark("opening-activated", "next", "next");
    assert!(!t.send(&t.frame("releasing-candidate", "next", "next")));
    t.assert_pending("opening-activated");
}

#[test]
fn disconnected_coordination_and_operator_stop_preserve_last_decision() {
    for stop in [true, false] {
        let mut t = Transfer::new("writer-interrupt");
        t.parked();
        t.release();
        if stop {
            fs::write(t.run.join("upgrade-transaction/operator-stop"), "").unwrap();
            assert!(!t.send(&t.frame("claiming", "", "old")));
        } else {
            assert!(!t.cli.wait().unwrap().success());
        }
        t.assert_pending("releasing");
    }
}

#[test]
fn connector_configuration_hold_must_match_runtime_before_writer_release() {
    for missing in [false, true] {
        let mut t = Transfer::new("writer-connector");
        t.mark("pausing", "old", "old");
        t.mark("fencing", "old", "old");
        let mut release=t.frame("releasing", "old", "old");
        if missing {
            release["proof"].as_object_mut().unwrap().remove("connectorHeld");
        } else {
            release["proof"]["connectorHeld"]=json!(false);
        }
        assert!(!t.send(&release));
        t.assert_pending("fencing");
    }
}

#[test]
fn missing_or_inconsistent_proof_never_authorizes_a_transfer() {
    for failure in ["live", "absent", "stale", "uncertain", "identity", "opened"] {
        let mut t = Transfer::new("writer-proof");
        t.parked();
        let mut frame = t.frame("resuming-retained", "old", "old");
        match failure {
            "live" => {
                frame = t.frame("claiming", "", "old");
                frame["proof"]["writer"] = Value::Null; // actual kernel lease still held
            }
            "absent" => t.release(),
            "stale" => frame["proof"]["writer"]["pid"] = json!(std::process::id()),
            "uncertain" => frame["proof"]["uncertain"] = json!(1),
            "opened" => frame["proof"]["held"] = json!(false),
            _ => frame["next"]["generation"] = json!("different"),
        }
        assert!(!t.send(&frame), "{failure}");
        t.assert_pending("releasing");
    }
}

#[test]
fn incomplete_terminal_publication_keeps_opening_marker() {
    for failure in ["audit", "maintenance"] {
        let mut t = Transfer::new("writer-audit");
        t.standby();
        t.mark("opening-activated", "next", "next");
        if failure == "audit" {
            fs::create_dir(t.run.join("native-handover-last.json")).unwrap();
        } else {
            fs::write(t.run.join("upgrade-transaction/state.json"), r#"{"phase":"committed"}"#).unwrap();
        }
        assert!(!t.send(&t.frame("activated", "next", "next")));
        t.assert_pending("opening-activated");
    }
}

#[test]
fn unknown_owner_can_only_checkpoint_reconciliation() {
    let mut t = Transfer::new("writer-unknown");
    t.parked();
    let mut frame = t.plan.clone();
    frame["phase"] = json!("reconciliation-required");
    assert!(t.send(&frame));
    assert!(t.cli.wait().unwrap().success());
    t.assert_pending("reconciliation-required");
}

#[test]
fn interrupted_open_reconciles_exact_writer_but_never_a_replacement_or_install() {
    let mut t = Transfer::new("writer-reconcile");
    t.standby();
    t.mark("opening-activated", "next", "next");
    let mut frame = t.plan.clone();
    frame["phase"] = json!("reconciliation-required");
    assert!(t.send(&frame));
    assert!(t.cli.wait().unwrap().success());
    let path = t.run.join("upgrade-transaction/native-handover.json");
    let checkpoint = fs::read(&path).unwrap();
    let record: Value = serde_json::from_slice(&checkpoint).unwrap();
    let mut expected = t.writer.clone();
    expected["phase"] = json!("opening-activated");
    expected["generation"] = json!("next");
    assert_eq!(record["lastObservation"], expected);
    for hint in ["候选代凭据与存储锁仍在", "归属不明"] {
        if hint == "归属不明" {
            t.release();
            t.claim("next"); // same label, new nonce and process
        }
        let out = t.f.cli().args(["upgrade", "--recover"]).output().unwrap();
        assert!(!out.status.success());
        assert!(String::from_utf8_lossy(&out.stderr).contains(hint));
        assert_eq!(fs::read(&path).unwrap(), checkpoint);
        assert!(!t.run.join("upgrade-result.json").exists());
    }
}

#[test]
fn executable_maintenance_preflight_rejects_an_active_writer_before_target_resolution() {
    let t = Transfer::new("writer-check-target");
    let out = t.f.cli().args(["upgrade", "--dry-run", "--check-target", "--no-systemd",
        "--repo-url", "local-fixture"]).output().unwrap();
    assert!(!out.status.success());
    assert!(String::from_utf8_lossy(&out.stderr).contains("原生 IM"));
    assert!(out.stdout.is_empty());
    assert!(!t.run.join("upgrade-result.json").exists());
}

#[test]
fn ordinary_install_is_serialized_and_preserves_pending_upgrade_intent() {
    let f = app_commit_fixture("writer-install", "exit 0");
    f.file("deploy/install.sh", r#"
set -eu
if flock -n "$ASSISTANT_HOME/run/upgrade.lock" true; then exit 71; fi
echo installed >> calls
"#);
    let install = || f.cli().args(["install", "--local", "--no-systemd"]).output().unwrap();
    assert_success(install());
    f.file("assistant data/run/upgrade-transaction/request.json", "{}");
    let out = install();
    assert!(!out.status.success());
    assert!(String::from_utf8_lossy(&out.stderr).contains("upgrade --recover"));
    assert_eq!(fs::read_to_string(f.0.join("calls")).unwrap(), "installed\n");
    assert!(!f.0.join("assistant data/run/upgrade-result.json").exists());
}

#[test]
fn install_without_sources_never_bootstraps_for_help_or_preview() {
    let f = Fixture::new("install-read-only");
    for tool in ["curl", "git"] {
        super::write_executable(&f, &format!("bin/{tool}"), "#!/bin/sh\necho invoked >> calls\nexit 75\n");
    }
    for flag in ["--help", "--dry-run"] {
        let out = f.cli().args(["install", flag]).env("PATH", f.0.join("bin")).output().unwrap();
        assert_eq!(out.status.success(), flag == "--help");
        assert!(!f.0.join("calls").exists());
        assert!(!f.0.join("assistant data").exists());
    }
}

#[test]
fn deployment_refuses_ambiguous_data_roots_before_lock_or_script() {
    let f = Fixture::new("one-deploy-home");
    for command in ["install", "upgrade"] {
        let result = f.cli().args([command, "--home", "first", "--home=second"]).output().unwrap();
        assert!(!result.status.success());
        assert!(String::from_utf8_lossy(&result.stderr).contains("只能指定一个非空数据根"));
        assert!(!f.0.join("first").exists() && !f.0.join("second").exists());
    }
}

#[test]
fn backup_and_restore_refuse_an_active_lock_or_interrupted_native_ownership() {
    let f = app_commit_fixture("writer-offline", "exit 0");
    f.file("deploy/install.sh", "exit 0");
    f.file("data/storages/im/records", "snapshot");
    f.file("assistant data/profiles/assistant/package.json", "{}");
    assert_success(Command::new("tar").current_dir(&f.0)
        .args(["-czf", "copy.tar.gz", "data"]).output().unwrap());
    let blocked = || {
        for args in [&["restore", "--input", "copy.tar.gz", "--no-systemd"][..],
            &["backup", "-o", "new.tar.gz"]]
        {
            let out = f.cli().args(args).output().unwrap();
            assert!(!out.status.success());
            let error = String::from_utf8_lossy(&out.stderr);
            assert!(error.contains("原生 IM") || error.contains("升级锁"), "{error}");
        }
        assert!(!f.0.join("new.tar.gz").exists());
        assert!(!f.0.join("assistant data/storages/im/records").exists());
    };
    for marker in ["native-writer.json", "upgrade-transaction/native-handover.json"] {
        let file = format!("assistant data/run/{marker}");
        f.file(&file, "");
        blocked();
        fs::remove_file(f.0.join(file)).unwrap();
    }
    let mut lock = Command::new("flock").current_dir(&f.0)
        .args(["assistant data/run/upgrade.lock", "sh", "-c", "echo ready; cat"])
        .stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().unwrap();
    let mut line = String::new();
    BufReader::new(lock.stdout.take().unwrap()).read_line(&mut line).unwrap();
    assert_eq!(line, "ready\n");
    blocked();
    assert!(lock.wait().unwrap().success());
}

#[test]
fn a_matching_pair_of_rc1_workers_is_not_the_compiled_rc2_handover_baseline() {
    let mut t = Transfer::new("old-rc1-handover");
    for key in ["old", "next", "restore"] {
        t.plan[key]["dsh"] = json!("0.3.0-rc.1");
    }
    assert!(!t.send(&t.frame("pausing", "old", "old")));
    assert!(!t.run.join("upgrade-transaction").exists());
    assert!(!t.run.join("native-handover-last.json").exists());
    assert_eq!(t.worker.as_mut().unwrap().try_wait().unwrap(), None);
}
