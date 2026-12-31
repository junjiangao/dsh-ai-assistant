use crate::{home_dir, is_checkout, upgrade_transaction, DEFAULT_REPO_URL};
use serde_json::{json, Value};
use std::env;
use std::ffi::OsString;
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::process::Command;

const CHANNEL_HELP: &str = "\
用法：dsh-assistant channel [status | set <stable|dev|source>] [--home <数据根>]

查看或切换应用更新通道（状态记录在 <数据根>/run/channel.json）：
  status        查看当前安装模式、更新通道与版本锁定状态（默认）
  set stable    切换为稳定通道（从 GitHub Releases 拉取稳定版压缩包）
  set dev       切换为开发通道（跟随 GitHub 仓库 main 分支）
  set source    使用 ASSISTANT_HOME 下的 sources Git 仓库";

const PIN_HELP: &str = "\
用法：dsh-assistant pin [<版本或提交> | --current] [--home <数据根>]

锁定当前实例版本，锁定后 dsh-assistant upgrade 默认跳过升级。
  <版本或提交>  锁定到指定 Release tag（如 v2026.12.07）或 Git commit
  --current     锁定到当前生效版本（默认值）
解除锁定请运行：dsh-assistant unpin";

const UNPIN_HELP: &str = "\
用法：dsh-assistant unpin [--home <数据根>]

解除版本锁定，恢复按当前通道（stable / dev / source）自动追踪更新。";

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ChannelState {
    pub install_mode: String,
    pub channel: String,
    pub local_repo: Option<PathBuf>,
    pub repo_url: String,
    pub pinned: Option<String>,
    pub current_version: Option<String>,
    pub current_commit: Option<String>,
    pub current_sha256: Option<String>,
}

impl Default for ChannelState {
    fn default() -> Self {
        Self {
            install_mode: "cli".to_owned(),
            channel: "stable".to_owned(),
            local_repo: None,
            repo_url: DEFAULT_REPO_URL.to_owned(),
            pinned: None,
            current_version: None,
            current_commit: None,
            current_sha256: None,
        }
    }
}

#[derive(Clone, Debug)]
pub struct ReleaseBundle {
    pub assistant_cli_version: Option<String>,
    pub cli_asset: Option<crate::self_update::Asset>,
    pub version: String,
    pub commit: Option<String>,
    pub dsh_baseline: String,
    #[allow(dead_code)]
    pub node_engines: Option<String>,
    pub tarball_name: String,
    pub tarball_url: String,
    pub tarball_sha256: String,
    profile_inputs: Option<Value>,
    extracted: Option<Value>,
}

impl ReleaseBundle {
    // A parsed manifest alone is not proof of a checked extraction. Only
    // install_release_tarball records this binding after the archive check.
    fn source_binding(&self, dir: &Path) -> Result<Value, String> {
        let meta = fs::metadata(dir).map_err(|e| e.to_string())?;
        Ok(json!({"dev":meta.dev(), "ino":meta.ino(), "tag":self.version,
            "commit":self.commit, "sha256":self.tarball_sha256, "pin":self.dsh_baseline}))
    }
}

pub fn state_path(home: &Path) -> PathBuf {
    home.join("run/channel.json")
}

pub fn load_state(home: &Path) -> Result<ChannelState, String> {
    let state = read_state(home)?;
    if !matches!(state.channel.as_str(), "stable" | "dev" | "source") {
        return Err(format!("不支持通道 {}，请执行 dsh-assistant channel set source 或改用 stable / dev", state.channel));
    }
    Ok(state)
}

// 显式改通道和离线事务收尾须保留旧状态中的版本锁与来源。
pub(crate) fn read_state(home: &Path) -> Result<ChannelState, String> {
    let text = match fs::read_to_string(state_path(home)) {
        Ok(v) => v,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(ChannelState::default()),
        Err(e) => return Err(e.to_string()),
    };
    let value: Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
    Ok(ChannelState {
        install_mode: value["installMode"]
            .as_str()
            .filter(|v| *v == "cli" || *v == "source")
            .unwrap_or("cli")
            .to_owned(),
        channel: value["channel"]
            .as_str()
            .unwrap_or("未知")
            .to_owned(),
        local_repo: value["localRepo"].as_str().map(PathBuf::from),
        repo_url: value["repoUrl"]
            .as_str()
            .filter(|v| !v.is_empty())
            .unwrap_or(DEFAULT_REPO_URL)
            .to_owned(),
        pinned: value["pinned"]
            .as_str()
            .filter(|v| !v.is_empty())
            .map(str::to_owned),
        current_version: value["currentVersion"]
            .as_str()
            .filter(|v| !v.is_empty())
            .map(str::to_owned),
        current_commit: value["currentCommit"]
            .as_str()
            .filter(|v| !v.is_empty())
            .map(str::to_owned),
        current_sha256: value["currentSha256"]
            .as_str()
            .filter(|value| value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit()))
            .map(str::to_owned),
    })
}

pub fn save_state(home: &Path, state: &ChannelState) -> Result<(), String> {
    let run_dir = home.join("run");
    fs::create_dir_all(&run_dir).map_err(|error| format!("无法准备运行目录：{error}"))?;
    let payload = json!({
        "installMode": state.install_mode,
        "channel": state.channel,
        "localRepo": state.local_repo,
        "repoUrl": state.repo_url,
        "pinned": state.pinned,
        "currentVersion": state.current_version,
        "currentCommit": state.current_commit,
        "currentSha256": state.current_sha256,
    });
    let tmp = run_dir.join(format!("channel.{}.tmp", std::process::id()));
    let target = state_path(home);
    let result = (|| -> std::io::Result<()> {
        let mut file = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&tmp)?;
        file.write_all(payload.to_string().as_bytes())?;
        file.write_all(b"\n")?;
        file.sync_all()?;
        fs::rename(&tmp, &target)?;
        File::open(&run_dir)?.sync_all()
    })();
    if let Err(error) = result {
        let _ = fs::remove_file(&tmp);
        return Err(format!("写入通道状态失败：{error}"));
    }
    Ok(())
}

pub fn local_root(home: &Path, path: &Path) -> Result<PathBuf, String> {
    let root = crate::repo_root(Some(path), home)?.ok_or("缺少本地源码目录")?;
    let home = home.canonicalize().map_err(|e| e.to_string())?;
    if (root.starts_with(&home) && root != home.join("sources")) || home.starts_with(&root) {
        return Err("本地源码必须独立于实例目录，不能绑定 repo 软链接或部署制品".into());
    }
    crate::require_native_checkout(&root)?;
    Ok(root)
}

pub fn sources() -> Result<PathBuf, String> {
    Ok(home_dir(&[])?.join("sources"))
}

pub fn managed_sources(import: Option<&Path>, url: &str) -> Result<PathBuf, String> {
    let base = home_dir(&[])?;
    fs::create_dir_all(&base).map_err(|e| e.to_string())?;
    let dir = sources()?;
    if !dir.exists() {
        let mut git = Command::new("git");
        git.arg("clone");
        if let Some(repo) = import {
            git.arg("--").arg(local_root(&base, repo)?);
        } else {
            git.args(["--branch", "main", "--", url]);
        }
        if !git.arg(&dir).status().map_err(|e| e.to_string())?.success() {
            return Err("克隆 sources 失败".into());
        }
    } else if import.is_some() {
        return Err("sources 已存在，拒绝覆盖".into());
    }
    source_root()
}

pub fn source_root() -> Result<PathBuf, String> {
    let base = home_dir(&[])?;
    let dir = local_root(&base, &sources()?)?;
    if dir
        != base
            .canonicalize()
            .map_err(|e| e.to_string())?
            .join("sources")
        || !dir.join(".git").is_dir()
    {
        return Err("sources 必须是实例下独立的 Git 仓库".into());
    }
    Ok(dir)
}

pub fn run_channel(repo: Option<&Path>, args: &[OsString]) -> Result<(), String> {
    if args.iter().any(|arg| arg == "-h" || arg == "--help") {
        println!("{CHANNEL_HELP}");
        return Ok(());
    }
    let home = home_dir(args)?;
    let positional = positional_args(args)?;
    match positional.as_slice() {
        [] | ["status"] => {
            let mut state = load_state(&home)?;
            if crate::private_runtime::resolver::is_managed_instance(&home) {
                let r = crate::private_runtime::resolver::resolve_managed_runtime(&home, None)?;
                let source = &r.manifest["assistant"];
                state.current_version = source["tag"].as_str().map(str::to_owned);
                state.current_commit = source["commit"].as_str().map(str::to_owned);
                let kind = match source["kind"].as_str() {
                    Some("git") => "dev（Git）",
                    Some("release") => "stable（Release）",
                    Some("local") => "source（本地快照）",
                    _ => "未记录",
                };
                println!("部署来源：{kind}");
                if let Some(path) = source["localRepo"].as_str() {
                    println!("部署时源码目录：{path}");
                }
                if source["dirty"] == true
                    || source["artifactId"]
                        .as_str()
                        .is_some_and(|s| s.contains("-dirty-"))
                {
                    println!("部署内容包含未提交修改");
                }
                let link = fs::read_link(home.join("repo")).ok();
                let actual = home.join("repo").canonicalize().ok();
                let ok = link.is_some() && actual.is_some() && actual == r.artifact_dir;
                println!(
                    "活动部署代：{}，DSH {}，组合 {}，CLI 协议 {}",
                    r.generation_id,
                    r.runtime.version,
                    r.manifest["profile"]["bundle"].as_str().unwrap_or("未知"),
                    crate::private_runtime::model::CLI_PROTOCOL_VERSION
                );
                println!(
                    "repo：{} → {}（{}）",
                    home.join("repo").display(),
                    actual.as_deref().or(link.as_deref()).map(|p| p.display().to_string()).unwrap_or_else(|| "缺失".into()),
                    if ok {
                        "一致"
                    } else {
                        "偏离，请核对 upgrade --repair-repo"
                    }
                );
                println!(
                    "部署验收：{}",
                    if r.active_pointer
                        .is_some_and(|a| a.pending_first_start_verification)
                    {
                        "待首次启动验证"
                    } else {
                        "已完成，实时状态请用 health"
                    }
                );
            }
            println!("安装模式：{}", state.install_mode);
            println!("更新通道：{}", state.channel);
            if state.channel == "source" {
                println!("更新源码目录：{}", sources()?.display());
            } else {
                println!("仓库地址：{}", state.repo_url);
            }
            println!(
                "当前版本：{}",
                state
                    .current_version
                    .as_deref()
                    .or(state.current_commit.as_deref())
                    .unwrap_or("（未记录）")
            );
            println!("版本锁定：{}", state.pinned.as_deref().unwrap_or("未锁定"));
            Ok(())
        }
        ["set", target @ ("stable" | "dev" | "source")] => {
            let _guard = upgrade_transaction::UpgradeLock::acquire_exclusive(&home)?;
            upgrade_transaction::require_clear_transaction(&home)?;
            let mut state = read_state(&home)?;
            state.local_repo = if *target == "source" {
                Some(managed_sources(repo, &state.repo_url)?)
            } else {
                None
            };
            state.channel = (*target).to_owned();
            save_state(&home, &state)?;
            println!("已切换更新通道为：{target}");
            Ok(())
        }
        _ => Err(format!("参数无效。{CHANNEL_HELP}")),
    }
}

pub fn run_pin(args: &[OsString]) -> Result<(), String> {
    if args.iter().any(|arg| arg == "-h" || arg == "--help") {
        println!("{PIN_HELP}");
        return Ok(());
    }
    let home = home_dir(args)?;
    let mut use_current = false;
    let mut target: Option<String> = None;
    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        match arg.to_str() {
            Some("--home") => {
                iter.next().ok_or("--home 需要目录路径")?;
            }
            Some(text) if text.starts_with("--home=") => {}
            Some("--current") => use_current = true,
            Some(text) if text.starts_with('-') => {
                return Err(format!("未知 pin 参数 {text}。{PIN_HELP}"));
            }
            Some(text) if !text.is_empty() => {
                if target.is_some() {
                    return Err(format!("pin 仅接受一个版本或提交参数。{PIN_HELP}"));
                }
                target = Some(text.to_owned());
            }
            _ => {}
        }
    }
    if use_current && target.is_some() {
        return Err("--current 不能与显式版本参数同时使用".into());
    }
    let mut state = load_state(&home)?;
    let pin_value = match target {
        Some(value) => value,
        None => state
            .current_version
            .clone()
            .or_else(|| state.current_commit.clone())
            .or_else(|| upgrade_transaction::previous_effective(&home))
            .or_else(|| upgrade_transaction::app_commit(&home.join("repo")))
            .ok_or("无法确定当前版本，请显式指定：dsh-assistant pin <版本或提交>")?,
    };
    state.pinned = Some(pin_value.clone());
    save_state(&home, &state)?;
    println!("已锁定版本：{pin_value}（后续 dsh-assistant upgrade 将跳过升级，直到 unpin）");
    Ok(())
}

pub fn run_unpin(args: &[OsString]) -> Result<(), String> {
    if args.iter().any(|arg| arg == "-h" || arg == "--help") {
        println!("{UNPIN_HELP}");
        return Ok(());
    }
    let home = home_dir(args)?;
    let positional = positional_args(args)?;
    if !positional.is_empty() {
        return Err(format!("未知 unpin 参数。{UNPIN_HELP}"));
    }
    let mut state = load_state(&home)?;
    state.pinned = None;
    save_state(&home, &state)?;
    println!("已解除版本锁定（当前通道：{}）", state.channel);
    Ok(())
}

fn positional_args(args: &[OsString]) -> Result<Vec<&str>, String> {
    let mut out = Vec::new();
    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        match arg.to_str() {
            Some("--home") => {
                iter.next().ok_or("--home 需要目录路径")?;
            }
            Some(text) if text.starts_with("--home=") => {}
            Some(text) if text.starts_with('-') => {
                return Err(format!("未知参数：{text}"));
            }
            Some(text) => out.push(text),
            None => return Err("参数包含非 UTF-8 字符".into()),
        }
    }
    Ok(out)
}

pub fn github_slug(repo_url: &str) -> Option<String> {
    let trimmed = repo_url.trim().trim_end_matches('/');
    let path = trimmed
        .strip_prefix("https://github.com/")
        .or_else(|| trimmed.strip_prefix("http://github.com/"))
        .or_else(|| trimmed.strip_prefix("git@github.com:"))?;
    let path = path.strip_suffix(".git").unwrap_or(path);
    let mut parts = path.split('/');
    let owner = parts.next().filter(|s| !s.is_empty())?;
    let name = parts.next().filter(|s| !s.is_empty())?;
    if parts.next().is_some() {
        return None;
    }
    Some(format!("{owner}/{name}"))
}

pub fn fetch_release_manifest(repo_url: &str, tag: Option<&str>) -> Result<ReleaseBundle, String> {
    let api_url = if let Some(override_url) = env::var("DSH_ASSISTANT_RELEASE_API_URL")
        .ok()
        .filter(|v| !v.is_empty())
    {
        override_url
    } else {
        let slug = github_slug(repo_url)
            .ok_or_else(|| format!("无法从 {repo_url} 解析 GitHub 仓库路径"))?;
        match tag {
            Some(tag) if !tag.is_empty() => {
                format!("https://api.github.com/repos/{slug}/releases/tags/{tag}")
            }
            _ => format!("https://api.github.com/repos/{slug}/releases/latest"),
        }
    };

    let release_bytes = curl_bytes(&api_url, true)?;
    let release_json: Value = serde_json::from_slice(&release_bytes)
        .map_err(|error| format!("无法解析 GitHub Release JSON：{error}"))?;
    if let Some(expected) = tag.filter(|tag| !tag.is_empty()) {
        if release_json["tag_name"].as_str() != Some(expected) {
            return Err(format!("Release 标签与请求的版本 {expected} 不匹配，未应用升级"));
        }
    }
    parse_release_bundle(&release_json)
}

pub(crate) fn parse_release_bundle(release: &Value) -> Result<ReleaseBundle, String> {
    let assets = release
        .get("assets")
        .and_then(Value::as_array)
        .ok_or("GitHub Release 缺少 assets 列表")?;

    let manifest_url = assets
        .iter()
        .find(|asset| asset.get("name").and_then(Value::as_str) == Some("release-manifest.json"))
        .and_then(|asset| asset.get("browser_download_url").and_then(Value::as_str))
        .filter(|url| !url.is_empty())
        .ok_or("该 Release 缺少 release-manifest.json，无法校验稳定版基线")?;

    let manifest_bytes = curl_bytes(manifest_url, false)?;
    let manifest: Value = serde_json::from_slice(&manifest_bytes)
        .map_err(|error| format!("无法解析 release-manifest.json：{error}"))?;

    crate::upgrade_target::check_protocol(&manifest)?;
    let version = manifest["version"]
        .as_str()
        .filter(|v| !v.is_empty())
        .ok_or("release-manifest.json 缺少 version")?
        .to_owned();
    if release["tag_name"].as_str() != Some(version.as_str()) {
        return Err("已发布的 Release 标签与 manifest.version 不匹配".into());
    }
    let dsh_baseline = manifest["dshBaseline"]
        .as_str()
        .filter(|v| !v.is_empty())
        .ok_or("release-manifest.json 缺少 dshBaseline")?
        .to_owned();
    let tarball_name = manifest["tarball"]["name"]
        .as_str()
        .filter(|v| !v.is_empty())
        .ok_or("release-manifest.json 缺少 tarball.name")?
        .to_owned();
    let tarball_sha256 = manifest["tarball"]["sha256"]
        .as_str()
        .filter(|v| v.len() == 64 && v.bytes().all(|b| b.is_ascii_hexdigit()))
        .ok_or("release-manifest.json 缺少有效的 tarball.sha256")?
        .to_ascii_lowercase();
    let tarball_url = assets
        .iter()
        .find(|asset| asset.get("name").and_then(Value::as_str) == Some(tarball_name.as_str()))
        .and_then(|asset| asset.get("browser_download_url").and_then(Value::as_str))
        .filter(|url| !url.is_empty())
        .ok_or_else(|| format!("该 Release 缺少稳定版压缩包 {tarball_name}"))?
        .to_owned();

    Ok(ReleaseBundle {
        assistant_cli_version: manifest["assistantCliVersion"].as_str().map(str::to_owned),
        cli_asset: crate::self_update::compatible_asset(&manifest, assets),
        version,
        commit: manifest["commit"]
            .as_str()
            .filter(|v| !v.is_empty())
            .map(str::to_owned),
        dsh_baseline,
        node_engines: manifest["engines"]["node"]
            .as_str()
            .filter(|v| !v.is_empty())
            .map(str::to_owned),
        tarball_name,
        tarball_url,
        tarball_sha256,
        profile_inputs: manifest.get("profileInputs").cloned(),
        extracted: None,
    })
}

pub fn install_release_tarball(home: &Path, bundle: &mut ReleaseBundle) -> Result<PathBuf, String> {
    bundle.extracted = None;
    fs::create_dir_all(home)
        .map_err(|error| format!("无法准备数据根 {}：{error}", home.display()))?;
    let pid = std::process::id();
    let archive_path = home.join(format!(".release-{pid}.tar.gz"));
    let staging_dir = home.join(format!(".repo-staging-{pid}"));
    let _ = fs::remove_file(&archive_path);
    let _ = fs::remove_dir_all(&staging_dir);

    let download = Command::new("curl")
        .args(["-fsSL", "-o"])
        .arg(&archive_path)
        .arg(&bundle.tarball_url)
        .status()
        .map_err(|error| format!("无法启动 curl 下载稳定版压缩包：{error}"))?;
    if !download.success() {
        let _ = fs::remove_file(&archive_path);
        return Err(format!("下载 {} 失败（{download}）", bundle.tarball_name));
    }

    let actual_sha = sha256_file(&archive_path).map_err(|error| {
        let _ = fs::remove_file(&archive_path);
        error
    })?;
    if actual_sha != bundle.tarball_sha256 {
        let _ = fs::remove_file(&archive_path);
        return Err(format!(
            "稳定版压缩包 {} 校验失败（期望 {}，实际 {}）",
            bundle.tarball_name, bundle.tarball_sha256, actual_sha
        ));
    }

    fs::create_dir_all(&staging_dir).map_err(|error| {
        let _ = fs::remove_file(&archive_path);
        format!("无法创建临时解压目录：{error}")
    })?;
    let extract = Command::new("tar")
        .args(["-xzf"])
        .arg(&archive_path)
        .args(["--strip-components=1", "-C"])
        .arg(&staging_dir)
        .status()
        .map_err(|error| {
            let _ = fs::remove_file(&archive_path);
            let _ = fs::remove_dir_all(&staging_dir);
            format!("无法启动 tar 解压稳定版压缩包：{error}")
        })?;
    let _ = fs::remove_file(&archive_path);
    if !extract.success() {
        let _ = fs::remove_dir_all(&staging_dir);
        return Err(format!("解压 {} 失败（{extract}）", bundle.tarball_name));
    }
    if !is_checkout(&staging_dir) {
        let _ = fs::remove_dir_all(&staging_dir);
        return Err(format!(
            "解压后的稳定版 {} 缺少部署脚本（deploy/install.sh）",
            bundle.version
        ));
    }

    if let Err(error) = crate::require_native_checkout(&staging_dir) {
        let _ = fs::remove_dir_all(&staging_dir);
        return Err(error);
    }
    let generator = fs::read_to_string(staging_dir.join("deploy/gen-preset.mjs")).ok();
    if generator.as_deref().and_then(extract_baseline).as_deref() != Some(&bundle.dsh_baseline) {
        let _ = fs::remove_dir_all(&staging_dir);
        return Err("Release 压缩包内 DSH pin 与 manifest 不一致，未切换仓库".into());
    }

    let checked = if let Some(inputs) = &bundle.profile_inputs {
        let check = upgrade_transaction::release_inputs::verify(&staging_dir, inputs)
            .and_then(|_| bundle.source_binding(&staging_dir));
        Some(check.map_err(|error| {
            let _ = fs::remove_dir_all(&staging_dir);
            error
        })?)
    } else { None };
    let target = home.join("repo");
    let backup = home.join(format!(".repo-prev-{pid}"));
    let _ = fs::remove_dir_all(&backup);
    let had_target = target.exists();
    if had_target {
        fs::rename(&target, &backup).map_err(|error| {
            let _ = fs::remove_dir_all(&staging_dir);
            format!("无法暂存旧仓库目录 {}：{error}", target.display())
        })?;
    }
    if let Err(error) = fs::rename(&staging_dir, &target) {
        if had_target {
            let _ = fs::rename(&backup, &target);
        }
        let _ = fs::remove_dir_all(&staging_dir);
        return Err(format!("无法切换到新稳定版目录 {}：{error}", target.display()));
    }
    if had_target {
        let _ = fs::remove_dir_all(&backup);
    }
    bundle.extracted = checked;
    target
        .canonicalize()
        .map_err(|error| format!("无法读取仓库路径 {}：{error}", target.display()))
}

/// 预检和准备均在独立目录取目标，禁止替换活动 repo。
pub(crate) struct SourceStage(pub PathBuf);

impl Drop for SourceStage {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

impl SourceStage {
    pub fn new() -> Result<Self, String> {
        use std::os::unix::fs::DirBuilderExt;
        let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
            .map_err(|e| e.to_string())?.as_nanos();
        let dir = env::temp_dir().join(format!("dsh-check-target-{}-{stamp}", std::process::id()));
        fs::DirBuilder::new().mode(0o700).create(&dir)
            .map_err(|e| format!("无法建立临时源码目录：{e}"))?;
        Ok(Self(dir))
    }

    pub fn fetch(&self, url: &str, reference: &str, checkout: bool) -> Result<String, String> {
        let git = |args: &[&str]| -> Result<bool, String> {
            Command::new("git").arg("-C").arg(&self.0).args(args)
                .env("GIT_TERMINAL_PROMPT", "0").stderr(std::process::Stdio::null())
                .status().map(|s| s.success()).map_err(|e| e.to_string())
        };
        if !git(&["init", "--quiet"])? {
            return Err("初始化临时 Git 仓库失败".into());
        }
        let fetch = |name: &str| git(&["fetch", "--quiet", "--no-tags", "--depth=1", "--", url, name]);
        let abbreviated = (7..40).contains(&reference.len()) && reference.bytes().all(|b| b.is_ascii_hexdigit());
        // Git 服务通常只接受完整对象名。短 SHA 只在默认分支顶端精确匹配时放行。
        if abbreviated {
            if !fetch(crate::DEFAULT_REPO_REF)? {
                return Err("读取默认分支失败，请使用完整 Git 提交".into());
            }
        } else if !fetch(reference)? {
            return Err(format!("无法读取目标 Git 引用 {reference}；未更改本地助手或 DSH"));
        }
        let commit = read_git_commit(&self.0, "FETCH_HEAD")?;
        if abbreviated && !commit.starts_with(&reference.to_ascii_lowercase()) {
            return Err(format!("短提交 {reference} 不匹配默认分支最新提交，请指定完整 Git 提交"));
        }
        if checkout && !git(&["checkout", "--quiet", "--detach", &commit])? {
            return Err(format!("无法检出目标提交 {commit}"));
        }
        Ok(commit)
    }
}

pub fn read_git_commit(repo: &Path, reference: &str) -> Result<String, String> {
    let output = Command::new("git").arg("-C").arg(repo)
        .args(["rev-parse", "--verify", &format!("{reference}^{{commit}}")])
        .output().map_err(|e| format!("无法读取目标 Git 提交：{e}"))?;
    let commit = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    if !output.status.success() || !matches!(commit.len(), 40 | 64)
        || !commit.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Err("无法核实目标 Git 提交".into());
    }
    Ok(commit)
}

/// 从 git 仓库的某个提交对象（如 FETCH_HEAD）读取 deploy/gen-preset.mjs 的 BASELINE_VERSION，
/// 不修改当前工作树。
pub fn read_git_ref_baseline(repo: &Path, git_ref: &str) -> Result<String, String> {
    let spec = format!("{git_ref}:deploy/gen-preset.mjs");
    let output = Command::new("git")
        .arg("-C")
        .arg(repo)
        .args(["show", &spec])
        .output()
        .map_err(|error| format!("无法读取远端基线（git show {spec}）：{error}"))?;
    if !output.status.success() {
        return Err(format!(
            "无法从远端引用 {git_ref} 读取 deploy/gen-preset.mjs"
        ));
    }
    let content = String::from_utf8_lossy(&output.stdout);
    extract_baseline(&content)
        .ok_or_else(|| format!("无法从 {spec} 解析 BASELINE_VERSION"))
}

pub fn extract_baseline(content: &str) -> Option<String> {
    for line in content.lines() {
        if let Some(rest) = line.strip_prefix("const BASELINE_VERSION = '") {
            if let Some(version) = rest.strip_suffix("';") {
                if !version.is_empty() {
                    return Some(version.to_owned());
                }
            }
        }
    }
    None
}

fn curl_bytes(url: &str, github_api: bool) -> Result<Vec<u8>, String> {
    let mut cmd = Command::new("curl");
    cmd.args(["-fsSL"]);
    if github_api {
        cmd.args([
            "-H",
            "Accept: application/vnd.github+json",
            "-H",
            "User-Agent: dsh-assistant",
        ]);
    }
    cmd.arg(url);
    let output = cmd
        .output()
        .map_err(|error| format!("无法启动 curl 获取发布元数据：{error}"))?;
    if !output.status.success() {
        return Err(format!("读取 Release 元数据失败（{}），请检查网络和发布源", output.status));
    }
    Ok(output.stdout)
}

pub(crate) fn sha256_file(path: &Path) -> Result<String, String> {
    let output = Command::new("sha256sum")
        .arg(path)
        .output()
        .map_err(|error| format!("无法运行 sha256sum 校验文件：{error}"))?;
    if !output.status.success() {
        return Err("sha256sum 校验失败".into());
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    stdout
        .split_whitespace()
        .next()
        .filter(|s| s.len() == 64)
        .map(|s| s.to_ascii_lowercase())
        .ok_or_else(|| "无法解析 sha256sum 输出".to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extract_baseline_parses_gen_preset_constant() {
        let sample = "const foo = 1;\nconst BASELINE_VERSION = '0.2.3-alpha.4';\n";
        assert_eq!(extract_baseline(sample).as_deref(), Some("0.2.3-alpha.4"));
        assert_eq!(extract_baseline("const BASELINE_VERSION = '';"), None);
    }

    #[test]
    fn channel_state_round_trips_and_defaults_to_cli_stable() {
        let base = env::temp_dir().join(format!("dsh-channel-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let default = load_state(&base).unwrap();
        assert_eq!(default.install_mode, "cli");
        assert_eq!(default.channel, "stable");
        assert_eq!(default.pinned, None);

        let updated = ChannelState {
            local_repo: Some(base.join("local checkout")),
            install_mode: "source".to_owned(),
            channel: "dev".to_owned(),
            repo_url: "https://github.com/example/repo.git".to_owned(),
            pinned: Some("v2026.12.07".to_owned()),
            current_version: Some("v2026.12.07".to_owned()),
            current_commit: Some("abc1234".to_owned()),
            current_sha256: Some("a".repeat(64)),
        };
        save_state(&base, &updated).unwrap();
        assert_eq!(load_state(&base).unwrap(), updated);
        let _ = fs::remove_dir_all(&base);
    }
}
