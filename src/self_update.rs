use crate::{
    channel, home_dir,
    private_runtime::source::{Checkout, Source},
    upgrade_transaction,
};
use serde_json::Value;
use std::env;
use std::ffi::OsString;
use std::fs;
use std::os::unix::{fs::PermissionsExt, process::CommandExt};
use std::path::{Path, PathBuf};
use std::process::Command;

const HELP: &str = "\
用法：dsh-assistant self-update [--from-source|--from-release] [--bin-dir <目录>] [--repo-url <URL>] [--ref <分支>] [--home <数据根>]

更新 dsh-assistant CLI 本身（默认安装到 ~/.local/bin/dsh-assistant）。
  --from-release  从 GitHub Releases 下载匹配当前架构的预编译二进制，校验 --version 后原子替换
  --from-source   使用本地源码，或在独立临时目录拉取源码；不会同步助手实例的 repo 缓存
默认跟随实例通道。无匹配产物时从目标源码编译。";

#[derive(Clone, Copy, PartialEq, Eq)]
enum Mode {
    Auto,
    Release,
    Source,
}

pub fn run(explicit_repo: Option<&Path>, args: &[OsString]) -> Result<(), String> {
    let mut mode = Mode::Auto;
    let mut repo_url: Option<String> = None;
    let mut repo_ref: Option<String> = None;
    let mut home_args: Vec<OsString> = Vec::new();

    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        match arg.to_str() {
            Some("-h" | "--help") => {
                println!("{HELP}");
                return Ok(());
            }
            Some("--from-release") => {
                if mode == Mode::Source {
                    return Err("--from-release 与 --from-source 不能同时使用".into());
                }
                mode = Mode::Release;
            }
            Some("--from-source") => {
                if mode == Mode::Release {
                    return Err("--from-release 与 --from-source 不能同时使用".into());
                }
                mode = Mode::Source;
            }
            Some("--bin-dir") => {
                iter.next().ok_or("--bin-dir 需要目录路径")?;
            }
            Some(v) if v.starts_with("--bin-dir=") => {}
            Some("--repo-url") => {
                let value = iter
                    .next()
                    .filter(|v| !v.is_empty())
                    .ok_or("--repo-url 需要仓库地址")?;
                repo_url = Some(value.to_string_lossy().into_owned());
            }
            Some(text) if text.starts_with("--repo-url=") => {
                let value = text.strip_prefix("--repo-url=").unwrap_or("");
                if value.is_empty() {
                    return Err("--repo-url 需要仓库地址".into());
                }
                repo_url = Some(value.to_owned());
            }
            Some("--ref") => {
                let value = iter
                    .next()
                    .filter(|v| !v.is_empty())
                    .ok_or("--ref 需要分支或标签名")?;
                repo_ref = Some(value.to_string_lossy().into_owned());
            }
            Some(text) if text.starts_with("--ref=") => {
                let value = text.strip_prefix("--ref=").unwrap_or("");
                if value.is_empty() {
                    return Err("--ref 需要分支或标签名".into());
                }
                repo_ref = Some(value.to_owned());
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
            _ => {
                return Err(format!(
                    "未知 self-update 参数 {}。{HELP}",
                    arg.to_string_lossy()
                ));
            }
        }
    }

    let home = home_dir(&home_args)?;
    // Section 3 & 5.1: 未结事务期间不得覆盖正在负责恢复的 CLI。
    if crate::private_runtime::switch::has_pending_private_txn(&home)
        || crate::upgrade_transaction::require_clear_transaction(&home).is_err()
    {
        return Err("实例存在未结升级事务，禁止在恢复完成前执行 self-update 替换 CLI；请先执行 dsh-assistant upgrade --recover".into());
    }

    let dest = cli_path(args)?;
    let state = channel::load_state(&home)?;
    let url = repo_url
        .or_else(|| env::var("DSH_ASSISTANT_REPO_URL").ok())
        .unwrap_or(state.repo_url);
    let reference = repo_ref
        .or_else(|| env::var("DSH_ASSISTANT_REPO_REF").ok())
        .unwrap_or_else(|| "main".into());
    let source = match mode {
        Mode::Release => Source::Release { url, tag: None },
        Mode::Auto if state.channel == "stable" => Source::Release { url, tag: None },
        _ if explicit_repo.is_some() => {
            Source::Local(crate::repo_root(explicit_repo, &home)?.ok_or("缺少 CLI 源码")?)
        }
        _ if state.channel == "source" => Source::Local(channel::source_root()?),
        _ => Source::Git { url, reference },
    };
    let _lock = upgrade_transaction::UpgradeLock::acquire_exclusive(&home)?;
    upgrade_transaction::require_clear_transaction(&home)?;
    if let Source::Release { url, tag } = source {
        let mut bundle = channel::fetch_release_manifest(&url, tag.as_deref())?;
        if let (Some(asset), Some(version)) = (&bundle.cli_asset, &bundle.assistant_cli_version) {
            return install(&dest, version, Input::Download(asset));
        }
        let stage = channel::SourceStage::new()?;
        let root = channel::install_release_tarball(&stage.0, &mut bundle)?;
        return build(&root, &dest, &version(&root, bundle.assistant_cli_version)?);
    }
    let checkout = source.checkout()?;
    let target = version(&checkout.root, None)?;
    if mode == Mode::Auto {
        if let Some(asset) = checkout.dev_asset(&target) {
            return install(&dest, &target, Input::Download(&asset));
        }
    }
    build(&checkout.root, &dest, &target)
}

pub fn cli_path(args: &[OsString]) -> Result<PathBuf, String> {
    if args.iter().any(|v| v == "--bin-dir=")
        || (crate::has_flag(args, "--bin-dir") && crate::flag_value(args, "--bin-dir").is_none())
    {
        return Err("--bin-dir 需要目录".into());
    }
    let dir = match crate::flag_value(args, "--bin-dir") {
        Some(dir) => PathBuf::from(dir),
        None => PathBuf::from(
            env::var_os("HOME")
                .filter(|v| !v.is_empty())
                .ok_or("无法读取 HOME")?,
        )
        .join(".local/bin"),
    };
    Ok(dir.join("dsh-assistant"))
}

pub fn ensure_installed(args: &[OsString]) -> Result<(), String> {
    let dest = cli_path(args)?;
    if !dest.exists() {
        let exe = env::current_exe().map_err(|e| e.to_string())?;
        install(&dest, env!("CARGO_PKG_VERSION"), Input::File(&exe))?;
    }
    Ok(())
}

#[derive(Debug, Clone)]
pub struct Asset {
    url: String,
    sha: String,
}

// dev 只能复用同一仓库、同一提交和同一 CLI 版本的发布资产。
pub fn dev_asset(url: &str, commit: &str, version: &str) -> Option<Asset> {
    let bundle = channel::fetch_release_manifest(url, None).ok()?;
    if bundle.commit.as_deref() == Some(commit)
        && bundle.assistant_cli_version.as_deref() == Some(version)
    {
        bundle.cli_asset
    } else {
        None
    }
}

pub fn compatible_asset(manifest: &Value, assets: &[Value]) -> Option<Asset> {
    let arch = env::consts::ARCH;
    if env::consts::OS != "linux" || !matches!(arch, "x86_64" | "aarch64") {
        return None;
    }
    let entries = manifest["cliAssets"].as_array()?;
    entries.iter().find_map(|entry| {
        if entry["os"] != "linux" || entry["arch"] != arch {
            return None;
        }
        let sha = entry["sha256"].as_str()?;
        if sha.len() != 64 || !sha.bytes().all(|b| b.is_ascii_hexdigit()) {
            return None;
        }
        let name = entry["name"].as_str()?;
        let asset = assets.iter().find(|a| a["name"] == name)?;
        Some(Asset {
            url: asset["browser_download_url"].as_str()?.into(),
            sha: sha.to_ascii_lowercase(),
        })
    })
}

enum Input<'a> {
    File(&'a Path),
    Download(&'a Asset),
}

fn install(dest: &Path, version: &str, input: Input<'_>) -> Result<(), String> {
    let dir = dest.parent().ok_or("缺少 CLI 安装目录")?;
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let tmp = dir.join(format!(".dsh-assistant.{}.tmp", std::process::id()));
    fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&tmp)
        .map_err(|e| e.to_string())?;
    let result = (|| {
        match input {
            Input::File(path) => {
                fs::copy(path, &tmp).map_err(|e| e.to_string())?;
            }
            Input::Download(asset) => {
                let status = Command::new("curl")
                    .args(["-fsSL", "-o"])
                    .arg(&tmp)
                    .arg(&asset.url)
                    .status()
                    .map_err(|e| e.to_string())?;
                if !status.success() || channel::sha256_file(&tmp)? != asset.sha {
                    return Err("CLI 下载或 SHA256 校验失败".to_owned());
                }
            }
        }
        fs::set_permissions(&tmp, fs::Permissions::from_mode(0o755)).map_err(|e| e.to_string())?;
        let output = Command::new(&tmp)
            .arg("--version")
            .output()
            .map_err(|e| e.to_string())?;
        if !output.status.success()
            || String::from_utf8_lossy(&output.stdout).trim() != format!("dsh-assistant {version}")
        {
            return Err(format!("CLI 版本校验失败，期望 dsh-assistant {version}"));
        }
        let current_exe = env::current_exe()
            .ok()
            .map(|exe| exe.canonicalize().unwrap_or(exe));
        fs::rename(&tmp, dest).map_err(|e| e.to_string())?;
        eprintln!("已安装 dsh-assistant {version} 到 {}", dest.display());
        if let Some(exe) = shadowed_cli_path(current_exe.as_deref(), dest) {
            eprintln!(
                "提示：当前运行的 CLI 为 {}，请检查 PATH 顺序或移除旧副本",
                exe.display()
            );
        }
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(tmp);
    }
    result
}

fn build(root: &Path, dest: &Path, version: &str) -> Result<(), String> {
    let tools = rust_tools()?;
    let target = root.join("target");
    let status = Command::new(tools.cargo)
        .current_dir(root)
        .env("PATH", tools.path)
        .env("RUSTC", tools.rustc)
        .env("CARGO_TARGET_DIR", &target)
        .args(["build", "--release", "--locked"])
        .status()
        .map_err(|e| e.to_string())?;
    if !status.success() {
        return Err(format!("cargo build 失败（{status}）"));
    }
    install(
        dest,
        version,
        Input::File(&target.join("release/dsh-assistant")),
    )
}

fn version(root: &Path, declared: Option<String>) -> Result<String, String> {
    declared
        .or_else(|| read_cargo_toml_version(root))
        .ok_or_else(|| "无法确认目标 CLI 版本".into())
}

pub fn maybe_update_cli_and_exec(
    source: &Checkout,
    args: &[OsString],
    reentered: bool,
) -> Result<(), String> {
    let target = version(&source.root, source.cli_version.clone())?;
    if target == env!("CARGO_PKG_VERSION") {
        return Ok(());
    }
    if reentered {
        return Err(format!("重入后 CLI 版本仍不匹配，期望 {target}"));
    }
    let dest = cli_path(args)?;
    let dev = source.dev_asset(&target);
    if let Some(asset) = source.asset.as_ref().or(dev.as_ref()) {
        install(&dest, &target, Input::Download(asset))?;
    } else {
        build(&source.root, &dest, &target)?;
    }
    let error = Command::new(dest)
        .arg("upgrade")
        .args(args)
        .arg("--fixed-target")
        .arg(source.fixed_target(&target).to_string())
        .env("DSH_ASSISTANT_CLI_REEXECED", "1")
        .exec();
    Err(format!("无法重入新版 CLI：{error}"))
}

pub fn read_cargo_toml_version(repo: &Path) -> Option<String> {
    let text = fs::read_to_string(repo.join("Cargo.toml")).ok()?;
    cargo_version(&text)
}

pub(crate) fn cargo_version(text: &str) -> Option<String> {
    let mut in_package = false;
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with('[') && trimmed.ends_with(']') {
            in_package = trimmed == "[package]";
            continue;
        }
        if !in_package {
            continue;
        }
        if let Some(rest) = trimmed.strip_prefix("version") {
            let rest = rest.trim_start();
            if let Some(val) = rest.strip_prefix('=') {
                let val = val.trim().trim_matches('"').trim_matches('\'');
                if !val.is_empty() {
                    return Some(val.to_owned());
                }
            }
        }
    }
    None
}

pub(crate) struct RustTools {
    cargo: PathBuf,
    rustc: PathBuf,
    path: OsString,
}

// 不 canonicalize：rustup 靠启动时的文件名选择 cargo 或 rustc。
fn probe_tool(tool: &Path, path: &OsString) -> Result<(), &'static str> {
    use std::process::Stdio;
    use std::time::{Duration, Instant};
    let mut child = Command::new(tool)
        .arg("--version")
        .env("PATH", path)
        .env("RUSTUP_AUTO_INSTALL", "0")
        .env("CARGO_NET_OFFLINE", "true")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| "Rust 工具不可执行，请检查路径与权限")?;
    let start = Instant::now();
    loop {
        if let Ok(Some(status)) = child.try_wait() {
            return if status.success() {
                Ok(())
            } else {
                Err("Rust 工具链不可用，请检查 rustup 默认工具链")
            };
        }
        if start.elapsed() >= Duration::from_secs(4) {
            let _ = child.kill();
            let _ = child.wait();
            return Err("Rust 工具链版本检查超时");
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

pub(crate) fn rust_tools() -> Result<RustTools, &'static str> {
    let mut dirs: Vec<_> = env::split_paths(&env::var_os("PATH").unwrap_or_default())
        .filter(|p| p.is_absolute())
        .collect();
    for (key, suffix) in [("CARGO_HOME", "bin"), ("HOME", ".cargo/bin")] {
        if let Some(root) = env::var_os(key)
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
        {
            let dir = root.join(suffix);
            if !dirs.contains(&dir) {
                dirs.push(dir);
            }
        }
    }
    let find = |name: &str| {
        dirs.iter().map(|d| d.join(name)).find(|p| {
            p.metadata()
                .is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
        })
    };
    let cargo =
        find("cargo").ok_or("找不到可执行的 Cargo，请检查 PATH、CARGO_HOME 或用户 .cargo/bin")?;
    let rustc = env::var_os("RUSTC")
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .or_else(|| find("rustc"))
        .ok_or("找不到 rustc，请检查 Rust 工具链")?;
    let path = env::join_paths(&dirs).map_err(|_| "Rust 工具目录无效")?;
    probe_tool(&cargo, &path)?;
    probe_tool(&rustc, &path)?;
    Ok(RustTools { cargo, rustc, path })
}

pub(crate) fn update_method(kind: &str, target: Option<&str>, current: &str) -> &'static str {
    match (kind, target) {
        (_, Some(v)) if v == current => "none",
        ("release", Some(_)) => "release",
        ("git" | "local", Some(_)) => "source",
        _ => "unknown",
    }
}

fn shadowed_cli_path(current_exe: Option<&Path>, dest: &Path) -> Option<PathBuf> {
    let exe = current_exe?;
    let exe = exe.canonicalize().unwrap_or_else(|_| exe.to_path_buf());
    let installed = dest.canonicalize().unwrap_or_else(|_| dest.to_path_buf());
    (exe != installed).then_some(exe)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn asset_requires_platform_and_digest() {
        let assets = [serde_json::json!({"name":"cli","browser_download_url":"file:///cli"})];
        let mut manifest = serde_json::json!({"cliAssets":[{"os":"linux","arch":env::consts::ARCH,
            "name":"cli","sha256":"0".repeat(64)}]});
        assert!(compatible_asset(&manifest, &assets).is_some());
        manifest["cliAssets"][0]["sha256"] = "bad".into();
        assert!(compatible_asset(&manifest, &assets).is_none());
        manifest["cliAssets"][0]["sha256"] = "0".repeat(64).into();
        manifest["cliAssets"][0]["arch"] = "unknown".into();
        assert!(compatible_asset(&manifest, &assets).is_none());
    }

    #[test]
    fn shadowed_cli_path_handles_same_symlink_and_different_paths() {
        let dir = env::temp_dir().join(format!("dsh-self-update-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let dest = dir.join("dsh-assistant");
        let other = dir.join("other-dsh-assistant");
        let link = dir.join("link-dsh-assistant");
        fs::write(&dest, b"new").unwrap();
        fs::write(&other, b"old").unwrap();
        std::os::unix::fs::symlink(&dest, &link).unwrap();

        assert_eq!(shadowed_cli_path(Some(&dest), &dest), None);
        assert_eq!(shadowed_cli_path(Some(&link), &dest), None);
        assert_eq!(
            shadowed_cli_path(Some(&other), &dest),
            Some(other.canonicalize().unwrap())
        );
        assert_eq!(shadowed_cli_path(None, &dest), None);

        let _ = fs::remove_dir_all(&dir);
    }
}
