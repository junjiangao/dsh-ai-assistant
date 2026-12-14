//! The resident coordinator submits observations, not an upgrade result. This
//! private protocol owns the same per-instance upgrade lock as maintenance.
//! Neither an exit code nor an interrupted checkpoint can authorize a restart.
use super::{
    channel, present, read_journal_file, sync_directory, write_journal_file, UpgradeLock,
    NATIVE_HANDOVER,
};
use serde_json::{json, Value};
use std::ffi::OsString;
use std::fs::{self, DirBuilder, OpenOptions};
use std::io::{self, BufRead, Read, Write};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::path::Path;

mod installed;
pub(super) mod resident;
pub(super) use installed::Installation;

const INVALID: &str = "原生 IM 交接状态或独占存储证明不一致，未获准继续";
const WRITER: &str = "native-writer";
const STORE: &str = "native-writer.sqlite";

fn require(ok: bool) -> Result<(), String> {
    if ok { Ok(()) } else { Err(INVALID.into()) }
}

// Linux SQLite DELETE-mode BEGIN EXCLUSIVE takes one POSIX WRITE lock
// across the pending, reserved and shared bytes. This proves participation
// in the supervisor's lease, not ownership by an uninstrumented DSH host.
#[derive(Debug, Eq, PartialEq)]
struct Lease {
    dev: String,
    ino: String,
    pid: Option<u32>,
}

// Linux asm-generic F_GETLK / struct flock ABI for the two release
// architectures. Query a conflict on the *whole* file without taking a
// lock. A missing line in a global /proc/locks enumeration is not proof
// of vacancy. Unsupported ABIs must not interpret this layout.
#[cfg(all(target_os = "linux", target_pointer_width = "64",
          any(target_arch = "x86_64", target_arch = "aarch64")))]
fn lock_owner(file: &fs::File) -> Result<Option<u32>, String> {
    use std::os::fd::AsRawFd;

    const F_GETLK: i32 = 5;
    const F_WRLCK: i16 = 1;
    const F_UNLCK: i16 = 2;
    #[repr(C)]
    struct Flock {
        kind: i16,
        whence: i16,
        start: i64,
        length: i64,
        pid: i32,
    }
    let mut query = Flock { kind: F_WRLCK, whence: 0, start: 0, length: 0, pid: 0 };
    // SAFETY: the read-only fd and native struct flock remain valid for
    // this synchronous, non-acquiring query. No descriptor crosses IPC.
    if unsafe { super::fcntl(file.as_raw_fd(), F_GETLK, &mut query as *mut Flock) } != 0 {
        return Err("无法核对原生 IM 存储锁".into());
    }
    match query {
        Flock { kind: F_UNLCK, .. } => Ok(None),
        Flock { kind: F_WRLCK, whence: 0, start: 1073741824, length: 512, pid }
            if pid > 0 => Ok(Some(pid as u32)),
        _ => Err("原生 IM 存储锁类型、范围或持有者不符合约定".into()),
    }
}

#[cfg(not(all(target_os = "linux", target_pointer_width = "64",
              any(target_arch = "x86_64", target_arch = "aarch64"))))]
fn lock_owner(_: &fs::File) -> Result<Option<u32>, String> {
    Err("当前平台无法核对原生 IM 存储锁".into())
}

fn lease(run: &Path) -> Result<Lease, String> {
    let path = run.join(STORE);
    let before = fs::symlink_metadata(&path).map_err(|_| INVALID)?;
    require(before.is_file())?;
    let file = fs::File::open(&path).map_err(|_| INVALID)?;
    let observed = file.metadata().map_err(|_| INVALID)?;
    let same = |m: &fs::Metadata| m.is_file() && m.dev() == observed.dev() && m.ino() == observed.ino();
    require(same(&before))?;
    let pid = lock_owner(&file)?;
    require(same(&fs::symlink_metadata(&path).map_err(|_| INVALID)?))?;
    Ok(Lease { dev: observed.dev().to_string(), ino: observed.ino().to_string(), pid })
}

/// A completed transport audit is not permission to boot a second writer.
/// A missing marker alone does not establish absence of a live lease.
pub(super) fn require_maintenance(journal: &Path) -> Result<(), String> {
    let run = journal.parent().ok_or(INVALID)?;
    if present(&journal.join(NATIVE_HANDOVER))? {
        let hint = reconciliation_hint(journal, run).unwrap_or("归属不明");
        return Err(format!("存在原生 IM 交接记录（{hint}），未停启服务，已保留恢复点。请核对实际接管代次"));
    }
    if present(&run.join("native-writer.json"))?
        || (present(&run.join(STORE))? && lease(run)?.pid.is_some())
    {
        return Err("原生 IM 存储仍有持有者或未清理的凭据，不允许维护或普通启动".into());
    }
    Ok(())
}

// Recovery may report evidence, never promote it to a decision to expose,
// replay, release or start: transport and all host entry points must agree.
fn reconciliation_hint(journal: &Path, run: &Path) -> Option<&'static str> {
    let record = read_journal_file(journal, "native-handover").ok()??;
    let writer = read_journal_file(run, WRITER).ok()?;
    let observed = lease(run).ok()?;
    if writer.is_none() && observed.pid.is_none() {
        return Some("暂未观察到写入者，入口状态仍待核对");
    }
    let writer = writer?;
    let last = &record["lastObservation"];
    // Same generation is not the same process. Never infer this from an
    // older journal without the recorded kernel lease and receipt nonce.
    identity(&record).ok()?;
    if writer["schema"] != 1 || writer["generation"] != last["generation"]
        || writer["nonce"].as_str()?.len() != 36 || writer["nonce"] != last["nonce"]
        || u64::from(observed.pid?) != last["pid"].as_u64()?
        || observed.dev != last["dev"].as_str()? || observed.ino != last["ino"].as_str()?
    {
        return None;
    }
    [
        ("old", "旧代凭据与存储锁仍在，入口状态待核对"),
        ("next", "候选代凭据与存储锁仍在，禁止盲目回退"),
        ("restore", "恢复代凭据与存储锁仍在，入口状态待核对"),
    ].into_iter().find_map(|(k, hint)| (record[k]["generation"] == writer["generation"]).then_some(hint))
}

fn hex(s: &str, size: usize) -> bool {
    s.len() == size && s.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}

fn artifact(id: &str) -> bool {
    if let Some(hash) = id.strip_prefix("commit:") {
        return hex(hash, 40) || hex(hash, 64);
    }
    let Some((tag, digest)) = id.strip_prefix("release:v").and_then(|s| s.split_once("@sha256:")) else {
        return false;
    };
    hex(digest, 64) && tag.len() <= 80 && tag.as_bytes().first().is_some_and(u8::is_ascii_digit)
        && tag.bytes().all(|c| c.is_ascii_alphanumeric() || b".+-".contains(&c))
}

fn identity(record: &Value) -> Result<Value, String> {
    require(record["schema"] == 1)?;
    let old = &record["old"];
    let next = &record["next"];
    let restore = &record["restore"];
    let baseline = channel::extract_baseline(include_str!("../../deploy/gen-preset.mjs")).ok_or(INVALID)?;
    for item in [old, next, restore] {
        let generation = item["generation"].as_str().ok_or(INVALID)?;
        require(item.as_object().is_some_and(|o| o.len() == 4)
            && (1..=80).contains(&generation.len())
            && generation.bytes().all(|c| c.is_ascii_alphanumeric() || b"_-".contains(&c))
            && item["assistant"].as_str().is_some_and(artifact)
            && item["build"].as_str().is_some_and(|s| hex(s, 64))
            && item["build"] == old["build"] && item["dsh"] == baseline)?;
    }
    require(old["generation"] != next["generation"] && old["generation"] != restore["generation"]
        && next["generation"] != restore["generation"] && old["assistant"] != next["assistant"]
        && old["assistant"] == restore["assistant"])?;
    Ok(json!({"schema":1,"old":old,"next":next,"restore":restore}))
}

#[derive(Default)]
struct Transaction {
    // Only identities, phase and a fixed subset of lease evidence persist.
    prior: Option<Value>,
    leases: Vec<Value>,
    held: Option<bool>,
}

// This transaction never shares a directory with maintenance or a stop
// request. Unexpected state cannot be treated as a successful handover.
fn check_journal(journal: &Path) -> Result<(), String> {
    for entry in fs::read_dir(journal).map_err(|_| INVALID)? {
        let entry = entry.map_err(|_| INVALID)?;
        require(entry.file_name() == NATIVE_HANDOVER
            && entry.file_type().is_ok_and(|t| t.is_file()))?;
    }
    require(present(&journal.join(NATIVE_HANDOVER))?)
}

impl Transaction {
    fn writer(&mut self, run: &Path, proof: &Value, owner: &Value) -> Result<(), String> {
        let observed = lease(run)?;
        let writer = proof.get("writer").ok_or(INVALID)?;
        let current = self.leases.last();
        if let Some(first) = self.leases.first() {
            require(first["dev"] == observed.dev && first["ino"] == observed.ino)?;
        }
        if owner.is_null() {
            require(writer.is_null() && observed.pid.is_none() && !present(&run.join("native-writer.json"))?)?;
        } else {
            let pid = observed.pid.ok_or("原生 IM 写入者的独占锁未找到")?;
            let nonce = writer["nonce"].as_str().ok_or(INVALID)?;
            require(nonce.len() == 36 && nonce.bytes().all(|c| c.is_ascii_hexdigit() || c == b'-')
                && writer["pid"] == pid
                && writer["dev"] == observed.dev && writer["ino"] == observed.ino)?;
            let receipt = read_journal_file(run, WRITER)?.ok_or(INVALID)?;
            require(receipt["schema"] == 1 && receipt["nonce"] == nonce
                && receipt["generation"] == owner["generation"])?;
            if self.held.is_some() {
                require(current == Some(writer))?;
            } else {
                require(!self.leases.iter().any(|w| w["nonce"] == nonce))?;
                self.leases.push(writer.clone());
            }
        }
        self.held = proof["held"].as_bool();
        Ok(())
    }

    fn observe(&mut self, run: &Path, frame: &Value, phase: &str) -> Result<(), String> {
        let before = self.prior.as_ref().and_then(|r| r["phase"].as_str()).unwrap_or("");
        let p = &frame["proof"];
        let paused = p["paused"].as_bool().ok_or(INVALID)?;
        let fenced = p["fenced"].as_bool().ok_or(INVALID)?;
        let drained = p["drained"].as_bool().ok_or(INVALID)?;
        let generation = p.get("generation").ok_or(INVALID)?;
        let owner = p.get("owner").ok_or(INVALID)?;
        let held = p.get("held").ok_or(INVALID)?;
        let connector_held = p.get("connectorHeld").ok_or(INVALID)?;
        require(p["online"] == true && p["uncertain"] == 0 && (!drained || fenced)
            && connector_held == held
            && if owner.is_null() { held.is_null() } else { held.is_boolean() })?;
        let old = &frame["old"];
        let next = &frame["next"];
        let restore = &frame["restore"];
        let old_link = generation == &old["generation"];
        let parked = paused && drained;
        let open = !paused && !fenced;
        let allowed = match (before, phase) {
            ("", "pausing") => owner == old && held == false && open && old_link,
            ("pausing", "fencing") => owner == old && held == false && paused && old_link,
            ("fencing", "releasing") => owner == old && held == true && parked && old_link,
            ("releasing", "claiming") => owner.is_null() && parked && old_link,
            ("pausing" | "fencing" | "releasing", "resuming-retained") =>
                owner == old && paused && old_link && match before {
                    "pausing" => held == false,
                    "releasing" => held == true,
                    _ => true, // fence() may have settled on either side
                },
            ("claiming", "resuming-activated") => owner == next && held == true && parked && old_link,
            ("claiming" | "resuming-activated", "releasing-candidate") =>
                owner == next && held == true && parked && (old_link || generation == &next["generation"]),
            ("claiming" | "releasing-candidate", "restoring") =>
                owner.is_null() && parked && (old_link || generation.is_null()),
            ("restoring", "resuming-restored") =>
                owner == restore && held == true && parked && (old_link || generation.is_null()),
            ("resuming-activated", "opening-activated")
            | ("resuming-restored", "opening-restored")
            | ("resuming-retained", "opening-retained") =>
                self.held == Some(true) && held == true && !paused && drained,
            ("opening-activated", "activated")
            | ("opening-restored", "restored")
            | ("opening-retained", "retained") => held == false && open,
            ("resuming-retained", "retained") => self.held == Some(false) && held == false && open,
            _ => false,
        };
        require(allowed)?;
        // Once opening is journaled, even a lost open() response forbids
        // returning to releasing-candidate / restoring.
        if let Some(status) = phase.strip_prefix("opening-").or_else(||
            matches!(phase, "activated" | "retained" | "restored").then_some(phase))
        {
            let expected = match status { "activated" => next, "restored" => restore, _ => old };
            require(owner == expected && generation == &expected["generation"])?;
        }
        self.writer(run, p, owner)
    }

    fn checkpoint(
        &mut self, guard: &UpgradeLock, frame: &Value, phase: &str, install: Option<&Installation>,
    ) -> Result<bool, String> {
        let journal = &guard.journal;
        let run = journal.parent().ok_or(INVALID)?;
        let marker = journal.join(NATIVE_HANDOVER);
        let mut record = identity(frame)?;
        if let Some(prior) = &self.prior {
            require(record == identity(prior)?
                && read_journal_file(journal, "native-handover")?.as_ref() == Some(prior))?;
        }
        let reconcile = phase == "reconciliation-required";
        if reconcile {
            // A lost ACK is not an observation. Keep the last proven actor
            // and phase, especially whether opening was already authorized.
            record["lastObservation"] = self.prior.as_ref().ok_or(INVALID)?["lastObservation"].clone();
        } else {
            if self.prior.is_some() { check_journal(journal)?; }
            self.observe(run, frame, phase)?;
        }
        record["phase"] = json!(phase);
        if let Some(plan) = install {
            // Only the lock owner can supply a local plan. No phase, even
            // activated, can synthesize it from a supervisor observation.
            record["installation"] = plan.evidence().clone();
            if !reconcile {
                plan.verify(guard, frame, phase, &mut record)?;
                // File measurements may span a process exit. Recheck the
                // same writer after them, before creating the first marker.
                if phase == "pausing" {
                    self.writer(run, &frame["proof"], &frame["old"])?;
                }
            }
        }
        if self.prior.is_none() {
            if !present(journal)? {
                DirBuilder::new().mode(0o700).create(journal).map_err(|_| INVALID)?;
            }
            require(fs::symlink_metadata(journal).is_ok_and(|m| m.is_dir())
                && fs::read_dir(journal).map_err(|_| INVALID)?.next().is_none())?;
            OpenOptions::new().write(true).create_new(true).mode(0o600).open(&marker)
                .and_then(|f| f.sync_all()).map_err(|_| INVALID)?;
            sync_directory(journal)?;
            sync_directory(run)?;
        }
        if matches!(phase, "activated" | "retained" | "restored") {
            // A transport audit does not commit an installation. Preserve the
            // active marker if publishing the audit or final readback fails.
            write_journal_file(run, "native-handover-last", &record)?;
            require(read_journal_file(run, "native-handover-last")?.as_ref() == Some(&record))?;
            self.writer(run, &frame["proof"], &frame["proof"]["owner"])?;
            check_journal(journal)?;
            fs::remove_file(marker).map_err(|_| INVALID)?;
            sync_directory(journal)?;
            if fs::remove_dir(journal).is_ok() { sync_directory(run)?; }
            return Ok(true);
        }
        if !reconcile {
            let proof = &frame["proof"];
            let owner = &proof["owner"];
            let writer = &proof["writer"];
            record["lastObservation"] = json!({
                "phase":phase, "generation":owner["generation"],
                "pid":writer["pid"], "dev":writer["dev"], "ino":writer["ino"], "nonce":writer["nonce"]
            });
        }
        write_journal_file(journal, "native-handover", &record)?;
        if let Some(plan) = install {
            if matches!(phase, "claiming" | "restoring") {
                // The empty lease and a durable intent must precede either
                // swap. A partial swap or lost reply leaves a blocking marker.
                check_journal(journal)?;
                require(read_journal_file(journal, "native-handover")?.as_ref() == Some(&record))?;
                self.writer(run, &frame["proof"], &Value::Null)?;
                plan.exchange(guard, phase)?;
                self.writer(run, &frame["proof"], &Value::Null)?;
            }
        }
        self.prior = Some(record);
        Ok(reconcile)
    }
}

/// One private JSONL stream, one upgrade lock, one transaction. EOF is not
/// success. Never resume another process's checkpoint or trust its stdout.
pub fn run(args: &[OsString]) -> Result<(), String> {
    require(args.len() == 2 && args[0] == "--home" && !args[1].is_empty())?;
    let home = Path::new(&args[1]);
    require(home.is_dir())?;
    let guard = UpgradeLock::for_handover(home)?;
    serve_locked(&guard, None, io::stdin().lock(), io::stdout().lock())
}

// The control process can own the lock before staging and keep it through
// final readback. A borrowed pipe must not reacquire a second flock.
pub(super) fn serve_locked(
    guard: &UpgradeLock, install: Option<&Installation>, input: impl BufRead, output: impl Write,
) -> Result<(), String> {
    serve_session(guard, install, input, output, None)
}

fn serve_session(
    guard: &UpgradeLock, install: Option<&Installation>, mut input: impl BufRead, mut output: impl Write,
    initial: Option<&Value>,
) -> Result<(), String> {
    // Never silently rebase the plan supplied to the supervisor onto
    // newly changed files. The standalone CLI always passes None.
    if let Some(plan) = install { plan.revalidate(guard)?; }
    let mut state = Transaction::default();
    loop {
        let mut line = Vec::new();
        input.by_ref().take(8193).read_until(b'\n', &mut line).map_err(|_| INVALID)?;
        require(line.len() <= 8192 && line.last() == Some(&b'\n'))?;
        let frame: Value = serde_json::from_slice(&line).map_err(|_| INVALID)?;
        let phase = frame["phase"].as_str().ok_or(INVALID)?;
        if state.prior.is_none() {
            if let Some(expected) = initial {
                require(frame["old"]["generation"] == expected["generation"]
                    && frame["proof"]["writer"] == expected["writer"])?;
            }
        }
        let done = state.checkpoint(guard, &frame, phase, install)?;
        writeln!(output, "{}", json!({"ok":true,"phase":phase}))
            .and_then(|_| output.flush()).map_err(|_| INVALID)?;
        if done { return Ok(()); }
    }
}
