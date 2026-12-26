use crate::{
    home_dir, is_checkout, repo_root, sync_repo_cache, DEFAULT_REPO_REF, DEFAULT_REPO_URL,
};
use serde_json::Value;
use std::env;
use std::ffi::OsString;
use std::fs;
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};

const HELP: &str = "\
用法：dsh-assistant self-update [--from-source|--from-release] [--bin-dir <目录>] [--repo-url <URL>] [--ref <分支>] [--home <数据根>]

更新 dsh-assistant CLI 本身（默认安装到 ~/.local/bin/dsh-assistant）。
  --from-release  从 GitHub Releases 下载匹配当前架构的预编译二进制，校验 --version 后原子替换
  --from-source   使用本地源码，或在独立临时目录拉取源码；不会同步助手实例的 repo 缓存
默认优先检查 Release，若无匹配产物则自动回退到 --from-source。";

#[derive(Clone, Copy, PartialEq, Eq)]
enum Mode {
    Auto,
    Release,
    Source,
}

pub fn run(explicit_repo: Option<&Path>, args: &[OsString]) -> Result<(), String> {
    let mut mode = Mode::Auto;
    let mut bin_dir: Option<PathBuf> = None;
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
                let value = iter
                    .next()
                    .filter(|v| !v.is_empty())
                    .ok_or("--bin-dir 需要目录路径")?;
                bin_dir = Some(PathBuf::from(value));
            }
            Some(text) if text.starts_with("--bin-dir=") => {
                let value = text.strip_prefix("--bin-dir=").unwrap_or("");
                if value.is_empty() {
                    return Err("--bin-dir 需要目录路径".into());
                }
                bin_dir = Some(PathBuf::from(value));
            }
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
        || home.join("run/upgrade-transaction/journal.json").is_file()
    {
        return Err("实例存在未结升级事务，禁止在恢复完成前执行 self-update 替换 CLI；请先执行 dsh-assistant upgrade --recover".into());
    }

    let bin_dir = match bin_dir {
        Some(dir) => dir,
        None => {
            let user_home = env::var_os("HOME")
                .filter(|v| !v.is_empty())
                .ok_or("无法读取 HOME，请用 --bin-dir 指定安装目录")?;
            PathBuf::from(user_home).join(".local/bin")
        }
    };
    let effective_url = repo_url
        .clone()
        .or_else(|| {
            env::var("DSH_ASSISTANT_REPO_URL")
                .ok()
                .filter(|v| !v.is_empty())
        })
        .unwrap_or_else(|| DEFAULT_REPO_URL.to_owned());
    let effective_ref = repo_ref
        .clone()
        .or_else(|| {
            env::var("DSH_ASSISTANT_REPO_REF")
                .ok()
                .filter(|v| !v.is_empty())
        })
        .unwrap_or_else(|| DEFAULT_REPO_REF.to_owned());

    match mode {
        Mode::Release => update_from_release(&home, &bin_dir, &effective_url),
        Mode::Source => update_from_source(
            explicit_repo,
            &home,
            &bin_dir,
            &effective_url,
            &effective_ref,
            repo_url.is_some() || repo_ref.is_some(),
        ),
        Mode::Auto => match try_find_release_asset(&effective_url) {
            Ok(Some(asset_url)) => install_release_asset(&home, &bin_dir, &asset_url),
            Ok(None) | Err(_) => {
                eprintln!("dsh-assistant: 未找到匹配的 GitHub Release 产物，回退到 --from-source");
                update_from_source(
                    explicit_repo,
                    &home,
                    &bin_dir,
                    &effective_url,
                    &effective_ref,
                    repo_url.is_some() || repo_ref.is_some(),
                )
            }
        },
    }
}

fn update_from_release(home: &Path, bin_dir: &Path, repo_url: &str) -> Result<(), String> {
    let asset_url = try_find_release_asset(repo_url)?.ok_or_else(|| {
        format!(
            "当前仓库没有匹配本机架构（{}）的 Release 预编译产物，请改用 dsh-assistant self-update --from-source",
            env::consts::ARCH
        )
    })?;
    install_release_asset(home, bin_dir, &asset_url)
}

fn try_find_release_asset(repo_url: &str) -> Result<Option<String>, String> {
    let api_url = if let Some(override_url) = env::var("DSH_ASSISTANT_RELEASE_API_URL")
        .ok()
        .filter(|v| !v.is_empty())
    {
        override_url
    } else {
        let slug = github_slug(repo_url).ok_or_else(|| {
            format!("无法从 {repo_url} 解析 GitHub 仓库路径，请改用 --from-source")
        })?;
        format!("https://api.github.com/repos/{slug}/releases/latest")
    };

    let output = Command::new("curl")
        .args([
            "-fsSL",
            "-H",
            "Accept: application/vnd.github+json",
            "-H",
            "User-Agent: dsh-assistant",
            &api_url,
        ])
        .output()
        .map_err(|error| format!("无法启动 curl 查询 Release：{error}"))?;
    if !output.status.success() {
        return Ok(None);
    }

    let json: Value = serde_json::from_slice(&output.stdout)
        .map_err(|error| format!("无法解析 Release JSON：{error}"))?;
    Ok(select_release_asset(&json, env::consts::OS, env::consts::ARCH))
}

fn select_release_asset(release: &Value, os: &str, arch: &str) -> Option<String> {
    let assets = release.get("assets")?.as_array()?;
    let arch_aliases: &[&str] = match arch {
        "x86_64" => &["x86_64", "amd64"],
        "aarch64" => &["aarch64", "arm64"],
        other => &[other],
    };
    for asset in assets {
        let name = asset.get("name")?.as_str()?;
        let lower = name.to_ascii_lowercase();
        if !lower.contains("dsh-assistant") {
            continue;
        }
        if lower.ends_with(".sha256")
            || lower.ends_with(".sha512")
            || lower.ends_with(".sig")
            || lower.ends_with(".asc")
            || lower.ends_with(".txt")
        {
            continue;
        }
        if !lower.contains(os) {
            continue;
        }
        if !arch_aliases.iter().any(|alias| lower.contains(alias)) {
            continue;
        }
        if let Some(url) = asset.get("browser_download_url").and_then(Value::as_str) {
            if !url.is_empty() {
                return Some(url.to_owned());
            }
        }
    }
    None
}

fn install_release_asset(_home: &Path, bin_dir: &Path, asset_url: &str) -> Result<(), String> {
    fs::create_dir_all(bin_dir)
        .map_err(|error| format!("无法创建目标目录 {}：{error}", bin_dir.display()))?;
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|error| format!("无法读取系统时间：{error}"))?
        .as_nanos();
    let temp_path = bin_dir.join(format!(
        ".dsh-assistant-update-{}-{stamp}.tmp",
        std::process::id()
    ));

    let download = Command::new("curl")
        .args(["-fsSL", "-o"])
        .arg(&temp_path)
        .arg(asset_url)
        .status()
        .map_err(|error| format!("无法启动 curl 下载二进制：{error}"))?;
    if !download.success() {
        let _ = fs::remove_file(&temp_path);
        return Err(format!("下载 Release 产物失败（{download}）"));
    }

    if let Err(error) = fs::set_permissions(&temp_path, fs::Permissions::from_mode(0o755)) {
        let _ = fs::remove_file(&temp_path);
        return Err(format!("无法设置可执行权限：{error}"));
    }

    let verify = Command::new(&temp_path)
        .arg("--version")
        .output()
        .map_err(|error| {
            let _ = fs::remove_file(&temp_path);
            format!("校验下载二进制失败：{error}")
        })?;
    let version_out = String::from_utf8_lossy(&verify.stdout).trim().to_owned();
    if !verify.status.success() || !version_out.starts_with("dsh-assistant") {
        let _ = fs::remove_file(&temp_path);
        return Err(format!(
            "下载产物校验失败（--version 返回：{version_out}）"
        ));
    }

    let target = bin_dir.join("dsh-assistant");
    if let Err(error) = fs::rename(&temp_path, &target) {
        let _ = fs::remove_file(&temp_path);
        return Err(format!(
            "无法原子替换 {}：{error}",
            target.display()
        ));
    }

    println!("已更新 {}（{}）", target.display(), version_out);
    Ok(())
}

fn update_from_source(
    explicit_repo: Option<&Path>,
    home: &Path,
    bin_dir: &Path,
    repo_url: &str,
    repo_ref: &str,
    explicit_remote: bool,
) -> Result<(), String> {
    let cache = home.join("repo").canonicalize().ok();
    let local = if let Some(dir) = explicit_repo {
        repo_root(Some(dir), home)?
    } else if explicit_remote {
        None
    } else {
        repo_root(None, home)?.filter(|root| Some(root) != cache.as_ref())
    };
    let temporary;
    let repo = match local {
        Some(root) => root,
        None => {
            // CLI 更新与聊天服务版本独立。无论服务缓存是不是活动版本指针，
            // 都不在其中执行 fetch/checkout，也不把临时源码发布为服务配置。
            temporary = SourceCheckout::create()?;
            sync_repo_cache(&temporary.0, repo_url, repo_ref)?
        }
    };

    if !is_checkout(&repo) || !repo.join("Cargo.toml").is_file() {
        return Err(format!("{} 缺少 Cargo.toml 或项目部署文件", repo.display()));
    }

    let install_root = bin_dir
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(bin_dir);
    fs::create_dir_all(install_root)
        .map_err(|error| format!("无法准备安装根目录 {}：{error}", install_root.display()))?;

    let status = Command::new("cargo")
        .args(["install", "--root"])
        .arg(install_root)
        .arg("--path")
        .arg(&repo)
        .arg("--locked")
        .status()
        .map_err(|error| format!("无法启动 cargo：{error}"))?;
    if !status.success() {
        return Err(format!("cargo install 失败（{status}）"));
    }

    println!(
        "已从源码更新 dsh-assistant：{}",
        install_root.join("bin/dsh-assistant").display()
    );
    Ok(())
}

struct SourceCheckout(PathBuf);

impl SourceCheckout {
    fn create() -> Result<Self, String> {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|error| format!("无法读取当前时间：{error}"))?
            .as_nanos();
        let path = env::temp_dir().join(format!("dsh-assistant-source-{}-{nonce}", std::process::id()));
        fs::DirBuilder::new()
            .mode(0o700)
            .create(&path)
            .map_err(|error| format!("无法创建 self-update 的临时源码目录：{error}"))?;
        Ok(Self(path))
    }
}

impl Drop for SourceCheckout {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn github_slug(repo_url: &str) -> Option<String> {
    let trimmed = repo_url.trim().trim_end_matches('/').trim_end_matches(".git");
    if let Some(rest) = trimmed
        .strip_prefix("https://github.com/")
        .or_else(|| trimmed.strip_prefix("http://github.com/"))
        .or_else(|| trimmed.strip_prefix("git@github.com:"))
    {
        let parts: Vec<&str> = rest.split('/').collect();
        if parts.len() == 2 && !parts[0].is_empty() && !parts[1].is_empty() {
            return Some(format!("{}/{}", parts[0], parts[1]));
        }
    }
    None
}

pub fn read_cargo_toml_version(repo: &Path) -> Option<String> {
    let text = fs::read_to_string(repo.join("Cargo.toml")).ok()?;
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

/// CLI-first upgrade helper: checks whether the target (release tag or source Cargo.toml version)
/// differs from the running CLI binary. On update, atomically replaces the executable and `exec`s
/// into the new binary with `--skip-cli-update` so each upgrade updates the CLI at most once.
pub fn maybe_update_cli_and_exec(
    home: &Path,
    channel_name: &str,
    source_kind: &str,
    source_root: &Path,
    release_tag: Option<&str>,
    repo_url: Option<&str>,
    repo_ref: Option<&str>,
    explicit_repo: Option<&Path>,
    forwarded_args: &[OsString],
) -> Result<(), String> {
    let current_exe = env::current_exe().map_err(|e| format!("无法确定当前 CLI 路径：{e}"))?;
    let bin_dir = current_exe
        .parent()
        .ok_or_else(|| "当前 CLI 路径缺少父目录".to_owned())?;
    let current_version = env!("CARGO_PKG_VERSION");

    let needs_update = match source_kind {
        "release" => release_tag
            .map(|tag| tag.trim_start_matches('v') != current_version)
            .unwrap_or(false),
        "git" | "local" => read_cargo_toml_version(source_root)
            .map(|target_ver| target_ver != current_version)
            .unwrap_or(false),
        _ => false,
    };

    if !needs_update {
        return Ok(());
    }

    match channel_name {
        "stable" => {
            if let Some(url) = repo_url {
                let _ = update_from_release(home, bin_dir, url);
            } else {
                let _ = update_from_release(home, bin_dir, DEFAULT_REPO_URL);
            }
        }
        "dev" | "local" => {
            let url = repo_url.unwrap_or(DEFAULT_REPO_URL);
            let reference = repo_ref.unwrap_or(DEFAULT_REPO_REF);
            update_from_source(
                (source_kind == "local").then_some(source_root),
                home,
                bin_dir,
                url,
                reference,
                source_kind == "git",
            )?;
        }
        _ => return Ok(()),
    }

    let target_exe = bin_dir.join("dsh-assistant");
    if !target_exe.is_file() {
        return Ok(());
    }
    let mut cmd = Command::new(&target_exe);
    if let Some(repo) = explicit_repo {
        cmd.arg("--repo").arg(repo);
    }
    cmd.arg("upgrade");
    cmd.arg("--skip-cli-update");
    cmd.args(forwarded_args);
    let status = cmd
        .status()
        .map_err(|e| format!("无法切换到新版 CLI {}：{e}", target_exe.display()))?;
    std::process::exit(status.code().unwrap_or(1));
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_github_repo_slugs() {
        assert_eq!(
            github_slug("https://github.com/junjiangao/dsh-ai-assistant.git").as_deref(),
            Some("junjiangao/dsh-ai-assistant")
        );
        assert_eq!(
            github_slug("git@github.com:junjiangao/dsh-ai-assistant.git").as_deref(),
            Some("junjiangao/dsh-ai-assistant")
        );
        assert_eq!(github_slug("https://example.com/foo/bar.git"), None);
    }

    #[test]
    fn selects_matching_linux_arch_asset_and_skips_checksums() {
        let release = json!({
            "assets": [
                {
                    "name": "dsh-assistant-linux-x86_64.sha256",
                    "browser_download_url": "https://example.invalid/x86_64.sha256"
                },
                {
                    "name": "dsh-assistant-linux-aarch64",
                    "browser_download_url": "https://example.invalid/aarch64"
                },
                {
                    "name": "dsh-assistant-linux-x86_64",
                    "browser_download_url": "https://example.invalid/x86_64"
                }
            ]
        });
        assert_eq!(
            select_release_asset(&release, "linux", "x86_64").as_deref(),
            Some("https://example.invalid/x86_64")
        );
        assert_eq!(
            select_release_asset(&release, "linux", "aarch64").as_deref(),
            Some("https://example.invalid/aarch64")
        );
        assert_eq!(select_release_asset(&release, "linux", "riscv64"), None);
    }
}
