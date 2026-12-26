use crate::UNIT;
use serde_json::Value;
use std::env;
use std::ffi::OsStr;
use std::fs::{self, File, OpenOptions};
use std::io;
use std::os::fd::AsRawFd;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;

pub(crate) mod release_inputs;

const LOCK_EX: i32 = 2;
const LOCK_NB: i32 = 4;
const LOCK_UN: i32 = 8;
const F_SETFD: i32 = 2;

extern "C" {
    fn flock(fd: i32, operation: i32) -> i32;
    fn fcntl(fd: i32, command: i32, ...) -> i32;
}

/// Holds the same per-instance lock across target resolution, activation and final status.
pub struct UpgradeLock {
    home: PathBuf,
    _lock: File,
    inherited: bool,
}

impl UpgradeLock {
    pub fn acquire(home: &Path, wait: bool) -> Result<Self, String> {
        Self::lock(home, wait, true)
    }

    /// Acquires the instance upgrade lock without clearing FD_CLOEXEC so child processes
    /// (e.g. node/pnpm probes) never inherit and accidentally hold the lock.
    pub fn acquire_exclusive(home: &Path) -> Result<Self, String> {
        Self::lock(home, false, false)
    }

    pub(crate) fn lock(home: &Path, wait: bool, inherit: bool) -> Result<Self, String> {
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
        if unsafe { flock(lock.as_raw_fd(), if wait { LOCK_EX } else { LOCK_EX | LOCK_NB }) } != 0 {
            return Err(format!("无法取得升级锁：{}", io::Error::last_os_error()));
        }
        if inherit && unsafe { fcntl(lock.as_raw_fd(), F_SETFD, 0i32) } < 0 {
            return Err(format!(
                "无法保留子进程的升级锁：{}",
                io::Error::last_os_error()
            ));
        }
        let home = home.canonicalize().map_err(|error| error.to_string())?;
        Ok(Self {
            home,
            _lock: lock,
            inherited: inherit,
        })
    }

    /// Keep the upgrade lock for the whole backup / restore, without recovery.
    pub fn for_offline_data(home: &Path) -> Result<Self, String> {
        Self::acquire(home, false)
    }

    pub fn for_install(home: &Path) -> Result<Self, String> {
        let guard = Self::acquire(home, false)?;
        require_clear_transaction(&guard.home)?;
        Ok(guard)
    }
}

impl Drop for UpgradeLock {
    fn drop(&mut self) {
        if !self.inherited {
            unsafe {
                flock(self._lock.as_raw_fd(), LOCK_UN);
            }
        }
    }
}

const RECONCILE: &str = "dsh-assistant-reconcile.service";

pub fn automatic_recovery() -> bool {
    env::var_os("DSH_ASSISTANT_AUTO_RECOVER").as_deref() == Some(OsStr::new("1"))
}

// The renderer binds the single per-user daemon to one data root. Do not wake
// another installation when this CLI operates on an offline fixture/other home.
fn guarded_home() -> Result<Option<PathBuf>, String> {
    let config = env::var_os("XDG_CONFIG_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| env::var_os("HOME").map(|v| PathBuf::from(v).join(".config")));
    let Some(config) = config else {
        return Ok(None);
    };
    let path = config.join("systemd/user").join(RECONCILE);
    let unit = match fs::read_to_string(path) {
        Ok(unit) => unit,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("读取升级恢复单元失败：{e}")),
    };
    let value = unit
        .lines()
        .find_map(|line| line.strip_prefix("ConditionDirectoryNotEmpty="))
        .and_then(|p| p.strip_suffix("/run/upgrade-transaction"))
        .ok_or("恢复单元缺少已安装的数据根，请重新安装用户单元")?;
    Ok(Some(PathBuf::from(value.replace("%%", "%"))))
}

pub(crate) fn arm_recovery(home: &Path) -> Result<(), String> {
    if guarded_home()?
        .and_then(|p| p.canonicalize().ok())
        .as_deref()
        != Some(home)
    {
        return Ok(());
    }
    execute(
        Command::new("systemctl").args(["--user", "--no-block", "restart", RECONCILE]),
        "排队后台升级恢复",
    )
}

pub fn record_operator_stop() -> Result<(), String> {
    let Some(home) = guarded_home()? else {
        return Ok(());
    };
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

pub fn require_clear_transaction(home: &Path) -> Result<(), String> {
    let journal = home.join("run/upgrade-transaction");
    if present(&journal)?
        && fs::read_dir(&journal)
            .map_err(|e| format!("无法核对待恢复的升级：{e}"))?
            .next()
            .is_some()
    {
        return Err("存在未结束的升级事务，请先执行 upgrade --recover 核对".into());
    }
    Ok(())
}

// Called by the installed systemd ExecCondition, not by normal health checks.
pub fn admit(home: &Path) -> Result<bool, String> {
    let journal = home.join("run/upgrade-transaction");
    if present(&journal.join("operator-stop"))? {
        return Ok(false);
    }
    if journal.join("private-state.json").is_file() {
        return live_start_permit(&journal);
    }
    if !present(&journal)? {
        return Ok(true);
    }
    Ok(false)
}

// A permit file may survive SIGKILL. Its close-on-exec lock cannot: only the
// synchronous caller authorizing this start holds it, not the systemctl child.
pub(crate) fn live_start_permit(journal: &Path) -> Result<bool, String> {
    let file = match File::open(start_permit(journal)?) {
        Ok(file) => file,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(e.to_string()),
    };
    if unsafe { flock(file.as_raw_fd(), LOCK_EX | LOCK_NB) } == 0 {
        return Ok(false);
    }
    let error = io::Error::last_os_error();
    if error.kind() == io::ErrorKind::WouldBlock {
        Ok(true)
    } else {
        Err(error.to_string())
    }
}

pub(crate) fn with_start_permit(
    journal: &Path,
    launch: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    if present(&journal.join("operator-stop"))? {
        return Err("升级期间已请求停服，不会自动启动".into());
    }
    let permit = start_permit(journal)?;
    let lease = File::create(&permit).map_err(|e| e.to_string())?;
    if unsafe { flock(lease.as_raw_fd(), LOCK_EX | LOCK_NB) } != 0 {
        return Err(format!(
            "无法取得本次启动许可：{}",
            io::Error::last_os_error()
        ));
    }
    let result = launch();
    let _ = fs::remove_file(permit);
    result
}

pub(crate) fn probe_dsh_version(dsh_bin: Option<&Path>) -> String {
    let bin = dsh_bin
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("dsh"));
    let Ok(output) = Command::new(&bin).arg("--version").output() else {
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
pub(crate) fn previous_effective(home: &Path) -> Option<String> {
    let journal = home.join("run/upgrade-transaction");
    if journal.exists() {
        return None;
    }
    let text = fs::read_to_string(home.join("run/upgrade-result.json")).ok()?;
    let value: Value = serde_json::from_str(&text).ok()?;
    match value.get("effectiveAppCommit").and_then(Value::as_str) {
        Some(commit) if !commit.is_empty() => Some(commit.to_owned()),
        _ => None,
    }
}

pub(crate) fn systemctl(action: &str) -> Result<(), String> {
    let mut command = Command::new("systemctl");
    command.args(["--user", action]);
    if action != "daemon-reload" {
        command.arg(UNIT);
    }
    execute(&mut command, "systemctl")
}

fn execute(command: &mut Command, label: &str) -> Result<(), String> {
    let output = command
        .output()
        .map_err(|error| format!("无法执行 {label}：{error}"))?;
    if output.status.success() {
        return Ok(());
    }
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    let detail = if !stderr.is_empty() { stderr } else { stdout };
    if detail.is_empty() {
        Err(format!("{label} 失败（退出码 {:?}）", output.status.code()))
    } else {
        Err(format!("{label} 失败：{detail}"))
    }
}

fn present(path: &Path) -> Result<bool, String> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(format!("无法访问 {}：{error}", path.display())),
    }
}

fn sync_directory(dir: &Path) -> Result<(), String> {
    File::open(dir)
        .and_then(|file| file.sync_all())
        .map_err(|error| format!("无法同步目录 {}：{error}", dir.display()))
}
