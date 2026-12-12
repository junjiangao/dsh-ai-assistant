use crate::{channel, exit_status, UNIT};
use serde_json::{json, Value};
use std::env;
use std::ffi::{OsStr, OsString};
use std::fs::{self, DirBuilder, File, OpenOptions};
use std::io::{self, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::{symlink, DirBuilderExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::thread::sleep;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const TRANSACTION_ENV: &str = "DSH_ASSISTANT_UPGRADE_TRANSACTION";
const PROFILE: &str = "profiles/assistant";
/// Linux/macOS/BSD 的 EXDEV：rename 跨文件系统。冷重建遇到它必须报错，不能退化成"删了再装"。
const EXDEV: i32 = 18;
const LOCK_EX: i32 = 2;
const LOCK_NB: i32 = 4;
const F_SETFD: i32 = 2;

extern "C" {
    fn flock(fd: i32, operation: i32) -> i32;
    fn fcntl(fd: i32, command: i32, ...) -> i32;
}

// The persisted requirement is authoritative even when a recovery service
// starts without the original environment. Do not parse or remove the marker.
pub(crate) fn device_required(home: &Path) -> Result<bool, String> {
    Ok(present(&home.join("channels/device-required.json"))?
        || env::var("DSH_IM_DEVICE_MODE").as_deref() == Ok("strict"))
}

/// Static compatibility gate for trusted release/source checkouts, not a
/// substitute for release verification. Never execute a candidate to probe it.
pub(crate) fn check_device_gate(repo: &Path) -> Result<(), String> {
    let supported = fs::read_to_string(repo.join("packages/channel-core/src/device-mode.js"))
        .is_ok_and(|text| text.lines().any(|s| s.trim() == "export const DEVICE_GATE_VERSION = 1;"));
    if !supported {
        return Err("实例要求设备配对，目标助手不支持设备准入协议 v1；请使用兼容版本".into());
    }
    Ok(())
}

/// Holds the same per-instance lock across target resolution, activation and final status.
pub struct UpgradeLock {
    home: PathBuf,
    journal: PathBuf,
    _lock: File,
}

impl UpgradeLock {
    pub fn acquire(home: &Path, wait: bool) -> Result<Self, String> {
        let run_dir = home.join("run");
        fs::create_dir_all(&run_dir).map_err(|error| format!("无法准备运行目录：{error}"))?;
        let lock = OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .mode(0o600)
            .open(run_dir.join("upgrade.lock"))
            .map_err(|error| format!("无法打开升级锁：{error}"))?;
        // 子脚本也持有同一把锁，避免 CLI 被终止后恢复流程与在途脚本重叠。
        if unsafe { flock(lock.as_raw_fd(), if wait { LOCK_EX } else { LOCK_EX | LOCK_NB }) } != 0 {
            return Err(format!("无法取得升级锁：{}", io::Error::last_os_error()));
        }
        if unsafe { fcntl(lock.as_raw_fd(), F_SETFD, 0i32) } < 0 {
            let err = format!(
                "无法保留子进程的升级锁：{}",
                io::Error::last_os_error()
            );
            let _ = write_upgrade_result(&home, "failed", "", "", &err);
            return Err(err);
        }
        let home = home.canonicalize().map_err(|error| error.to_string())?;
        let journal = home.join("run/upgrade-transaction");
        Ok(Self { home, journal, _lock: lock })
    }

    pub fn recover_if_pending(&self, repo: Option<&Path>) -> Result<(), String> {
        if !self.journal.exists() {
            return Ok(());
        }
        let record = read_journal(&self.journal)?;
        let saved_repo = record.as_ref().and_then(|value| value["repo"].as_str());
        let repo = saved_repo.map(Path::new).filter(|p| p.is_dir()).or(repo);
        let outcome = if repo.is_none() && record.as_ref().is_some_and(|r| {
            !matches!(r["phase"].as_str(), Some("committed" | "recovered"))
        }) {
            Err("升级中断且无法定位部署脚本；已保留事务恢复点".into())
        } else {
            recover_pending(repo.unwrap_or(&self.home), &self.home, &self.journal)
        };
        // A surviving/restored adapter can notify the originating chat immediately
        // and still consume the final outcome after the operator completes recovery.
        if outcome.is_err() && automatic_recovery() && !matches!(
            record.as_ref().and_then(|r| r["phase"].as_str()), Some("committed" | "recovered")
        ) {
            if let Ok(Some(request)) = read_journal_file(&self.journal, "request") {
                if let Some(log) = journal_string(&request, "logPath") {
                    write_upgrade_result_at(&self.home, "failed",
                        journal_string(&request, "fromDshVersion").unwrap_or(""), "",
                        "后台未能恢复助手，已保留恢复点；请检查本机恢复单元日志",
                        None, None, log)?;
                }
            }
        }
        outcome
    }

    pub fn stage(&self) -> Result<Candidate, String> {
        let stamp = SystemTime::now().duration_since(UNIX_EPOCH).map_err(|e| e.to_string())?.as_nanos();
        let releases = self.home.join("assistant-releases");
        fs::create_dir_all(&releases).map_err(|error| format!("无法建立助手升级暂存目录：{error}"))?;
        let dir = releases.join(format!("{}-{stamp}", std::process::id()));
        DirBuilder::new().mode(0o700).create(&dir)
            .map_err(|error| format!("无法准备候选助手：{error}"))?;
        sync_directory(&releases)?;
        Ok(Candidate { dir, home: self.home.clone(), journal: self.journal.clone() })
    }
}

const RECONCILE: &str = "dsh-assistant-reconcile.service";

pub fn automatic_recovery() -> bool {
    env::var_os("DSH_ASSISTANT_AUTO_RECOVER").as_deref() == Some(OsStr::new("1"))
}

// The renderer binds the single per-user daemon to one data root. Do not wake
// another installation when this CLI operates on an offline fixture/other home.
fn guarded_home() -> Result<Option<PathBuf>, String> {
    let config = env::var_os("XDG_CONFIG_HOME").filter(|v| !v.is_empty()).map(PathBuf::from)
        .or_else(|| env::var_os("HOME").map(|v| PathBuf::from(v).join(".config")));
    let Some(config) = config else { return Ok(None); };
    let path = config.join("systemd/user").join(RECONCILE);
    let unit = match fs::read_to_string(path) {
        Ok(unit) => unit,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("读取升级恢复单元失败：{e}")),
    };
    let value = unit.lines().find_map(|line| line.strip_prefix("ConditionDirectoryNotEmpty="))
        .and_then(|p| p.strip_suffix("/run/upgrade-transaction"))
        .ok_or("恢复单元缺少已安装的数据根，请重新安装用户单元")?;
    Ok(Some(PathBuf::from(value.replace("%%", "%"))))
}

fn arm_recovery(home: &Path) -> Result<(), String> {
    if guarded_home()?.and_then(|p| p.canonicalize().ok()).as_deref() != Some(home) { return Ok(()); }
    // Restart rather than coalescing start with a previous oneshot that is
    // about to exit. We hold the lock; it cannot be in the recovery critical section.
    execute(Command::new("systemctl").args(["--user", "--no-block", "restart", RECONCILE]), "排队后台升级恢复")
}

pub fn record_operator_stop() -> Result<(), String> {
    let Some(home) = guarded_home()? else { return Ok(()); };
    let journal = home.join("run/upgrade-transaction");
    match File::create(journal.join("operator-stop")) {
        Ok(file) => {
            file.sync_all().map_err(|e| e.to_string())?;
            sync_directory(&journal)
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("记录升级期间的主动停服请求失败：{e}")),
    }
}

fn start_permit(journal: &Path) -> Result<PathBuf, String> {
    let boot = fs::read_to_string("/proc/sys/kernel/random/boot_id").map_err(|e| e.to_string())?;
    Ok(journal.join(format!("allow-start-{}", boot.trim())))
}

// Called by the installed systemd ExecCondition, not by normal health checks.
pub fn admit(home: &Path) -> Result<bool, String> {
    let journal = home.join("run/upgrade-transaction");
    if present(&journal.join("operator-stop"))? { return Ok(false); }
    let Some(record) = read_journal(&journal)? else { return Ok(true); };
    if record["running"] != true { return Ok(false); }
    Ok(match record["phase"].as_str() {
        Some("committed" | "recovered") => true,
        Some("protected" | "restored" | "stopping") => live_start_permit(&journal)?,
        _ => false,
    })
}

// A permit file may survive SIGKILL. Its close-on-exec lock cannot: only the
// synchronous caller authorizing this start holds it, not the systemctl child.
fn live_start_permit(journal: &Path) -> Result<bool, String> {
    let file = match File::open(start_permit(journal)?) {
        Ok(file) => file,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(e.to_string()),
    };
    if unsafe { flock(file.as_raw_fd(), LOCK_EX | LOCK_NB) } == 0 { return Ok(false); }
    let error = io::Error::last_os_error();
    if error.kind() == io::ErrorKind::WouldBlock { Ok(true) } else { Err(error.to_string()) }
}

fn authorized_start(journal: &Path) -> Result<(), String> {
    if present(&journal.join("operator-stop"))? { return Err("升级期间已请求停服，不会自动启动".into()); }
    let permit = start_permit(journal)?;
    let lease = File::create(&permit).map_err(|e| e.to_string())?;
    if unsafe { flock(lease.as_raw_fd(), LOCK_EX | LOCK_NB) } != 0 {
        return Err(format!("无法取得本次启动许可：{}", io::Error::last_os_error()));
    }
    let result = systemctl("start");
    let _ = fs::remove_file(permit);
    result
}

pub struct Candidate {
    dir: PathBuf,
    home: PathBuf,
    journal: PathBuf,
}

impl Candidate {
    pub fn root(&self) -> &Path { &self.dir }
}

impl Drop for Candidate {
    fn drop(&mut self) {
        // Never remove a committed candidate (used by the live Profile/unit) or a
        // candidate an interrupted transaction may still need for recovery.
        if !self.journal.exists()
            && fs::read_link(self.home.join("repo")).ok().as_deref() != Some(self.dir.join("repo").as_path())
        {
            let _ = fs::remove_dir_all(&self.dir);
        }
    }
}

pub fn validate_recovery_args(args: &[OsString]) -> Result<(), String> {
    arguments(args).map(|_| ())
}

/// Identity from the API manifest whose tarball the CLI has already verified.
fn release_journal_fields(bundle: &channel::ReleaseBundle) -> Value {
    let commit = bundle.commit.as_deref().filter(|commit| {
        matches!(commit.len(), 40 | 64) && commit.bytes().all(|byte| byte.is_ascii_hexdigit())
    });
    json!({
        "tag":bundle.version,
        "sha256":bundle.tarball_sha256,
        "commit":commit,
    })
}

pub fn run(
    repo: &Path,
    args: &[OsString],
    from_app_commit: Option<&str>,
    verified_release: Option<&channel::ReleaseBundle>,
    guard: Option<&UpgradeLock>,
    candidate: Option<&Candidate>,
    relay: Option<&Value>,
) -> Result<u8, String> {
    let current_exe = env::current_exe().map_err(|error| error.to_string())?;
    let mut legacy = Command::new("bash");
    legacy
        .arg(repo.join("deploy/upgrade.sh"))
        .args(args)
        .env("DSH_ASSISTANT_UPGRADE_PROBE", current_exe)
        .env_remove(TRANSACTION_ENV)
        .env_remove("DSH_ASSISTANT_VERIFIED_RELEASE_PIN");
    if let Some(release) = verified_release {
        legacy.env("DSH_ASSISTANT_VERIFIED_RELEASE_PIN", &release.dsh_baseline);
    }
    if args
        .iter()
        .any(|arg| arg == "--dry-run" || arg == "--help" || arg == "-h")
    {
        return exit_status(legacy.status(), "deploy/upgrade.sh");
    }
    let (_, _, dsh_bin) = arguments(args)?;
    let guard = guard.ok_or("升级执行前缺少实例锁")?;
    let home = guard.home.clone();
    let journal = guard.journal.clone();
    if device_required(&home)? {
        if let Err(err) = check_device_gate(repo) {
            write_upgrade_result(&home, "failed", "", "", &err)?;
            return Err(err);
        }
    }
    legacy.env_remove("DSH_ASSISTANT_UPGRADE_CANDIDATE")
        .env_remove("DSH_ASSISTANT_UPGRADE_KNOWN_DSH_BIN");
    if let Some(bin) = dsh_bin.as_ref().filter(|bin| bin.is_absolute()) {
        legacy.env("DSH_ASSISTANT_UPGRADE_KNOWN_DSH_BIN", bin);
    }
    if let Some(candidate) = candidate {
        if repo != candidate.dir.join("repo") {
            return Err("受管升级的候选路径与已解析仓库不一致".into());
        }
        legacy.env("DSH_ASSISTANT_UPGRADE_CANDIDATE", candidate.dir.join("repo"));
    }
    if !fs::symlink_metadata(home.join(PROFILE)).is_ok_and(|meta| meta.is_dir()) {
        let err = format!("{} 的 assistant Profile 必须是实际目录", home.display());
        let _ = write_upgrade_result(&home, "failed", "", "", &err);
        return Err(err);
    }
    // 先留一份"探到的"版本给"事务目录都建不起来"的失败结果用；正常情况下
    // checkpoint 会把预检核实过的 fromDshVersion 写进 journal，下面以 journal 为准。
    let probed_from_version = probe_dsh_version(dsh_bin.as_deref());
    let effective_before_prepare = previous_effective(&home);
    let effective_identity_before = previous_effective_identity(&home);
    DirBuilder::new()
        .mode(0o700)
        .create(&journal)
        .map_err(|error| {
            let err = format!("无法建立升级事务：{error}");
            let _ = write_upgrade_result(&home, "failed", &probed_from_version, "", &err);
            err
        })?;
    // Worker 的 env 不会出现在日后手动执行的 --recover 中。切换之前先保留原请求关联。
    let request = json!({
        "logPath": env::var("DSH_ASSISTANT_UPGRADE_LOG").unwrap_or_default(),
        "fromAppCommit": from_app_commit,
        "fromDshVersion": probed_from_version,
        "previousEffectiveAppCommit": effective_before_prepare,
        "previousEffectiveAssistant": effective_identity_before,
        "targetRelease": verified_release.map(release_journal_fields),
        "onlineRelay": relay,
        "candidateRepo": candidate.map(|candidate| candidate.dir.join("repo")),
    });
    write_journal_file(&journal, "request", &request)?;
    sync_directory(journal.parent().ok_or("升级日志目录缺少父路径")?)?;
    let arm = if args.iter().any(|arg| arg == "--no-systemd") { Ok(()) } else { arm_recovery(&home) };
    let outcome = arm.and_then(|()| exit_status(
        legacy.env(TRANSACTION_ENV, &journal).status(), "deploy/upgrade.sh",
    ));
    // 提交标记、冷重建记录、checkpoint 记下的"上次已确立的生效 commit"都要在事务目录
    // 被清掉之前读出来：升级结果里必须能看出 "repo 同步到了哪个 commit" 与
    // "Profile 实际生效的是哪个 commit"。
    let record = read_journal(&journal)?;
    // fromDshVersion 以 journal 为准：checkpoint 用的是预检核实过的当前版本，
    // 这里再去 probe(DSH_BIN/PATH) 会在"隔离运行时 + 全局安装"并存时读出另一个版本。
    let from_dsh_version = record
        .as_ref()
        .and_then(|value| value["fromDshVersion"].as_str())
        .filter(|version| !version.is_empty())
        .map(str::to_owned)
        .unwrap_or(probed_from_version);
    // 只有"脚本成功 AND 事务已提交"才算升级成功；commit() 提交时会把 appCommit 更新为安装后的 HEAD。
    // 判定依据是事务里的阶段，不是脚本退出码：脚本可能在 __upgrade-commit 已经落盘之后
    // 才在收尾（例如最后一行输出）失败，此时 Profile 里就是这次装进去的代码。
    let phase_committed = record.as_ref().and_then(|v| v["phase"].as_str()) == Some("committed");
    let cold_rebuild = record.as_ref().and_then(|v| v["coldRebuild"].as_object().map(|_| v["coldRebuild"].clone()));
    match outcome {
        Ok(0) if phase_committed => {
            finish_committed_with(&home, &journal, "committed", "升级完成", Some(&from_dsh_version), dsh_bin.as_deref())?;
            Ok(0)
        }
        other if phase_committed => {
            // The activation is already committed; publish its actual identity but keep the caller's error.
            let reason = match &other {
                Ok(code) => format!("升级脚本退出码 {code}"),
                Err(err) => format!("升级脚本失败（{err}）"),
            };
            let summary = format!("升级已提交生效，但提交后收尾失败：{reason}");
            finish_committed_with(&home, &journal, "failed", &summary, Some(&from_dsh_version), dsh_bin.as_deref())?;
            other
        }
        // checkpoint 先将 stopping 写入日志，才会停止服务或切换 Profile。
        // 没有记录时只有准备阶段的临时文件；不能把找不到 pnpm 等失败报成已回滚。
        other if record.is_none() => {
            settle_online(&journal, "cancel")?;
            let reason = match &other {
                Ok(0) => "升级脚本未建立回滚点".to_owned(),
                Ok(code) => format!("升级脚本退出码 {code}"),
                Err(err) => err.clone(),
            };
            // 只接受固定的诊断码，不把任意包管理器 stderr 或进程环境发到聊天。
            let reason = match fs::read_to_string(journal.join("pnpm-preflight")).as_deref() {
                Ok("missing") => "找不到 pnpm，请检查服务 PATH 或 PNPM_HOME".to_owned(),
                Ok("version") => "pnpm 无法运行或版本不满足 >=12".to_owned(),
                _ => reason,
            };
            let summary = format!("升级准备失败（{reason}），未切换服务或 Profile");
            let facts = UpgradeFacts {
                from_app_commit: from_app_commit.map(str::to_owned),
                to_app_commit: attempted_app_commit(repo, Some(&request)),
                effective_app_commit: effective_before_prepare,
                effective_assistant: effective_identity_before,
                cold_rebuild: None,
            };
            write_upgrade_result_with(
                &home,
                "failed",
                &from_dsh_version,
                &from_dsh_version,
                &summary,
                Some(&facts),
                None,
            )?;
            remove_journal(&journal)?;
            match other {
                Ok(0) => Err(summary),
                outcome => outcome,
            }
        }
        other => {
            let summary = match &other {
                Ok(0) => "升级脚本缺少提交标记；已恢复原 Profile 与服务状态".to_owned(),
                Ok(code) => format!("升级失败（退出码 {code}）；已恢复原 Profile 与服务状态"),
                Err(err) => format!("升级失败（{err}）；已恢复原 Profile 与服务状态"),
            };
            if let Err(rb_err) = rollback(repo, &home, &journal, &summary) {
                // 回滚失败：状态未定，保留恢复点，不声称恢复了某个版本。
                let facts = UpgradeFacts {
                    from_app_commit: from_app_commit.map(str::to_owned),
                    to_app_commit: attempted_app_commit(repo, Some(&request)),
                    effective_app_commit: None,
                    effective_assistant: None,
                    cold_rebuild,
                };
                let summary = format!("升级失败且回滚失败：{rb_err}");
                let _ = write_upgrade_result_with(
                    &home, "failed", &from_dsh_version, "", &summary, Some(&facts), None,
                );
                return Err(rb_err);
            }
            finish_recovered(repo, &home, &journal)?;
            match other {
                Ok(0) => Err(summary),
                result => result,
            }
        }
    }
}

fn arguments(args: &[OsString]) -> Result<(PathBuf, bool, Option<PathBuf>), String> {
    let mut home = env::var_os("ASSISTANT_HOME")
        .filter(|arg| !arg.is_empty())
        .map(PathBuf::from);
    let mut dsh_bin = env::var_os("DSH_BIN")
        .filter(|arg| !arg.is_empty())
        .map(PathBuf::from);
    let mut recover = false;
    let mut other = false;
    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        if arg == "--home" {
            home = Some(PathBuf::from(iter.next().ok_or("--home 需要目录路径")?));
        } else if let Some(value) = arg.to_str().and_then(|arg| arg.strip_prefix("--home=")) {
            home = Some(PathBuf::from(value));
        } else if arg == "--recover" {
            recover = true;
        } else if arg == "--dsh-bin" {
            other = true;
            dsh_bin = Some(PathBuf::from(iter.next().ok_or("--dsh-bin 需要路径")?));
        } else if let Some(value) = arg.to_str().and_then(|arg| arg.strip_prefix("--dsh-bin=")) {
            other = true;
            if !value.is_empty() {
                dsh_bin = Some(PathBuf::from(value));
            }
        } else {
            other = true;
        }
    }
    if recover && other {
        return Err("--recover 只接受 --home".into());
    }
    let root = home
        .or_else(|| env::var_os("HOME").map(|home| PathBuf::from(home).join(".dsh-assistant")))
        .ok_or("请用 --home 指定数据根")?;
    let root = root
        .canonicalize()
        .map_err(|error| format!("无法读取数据根 {}：{error}", root.display()))?;
    Ok((root, recover, dsh_bin))
}

pub(crate) fn probe_dsh_version(dsh_bin: Option<&Path>) -> String {
    let bin = dsh_bin
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("dsh"));
    probe_dsh_version_with_path(&bin, None)
}

fn probe_dsh_version_with_path(bin: &Path, service_path: Option<&str>) -> String {
    let mut command = Command::new(bin);
    if let Some(path) = service_path.filter(|path| !path.is_empty()) {
        command.env("PATH", path);
    }
    let Ok(output) = command.arg("--version").output() else {
        return String::new();
    };
    if !output.status.success() {
        return String::new();
    }
    String::from_utf8_lossy(&output.stdout)
        .lines()
        .next()
        .map(str::trim)
        .unwrap_or("")
        .to_owned()
}

/// 升级结果里的应用侧事实。
///
/// DSH 版本相同不代表应用代码升级了：--sync 会把 repo 切到新 commit，但 Profile 里的
/// file: 快照可能还是旧的（冷重建存在的原因）。三个字段的语义必须严格区分，
/// 而且没有可靠来源时一律写 null——拿当前 repo HEAD 冒充 Profile 实际生效的版本，
/// 会在"连续两次失败回滚"或"先 git pull 再升级失败"时给出错误结论：
///   fromAppCommit      —— 本进程开始升级（--sync 之前）时 repo 的 HEAD
///   toAppCommit        —— 升级结束（成功 / 回滚 / 回滚失败 / --sync 失败）时重新读取的 repo HEAD
///   effectiveAppCommit —— Profile 里**实际生效**的代码：
///                         提交           → 本次装进 Profile 的那个 HEAD
///                         回滚成功       → checkpoint 记下的"上一次已确立的"生效 commit（可能 null）
///                         回滚失败       → null（不能声称已恢复）
///                         --sync 失败    → 上一次已确立的生效 commit（Profile 没被碰过）
#[derive(Clone, Debug, Default)]
pub(crate) struct UpgradeFacts {
    pub from_app_commit: Option<String>,
    pub to_app_commit: Option<String>,
    pub effective_app_commit: Option<String>,
    pub effective_assistant: Option<String>,
    pub cold_rebuild: Option<Value>,
}

impl UpgradeFacts {
    fn fields(&self) -> Value {
        json!({
            "fromAppCommit": self.from_app_commit.as_deref(),
            "toAppCommit": self.to_app_commit.as_deref(),
            "effectiveAppCommit": self.effective_app_commit.as_deref(),
            "effectiveAssistant": self.effective_assistant.as_deref(),
            "coldRebuild": self.cold_rebuild.clone().unwrap_or(Value::Null),
        })
    }
}

/// repo 的 HEAD。git 不可用（例如 tarball 安装）或不在仓库里时返回 None，不当作错误。
pub(crate) fn app_commit(repo: &Path) -> Option<String> {
    // A file-based Release may live under another Git checkout. Its parent's
    // revision is not the assistant's release identity.
    if !repo.join(".git").exists() {
        return None;
    }
    let output = Command::new("git")
        .arg("-C")
        .arg(repo)
        .args(["rev-parse", "HEAD"])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let commit = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    if commit.is_empty() {
        None
    } else {
        Some(commit)
    }
}

/// 上一次升级已经确立的"Profile 实际生效的 commit"。
///
/// 有残留事务目录时**不能**直接读 upgrade-result.json：那份结果可能还是上一次的旧值。
///   - phase == committed：Profile 里就是该事务装的代码，取它的 appCommit；
///   - 其它未完成状态（stopping/protected/restored）或日志损坏：Profile 状态未定，返回 None；
/// 没有残留事务时才读 upgrade-result.json；读不出来/字段为 null 同样返回 None。
pub(crate) fn previous_effective(home: &Path) -> Option<String> {
    let journal = home.join("run/upgrade-transaction");
    // 本次事务的日志也是"存在的目录"：checkpoint 自己会写它，必须先排除，
    // 否则每次 checkpoint 都把自己的日志当成残留，把历史生效版本当成未知。
    if journal.exists() && !is_current_journal(&journal) {
        let record = read_journal(&journal).ok().flatten();
        let committed = record
            .as_ref()
            .filter(|value| value["phase"] == "committed");
        return committed
            .and_then(|value| value["appCommit"].as_str())
            .filter(|commit| !commit.is_empty())
            .map(str::to_owned);
    }
    let text = fs::read_to_string(home.join("run/upgrade-result.json")).ok()?;
    let value: Value = serde_json::from_str(&text).ok()?;
    match value.get("effectiveAppCommit").and_then(Value::as_str) {
        Some(commit) if !commit.is_empty() => Some(commit.to_owned()),
        _ => None,
    }
}

pub(crate) fn previous_effective_identity(home: &Path) -> Option<String> {
    let journal = home.join("run/upgrade-transaction");
    if journal.exists() && !is_current_journal(&journal) {
        let record = read_journal(&journal).ok().flatten()?;
        if record["phase"] != "committed" {
            return None;
        }
        let request = read_journal_file(&journal, "request").ok().flatten();
        return committed_identity(request.as_ref(), journal_string(&record, "appCommit"));
    }
    let result = fs::read(home.join("run/upgrade-result.json")).ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok());
    result.as_ref().and_then(|result| journal_string(result, "effectiveAssistant")).map(str::to_owned)
        .or_else(|| {
            let state = channel::load_state(home);
            Some(format!("release:{}@sha256:{}", state.current_version?, state.current_sha256?))
        })
}

fn requested_release(request: Option<&Value>) -> Option<&Value> {
    request.and_then(|value| value.get("targetRelease")).filter(|value| value.is_object())
}

fn committed_identity(request: Option<&Value>, commit: Option<&str>) -> Option<String> {
    if let Some(release) = requested_release(request) {
        let tag = journal_string(release, "tag")?;
        let sha = journal_string(release, "sha256")?;
        return Some(format!("release:{tag}@sha256:{sha}"));
    }
    commit.map(|commit| format!("commit:{commit}"))
}

fn attempted_app_commit(repo: &Path, request: Option<&Value>) -> Option<String> {
    if let Some(release) = requested_release(request) {
        return journal_string(release, "commit").map(str::to_owned);
    }
    app_commit(repo)
}

/// @returns 该事务目录是不是本进程正在执行的那一个（由 TRANSACTION_ENV 指定）。
fn is_current_journal(journal: &Path) -> bool {
    let Some(current) = env::var_os(TRANSACTION_ENV).map(PathBuf::from) else {
        return false;
    };
    match (current.canonicalize(), journal.canonicalize()) {
        (Ok(current), Ok(journal)) => current == journal,
        _ => current == journal,
    }
}

fn journal_string<'a>(record: &'a Value, key: &str) -> Option<&'a str> {
    record[key].as_str().filter(|value| !value.is_empty())
}

fn recover_pending(repo: &Path, home: &Path, journal: &Path) -> Result<(), String> {
    match read_journal(journal)?.as_ref().and_then(|record| record["phase"].as_str()) {
        Some("committed") => finish_committed(home, journal),
        Some("recovered") | None => finish_recovered(repo, home, journal),
        Some(_) => {
            rollback(repo, home, journal, "升级意外中断；已恢复原 Profile 与服务状态")?;
            finish_recovered(repo, home, journal)
        }
    }
}

/// 恢复已按原状态完成，或在 checkpoint 前中断、尚未切换。先持久化原请求终态，再清理。
fn finish_recovered(repo: &Path, home: &Path, journal: &Path) -> Result<(), String> {
    let request = read_journal_file(journal, "request")?;
    let record = read_journal(journal)?;
    settle_online(journal, if record.is_some() { "resume" } else { "cancel" })?;
    let facts = UpgradeFacts {
        from_app_commit: request.as_ref().and_then(|value| journal_string(value, "fromAppCommit")).map(str::to_owned),
        to_app_commit: attempted_app_commit(repo, request.as_ref()),
        effective_app_commit: record.as_ref().or(request.as_ref())
            .and_then(|value| journal_string(value, "previousEffectiveAppCommit")).map(str::to_owned),
        effective_assistant: request.as_ref().and_then(|value| journal_string(value, "previousEffectiveAssistant")).map(str::to_owned),
        cold_rebuild: record.as_ref().and_then(|value| value["coldRebuild"].as_object().map(|_| value["coldRebuild"].clone())),
    };
    let log_path = request.as_ref().and_then(|value| journal_string(value, "logPath"));
    let (status, from, to, summary) = match record.as_ref() {
        Some(record) if record["phase"] == "recovered" => (
            "rolled_back",
            journal_string(record, "fromDshVersion").unwrap_or(""),
            // 旧事务只验证了 Profile、单元与进程状态，不假定全局 DSH 也被还原。
            journal_string(record, "verifiedRecoveredDshVersion").unwrap_or(""),
            journal_string(record, "recoverySummary").ok_or("升级恢复日志缺少结果摘要")?,
        ),
        Some(_) => return Err("升级恢复日志尚未进入可结束阶段".into()),
        None if request.is_some() => (
            "failed",
            request.as_ref().and_then(|value| journal_string(value, "fromDshVersion")).unwrap_or(""),
            "",
            "升级在准备阶段意外中断，未切换服务或 Profile",
        ),
        // 旧版 worker 在 checkpoint 前未落任何请求或版本信息，不能抢占现有结果。
        None => return remove_journal(journal),
    };
    write_upgrade_result_at(home, status, from, to, summary, Some(&facts), None, log_path.unwrap_or(""))?;
    remove_journal(journal)
}

/// 残留的"已提交"事务：Profile 已经是新内容，只差结果文件没落盘（提交与清理之间崩溃）。
/// 幂等补齐 upgrade-result.json（effectiveAppCommit = 事务里 commit 阶段记下的 HEAD），
/// 写成功后才清理事务目录；写失败就保留事务目录作为唯一依据并报错。
fn finish_committed(home: &Path, journal: &Path) -> Result<(), String> {
    finish_committed_with(home, journal, "committed", "升级完成（残留事务补齐结果）", None, None)
}

fn finish_committed_with(
    home: &Path,
    journal: &Path,
    status: &str,
    summary: &str,
    from_dsh_version: Option<&str>,
    dsh_bin: Option<&Path>,
) -> Result<(), String> {
    let record = read_journal(journal)?.ok_or("缺少升级回滚点")?;
    let request = read_journal_file(journal, "request")?;
    settle_online(journal, "resume")?;
    let release = requested_release(request.as_ref());
    let effective = if let Some(release) = release {
        journal_string(release, "commit")
    } else {
        journal_string(&record, "appCommit")
    };
    let facts = UpgradeFacts {
        from_app_commit: request.as_ref().and_then(|value| journal_string(value, "fromAppCommit")).map(str::to_owned),
        to_app_commit: if release.is_some() {
            effective.map(str::to_owned)
        } else {
            journal_string(&record, "repo").and_then(|repo| app_commit(Path::new(repo)))
        },
        effective_app_commit: effective.map(str::to_owned),
        effective_assistant: committed_identity(request.as_ref(), effective),
        cold_rebuild: record["coldRebuild"].as_object().map(|_| record["coldRebuild"].clone()),
    };

    // Reapply only activation-owned channel fields. Both state and terminal result
    // must be durable before deleting the committed journal. Recovery is idempotent.
    if release.is_some() || effective.is_some() {
        let mut state = channel::load_state(home);
        state.current_version = release.and_then(|value| journal_string(value, "tag")).map(str::to_owned);
        state.current_commit = facts.effective_app_commit.clone();
        state.current_sha256 = release.and_then(|value| journal_string(value, "sha256")).map(str::to_owned);
        // 版本锁是运维配置，旧 journal 的隐式 pin 也不再应用。
        channel::save_state(home, &state)?;
    }
    let to_dsh_version = committed_version(Some(&record), dsh_bin);
    let from_dsh_version = from_dsh_version.unwrap_or_else(|| record["fromDshVersion"].as_str().unwrap_or(""));
    write_upgrade_result_at(
        home, status, from_dsh_version, &to_dsh_version, summary,
        Some(&facts), effective_dsh_bin(Some(&record)),
        request.as_ref().and_then(|value| journal_string(value, "logPath")).unwrap_or(""),
    )?;
    remove_journal(journal)
}

pub(crate) fn write_upgrade_result(
    home: &Path,
    status: &str,
    from_dsh_version: &str,
    to_dsh_version: &str,
    summary: &str,
) -> Result<(), String> {
    write_upgrade_result_with(home, status, from_dsh_version, to_dsh_version, summary, None, None)
}

/// 落盘 upgrade-result.json。
///
/// effective_dsh_bin 只在"确实切过去了"时给值（提交路径取 journal 里的 targetDshBin）：
/// 隔离运行时的路径就是结果文件里唯一能复现"当时跑的是哪份 dsh"的依据。
pub(crate) fn write_upgrade_result_with(
    home: &Path,
    status: &str,
    from_dsh_version: &str,
    to_dsh_version: &str,
    summary: &str,
    facts: Option<&UpgradeFacts>,
    effective_dsh_bin: Option<&str>,
) -> Result<(), String> {
    let log_path = env::var("DSH_ASSISTANT_UPGRADE_LOG").unwrap_or_default();
    write_upgrade_result_at(home, status, from_dsh_version, to_dsh_version, summary, facts, effective_dsh_bin, &log_path)
}

#[allow(clippy::too_many_arguments)]
fn write_upgrade_result_at(
    home: &Path,
    status: &str,
    from_dsh_version: &str,
    to_dsh_version: &str,
    summary: &str,
    facts: Option<&UpgradeFacts>,
    effective_dsh_bin: Option<&str>,
    log_path: &str,
) -> Result<(), String> {
    let run_dir = home.join("run");
    fs::create_dir_all(&run_dir).map_err(|error| format!("无法准备运行目录：{error}"))?;
    let finished_at = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|error| error.to_string())?
        .as_millis() as u64;
    let mut payload = json!({
        "status": status,
        "finishedAt": finished_at,
        "fromDshVersion": from_dsh_version,
        "toDshVersion": to_dsh_version,
        "summary": summary,
        "logPath": log_path,
    });
    if let Some(facts) = facts {
        if let (Some(target), Some(extra)) = (payload.as_object_mut(), facts.fields().as_object()) {
            for (key, value) in extra {
                target.insert(key.clone(), value.clone());
            }
        }
    }
    if let Some(bin) = effective_dsh_bin {
        payload["effectiveDshBin"] = json!(bin);
    }
    let tmp = run_dir.join(format!("upgrade-result.{}.tmp", std::process::id()));
    let target = run_dir.join("upgrade-result.json");
    let outcome = (|| -> io::Result<()> {
        let mut file = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&tmp)?;
        file.write_all(payload.to_string().as_bytes())?;
        file.sync_all()?;
        fs::rename(&tmp, &target)?;
        File::open(&run_dir)?.sync_all()
    })();
    if let Err(error) = outcome {
        let _ = fs::remove_file(&tmp);
        return Err(format!("写入升级结果失败：{error}"));
    }
    Ok(())
}

pub fn start() -> Result<(), String> {
    let journal = journal_path()?;
    let record = read_journal(&journal)?.ok_or("缺少升级回滚点")?;
    if record["phase"] != "protected" || record["running"] != true || record["managed"] != true {
        return Err("升级事务尚未准备好拉起用户服务".into());
    }
    authorized_start(&journal)
}

/// Unfencing is deliberately after durable commit/recovery. A lost response is
/// retried using the same fence ID; never unfence another transaction.
fn settle_online(journal: &Path, step: &str) -> Result<(), String> {
    if let Some(mut relay) = read_journal_file(journal, "relay")? {
        let home = journal.parent().and_then(Path::parent).ok_or("缺少实例数据根")?;
        if device_required(home)? { relay["deviceRequired"] = json!(true); }
        let wait = Duration::from_secs(relay["wait"].as_u64().ok_or("消息交接缺少等待时间")?);
        let action = if present(&journal.join("operator-stop"))? { "disarm" } else { step };
        let pid = if action == "resume" {
            let record = read_journal(journal)?.ok_or("恢复消息入口时缺少已确认的服务记录")?;
            let repo = Path::new(record["repo"].as_str().ok_or("无法确定已恢复的服务")?);
            Some(service_pid(repo)?)
        } else if action == "cancel" {
            // No stopping record => this transaction never switched the repo.
            // The original worker may nevertheless have restarted on its own.
            // Accept its replacement only if the active source is still the old
            // one and the gateway owner is the actual managed service MainPID.
            let active = home.join("repo");
            let request = read_journal_file(journal, "request")?.ok_or("缺少原升级请求")?;
            let old_commit = request["fromAppCommit"].as_str();
            let installed = request["previousEffectiveAssistant"].as_str();
            let previous = if let Some(commit) = old_commit {
                app_commit(&active).as_deref() == Some(commit)
            } else {
                installed.is_some() && previous_effective_identity(home).as_deref() == installed
            };
            let unchanged = !request["candidateRepo"].as_str().map(Path::new)
                .is_some_and(|candidate| active.canonicalize().ok().as_deref() == Some(candidate));
            if previous && unchanged { service_pid(&active).ok() } else { None }
        } else { None };
        crate::upgrade_online::transition(action, &relay, wait, pid)?;
    }
    Ok(())
}

fn service_pid(repo: &Path) -> Result<u32, String> {
    helper_field(&unit_state(repo)?, "mainPid").and_then(|s| s.parse::<u32>().ok())
        .filter(|pid| *pid > 0).ok_or("无法将网关 worker 绑定到用户单元的 MainPID".into())
}

pub fn checkpoint(args: &[OsString]) -> Result<(), String> {
    let [repo, home, unit, managed, running, wait] = args else {
        return Err("升级回滚点参数无效".into());
    };
    let home = Path::new(home);
    let journal = journal_path()?;
    if journal.canonicalize().map_err(|error| error.to_string())?
        != home
            .canonicalize()
            .map_err(|error| error.to_string())?
            .join("run/upgrade-transaction")
    {
        return Err("升级回滚点与本次数据根不一致".into());
    }
    // Marker could have been created while the candidate was being prepared.
    if device_required(home)? { check_device_gate(Path::new(repo))?; }
    let managed = managed == "yes";
    let running = running == "yes";
    if running && !managed {
        return Err("只能停止受 systemd 用户单元管理的运行实例".into());
    }
    let wait = Duration::from_secs(
        wait.to_str()
            .and_then(|arg| arg.parse::<u64>().ok())
            .filter(|n| *n > 0)
            .ok_or("升级等待时间无效")?,
    );
    let unit = Path::new(unit);
    if managed && !unit.is_absolute() {
        return Err("用户单元路径必须为绝对路径".into());
    }
    let unit_exists = managed && present(unit)?;
    if managed {
        let loaded = unit_binding(Path::new(repo), home, unit)?;
        if running && !loaded {
            return Err("切换前未找到正在运行的用户单元".into());
        }
        let state = unit_state(Path::new(repo))?;
        let expected = if running {
            "activeState\tactive"
        } else {
            "safe\tyes"
        };
        if !has_field(&state, expected) {
            return Err("切换前服务状态发生变化".into());
        }
    }
    if unit_exists {
        copy(unit, &journal.join("previous-unit"))?;
    }
    // repo / appCommit 一起落盘：冷重建要按 repo 复核"确实停稳"，rollback 之后也要能说清
    // 恢复出来的 Profile 是哪个应用 commit 的内容。
    let request = read_journal_file(&journal, "request")?;
    let mut record = json!({ "phase": "stopping", "managed": managed, "running": running,
        "unit": unit.to_str().ok_or("无法编码用户单元路径")?, "unitExists": unit_exists,
        "repo": repo.to_str().ok_or("无法编码仓库路径")?,
        "appCommit": attempted_app_commit(Path::new(repo), request.as_ref()),
        "fromDshVersion": declared_from_version(),
        "previousEffectiveAppCommit": previous_effective(home),
        "wait": wait.as_secs() });
    let unit_facts = unit_exists.then(|| {
        read_helper(Path::new(repo), &[OsStr::new("unit-effective"), OsStr::new("--unit"), OsStr::new(UNIT)])
    }).and_then(Result::ok);
    let key = |name| unit_facts.as_deref().and_then(|output| helper_field(output, name));
    let bin = env::var_os("DSH_ASSISTANT_UPGRADE_FROM_BIN")
        .map(PathBuf::from)
        .or_else(|| key("dshBin").map(PathBuf::from))
        .or_else(|| env::var_os("DSH_ASSISTANT_UPGRADE_KNOWN_DSH_BIN").map(PathBuf::from))
        .filter(|bin| bin.is_absolute());
    if let Some(bin) = bin {
        if record["fromDshVersion"] == "" {
            record["fromDshVersion"] = json!(probe_dsh_version_with_path(&bin, key("envPath")));
        }
        record["fromDshBin"] = json!(bin);
        record["fromDshPath"] = json!(key("envPath"));
    }
    if let Some(candidate) = env::var_os("DSH_ASSISTANT_UPGRADE_CANDIDATE") {
        let candidate = PathBuf::from(candidate);
        if Path::new(repo).canonicalize().map_err(|error| error.to_string())? != candidate {
            return Err("升级候选与事务仓库不一致".into());
        }
        record["candidateRepo"] = json!(candidate);
        record["cacheExisted"] = json!(present(&home.join("repo"))?);
    }
    if let Some(mut relay) = request.as_ref().and_then(|req| req["onlineRelay"].as_object()).cloned() {
        if !running || !managed || !record["candidateRepo"].is_string() {
            return Err("分离模式缺少在用 worker 或受管候选，未停服".into());
        }
        if device_required(home)? {
            if relay.get("deviceRequired") != Some(&Value::Bool(true)) {
                return Err("预检后启用了设备配对，请重新核对共享入口，未停服".into());
            }
            // Online cutover also requires a rollback tree that can enforce it.
            check_device_gate(&home.join("repo"))?;
        }
        let pid = service_pid(Path::new(repo))?;
        relay.insert("wait".into(), json!(wait.as_secs()));
        let relay = Value::Object(relay);
        write_journal_file(&journal, "relay", &relay)?;
        crate::upgrade_online::transition("drain", &relay, wait, Some(pid))?;
    }
    write_journal(&journal, &record)?;
    if running {
        println!("upgrade: 停止用户服务，进入升级切换");
        systemctl("stop")?;
    }
    wait_stopped(Path::new(repo), home, managed, wait)?;
    copy(&home.join(PROFILE), &journal.join("previous-profile"))?;
    record["phase"] = json!("protected");
    write_journal(&journal, &record)?;
    activate_cache(home, &journal, &record)
}

fn activate_cache(home: &Path, journal: &Path, record: &Value) -> Result<(), String> {
    let Some(candidate) = record["candidateRepo"].as_str() else {
        return Ok(());
    };
    let active = home.join("repo");
    let next = journal.join("candidate-repo");
    symlink(candidate, &next).map_err(|error| format!("无法准备助手源码切换：{error}"))?;
    if record["cacheExisted"] == true {
        fs::rename(&active, journal.join("previous-repo"))
            .map_err(|error| format!("无法保存活动助手源码：{error}"))?;
        sync_directory(journal)?;
        sync_directory(home)?;
    }
    fs::rename(next, active).map_err(|error| format!("无法发布候选助手源码：{error}"))?;
    sync_directory(home)?;
    sync_directory(journal)
}

fn restore_cache(home: &Path, journal: &Path, record: &Value) -> Result<(), String> {
    let Some(candidate) = record["candidateRepo"].as_str() else {
        return Ok(());
    };
    let active = home.join("repo");
    let previous = journal.join("previous-repo");
    let active_is_candidate = fs::read_link(&active).ok().as_deref() == Some(Path::new(candidate));
    let previous_exists = present(&previous)?;
    if active_is_candidate {
        if record["cacheExisted"] == true && !previous_exists {
            return Err("旧助手源码恢复点缺失；不会报告回滚成功".into());
        }
        fs::remove_file(&active).map_err(|error| format!("无法移除失败的候选源码：{error}"))?;
        sync_directory(home)?;
    }
    if previous_exists {
        if present(&active)? {
            return Err("活动助手源码不再指向本次候选；不会覆盖其他 checkout".into());
        }
        fs::rename(&previous, &active).map_err(|error| format!("无法恢复旧助手源码：{error}"))?;
        sync_directory(home)?;
        sync_directory(journal)?;
    } else if record["cacheExisted"] == true && !present(&active)? {
        return Err("旧助手源码恢复点缺失；不会报告回滚成功".into());
    }
    Ok(())
}

pub fn commit(args: &[OsString]) -> Result<(), String> {
    let journal = journal_path()?;
    let mut record = read_journal(&journal)?.ok_or("缺少升级回滚点")?;
    if record["phase"] != "protected" {
        return Err("升级事务尚未进入可提交阶段".into());
    }
    // 提交前再记一次 HEAD：升级结果里的 effectiveAppCommit 就是它——repo 已同步的 commit
    // 与实际装进 Profile 的代码是否一致，靠这两个字段区分。
    let request = read_journal_file(&journal, "request")?;
    if let Some(repo) = record["repo"].as_str() {
        record["appCommit"] = json!(attempted_app_commit(Path::new(repo), request.as_ref()));
    }
    // 目标运行时由调用方核实后给出：隔离运行时与全局 pnpm/npm 安装可以不是同一个版本，
    // 提交时再去 probe(DSH_BIN/PATH) 就会把旧版本写进 upgrade-result.json。
    let (target_bin, target_version) = commit_target(args)?;
    if let Some(bin) = target_bin {
        record["targetDshBin"] = json!(bin);
    }
    if let Some(version) = target_version {
        record["targetDshVersion"] = json!(version);
    }
    if let Some(relay) = read_journal_file(&journal, "relay")? {
        let repo = Path::new(record["repo"].as_str().ok_or("缺少候选仓库")?);
        let wait = Duration::from_secs(record["wait"].as_u64().ok_or("缺少交接等待时间")?);
        crate::upgrade_online::transition("candidate", &relay, wait, Some(service_pid(repo)?))?;
    }
    record["phase"] = json!("committed");
    write_journal(&journal, &record)
}

/// 解析 __upgrade-commit 的 --target-dsh-bin / --target-dsh-version（两种写法都接受）。
/// 两个都可缺省：老调用方（不带参数）继续走"提交后探测"的旧行为。
fn commit_target(args: &[OsString]) -> Result<(Option<String>, Option<String>), String> {
    let mut bin: Option<String> = None;
    let mut version: Option<String> = None;
    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        let text = arg.to_string_lossy();
        if text == "--target-dsh-bin" {
            bin = Some(iter.next().ok_or("--target-dsh-bin 需要路径")?.to_string_lossy().trim().to_owned());
        } else if let Some(value) = text.strip_prefix("--target-dsh-bin=") {
            bin = Some(value.trim().to_owned());
        } else if text == "--target-dsh-version" {
            version = Some(iter.next().ok_or("--target-dsh-version 需要版本")?.to_string_lossy().trim().to_owned());
        } else if let Some(value) = text.strip_prefix("--target-dsh-version=") {
            version = Some(value.trim().to_owned());
        } else {
            return Err(format!("__upgrade-commit 不支持参数 {text}"));
        }
    }
    Ok((bin.filter(|value| !value.is_empty()), version.filter(|value| !value.is_empty())))
}

/// 预检核实过的"切换前版本"。由 upgrade.sh 通过环境变量给出（它刚用 plan 的 dshversion 核对过）；
/// 没有时返回空串，绝不用 DSH_BIN/PATH 去猜。
fn declared_from_version() -> String {
    env::var("DSH_ASSISTANT_UPGRADE_FROM_VERSION")
        .map(|version| version.trim().to_owned())
        .unwrap_or_default()
}

/// 提交路径上的 toDshVersion：优先 journal 里 commit 记下的 targetDshVersion，
/// 其次探测 targetDshBin，最后才退回旧的 probe(DSH_BIN/PATH)。
fn committed_version(record: Option<&Value>, dsh_bin: Option<&Path>) -> String {
    if let Some(version) = record
        .and_then(|value| value["targetDshVersion"].as_str())
        .filter(|version| !version.is_empty())
    {
        return version.to_owned();
    }
    if let Some(bin) = record
        .and_then(|value| value["targetDshBin"].as_str())
        .filter(|bin| !bin.is_empty())
    {
        return probe_dsh_version(Some(Path::new(bin)));
    }
    probe_dsh_version(dsh_bin)
}



/// 冷重建第一步：把 profile 的 node_modules 整份移进事务目录。
///
fn effective_dsh_bin(record: Option<&Value>) -> Option<&str> {
    record.and_then(|record| journal_string(record, "targetDshBin"))
}

/// 为什么必须先挪走再装：pnpm 的 file: 依赖是硬链接快照，同路径重装时可能整份沿用旧内容
/// （pnpm 10 甚至会在非交互环境直接 abort 删除 modules 目录）。挪走是唯一确定有效的刷新方式，
/// 而且原快照留在事务目录里，回滚时不需要联网、不需要 pnpm。
pub fn cold_rebuild_prepare(args: &[OsString]) -> Result<(), String> {
    let mut record = current_record()?;
    if record["coldRebuild"]["attempted"] == true {
        // 二次失败只能回滚：循环重装会把"服务停机"无限拉长。
        return Err("本次升级已经尝试过冷重建，拒绝重试".into());
    }
    let journal = journal_path()?;
    let home = journal
        .parent()
        .and_then(Path::parent)
        .map(Path::to_path_buf)
        .ok_or("升级事务目录不在数据根下")?;
    let repo = PathBuf::from(record["repo"].as_str().ok_or("升级恢复日志缺少仓库路径")?);
    let managed = record["managed"]
        .as_bool()
        .ok_or("升级恢复日志缺少服务管理状态")?;
    if record["phase"] != "protected" {
        return Err("升级事务尚未进入保护阶段，不能冷重建".into());
    }
    let wait = Duration::from_secs(record["wait"].as_u64().ok_or("升级恢复日志缺少等待时间")?);
    wait_stopped(&repo, &home, managed, wait)?;
    let backup = journal.join("stale-node-modules");
    let source = home.join(PROFILE).join("node_modules");
    let reason = args
        .first()
        .map(|arg| arg.to_string_lossy().chars().take(500).collect::<String>())
        .unwrap_or_default();
    // 先把 state 落成 moving 再动目录：中断在这里也能靠 --recover 判定"挪到一半"。
    record["coldRebuild"] = json!({
        "attempted": true,
        "state": "moving",
        "backupPath": backup.to_str().ok_or("无法编码冷重建备份路径")?,
        "reason": reason,
        "moved": false,
    });
    write_journal(&journal, &record)?;
    let moved = present(&source)?;
    if moved {
        if present(&backup)? {
            return Err(format!(
                "冷重建备份目录已存在，拒绝覆盖：{}",
                backup.display()
            ));
        }
        fs::rename(&source, &backup).map_err(|error| {
            if is_cross_device(&error) {
                format!(
                    "无法把 {} 移到 {}：跨文件系统（EXDEV）。这里不会退化成删除后重装，原 node_modules 保持不动",
                    source.display(),
                    backup.display()
                )
            } else {
                format!(
                    "无法移走 {}：{error}（原 node_modules 保持不动）",
                    source.display()
                )
            }
        })?;
        sync_directory(&home.join(PROFILE))?;
        sync_directory(&journal)?;
    }
    record["coldRebuild"]["state"] = json!("moved");
    record["coldRebuild"]["moved"] = json!(moved);
    write_journal(&journal, &record)?;
    println!("upgrade: 冷重建已移走旧 node_modules（moved={moved}）");
    Ok(())
}

/// 冷重建第二步：安装完成后落盘 rebuilt，再进入第二次快照校验。
pub fn cold_rebuild_done() -> Result<(), String> {
    let mut record = current_record()?;
    if record["coldRebuild"]["state"] != "moved" {
        return Err("冷重建还没把旧 node_modules 移走（状态不是 moved）".into());
    }
    record["coldRebuild"]["state"] = json!("rebuilt");
    let journal = journal_path()?;
    write_journal(&journal, &record)
}

fn current_record() -> Result<Value, String> {
    let journal = journal_path()?;
    read_journal(&journal)?.ok_or_else(|| "缺少升级回滚点".to_owned())
}

fn is_cross_device(error: &io::Error) -> bool {
    error.raw_os_error() == Some(EXDEV)
}

fn rollback(repo: &Path, home: &Path, journal: &Path, summary: &str) -> Result<(), String> {
    let mut record = read_journal(journal)?.ok_or("缺少升级回滚点")?;
    let phase = record["phase"].as_str().ok_or("升级恢复日志缺少阶段")?;
    if device_required(home)? {
        // After activation the old tree is under previous-repo. Before that,
        // or after restoring it, the old tree is the active pointer again.
        let previous = journal.join("previous-repo");
        let active = home.join("repo");
        let old = if !record["candidateRepo"].is_string() { repo }
            else if present(&previous)? { &previous } else { &active };
        check_device_gate(old)?;
        if let Some(relay) = read_journal_file(journal, "relay")? {
            crate::upgrade_online::transition("check-device", &relay, Duration::ZERO, None)?;
        }
    }
    let managed = record["managed"]
        .as_bool()
        .ok_or("升级恢复日志缺少服务管理状态")?;
    let running = record["running"]
        .as_bool()
        .ok_or("升级恢复日志缺少原运行状态")?;
    let wait = Duration::from_secs(record["wait"].as_u64().ok_or("升级恢复日志缺少等待时间")?);
    let unit = if managed {
        Some(PathBuf::from(
            record["unit"]
                .as_str()
                .ok_or("升级恢复日志缺少用户单元路径")?,
        ))
    } else {
        None
    };
    if record["coldRebuild"].is_object() {
        // 冷重建后的 node_modules 是新装的：回滚一律用事务目录里的 previous-profile 离线恢复，
        // 不调 pnpm、不联网，恢复出来的旧 Profile 连 node_modules 一起回到升级前。
        println!("upgrade: 冷重建后回滚，用事务快照离线恢复 Profile 与 node_modules");
    }
    match phase {
        "protected" => {
            // A killed start helper may have left a permit on this boot.
            // Withdraw it before touching the active Profile.
            match fs::remove_file(start_permit(journal)?) {
                Ok(()) => {},
                Err(e) if e.kind() == io::ErrorKind::NotFound => {},
                Err(e) => return Err(format!("无法撤销升级启动许可：{e}")),
            }
            println!("upgrade: 恢复旧 Profile 和用户服务配置");
            if let Some(unit) = &unit {
                if unit_binding(repo, home, unit)? {
                    systemctl("stop")?;
                }
            }
            wait_stopped(repo, home, managed, wait)?;
            restore_cache(home, journal, &record)?;
            restore(
                &journal.join("previous-profile"),
                &home.join(PROFILE),
                journal,
                "profile",
            )?;
            if let Some(unit) = &unit {
                if record["unitExists"] == true {
                    restore(&journal.join("previous-unit"), unit, journal, "unit")?;
                } else if present(unit)? {
                    fs::remove_file(unit)
                        .map_err(|error| format!("无法移除本次新单元：{error}"))?;
                }
                systemctl("daemon-reload")?;
            }
            record["phase"] = json!("restored");
            write_journal(journal, &record)?;
        }
        "restored" | "stopping" => {}
        _ => return Err("升级恢复日志含未知阶段".into()),
    }
    // Restore does not downgrade the shared DSH installation: require proof
    // that the old launcher's actual version still matches the old Profile.
    if record["fromDshBin"].is_string() || record["candidateRepo"].is_string() || (automatic_recovery() && running && !present(&journal.join("operator-stop"))?) {
        let expected = record["fromDshVersion"].as_str().filter(|version| !version.is_empty());
        let current = record["fromDshBin"].as_str()
            .map(|bin| probe_dsh_version_with_path(Path::new(bin), record["fromDshPath"].as_str()))
            .unwrap_or_default();
        if expected != Some(current.as_str()) {
            return Err(format!(
                "助手源码与配置已恢复，但无法验证原全局 DSH {}（当前：{}）；请手工检查匹配基线后执行 upgrade --recover，不会自动降级 DSH",
                expected.unwrap_or("未知"), if current.is_empty() { "不可用" } else { &current },
            ));
        }
        record["verifiedRecoveredDshVersion"] = json!(current);
    }
    let operator_stop = present(&journal.join("operator-stop"))?;
    if running && !operator_stop {
        let unit = unit.as_deref().ok_or("恢复运行状态需要用户单元")?;
        if !unit_binding(repo, home, unit)? {
            return Err("未找到要恢复的用户单元".into());
        }
        let state = unit_state(repo)?;
        let since = if !has_field(&state, "activeState\tactive") {
            let since = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_err(|error| error.to_string())?
                .as_millis();
            if !automatic_recovery() && has_field(&state, "activeState\tfailed") {
                systemctl("reset-failed")?;
            }
            authorized_start(journal)?;
            since
        } else {
            0
        };
        wait_healthy(repo, home, wait, since)?;
        println!("upgrade: 回滚后旧服务与心跳已恢复");
    }
    // 结果文件写入失败时重试只补结果，不再次搬 Profile 或覆盖之后的显式停服。
    record["phase"] = json!("recovered");
    record["recoverySummary"] = if operator_stop { json!("已恢复原助手，按维护请求保持停服") } else { json!(summary) };
    write_journal(journal, &record)
}

fn wait_stopped(repo: &Path, home: &Path, managed: bool, wait: Duration) -> Result<(), String> {
    let deadline = Instant::now() + wait;
    loop {
        let safe = !managed || has_field(&unit_state(repo)?, "safe\tyes");
        let pid = home.join("run/host.pid");
        if safe
            && has_field(
                &read_helper(
                    repo,
                    &[OsStr::new("pid"), OsStr::new("--file"), pid.as_os_str()],
                )?,
                "state\tgone",
            )
        {
            return Ok(());
        }
        if Instant::now() >= deadline {
            return Err("服务未停稳，请检查运行实例后执行 upgrade --recover".into());
        }
        sleep(Duration::from_millis(250));
    }
}

fn wait_healthy(repo: &Path, home: &Path, wait: Duration, since: u128) -> Result<(), String> {
    let deadline = Instant::now() + wait;
    let since = since.to_string();
    loop {
        let state = unit_state(repo)?;
        if has_field(&state, "activeState\tactive") {
            if let Some(pid) = state
                .lines()
                .find_map(|line| line.strip_prefix("mainPid\t"))
                .filter(|pid| *pid != "0")
            {
                let heartbeat = read_helper(
                    repo,
                    &[
                        OsStr::new("heartbeat"),
                        OsStr::new("--home"),
                        home.as_os_str(),
                        OsStr::new("--pid"),
                        OsStr::new(pid),
                        OsStr::new("--since"),
                        OsStr::new(&since),
                        OsStr::new("--max-age"),
                        OsStr::new("90000"),
                    ],
                )?;
                if has_field(&heartbeat, "state\tok") {
                    return Ok(());
                }
            }
        }
        if Instant::now() >= deadline {
            return Err("旧服务心跳未恢复，请保留事务并执行 upgrade --recover".into());
        }
        sleep(Duration::from_millis(250));
    }
}

fn unit_state(repo: &Path) -> Result<String, String> {
    read_helper(
        repo,
        &[
            OsStr::new("unit-state"),
            OsStr::new("--unit"),
            OsStr::new(UNIT),
        ],
    )
}

fn unit_binding(repo: &Path, home: &Path, unit: &Path) -> Result<bool, String> {
    let output = read_helper(
        repo,
        &[
            OsStr::new("unit-binding"),
            OsStr::new("--unit"),
            OsStr::new(UNIT),
            OsStr::new("--file"),
            unit.as_os_str(),
            OsStr::new("--home"),
            home.as_os_str(),
        ],
    )?;
    if has_field(&output, "exists\tyes") {
        Ok(true)
    } else if has_field(&output, "exists\tno") {
        Ok(false)
    } else {
        Err("无法确认生效用户单元是否存在".into())
    }
}

fn read_helper(repo: &Path, args: &[&OsStr]) -> Result<String, String> {
    let output = Command::new("node")
        .arg(repo.join("deploy/upgrade-lib.mjs"))
        .args(args)
        .output()
        .map_err(|error| format!("无法运行升级校验：{error}"))?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().to_owned());
    }
    String::from_utf8(output.stdout).map_err(|error| error.to_string())
}

fn helper_field<'a>(output: &'a str, name: &str) -> Option<&'a str> {
    output.lines().filter_map(|line| line.split_once('\t'))
        .find_map(|(key, value)| (key == name && !value.is_empty()).then_some(value))
}

fn has_field(output: &str, field: &str) -> bool {
    output.lines().any(|line| line == field)
}

fn systemctl(action: &str) -> Result<(), String> {
    let mut command = Command::new("systemctl");
    command.args(["--user", action]);
    if action != "daemon-reload" {
        command.arg(UNIT);
    }
    execute(&mut command, "systemctl")
}

fn copy(source: &Path, target: &Path) -> Result<(), String> {
    execute(
        Command::new("cp")
            .args(["-a", "--reflink=auto", "--"])
            .arg(source)
            .arg(target),
        "复制升级回滚点",
    )
}

fn execute(command: &mut Command, operation: &str) -> Result<(), String> {
    let status = command
        .status()
        .map_err(|error| format!("{operation}：{error}"))?;
    if status.success() {
        Ok(())
    } else {
        Err(format!(
            "{operation}失败（{status}），恢复点仍可用于 upgrade --recover"
        ))
    }
}

fn restore(snapshot: &Path, target: &Path, journal: &Path, label: &str) -> Result<(), String> {
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_nanos();
    let stage = target.with_extension(format!("rollback-{nonce}"));
    copy(snapshot, &stage)?;
    let previous = if label == "unit" {
        // 单元可能位于另一块文件系统。rename 只用于同目录内的原子替换。
        None
    } else if present(target)? {
        let previous = journal.join(format!("failed-{label}-{nonce}"));
        fs::rename(target, &previous)
            .map_err(|error| format!("无法移开待恢复的 Profile：{error}"))?;
        Some(previous)
    } else {
        None
    };
    if let Err(error) = fs::rename(&stage, target) {
        if let Some(previous) = previous {
            let _ = fs::rename(previous, target);
        }
        return Err(format!("无法发布恢复配置：{error}"));
    }
    if let Some(parent) = target.parent() {
        sync_directory(parent)?;
    }
    Ok(())
}

fn journal_path() -> Result<PathBuf, String> {
    env::var_os(TRANSACTION_ENV)
        .map(PathBuf::from)
        .ok_or_else(|| "不在 Rust 升级事务中".into())
}

fn read_journal(dir: &Path) -> Result<Option<Value>, String> {
    read_journal_file(dir, "state")
}

fn read_journal_file(dir: &Path, key: &str) -> Result<Option<Value>, String> {
    match fs::read(dir.join(format!("{key}.json"))) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map(Some)
            .map_err(|error| format!("升级日志损坏：{error}")),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(format!("读取升级日志失败：{error}")),
    }
}

fn write_journal(dir: &Path, data: &Value) -> Result<(), String> {
    write_journal_file(dir, "state", data)
}

fn write_journal_file(dir: &Path, key: &str, data: &Value) -> Result<(), String> {
    let tmp = dir.join(format!("{key}.tmp"));
    let outcome = (|| -> io::Result<()> {
        let mut file = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&tmp)?;
        file.write_all(data.to_string().as_bytes())?;
        file.sync_all()?;
        fs::rename(&tmp, dir.join(format!("{key}.json")))?;
        File::open(dir)?.sync_all()
    })();
    outcome.map_err(|error| format!("保存升级恢复点失败：{error}"))
}

fn present(path: &Path) -> Result<bool, String> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(format!("无法检查 {}：{error}", path.display())),
    }
}

/// Keep the previous source generation if it belongs to this installation.
fn keep_previous_source(journal: &Path, home: &Path, record: &Value) -> Result<(), String> {
    let Some(candidate) = record["candidateRepo"].as_str().map(Path::new) else {
        return Ok(());
    };
    let releases = home.join("assistant-releases");
    let backup = journal.join("previous-repo");
    if record["phase"] != "committed"
        || fs::read_link(home.join("repo")).ok().as_deref() != Some(candidate)
        || !present(&backup)?
    {
        return Ok(());
    }
    let previous = releases.join("previous");
    let old_target = fs::read_link(&previous).ok();
    // The first previous generation can be a legacy checkout directory; all
    // subsequent ones are symlinks to already-stable generation paths.
    if present(&previous)? {
        let metadata = fs::symlink_metadata(&previous).map_err(|error| error.to_string())?;
        if metadata.is_dir() {
            fs::remove_dir_all(&previous).map_err(|error| error.to_string())?;
        }
    }
    fs::rename(backup, &previous).map_err(|error| format!("保留上一版助手源码失败：{error}"))?;
    sync_directory(&releases)?;
    sync_directory(journal)?;
    let previous_target = fs::read_link(previous).ok();
    if let Some(target) = old_target {
        if target != candidate && Some(&target) != previous_target.as_ref() {
            remove_generation(&releases, &target)?;
        }
    }
    Ok(())
}

fn remove_generation(releases: &Path, repo: &Path) -> Result<(), String> {
    let Some(dir) = repo.parent() else { return Ok(()); };
    if repo.file_name() == Some(OsStr::new("repo"))
        && dir.parent() == Some(releases)
        && dir.file_name().and_then(OsStr::to_str).is_some_and(|name| {
            name.split_once('-').is_some_and(|(pid, stamp)|
                pid.parse::<u32>().is_ok() && stamp.parse::<u128>().is_ok())
        })
        && present(dir)?
    {
        fs::remove_dir_all(dir).map_err(|error| format!("清理旧版助手源码失败：{error}"))?;
        sync_directory(releases)?;
    }
    Ok(())
}

fn remove_journal(dir: &Path) -> Result<(), String> {
    let home = dir.parent().and_then(Path::parent).ok_or("升级日志目录缺少数据根")?;
    let record = read_journal(dir)?;
    let request = read_journal_file(dir, "request")?;
    if let Some(record) = record.as_ref() {
        // Best-effort release retention/cleanup must not replace a verified upgrade outcome.
        if let Err(err) = keep_previous_source(dir, home, record) {
            eprintln!("upgrade: {err}");
        }
    }
    // 冷重建把旧 node_modules 移进了事务目录：显式先删这一项，提交/回滚都不留残留，
    // 也不会因为一棵大目录树让 remove_dir_all 的失败看起来像"事务还开着"。
    let stale = dir.join("stale-node-modules");
    if present(&stale)? {
        fs::remove_dir_all(&stale)
            .map_err(|error| format!("清理冷重建备份失败：{error}"))?;
    }
    fs::remove_dir_all(dir).map_err(|error| format!("清理升级恢复点失败：{error}"))?;
    sync_directory(dir.parent().ok_or("升级日志目录缺少父路径")?)?;
    if let Some(candidate) = record.as_ref().or(request.as_ref())
        .filter(|record| record["phase"] != "committed")
        .and_then(|record| record["candidateRepo"].as_str()).map(Path::new)
    {
        if fs::read_link(home.join("repo")).ok().as_deref() != Some(candidate) {
            if let Err(err) = remove_generation(&home.join("assistant-releases"), candidate) {
                eprintln!("upgrade: {err}");
            }
        }
    }
    Ok(())
}

fn sync_directory(dir: &Path) -> Result<(), String> {
    File::open(dir)
        .and_then(|file| file.sync_all())
        .map_err(|error| format!("同步目录失败：{error}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_exdev_counts_as_cross_device() {
        assert!(is_cross_device(&io::Error::from_raw_os_error(EXDEV)));
        assert!(!is_cross_device(&io::Error::from_raw_os_error(1)));
        assert!(!is_cross_device(&io::Error::from(io::ErrorKind::PermissionDenied)));
        assert!(!is_cross_device(&io::Error::from(io::ErrorKind::AlreadyExists)));
    }

    #[test]
    fn upgrade_facts_keep_repo_and_effective_commit_distinct() {
        let facts = UpgradeFacts {
            from_app_commit: Some("synced".into()),
            to_app_commit: Some("synced".into()),
            effective_app_commit: Some("installed".into()),
            effective_assistant: None,
            cold_rebuild: Some(json!({ "attempted": true, "state": "rebuilt" })),
        };
        let fields = facts.fields();
        assert_eq!(fields["fromAppCommit"], json!("synced"));
        assert_eq!(fields["toAppCommit"], json!("synced"));
        assert_eq!(
            fields["effectiveAppCommit"],
            json!("installed"),
            "Profile 实际生效的 commit 不能跟着 repo HEAD 走"
        );
        assert_eq!(fields["coldRebuild"]["state"], json!("rebuilt"));
    }

    #[test]
    fn unknown_app_commits_serialize_as_null() {
        let fields = UpgradeFacts::default().fields();
        for key in ["fromAppCommit", "toAppCommit", "effectiveAppCommit", "coldRebuild"] {
            assert_eq!(fields[key], Value::Null, "{key} 未知时必须写 null，绝不冒充");
        }
    }

    #[test]
    fn result_versions_come_from_the_journal_not_from_dsh_bin() {
        let record = json!({
            "fromDshVersion": "0.2.3-alpha.3",
            "targetDshVersion": "0.2.3-alpha.4",
            "targetDshBin": "/nonexistent/release/bin/dsh"
        });
        // 提交路径：toDshVersion 用 journal 里核实过的目标版本，绝不跟着 DSH_BIN/PATH 走。
        assert_eq!(committed_version(Some(&record), None), "0.2.3-alpha.4");
        // 回滚路径：恢复的是切换前那一版。
        assert_eq!(
            effective_dsh_bin(Some(&record)),
            Some("/nonexistent/release/bin/dsh")
        );
        assert_eq!(effective_dsh_bin(None), None);
        assert_eq!(effective_dsh_bin(Some(&json!({ "targetDshBin": "" }))), None);
    }

    #[test]
    fn commit_target_parses_both_spellings_and_rejects_unknown_flags() {
        let (bin, version) = commit_target(&[
            OsString::from("--target-dsh-bin"),
            OsString::from("/opt/dsh"),
            OsString::from("--target-dsh-version=0.2.3-alpha.4"),
        ])
        .unwrap();
        assert_eq!(bin.as_deref(), Some("/opt/dsh"));
        assert_eq!(version.as_deref(), Some("0.2.3-alpha.4"));
        // 不带参数：老调用方仍然可用（提交后按旧行为探测）。
        assert_eq!(commit_target(&[]).unwrap(), (None, None));
        assert!(commit_target(&[OsString::from("--nope")]).is_err());
    }
}
