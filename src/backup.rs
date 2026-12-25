use std::env;
use std::ffi::OsString;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{SystemTime, UNIX_EPOCH};

const HELP: &str =
    "用法：dsh-assistant backup --output <文件.tar.gz> [--home <数据根>] [--include-env] [--offline-bundle]";

pub fn run(args: &[OsString]) -> Result<(), String> {
    let mut home = nonempty_env("ASSISTANT_HOME");
    let mut output = None;
    let mut include_env = false;
    let mut offline_bundle = false;
    let mut args = args.iter();
    while let Some(arg) = args.next() {
        match arg.to_str() {
            Some("--help" | "-h") => {
                println!("{HELP}");
                return Ok(());
            }
            Some("--home") => home = Some(path_arg(args.next(), "--home")?),
            Some("--output" | "-o") => output = Some(path_arg(args.next(), "--output")?),
            Some("--include-env") => include_env = true,
            Some("--offline-bundle") => offline_bundle = true,
            _ => return Err(format!("未知备份参数 {}。{HELP}", arg.to_string_lossy())),
        }
    }
    let output = output.ok_or_else(|| HELP.to_owned())?;
    let home = home
        .map(Ok)
        .unwrap_or_else(|| user_home().map(|path| path.join(".dsh-assistant")))?;
    let config = if include_env {
        let dir = nonempty_env("ASSISTANT_CONFIG_DIR")
            .map(Ok)
            .unwrap_or_else(|| user_home().map(|path| path.join(".config/dsh-assistant")))?;
        let path = dir.join("env");
        let metadata = fs::symlink_metadata(&path).map_err(|error| path_error(&path, error))?;
        if !metadata.is_file() {
            return Err(format!("配置文件 {} 必须是普通文件", path.display()));
        }
        Some(
            dir.canonicalize()
                .map_err(|error| path_error(&dir, error))?,
        )
    } else {
        None
    };
    let output = create_backup(&home, &output, config.as_deref(), offline_bundle, false)?;
    println!("备份完成：{}", output.display());
    Ok(())
}

fn path_arg(value: Option<&OsString>, flag: &str) -> Result<PathBuf, String> {
    value
        .filter(|arg| !arg.is_empty() && !arg.as_encoded_bytes().starts_with(b"--"))
        .map(PathBuf::from)
        .ok_or_else(|| format!("{flag} 需要路径"))
}

fn nonempty_env(name: &str) -> Option<PathBuf> {
    env::var_os(name)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

fn user_home() -> Result<PathBuf, String> {
    nonempty_env("HOME").ok_or_else(|| "无法读取 HOME，请用 --home 指定数据根".into())
}

pub(crate) fn adoption_backup(home: &Path, output: &Path) -> Result<PathBuf, String> {
    create_backup(home, output, None, false, true)
}

fn create_backup(
    home: &Path,
    output: &Path,
    config_dir: Option<&Path>,
    offline_bundle: bool,
    locked: bool,
) -> Result<PathBuf, String> {
    let home = home
        .canonicalize()
        .map_err(|error| path_error(home, error))?;
    if !home.is_dir() || !home.join("profiles/assistant").is_dir() {
        return Err(format!("{} 缺少 profiles/assistant", home.display()));
    }
    let name = output
        .file_name()
        .ok_or_else(|| format!("无效的备份文件路径 {}", output.display()))?;
    let parent = output
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let parent = parent
        .canonicalize()
        .map_err(|error| path_error(parent, error))?;
    if parent.starts_with(&home) {
        return Err("备份文件必须位于数据根外".into());
    }
    let output = parent.join(name);
    if output.symlink_metadata().is_ok() {
        return Err(format!("备份文件已存在：{}", output.display()));
    }

    // 现有 DSH 插件也以独占创建 host.pid 为准。归档期间占用同一锁，阻止该实例启动。
    let run_dir = home.join("run");
    fs::create_dir_all(&run_dir).map_err(|error| path_error(&run_dir, error))?;
    let _offline = (!locked)
        .then(|| crate::upgrade_transaction::UpgradeLock::for_offline_data(&home))
        .transpose()?;
    let lock_path = run_dir.join("host.pid");
    let mut lock = match CreatedFile::new(&lock_path) {
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
            return Err(format!(
                "PID 锁已存在（{}），请先停止实例并确认锁已释放",
                lock_path.display()
            ));
        }
        result => result.map_err(|error| path_error(&lock_path, error))?,
    };
    writeln!(lock.file, "{}", std::process::id()).map_err(|error| path_error(&lock_path, error))?;

    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|error| format!("无法读取系统时间：{error}"))?
        .as_nanos();
    let temporary = parent.join(format!(".dsh-assistant-{}-{stamp}.tmp", std::process::id()));
    let archive = CreatedFile::new(&temporary).map_err(|error| path_error(&temporary, error))?;
    let stream = archive
        .file
        .try_clone()
        .map_err(|error| path_error(&temporary, error))?;
    let meta_file = parent.join(format!(
        ".dsh-assistant-meta-{}-{stamp}.json",
        std::process::id()
    ));
    let backup_meta = build_backup_metadata(&home, offline_bundle);
    let _meta_guard =
        CreatedFile::new(&meta_file).map_err(|error| path_error(&meta_file, error))?;
    fs::write(
        &meta_file,
        serde_json::to_vec_pretty(&backup_meta).map_err(|e| e.to_string())?,
    )
    .map_err(|error| path_error(&meta_file, error))?;
    let meta_name = meta_file
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or("无效的元数据临时文件名")?;

    let mut tar = Command::new("tar");
    tar.env_remove("TAR_OPTIONS").env_remove("GZIP").args([
        "--create",
        "--gzip",
        "--file=-",
        "--hard-dereference",
        "--anchored",
        "--exclude=./run",
        // 只归档当前助手与 DSH 的数据，不迁移旧的设备授权。
        "--exclude=./devices",
        "--exclude=./channels",
        "--exclude=./backups",
        "--exclude=./dsh-releases",
        // 助手版本与代码缓存由升级事务维护，不属于业务数据归档。
        "--exclude=./assistant-releases",
        "--exclude=./repo",
        "--exclude=./.repo-before-*",
        "--exclude=./im-gateway",
        "--exclude=./staging",
        "--exclude=./quarantine",
        "--exclude=./rollback",
        "--exclude=./profiles/*/node_modules",
        "--exclude=./sessions/*/session.lock",
    ]);
    if !offline_bundle {
        tar.args(["--exclude=./runtimes", "--exclude=./releases"]);
    }
    tar.arg(format!(
        r"--transform=flags=r;s|^\./|data/|;s|^\.$|data|;s|^env$|config/env|;s|^{meta_name}$|backup-meta.json|"
    ));
    tar.arg("-C").arg(&home).arg(".");
    tar.arg("-C").arg(&parent).arg(meta_name);
    if let Some(config_dir) = config_dir {
        tar.arg("-C").arg(config_dir).arg("env");
    }
    let status = tar
        .stdout(Stdio::from(stream))
        .status()
        .map_err(|error| format!("无法启动 tar：{error}"))?;
    if !status.success() {
        return Err(format!("tar 归档失败（{status}）"));
    }
    archive
        .file
        .sync_all()
        .map_err(|error| path_error(&temporary, error))?;
    // 原子发布，保留并发创建的同名备份。
    fs::hard_link(&temporary, &output).map_err(|error| path_error(&output, error))?;
    Ok(output)
}

struct CreatedFile {
    path: PathBuf,
    file: File,
}

impl CreatedFile {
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

impl Drop for CreatedFile {
    fn drop(&mut self) {
        if let (Ok(current), Ok(owned)) = (self.path.symlink_metadata(), self.file.metadata()) {
            if current.dev() == owned.dev() && current.ino() == owned.ino() {
                let _ = fs::remove_file(&self.path);
            }
        }
    }
}

fn path_error(path: &Path, error: io::Error) -> String {
    format!("{}：{error}", path.display())
}

fn build_backup_metadata(home: &Path, offline_bundle: bool) -> serde_json::Value {
    use crate::private_runtime::{model::ActivePointer, resolver};
    let active = ActivePointer::load(home).ok().flatten();
    let resolved = resolver::resolve_managed_runtime(home, None).ok();
    serde_json::json!({
        "schemaVersion": 1,
        "offlineBundle": offline_bundle,
        "platform": {
            "os": std::env::consts::OS,
            "arch": std::env::consts::ARCH,
        },
        "managed": active.is_some(),
        "generationId": active.as_ref().map(|a| a.generation_id.clone()),
        "manifestDigest": active.as_ref().map(|a| a.manifest_digest.clone()),
        "dshVersion": resolved.as_ref().map(|r| r.runtime.version.clone()),
        "runtimeId": resolved.as_ref().map(|r| r.runtime.runtime_id.clone()),
        "runtimeLockDigest": resolved.as_ref().map(|r| r.runtime.lock_digest.clone()),
        "nodeAbi": resolved.as_ref().map(|r| r.runtime.node_abi.clone()),
        "manifest": resolved.as_ref().map(|r| r.manifest.clone()),
    })
}
