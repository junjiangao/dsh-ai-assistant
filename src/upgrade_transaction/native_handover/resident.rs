//! The caller supplies a private inherited pipe to the existing resident,
//! never a socket, command name or public installation API. No CLI binding.
use super::{fs, json, lease, read_journal_file, require, serve_session, Installation,
    MetadataExt, Path, UpgradeLock, INVALID, WRITER};
use std::io::{BufRead, Write};

/// Offer only identities measured by the existing lock owner. The first
/// observation must still refer to this same worker, not just its build.
#[cfg_attr(not(test), allow(dead_code))] // gated until a real resident owns the inherited pipes
pub(in crate::upgrade_transaction) fn serve_resident_locked(
    guard: &UpgradeLock, plan: &Installation, input: impl BufRead, mut output: impl Write,
) -> Result<(), String> {
    plan.revalidate(guard)?;
    let run = guard.home.join("run");
    let dir = fs::symlink_metadata(&run).map_err(|_| INVALID)?;
    require(dir.is_dir())?;
    let observed = lease(&run)?;
    let pid = observed.pid.ok_or(INVALID)?;
    let writer = read_journal_file(&run, WRITER)?.ok_or(INVALID)?;
    let generation = writer["generation"].as_str().ok_or(INVALID)?;
    let nonce = writer["nonce"].as_str().ok_or(INVALID)?;
    require(writer["schema"] == 1 && nonce.len() == 36 && nonce.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
        && (1..=80).contains(&generation.len())
        && generation.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-'))?;
    let id = json!({"dev":observed.dev,"ino":observed.ino,"pid":pid,"nonce":nonce});
    let initial = json!({"generation":generation,"writer":id});
    let proof = plan.evidence();
    let staged = Path::new(proof["candidateRepo"].as_str().ok_or(INVALID)?).parent().ok_or(INVALID)?;
    require(staged.parent() == Some(guard.home.join("assistant-releases").as_path()))?;
    let stage = staged.file_name().and_then(|name| name.to_str()).ok_or(INVALID)?;
    let build = |key: &str| {
        let value = &proof[key];
        json!({"assistant":value["assistant"], "dsh":value["dsh"],
            "build":value["build"], "entrySha256":value["entrySha256"]})
    };
    let mut identity = id;
    identity["generation"] = json!(generation);
    let offer = json!({
        "schema":1, "phase":"staged", "stage":stage,
        "run":{"dev":dir.dev().to_string(), "ino":dir.ino().to_string()},
        "writer":identity, "old":build("old"), "next":build("next"),
    });
    writeln!(output, "{offer}").and_then(|_| output.flush()).map_err(|_| INVALID)?;
    serve_session(guard, Some(plan), input, output, Some(&initial))
}

#[cfg(test)]
mod tests {
    mod release;
    use super::*;
    use super::super::{installed::tests::{prepare, temporary}, NATIVE_HANDOVER, Value};
    use crate::{channel, upgrade_transaction::{app_commit, PROFILE}};
    use std::io::{self, BufReader};
    use std::process::{ChildStdin, Command, Stdio};

    // Lose only a selected ACK. The offer and all other observations cross
    // real OS pipes. Do not feed the peer a candidate path or config.
    struct Peer {
        sink: ChildStdin,
        lost: &'static str,
        message: Vec<u8>,
        first: bool,
    }

    impl Write for Peer {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            self.message.write(bytes)
        }

        fn flush(&mut self) -> io::Result<()> {
            let frame: Value = serde_json::from_slice(&self.message).unwrap();
            if self.first {
                assert_eq!(frame["phase"], "staged");
                assert!(!frame.to_string().contains('/'));
                self.first = false;
            } else {
                assert_eq!(frame, json!({"phase":frame["phase"],"ok":true}));
            }
            if frame["phase"] == self.lost {
                return Err(io::ErrorKind::BrokenPipe.into());
            }
            self.sink.write_all(&self.message)?;
            self.message.clear();
            self.sink.flush()
        }
    }

    fn exercise(scenario: &str, lost: &'static str) {
        let root = temporary(scenario);
        let home = &root.0;
        fs::create_dir(home.join("run")).unwrap();
        let old = prepare(&home.join("repo"), &home.join(PROFILE), "toLowerCase");
        channel::save_state(home, &channel::ChannelState {
            current_commit:app_commit(&home.join("repo")), ..Default::default()
        }).unwrap();
        let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("deploy/test/support/native-resident-control.mjs");
        let mut child = Command::new("node").arg(fixture).arg(scenario).current_dir(home)
            .env_clear().env("HOME", home).env("TMPDIR", home).env("PATH", std::env::var_os("PATH").unwrap())
            .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::inherit()).spawn().unwrap();
        let mut input = BufReader::new(child.stdout.take().unwrap());
        let mut ready = String::new();
        input.read_line(&mut ready).unwrap();
        assert_eq!(ready, "ready\n");
        // The old worker is serving, but the new lock and stage do not exist yet.
        assert!(lease(&home.join("run")).unwrap().pid.is_some());
        let guard = UpgradeLock::for_handover(home).unwrap();
        assert!(UpgradeLock::for_handover(home).is_err());
        let mut stage = guard.stage().unwrap();
        let next = prepare(&stage.root().join("repo"), &stage.root().join("ready"), "toUpperCase");
        stage.bind_install(None, None).unwrap();
        let plan = Installation::preflight(&guard, &stage).unwrap();
        let output = Peer { sink:child.stdin.take().unwrap(), lost, message:Vec::new(), first:true };
        let result = serve_resident_locked(&guard, &plan, input, output);
        let status = child.wait().unwrap();
        assert!(status.success(), "{scenario}: {status}, {result:?}");
        assert_eq!(result.is_err(), !lost.is_empty());
        let run = home.join("run");
        let audit = read_journal_file(&run, "native-handover-last").unwrap();
        assert!(!run.join("upgrade-result.json").exists());
        if lost.is_empty() || lost == "activated" {
            // Terminal readback has completed before the final ACK is sent.
            // Its audit survives the broken pipe; the Node side remains fenced.
            let saved = audit.unwrap();
            let phase = if lost.is_empty() { scenario } else { lost };
            assert_eq!(saved["phase"], phase);
            let active = if phase == "activated" { next } else { old };
            assert_eq!(saved["activation"]["entrySha256"], active["entrySha256"]);
            assert!(!guard.journal.join(NATIVE_HANDOVER).exists());
        } else {
            assert!(audit.is_none());
            let marker = read_journal_file(&guard.journal, "native-handover").unwrap().unwrap();
            assert_eq!(marker["lastObservation"]["phase"], lost);
            assert_eq!(&marker["installation"], plan.evidence());
            assert!(guard.recover_if_pending(None).is_err());
            assert!(guard.journal.join(NATIVE_HANDOVER).exists());
        }
    }

    #[test]
    fn running_resident_accepts_a_later_staged_build() { exercise("activated", ""); }

    #[test]
    fn running_resident_restores_its_old_image_before_open() { exercise("restored", ""); }

    #[test]
    fn lost_first_ack_keeps_the_current_worker_without_retry() { exercise("lost-first", "pausing"); }

    #[test]
    fn lost_promotion_ack_does_not_start_the_candidate() { exercise("lost-swap", "claiming"); }

    #[test]
    fn lost_opening_ack_never_exposes_or_retries_the_worker() { exercise("lost-opening", "opening-activated"); }

    #[test]
    fn lost_final_ack_preserves_the_audit_without_replaying_delivered_work() { exercise("lost-final", "activated"); }
}
