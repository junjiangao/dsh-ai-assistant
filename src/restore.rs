use crate::{home_dir, repo_root};
use std::env;
use std::ffi::OsString;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Component, Path, PathBuf};
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};

const HELP: &str = "\
用法：dsh-assistant restore --input <归档.tar.gz> [--home <数据根>] [--include-env] [--no-systemd] [--link] [--force]

从备份归档恢复助手实例：校验归档无路径穿越，获取目标 host.pid 锁，解包 data/，
可选按 0600 恢复 config/env（默认不覆盖已有 env，传 --force 才覆盖），移开旧 pnpm-lock.yaml，
并调用 deploy/install.sh --local 重建 Profile 依赖。";

pub fn run(explicit_repo: Option<&Path>, args: &[OsString]) -> Result<(), String> {
    let mut input: Option<PathBuf> = None;
    let mut home_args: Vec<OsString> = Vec::new();
    let mut include_env = false;
    let mut no_systemd = false;
    let mut link = false;
    let mut force = false;

    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        match arg.to_str() {
            Some("-h" | "--help") => {
                println!("{HELP}");
                return Ok(());
            }
            Some("--input" | "-i") => {
                let value = iter
                    .next()
                    .filter(|v| !v.is_empty())
                    .ok_or("--input 需要归档路径")?;
                input = Some(PathBuf::from(value));
            }
            Some(text) if text.starts_with("--input=") => {
                let value = text.strip_prefix("--input=").unwrap_or("");
                if value.is_empty() {
                    return Err("--input 需要归档路径".into());
                }
                input = Some(PathBuf::from(value));
            }
            Some("--home") => {
                let value = iter
                    .next()
                    .filter(|v| !v.is_empty())
                    .ok_or("--home 需要目录路径")?;
                home_args.push(arg.clone());
                home_args.push(value.clone());
            }
            Some(text) if text.starts_with("--home=") => {
                home_args.push(arg.clone());
            }
            Some("--include-env") => include_env = true,
            Some("--no-systemd") => no_systemd = true,
            Some("--link") => link = true,
            Some("--force") => force = true,
            _ => {
                return Err(format!(
                    "未知 restore 参数 {}。{HELP}",
                    arg.to_string_lossy()
                ));
            }
        }
    }

    let input = input.ok_or_else(|| format!("缺少 --input 参数。{HELP}"))?;
    let archive_meta = fs::metadata(&input)
        .map_err(|error| format!("无法读取备份归档 {}：{error}", input.display()))?;
    if !archive_meta.is_file() {
        return Err(format!("备份归档 {} 必须是普通文件", input.display()));
    }
    let archive = input
        .canonicalize()
        .map_err(|error| format!("无法解析备份归档 {}：{error}", input.display()))?;

    let entries = inspect_archive(&archive)?;
    let has_data = entries
        .iter()
        .any(|e| e == "data" || e == "data/" || e.starts_with("data/"));
    if !has_data {
        return Err(format!("归档 {} 中缺少 data/ 目录", archive.display()));
    }
    let has_env = entries.iter().any(|e| e == "config/env");
    if include_env && !has_env {
        return Err(format!("归档 {} 中不包含 config/env", archive.display()));
    }
    if entries.iter().any(|e| e == "backup-meta.json") {
        if let Some(meta) = read_backup_meta(&archive) {
            let meta_os = meta["platform"]["os"].as_str();
            let meta_arch = meta["platform"]["arch"].as_str();
            if meta_os.is_some_and(|o| o != env::consts::OS)
                || meta_arch.is_some_and(|a| a != env::consts::ARCH)
            {
                eprintln!(
                    "dsh-assistant: 提示：备份来自 {:?}/{:?}，当前主机为 {}/{}；跨主机恢复后请复核绝对路径、工作区与账号归属，恢复不会自动启动服务。",
                    meta_os, meta_arch, env::consts::OS, env::consts::ARCH
                );
            }
        }
    }

    let home = home_dir(&home_args)?;
    let managed = entries.iter().any(|e| e == "backup-meta.json")
        && read_backup_meta(&archive).is_some_and(|m| m["managed"] == true);
    if managed
        && (link
            || home.join("profiles/assistant").exists()
            || home.join("repo").symlink_metadata().is_ok()
            || crate::private_runtime::resolver::is_managed_instance(&home))
    {
        return Err("受管备份只能恢复到独立的新数据根，不支持 link:".into());
    }
    let repo = repo_root(explicit_repo, &home)?.ok_or_else(|| {
        "请在项目 checkout 中运行，或用 --repo 指定项目路径（用于执行 deploy/install.sh）"
            .to_owned()
    })?;

    crate::require_native_checkout(&repo)?;

    let env_target = if include_env {
        let dir = config_dir()?;
        let path = dir.join("env");
        if path.symlink_metadata().is_ok() && !force {
            return Err(format!(
                "配置文件 {} 已存在，如需覆盖请传入 --force",
                path.display()
            ));
        }
        Some((dir, path))
    } else {
        None
    };

    // 准备目标数据根并获取 host.pid 独占锁
    let run_dir = home.join("run");
    fs::create_dir_all(&run_dir)
        .map_err(|error| format!("无法准备目标运行目录 {}：{error}", run_dir.display()))?;
    let _offline = crate::upgrade_transaction::UpgradeLock::for_offline_data(&home)?;
    let lock_path = run_dir.join("host.pid");
    let mut lock = match PidLock::new(&lock_path) {
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
            return Err(format!(
                "PID 锁已存在（{}），请先停止目标实例并确认锁已释放",
                lock_path.display()
            ));
        }
        result => {
            result.map_err(|error| format!("无法创建 PID 锁 {}：{error}", lock_path.display()))?
        }
    };
    writeln!(lock.file, "{}", std::process::id())
        .map_err(|error| format!("无法写入 PID 锁 {}：{error}", lock_path.display()))?;

    // 解包 data/ 到目标数据根
    let extract_status = Command::new("tar")
        .env_remove("TAR_OPTIONS")
        .env_remove("GZIP")
        .args(["--extract", "--gzip", "--file"])
        .arg(&archive)
        .args(["--strip-components=1", "-C"])
        .arg(&home)
        // 恢复 DSH 数据，不携带已退役的入口、配对记录或本地授权。
        .args([
            "--anchored",
            "--exclude=data/devices",
            "--exclude=data/im-gateway",
            "--exclude=data/channels",
        ])
        .arg("data")
        .status()
        .map_err(|error| format!("无法启动 tar：{error}"))?;
    if !extract_status.success() {
        return Err(format!("tar 解包 data/ 失败（{extract_status}）"));
    }

    // 可选恢复 config/env（0600 原子写入）
    if let Some((dir, env_path)) = env_target {
        restore_env_file(&archive, &dir, &env_path)?;
    }

    // 移开旧 pnpm-lock.yaml，避免跨环境/版本重建依赖时锁文件冲突
    let lockfile = home.join("profiles/assistant/pnpm-lock.yaml");
    if lockfile.symlink_metadata().is_ok() {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|error| format!("无法读取系统时间：{error}"))?
            .as_secs();
        let backup_lock = home.join(format!(
            "profiles/assistant/pnpm-lock.yaml.pre-restore-{stamp}"
        ));
        fs::rename(&lockfile, &backup_lock)
            .map_err(|error| format!("无法移开旧 {}：{error}", lockfile.display()))?;
    }

    if managed {
        let meta = read_backup_meta(&archive).ok_or("缺少受管备份清单")?;
        let bundle = meta["manifest"]["profile"]["bundle"]
            .as_str()
            .ok_or("缺少原组合")?;
        let mut args = vec![OsString::from("--bundle"), OsString::from(bundle)];
        if no_systemd {
            args.push("--no-systemd".into());
        }
        crate::private_runtime::bootstrap::install(
            &home,
            crate::private_runtime::source::Source::Local(repo),
            &args,
            true,
        )?;
        println!("已恢复受管部署，请复核工作区和账号归属后再启动");
        return Ok(());
    }
    // 调用 deploy/install.sh --local --home <target> 重建 Profile 依赖
    let mut install = Command::new("bash");
    install
        .arg(repo.join("deploy/install.sh"))
        .arg("--local")
        .arg("--home")
        .arg(&home);
    if no_systemd {
        install.arg("--no-systemd");
    }
    if link {
        install.arg("--link");
    }
    let status = install
        .status()
        .map_err(|error| format!("无法启动 deploy/install.sh：{error}"))?;
    if !status.success() {
        // 备份归档不记录助手/DSH 版本，重建用的是"当前 checkout"的基线：拿新 checkout 恢复旧备份
        // 会被 install.sh 的版本门禁挡下，这时必须换回与备份同版本的旧 checkout。
        // 提示里的重跑命令必须带上本次实际用的开关，否则照着跑会换一种安装模式再失败一次。
        let no_systemd_hint = if no_systemd { " --no-systemd" } else { "" };
        let link_hint = if link { " --link" } else { "" };
        return Err(format!(
            "deploy/install.sh 重建 Profile 失败（{status}）\n             提示：restore 不记录也不回放助手/DSH 版本，重建用的是当前 checkout（{}）的基线。\n             若是 DSH 版本不匹配，请换到与备份同版本的旧 checkout 重跑：\n               DSH_BIN=<旧版 dsh> dsh-assistant --repo <旧版 checkout> restore --input {} --home {}{}{}",
            repo.display(),
            archive.display(),
            home.display(),
            no_systemd_hint,
            link_hint
        ));
    }

    println!("恢复完成：{}", home.display());
    Ok(())
}

fn inspect_archive(archive: &Path) -> Result<Vec<String>, String> {
    let output = Command::new("tar")
        .env_remove("TAR_OPTIONS")
        .env_remove("GZIP")
        .args(["--list", "--gzip", "--file"])
        .arg(archive)
        .output()
        .map_err(|error| format!("无法启动 tar 校验归档：{error}"))?;
    if !output.status.success() {
        return Err(format!(
            "无法读取归档 {}：{}",
            archive.display(),
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let mut entries = Vec::new();
    for line in stdout.lines() {
        let entry = line.trim();
        if entry.is_empty() {
            continue;
        }
        validate_archive_entry(entry)?;
        entries.push(entry.to_owned());
    }
    Ok(entries)
}

fn validate_archive_entry(entry: &str) -> Result<(), String> {
    if entry.starts_with('/') {
        return Err(format!("归档包含不安全的绝对路径条目：{entry}"));
    }
    for component in Path::new(entry).components() {
        match component {
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(format!("归档包含不安全的路径穿越条目：{entry}"));
            }
            _ => {}
        }
    }
    Ok(())
}

fn read_backup_meta(archive: &Path) -> Option<serde_json::Value> {
    let output = Command::new("tar")
        .env_remove("TAR_OPTIONS")
        .env_remove("GZIP")
        .args(["--extract", "--gzip", "--to-stdout", "--file"])
        .arg(archive)
        .arg("backup-meta.json")
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    serde_json::from_slice(&output.stdout).ok()
}

fn restore_env_file(archive: &Path, config_dir: &Path, env_path: &Path) -> Result<(), String> {
    let output = Command::new("tar")
        .env_remove("TAR_OPTIONS")
        .env_remove("GZIP")
        .args(["--extract", "--gzip", "--to-stdout", "--file"])
        .arg(archive)
        .arg("config/env")
        .output()
        .map_err(|error| format!("无法从归档提取 config/env：{error}"))?;
    if !output.status.success() {
        return Err(format!(
            "提取 config/env 失败：{}",
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    fs::create_dir_all(config_dir)
        .map_err(|error| format!("无法创建配置目录 {}：{error}", config_dir.display()))?;
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|error| format!("无法读取系统时间：{error}"))?
        .as_nanos();
    let tmp = config_dir.join(format!(".env.restore-{}-{stamp}.tmp", std::process::id()));
    let write_res = (|| -> io::Result<()> {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&tmp)?;
        file.write_all(&output.stdout)?;
        file.sync_all()?;
        fs::rename(&tmp, env_path)?;
        File::open(config_dir)?.sync_all()
    })();
    if let Err(error) = write_res {
        let _ = fs::remove_file(&tmp);
        return Err(format!("写入配置文件 {} 失败：{error}", env_path.display()));
    }
    Ok(())
}

fn config_dir() -> Result<PathBuf, String> {
    if let Some(dir) = env::var_os("ASSISTANT_CONFIG_DIR").filter(|v| !v.is_empty()) {
        return Ok(PathBuf::from(dir));
    }
    let user_home = env::var_os("HOME")
        .filter(|v| !v.is_empty())
        .ok_or("无法读取 HOME")?;
    Ok(PathBuf::from(user_home).join(".config/dsh-assistant"))
}

struct PidLock {
    path: PathBuf,
    file: File,
}

impl PidLock {
    fn new(path: &Path) -> io::Result<Self> {
        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(path)?;
        Ok(Self {
            path: path.to_path_buf(),
            file,
        })
    }
}

impl Drop for PidLock {
    fn drop(&mut self) {
        if let (Ok(current), Ok(owned)) = (self.path.symlink_metadata(), self.file.metadata()) {
            if current.dev() == owned.dev() && current.ino() == owned.ino() {
                let _ = fs::remove_file(&self.path);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_unsafe_archive_entries() {
        assert!(validate_archive_entry("data/memory/MEMORY.md").is_ok());
        assert!(validate_archive_entry("config/env").is_ok());
        assert!(validate_archive_entry("/etc/passwd").is_err());
        assert!(validate_archive_entry("../escape").is_err());
        assert!(validate_archive_entry("data/../../escape").is_err());
    }
}
