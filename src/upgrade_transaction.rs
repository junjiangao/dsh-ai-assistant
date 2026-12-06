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
/// Linux/macOS/BSD 的 EXDEV：rename 跨文件系统。冷重建遇到它必须报错，不能退化成"删了再装"。
const EXDEV: i32 = 18;
const LOCK_EX: i32 = 2;
const LOCK_NB: i32 = 4;
const F_SETFD: i32 = 2;

extern "C" {
    fn flock(fd: i32, operation: i32) -> i32;
    fn fcntl(fd: i32, command: i32, ...) -> i32;
}

pub fn run(repo: &Path, args: &[OsString], from_app_commit: Option<&str>) -> Result<u8, String> {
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
    // 先留一份"探到的"版本给"事务目录都建不起来"的失败结果用；正常情况下
    // checkpoint 会把预检核实过的 fromDshVersion 写进 journal，下面以 journal 为准。
    let probed_from_version = probe_dsh_version(dsh_bin.as_deref());
    DirBuilder::new()
        .mode(0o700)
        .create(&journal)
        .map_err(|error| {
            let err = format!("无法建立升级事务：{error}");
            let _ = write_upgrade_result(&home, "failed", &probed_from_version, "", &err);
            err
        })?;
    let outcome = exit_status(
        legacy.env(TRANSACTION_ENV, &journal).status(),
        "deploy/upgrade.sh",
    );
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
    let record_app_commit = record
        .as_ref()
        .and_then(|v| v["appCommit"].as_str())
        .filter(|commit| !commit.is_empty())
        .map(str::to_owned);
    let previous_effective_app = record
        .as_ref()
        .and_then(|v| v["previousEffectiveAppCommit"].as_str())
        .filter(|commit| !commit.is_empty())
        .map(str::to_owned);
    // 只有"脚本成功 AND 事务已提交"才算升级成功；commit() 提交时会把 appCommit 更新为安装后的 HEAD。
    // 判定依据是事务里的阶段，不是脚本退出码：脚本可能在 __upgrade-commit 已经落盘之后
    // 才在收尾（例如最后一行输出）失败，此时 Profile 里就是这次装进去的代码。
    let phase_committed = record.as_ref().and_then(|v| v["phase"].as_str()) == Some("committed");
    let cold_rebuild = record.as_ref().and_then(|v| v["coldRebuild"].as_object().map(|_| v["coldRebuild"].clone()));
    match outcome {
        Ok(0) if phase_committed => {
            let to_dsh_version = committed_version(record.as_ref(), dsh_bin.as_deref());
            let facts = UpgradeFacts {
                from_app_commit: from_app_commit.map(str::to_owned),
                // 结束时重新读 HEAD：脚本自己也可能提交了代码。
                to_app_commit: app_commit(repo),
                // 提交：装进 Profile 的就是 commit 阶段记下的那个 HEAD。
                effective_app_commit: record_app_commit,
                cold_rebuild,
            };
            // 先把"已提交"的结果（含 effectiveAppCommit）原子落盘，**再**清理事务目录：
            // 事务目录是唯一能说清"到底装了什么"的依据，顺序反了或吞掉写入错误都会丢掉它。
            write_upgrade_result_with(
                &home,
                "committed",
                &from_dsh_version,
                &to_dsh_version,
                "升级完成",
                Some(&facts),
                effective_dsh_bin(record.as_ref()),
            )?;
            remove_journal(&journal)?;
            Ok(0)
        }
        other if phase_committed => {
            // 已提交但脚本收尾失败：绝不能走回滚分支——rollback 会按"回滚成功"把
            // status 写成 rolled_back、effective 写成上一版，把已经生效的 B 覆盖丢掉。
            let to_dsh_version = committed_version(record.as_ref(), dsh_bin.as_deref());
            let reason = match &other {
                Ok(code) => format!("升级脚本退出码 {code}"),
                Err(err) => format!("升级脚本失败（{err}）"),
            };
            let facts = UpgradeFacts {
                from_app_commit: from_app_commit.map(str::to_owned),
                to_app_commit: app_commit(repo),
                // Profile 里装的就是 commit 阶段记下的那个 HEAD。
                effective_app_commit: record_app_commit,
                cold_rebuild,
            };
            let summary = format!("升级已提交生效，但提交后收尾失败：{reason}");
            write_upgrade_result_with(
                &home,
                "failed",
                &from_dsh_version,
                &to_dsh_version,
                &summary,
                Some(&facts),
                effective_dsh_bin(record.as_ref()),
            )?;
            // 结果落盘成功后才发现的事务目录才算"已经说清楚了"，顺序不能反。
            remove_journal(&journal)?;
            match other {
                // 原样返回非零退出码：调用方看到的失败原因不变。
                Ok(code) => Ok(code),
                Err(err) => Err(err),
            }
        }
        other => {
            let rollback_result = rollback(repo, &home, &journal);
            // 回滚成功时跑的是"切换前那一版"，版本取 journal 里 checkpoint 记下的 fromDshVersion；
            // 回滚失败时状态未定：既不写 effectiveDshBin，也不拿 DSH_BIN/PATH 上那个无关的全局版本
            // 冒充"已经恢复到的版本"。
            let to_dsh_version = match &rollback_result {
                Ok(()) => restored_version(record.as_ref(), dsh_bin.as_deref()),
                Err(_) => String::new(),
            };
            let to_app_commit = app_commit(repo);
            match rollback_result {
                Err(rb_err) => {
                    // 回滚失败：Profile 与事务快照都还在原地，绝不能说"已恢复到某个 commit"。
                    let facts = UpgradeFacts {
                        from_app_commit: from_app_commit.map(str::to_owned),
                        to_app_commit,
                        effective_app_commit: None,
                        cold_rebuild,
                    };
                    let summary = format!("升级失败且回滚失败：{rb_err}");
                    let _ = write_upgrade_result_with(
                        &home,
                        "failed",
                        &from_dsh_version,
                        &to_dsh_version,
                        &summary,
                        Some(&facts),
                        None,
                    );
                    return Err(rb_err);
                }
                Ok(()) => {
                    let facts = UpgradeFacts {
                        from_app_commit: from_app_commit.map(str::to_owned),
                        to_app_commit,
                        // 恢复出来的是"上一次升级确立的那个 commit"，不是本次的 from：
                        // 连续两次失败回滚时 from 已经跟着 repo HEAD 变了（git pull / --sync）。
                        effective_app_commit: previous_effective_app,
                        cold_rebuild,
                    };
                    let summary = match &other {
                        Ok(0) => "升级脚本缺少提交标记，已回滚到原安装".to_owned(),
                        Ok(code) => format!("升级失败（退出码 {code}），已回滚到原安装"),
                        Err(err) => format!("升级失败（{err}），已回滚到原安装"),
                    };
                    let _ = write_upgrade_result_with(
                        &home,
                        "rolled_back",
                        &from_dsh_version,
                        &to_dsh_version,
                        &summary,
                        Some(&facts),
                        None,
                    );
                    match other {
                        Ok(0) => Err("升级脚本缺少提交标记，已恢复原安装".into()),
                        result => result,
                    }
                }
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
    pub cold_rebuild: Option<Value>,
}

impl UpgradeFacts {
    fn fields(&self) -> Value {
        json!({
            "fromAppCommit": self.from_app_commit.as_deref(),
            "toAppCommit": self.to_app_commit.as_deref(),
            "effectiveAppCommit": self.effective_app_commit.as_deref(),
            "coldRebuild": self.cold_rebuild.clone().unwrap_or(Value::Null),
        })
    }
}

/// repo 的 HEAD。git 不可用（例如 tarball 安装）或不在仓库里时返回 None，不当作错误。
pub(crate) fn app_commit(repo: &Path) -> Option<String> {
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

/// 残留的"已提交"事务：Profile 已经是新内容，只差结果文件没落盘（提交与清理之间崩溃）。
/// 幂等补齐 upgrade-result.json（effectiveAppCommit = 事务里 commit 阶段记下的 HEAD），
/// 写成功后才清理事务目录；写失败就保留事务目录作为唯一依据并报错。
fn finish_committed(home: &Path, journal: &Path) -> Result<(), String> {
    let record = read_journal(journal)?.ok_or_else(|| "缺少升级回滚点".to_owned())?;
    let effective = record["appCommit"]
        .as_str()
        .filter(|commit| !commit.is_empty())
        .map(str::to_owned);
    let to_app_commit = record["repo"]
        .as_str()
        .and_then(|repo| app_commit(Path::new(repo)));
    let cold_rebuild = record
        .get("coldRebuild")
        .filter(|value| value.is_object())
        .cloned();
    // 版本同样只信 journal：残留事务里的 targetDshVersion/targetDshBin 是提交时核实过的，
    // 再去 probe(PATH) 可能读到另一个安装（隔离运行时与全局安装可以不是同一版本）。
    let to_dsh_version = committed_version(Some(&record), None);
    let from_dsh_version = record["fromDshVersion"].as_str().unwrap_or("");
    let facts = UpgradeFacts {
        // 补齐时已经无法知道这次升级从哪个 HEAD 开始：不猜，写 null。
        from_app_commit: None,
        to_app_commit,
        effective_app_commit: effective,
        cold_rebuild,
    };
    write_upgrade_result_with(
        home,
        "committed",
        from_dsh_version,
        &to_dsh_version,
        "升级完成（残留事务补齐结果）",
        Some(&facts),
        record["targetDshBin"].as_str(),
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
    let run_dir = home.join("run");
    fs::create_dir_all(&run_dir).map_err(|error| format!("无法准备运行目录：{error}"))?;
    let finished_at = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|error| error.to_string())?
        .as_millis() as u64;
    let log_path = env::var("DSH_ASSISTANT_UPGRADE_LOG").unwrap_or_default();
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

pub fn stage_runtime(args: &[OsString]) -> Result<(), String> {
    let [home, version] = args else {
        return Err("独立 DSH 发布参数无效".into());
    };
    let journal = journal_path()?;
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
    // 记进事务：回滚时只删"本次新建"的这一个目录，旧实例在用的 release 目录绝不动。
    //
    // 包管理器路径先 stage_runtime 再 checkpoint（checkpoint 要停服，暂存必须在停服之前完成），
    // 此时 state.json 还不存在：先写一份 staging 记录，checkpoint 会把 stagedRuntime 带进正式记录。
    let mut record = match read_journal(&journal)? {
        Some(record) => record,
        None => json!({ "phase": "staging" }),
    };
    record["stagedRuntime"] = json!(release.to_str().ok_or("无法编码隔离运行时路径")?);
    write_journal(&journal, &record)?;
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
    // repo / appCommit 一起落盘：冷重建要按 repo 复核"确实停稳"，rollback 之后也要能说清
    // 恢复出来的 Profile 是哪个应用 commit 的内容。
    let mut record = json!({ "phase": "stopping", "managed": managed, "running": running,
        "unit": unit.to_str().ok_or("无法编码用户单元路径")?, "unitExists": unit_exists,
        "repo": repo.to_str().ok_or("无法编码仓库路径")?,
        "appCommit": app_commit(Path::new(repo)),
        "fromDshVersion": declared_from_version(),
        "previousEffectiveAppCommit": previous_effective(home),
        "wait": wait.as_secs() });
    // stage_runtime 先于 checkpoint 执行时已把 stagedRuntime 写进 staging 记录：
    // 整段覆盖会把它丢掉，回滚就不知道本轮新建的是哪一份隔离运行时。
    if let Some(staged) = read_journal(&journal)? {
        if let Some(path) = staged["stagedRuntime"].as_str().filter(|path| !path.is_empty()) {
            record["stagedRuntime"] = json!(path);
        }
    }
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

pub fn commit(args: &[OsString]) -> Result<(), String> {
    let journal = journal_path()?;
    let mut record = read_journal(&journal)?.ok_or("缺少升级回滚点")?;
    if record["phase"] != "protected" {
        return Err("升级事务尚未进入可提交阶段".into());
    }
    // 提交前再记一次 HEAD：升级结果里的 effectiveAppCommit 就是它——repo 已同步的 commit
    // 与实际装进 Profile 的代码是否一致，靠这两个字段区分。
    if let Some(repo) = record["repo"].as_str() {
        record["appCommit"] = json!(app_commit(Path::new(repo)));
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

/// 回滚成功后的 toDshVersion：跑的是切换前那一版，取 checkpoint 记下的 fromDshVersion。
fn restored_version(record: Option<&Value>, dsh_bin: Option<&Path>) -> String {
    record
        .and_then(|value| value["fromDshVersion"].as_str())
        .filter(|version| !version.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| probe_dsh_version(dsh_bin))
}

/// 结果文件里的 effectiveDshBin：只有"确实切换过去了"才有值。
fn effective_dsh_bin(record: Option<&Value>) -> Option<&str> {
    record
        .and_then(|value| value["targetDshBin"].as_str())
        .filter(|bin| !bin.is_empty())
}

/// 冷重建第一步：把 profile 的 node_modules 整份移进事务目录。
///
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

fn rollback(repo: &Path, home: &Path, journal: &Path) -> Result<(), String> {
    let Some(mut record) = read_journal(journal)? else {
        return remove_journal(journal);
    };
    let phase = record["phase"].as_str().ok_or("升级恢复日志缺少阶段")?;
    if phase == "committed" {
        // 已提交：Profile 就是新内容，不能回滚。补齐结果文件后再清理（顺序不能反）。
        return finish_committed(home, journal);
    }
    if phase == "staging" {
        // 只有 stage_runtime 落过盘、还没 checkpoint：Profile 与服务从未被碰过，
        // 回滚只需要清掉本轮新建的隔离运行时。
        cleanup_staged_runtime(home, &record)?;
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
    if record["coldRebuild"].is_object() {
        // 冷重建后的 node_modules 是新装的：回滚一律用事务目录里的 previous-profile 离线恢复，
        // 不调 pnpm、不联网，恢复出来的旧 Profile 连 node_modules 一起回到升级前。
        println!("upgrade: 冷重建后回滚，用事务快照离线恢复 Profile 与 node_modules");
    }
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
    // 清理排在"旧服务已恢复运行 + 心跳正常"之后：它只是磁盘收尾，
    // 绝不能因为清理失败把已经跑起来的旧实例判成回滚尚未完成。
    cleanup_staged_runtime(home, &record)?;
    remove_journal(journal)
}

/// 回滚时清理本次新建的隔离运行时（stage_runtime 记进 journal 的 stagedRuntime）。
///
/// 只认 journal 记下的那一个目录，且必须直接位于 <home>/dsh-releases 下：旧实例正在用的
/// release 目录、以及任何被写坏的路径都不动（宁可留垃圾，也不能删错）。
///
/// 除"越界"这一条安全防护外，其余失败（父目录已不在、stat 出错、删除出错）只打印警告：
/// 清理是磁盘收尾，不能把已经恢复好的旧 Profile 与旧服务判成回滚失败。
fn cleanup_staged_runtime(home: &Path, record: &Value) -> Result<(), String> {
    let Some(staged) = record["stagedRuntime"].as_str().filter(|path| !path.is_empty()) else {
        return Ok(());
    };
    let staged = PathBuf::from(staged);
    let releases = home.join("dsh-releases");
    let inside = match (staged.parent().map(Path::canonicalize), releases.canonicalize()) {
        (Some(Ok(parent)), Ok(releases)) => parent == releases,
        // 父目录或 dsh-releases 已经不在（回滚前就没建成、已被清理、或路径读不出来）：
        // 没有可删的东西，也不该由清理阻断回滚。
        _ => {
            println!(
                "upgrade: 跳过隔离运行时清理（{} 不可用）：{}",
                releases.display(),
                staged.display()
            );
            return Ok(());
        }
    };
    if !inside {
        return Err(format!(
            "事务记录的隔离运行时不在 {} 下，拒绝清理：{}",
            releases.display(),
            staged.display()
        ));
    }
    match present(&staged) {
        Ok(true) => match fs::remove_dir_all(&staged) {
            Ok(()) => println!("upgrade: 已清理本次新建的隔离运行时 {}", staged.display()),
            // 清理失败不改变"回滚成功"的结论：Profile 已经恢复，残留目录只是磁盘垃圾。
            Err(error) => println!("upgrade: 无法清理隔离运行时 {}：{error}", staged.display()),
        },
        Ok(false) => {}
        Err(error) => println!("upgrade: 无法检查隔离运行时 {}：{error}", staged.display()),
    }
    Ok(())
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
    // 冷重建把旧 node_modules 移进了事务目录：显式先删这一项，提交/回滚都不留残留，
    // 也不会因为一棵大目录树让 remove_dir_all 的失败看起来像"事务还开着"。
    let stale = dir.join("stale-node-modules");
    if present(&stale)? {
        fs::remove_dir_all(&stale)
            .map_err(|error| format!("清理冷重建备份失败：{error}"))?;
    }
    fs::remove_dir_all(dir).map_err(|error| format!("清理升级恢复点失败：{error}"))?;
    sync_directory(dir.parent().ok_or("升级日志目录缺少父路径")?)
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
        assert_eq!(restored_version(Some(&record), None), "0.2.3-alpha.3");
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

    #[test]
    fn rollback_cleanup_touches_only_the_recorded_staged_runtime() {
        let base = env::temp_dir().join(format!("dsh-staged-cleanup-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let releases = base.join("dsh-releases");
        let previous = releases.join("npm-0.2.3-alpha.3-1");
        let fresh = releases.join("npm-0.2.3-alpha.4-2");
        for dir in [&previous, &fresh] {
            fs::create_dir_all(dir).unwrap();
            fs::write(dir.join("marker"), "x").unwrap();
        }
        cleanup_staged_runtime(&base, &json!({ "stagedRuntime": fresh.to_str().unwrap() })).unwrap();
        assert!(!fresh.exists(), "本次新建的隔离运行时必须被清理");
        assert!(previous.exists(), "旧实例在用的 release 目录不能动");

        let outside = base.join("elsewhere");
        fs::create_dir_all(&outside).unwrap();
        let bad = json!({ "stagedRuntime": outside.to_str().unwrap() });
        assert!(cleanup_staged_runtime(&base, &bad).is_err(), "dsh-releases 之外的路径一律拒绝清理");
        assert!(outside.exists());

        cleanup_staged_runtime(&base, &json!({})).unwrap();
        let _ = fs::remove_dir_all(&base);
    }
}
