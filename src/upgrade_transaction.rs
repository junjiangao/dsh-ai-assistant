use crate::{exit_status, UNIT};
use serde_json::{json, Value};
use std::env;
use std::ffi::{OsStr, OsString};
use std::fs::{self, DirBuilder, File, OpenOptions};
use std::io::{self, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::thread::sleep;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const TRANSACTION_ENV: &str = "DSH_ASSISTANT_UPGRADE_TRANSACTION";
const PROFILE: &str = "profiles/assistant";
const LOCK_EX: i32 = 2;
const LOCK_NB: i32 = 4;
const F_SETFD: i32 = 2;

extern "C" {
    fn flock(fd: i32, operation: i32) -> i32;
    fn fcntl(fd: i32, command: i32, ...) -> i32;
}

pub fn run(repo: &Path, args: &[OsString]) -> Result<u8, String> {
    let current_exe = env::current_exe().map_err(|error| error.to_string())?;
    let mut legacy = Command::new("bash");
    legacy
        .arg(repo.join("deploy/upgrade.sh"))
        .args(args)
        .env("DSH_ASSISTANT_UPGRADE_PROBE", current_exe)
        .env_remove(TRANSACTION_ENV);
    if args
        .iter()
        .any(|arg| arg == "--dry-run" || arg == "--help" || arg == "-h")
    {
        return exit_status(legacy.status(), "deploy/upgrade.sh");
    }
    let (home, recover, dsh_bin) = arguments(args)?;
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
    if unsafe { flock(lock.as_raw_fd(), LOCK_EX | LOCK_NB) } != 0 {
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
    let journal = run_dir.join("upgrade-transaction");
    if journal.exists() {
        rollback(repo, &home, &journal)?;
    }
    if recover {
        println!("upgrade: 恢复检查完成");
        return Ok(0);
    }
    if !fs::symlink_metadata(home.join(PROFILE)).is_ok_and(|meta| meta.is_dir()) {
        let err = format!("{} 的 assistant Profile 必须是实际目录", home.display());
        let _ = write_upgrade_result(&home, "failed", "", "", &err);
        return Err(err);
    }
    let from_dsh_version = probe_dsh_version(dsh_bin.as_deref());
    DirBuilder::new()
        .mode(0o700)
        .create(&journal)
        .map_err(|error| {
            let err = format!("无法建立升级事务：{error}");
            let _ = write_upgrade_result(&home, "failed", &from_dsh_version, "", &err);
            err
        })?;
    let outcome = exit_status(
        legacy.env(TRANSACTION_ENV, &journal).status(),
        "deploy/upgrade.sh",
    );
    match outcome {
        Ok(0)
            if read_journal(&journal)?
                .as_ref()
                .and_then(|v| v["phase"].as_str())
                == Some("committed") =>
        {
            remove_journal(&journal)?;
            let to_dsh_version = probe_dsh_version(dsh_bin.as_deref());
            let _ = write_upgrade_result(
                &home,
                "committed",
                &from_dsh_version,
                &to_dsh_version,
                "升级完成",
            );
            Ok(0)
        }
        other => {
            if let Err(rb_err) = rollback(repo, &home, &journal) {
                let to_dsh_version = probe_dsh_version(dsh_bin.as_deref());
                let summary = format!("升级失败且回滚失败：{rb_err}");
                let _ = write_upgrade_result(
                    &home,
                    "failed",
                    &from_dsh_version,
                    &to_dsh_version,
                    &summary,
                );
                return Err(rb_err);
            }
            let to_dsh_version = probe_dsh_version(dsh_bin.as_deref());
            let summary = match &other {
                Ok(0) => "升级脚本缺少提交标记，已回滚到原安装".to_owned(),
                Ok(code) => format!("升级失败（退出码 {code}），已回滚到原安装"),
                Err(err) => format!("升级失败（{err}），已回滚到原安装"),
            };
            let _ = write_upgrade_result(
                &home,
                "rolled_back",
                &from_dsh_version,
                &to_dsh_version,
                &summary,
            );
            match other {
                Ok(0) => Err("升级脚本缺少提交标记，已恢复原安装".into()),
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
            if arg == "--dsh-source" && iter.next().is_none() {
                return Err(format!("{} 需要路径", arg.to_string_lossy()));
            }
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

pub(crate) fn write_upgrade_result(
    home: &Path,
    status: &str,
    from_dsh_version: &str,
    to_dsh_version: &str,
    summary: &str,
) -> Result<(), String> {
    let run_dir = home.join("run");
    fs::create_dir_all(&run_dir).map_err(|error| format!("无法准备运行目录：{error}"))?;
    let finished_at = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|error| error.to_string())?
        .as_millis() as u64;
    let log_path = env::var("DSH_ASSISTANT_UPGRADE_LOG").unwrap_or_default();
    let payload = json!({
        "status": status,
        "finishedAt": finished_at,
        "fromDshVersion": from_dsh_version,
        "toDshVersion": to_dsh_version,
        "summary": summary,
        "logPath": log_path,
    });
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

pub fn stage_runtime(args: &[OsString]) -> Result<(), String> {
    let [home, version] = args else {
        return Err("独立 DSH 发布参数无效".into());
    };
    journal_path()?;
    let version = version
        .to_str()
        .filter(|value| {
            !value.is_empty()
                && value
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
        })
        .ok_or("无效的 DSH 基线版本")?;
    let releases = Path::new(home).join("dsh-releases");
    fs::create_dir_all(&releases).map_err(|error| format!("无法准备 DSH 发布目录：{error}"))?;
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|error| error.to_string())?
        .as_nanos();
    let release = releases.join(format!("npm-{version}-{nonce}"));
    DirBuilder::new()
        .mode(0o700)
        .create(&release)
        .map_err(|error| error.to_string())?;
    let result = execute(
        Command::new("npm")
            .args(["install", "--global", "--no-audit", "--no-fund", "--prefix"])
            .arg(&release)
            .arg(format!("@deepseek-ai/dsh@{version}"))
            .stdout(Stdio::null()),
        "准备隔离 DSH 运行时",
    );
    if let Err(error) = result {
        let _ = fs::remove_dir_all(&release);
        return Err(error);
    }
    println!("{}", release.join("bin/dsh").display());
    Ok(())
}

pub fn start() -> Result<(), String> {
    let journal = journal_path()?;
    let record = read_journal(&journal)?.ok_or("缺少升级回滚点")?;
    if record["phase"] != "protected" || record["running"] != true || record["managed"] != true {
        return Err("升级事务尚未准备好拉起用户服务".into());
    }
    systemctl("start")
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
    let mut record = json!({ "phase": "stopping", "managed": managed, "running": running,
        "unit": unit.to_str().ok_or("无法编码用户单元路径")?, "unitExists": unit_exists,
        "wait": wait.as_secs() });
    write_journal(&journal, &record)?;
    if running {
        println!("upgrade: 停止用户服务，进入升级切换");
        systemctl("stop")?;
    }
    wait_stopped(Path::new(repo), home, managed, wait)?;
    copy(&home.join(PROFILE), &journal.join("previous-profile"))?;
    record["phase"] = json!("protected");
    write_journal(&journal, &record)
}

pub fn commit() -> Result<(), String> {
    let journal = journal_path()?;
    let mut record = read_journal(&journal)?.ok_or("缺少升级回滚点")?;
    if record["phase"] != "protected" {
        return Err("升级事务尚未进入可提交阶段".into());
    }
    record["phase"] = json!("committed");
    write_journal(&journal, &record)
}

fn rollback(repo: &Path, home: &Path, journal: &Path) -> Result<(), String> {
    let Some(mut record) = read_journal(journal)? else {
        return remove_journal(journal);
    };
    let phase = record["phase"].as_str().ok_or("升级恢复日志缺少阶段")?;
    if phase == "committed" {
        return remove_journal(journal);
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
    match phase {
        "protected" => {
            println!("upgrade: 恢复旧 Profile 和用户服务配置");
            if let Some(unit) = &unit {
                if unit_binding(repo, home, unit)? {
                    systemctl("stop")?;
                }
            }
            wait_stopped(repo, home, managed, wait)?;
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
    if running {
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
            if has_field(&state, "activeState\tfailed") {
                systemctl("reset-failed")?;
            }
            systemctl("start")?;
            since
        } else {
            0
        };
        wait_healthy(repo, home, wait, since)?;
        println!("upgrade: 回滚后旧服务与心跳已恢复");
    }
    remove_journal(journal)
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
    match fs::read(dir.join("state.json")) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map(Some)
            .map_err(|error| format!("升级日志损坏：{error}")),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(format!("读取升级日志失败：{error}")),
    }
}

fn write_journal(dir: &Path, data: &Value) -> Result<(), String> {
    let tmp = dir.join("state.tmp");
    let outcome = (|| -> io::Result<()> {
        let mut file = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&tmp)?;
        file.write_all(data.to_string().as_bytes())?;
        file.sync_all()?;
        fs::rename(&tmp, dir.join("state.json"))?;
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

fn remove_journal(dir: &Path) -> Result<(), String> {
    fs::remove_dir_all(dir).map_err(|error| format!("清理升级恢复点失败：{error}"))?;
    sync_directory(dir.parent().ok_or("升级日志目录缺少父路径")?)
}

fn sync_directory(dir: &Path) -> Result<(), String> {
    File::open(dir)
        .and_then(|file| file.sync_all())
        .map_err(|error| format!("同步目录失败：{error}"))
}
