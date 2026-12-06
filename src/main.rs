mod backup;
mod health;
mod logs;
mod restore;
mod self_update;
mod uninstall;
mod upgrade;
mod upgrade_transaction;
mod web;

use std::env;
use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode, ExitStatus};

pub(crate) const UNIT: &str = "dsh-assistant.service";
const HELP: &str = "\
用法：dsh-assistant [--repo <仓库目录>] <命令> [参数]

  install [参数]        安装助手和用户服务
  upgrade [参数]        检查或升级 DSH 和助手（支持 --sync [--repo-url] [--ref]）
  self-update [参数]    更新 dsh-assistant CLI（--from-release / --from-source）
  backup [参数]         备份已停止的助手实例
  restore [参数]        从备份归档恢复助手实例并重建 Profile
  uninstall [参数]      卸载用户服务（默认保留数据，--purge --yes 一并删除）
  doctor [参数]         检查实例与通道
  health [参数]         聚合检查服务、心跳、监听与单元 PATH（支持 --json）
  logs [参数]           查看 dsh-assistant.service 日志（包装 journalctl）
  web                   启动用户服务并在浏览器打开控制台
  service <状态操作>    status / start / stop / restart / enable / disable

各子命令均支持 --help。
部署命令依次从 --repo、DSH_ASSISTANT_REPO、当前目录、数据根下的 repo 缓存定位项目 checkout；
install 找不到本地 checkout 时，按 --repo-url（默认 GitHub）与 --ref（默认 main）同步到
数据根下的 repo（数据根由 --home / ASSISTANT_HOME 决定，默认 ~/.dsh-assistant）。
--local 用选中的 checkout，--offline 复用已有的 repo 缓存。两者都跳过 Git 同步。";

fn main() -> ExitCode {
    match run(env::args_os().skip(1).collect()) {
        Ok(code) => ExitCode::from(code),
        Err(error) => {
            eprintln!("dsh-assistant: {error}");
            ExitCode::FAILURE
        }
    }
}

fn run(mut args: Vec<OsString>) -> Result<u8, String> {
    let mut repo = env::var_os("DSH_ASSISTANT_REPO")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from);
    if args.first().is_some_and(|arg| arg == "--repo") {
        if args.len() < 2 || args[1].is_empty() {
            return Err("--repo 需要仓库路径".into());
        }
        repo = Some(PathBuf::from(args.remove(1)));
        args.remove(0);
    }
    match args.first().and_then(|arg| arg.to_str()) {
        None if args.is_empty() => {
            println!("{HELP}");
            Ok(0)
        }
        Some("--help" | "-h" | "help") => {
            println!("{HELP}");
            Ok(0)
        }
        Some("--version" | "-V") => {
            println!("dsh-assistant {}", env!("CARGO_PKG_VERSION"));
            Ok(0)
        }
        Some("backup") => backup::run(&args[1..]).map(|()| 0),
        Some("restore") => restore::run(repo.as_deref(), &args[1..]).map(|()| 0),
        Some("uninstall") => uninstall::run(&args[1..]).map(|()| 0),
        Some("self-update") => self_update::run(repo.as_deref(), &args[1..]).map(|()| 0),
        Some("logs") => logs::run(&args[1..]),
        Some("health") => health::run(&args[1..]),
        Some("web") => web::run(&args[1..]).map(|()| 0),
        Some("__upgrade-probe") => upgrade::probe(&args[1..]).map(|()| 0),
        Some("__upgrade-checkpoint") => upgrade_transaction::checkpoint(&args[1..]).map(|()| 0),
        Some("__upgrade-commit") => upgrade_transaction::commit(&args[1..]).map(|()| 0),
        Some("__upgrade-start") => upgrade_transaction::start().map(|()| 0),
        Some("__upgrade-cold-rebuild-prepare") => {
            upgrade_transaction::cold_rebuild_prepare(&args[1..]).map(|()| 0)
        }
        Some("__upgrade-cold-rebuild-done") => upgrade_transaction::cold_rebuild_done().map(|()| 0),
        Some("__upgrade-stage-runtime") => {
            upgrade_transaction::stage_runtime(&args[1..]).map(|()| 0)
        }
        Some("upgrade") => run_upgrade(repo.as_deref(), &args[1..]),
        Some("service") => {
            if args
                .get(1)
                .is_some_and(|arg| arg == "--help" || arg == "-h")
            {
                println!("用法：dsh-assistant service <status|start|stop|restart|enable|disable>");
                return Ok(0);
            }
            match (args.len(), args.get(1).and_then(|arg| arg.to_str())) {
                (
                    2,
                    Some(action @ ("status" | "start" | "stop" | "restart" | "enable" | "disable")),
                ) => exit_status(
                    Command::new("systemctl")
                        .args(["--user", action, UNIT])
                        .status(),
                    "systemctl",
                ),
                _ => {
                    Err("用法：dsh-assistant service <status|start|stop|restart|enable|disable>".into())
                }
            }
        }
        Some(command @ ("install" | "doctor")) => {
            let script = match command {
                "install" => "deploy/install.sh",
                _ => "deploy/bin/doctor.sh",
            };
            let rest = &args[1..];
            let home = home_dir(rest)?;
            // 自举或默认缓存同步模式下，先由 CLI 同步 ~/.dsh-assistant/repo，再用同步后的新版脚本执行，
            // 避免运行旧缓存里的 install.sh 去渲染新版模板，且同一次安装不再联网 fetch 第二遍。
            let mut skip_repo_sync = false;
            let install_syncs_cache = command == "install"
                && repo.is_none()
                && !has_flag(rest, "--local")
                && !has_flag(rest, "--link")
                && !has_flag(rest, "--offline")
                && !has_flag(rest, "--dry-run")
                && !has_flag(rest, "--help")
                && !has_flag(rest, "-h")
                && home.join("repo").join(".git").is_dir();
            let root = if install_syncs_cache {
                skip_repo_sync = true;
                install_from_remote(rest, &home)?
            } else {
                match repo_root(repo.as_deref(), &home)? {
                    Some(root) => root,
                    // 没有本地 checkout 时只有 install 能给出明确参数提示或尝试自举。
                    None if command == "install" => {
                        skip_repo_sync = true;
                        install_from_remote(rest, &home)?
                    }
                    None => return Err("请在项目 checkout 中运行，或用 --repo 指定项目路径".into()),
                }
            };
            let mut child = Command::new("bash");
            child.arg(root.join(script)).args(rest);
            if skip_repo_sync {
                child.env("DSH_ASSISTANT_SKIP_REPO_SYNC", "1");
            }
            exit_status(child.status(), script)
        }
        _ => Err("未知命令，请运行 dsh-assistant --help".into()),
    }
}

fn run_upgrade(explicit_repo: Option<&Path>, raw_args: &[OsString]) -> Result<u8, String> {
    let (sync, repo_url, repo_ref, forwarded) = parse_upgrade_sync_args(raw_args)?;
    let home = home_dir(&forwarded)?;
    let is_dry_or_help = forwarded
        .iter()
        .any(|arg| arg == "--dry-run" || arg == "--help" || arg == "-h");

    // 先记下 repo 当前的 HEAD 与"上一次已确立的 Profile 生效 commit"：--sync 之后
    // 仓库 HEAD 会变，而 Profile 生效版本只能来自上一次升级结果，绝不拿当前 HEAD 冒充。
    let resolved = repo_root(explicit_repo, &home)?;
    let from_app_commit = resolved.as_deref().and_then(upgrade_transaction::app_commit);
    let previous_effective = upgrade_transaction::previous_effective(&home);
    let head_repo = resolved.clone();

    let root = if sync {
        let effective_url = repo_url
            .or_else(|| {
                env::var("DSH_ASSISTANT_REPO_URL")
                    .ok()
                    .filter(|v| !v.is_empty())
            })
            .unwrap_or_else(|| DEFAULT_REPO_URL.to_owned());
        let effective_ref = repo_ref
            .or_else(|| {
                env::var("DSH_ASSISTANT_REPO_REF")
                    .ok()
                    .filter(|v| !v.is_empty())
            })
            .unwrap_or_else(|| DEFAULT_REPO_REF.to_owned());

        let cache = home.join("repo");
        let sync_result = match resolved {
            None => sync_repo_cache(&home, &effective_url, &effective_ref),
            Some(root) => {
                let is_cache = cache.canonicalize().ok().is_some_and(|c| c == root);
                if is_cache {
                    sync_repo_cache(&home, &effective_url, &effective_ref)
                } else if is_git_dirty(&root) {
                    Err(format!(
                        "本地开发仓库 {} 存在未提交改动，拒绝 --sync 覆盖（请先提交/清理，或去掉 --sync）",
                        root.display()
                    ))
                } else {
                    eprintln!(
                        "dsh-assistant: 当前使用本地开发仓库 {}（非缓存目录 {}），跳过 --sync 远端同步",
                        root.display(),
                        cache.display()
                    );
                    Ok(root)
                }
            }
        };
        match sync_result {
            Ok(root) => root,
            Err(error) => {
                if !is_dry_or_help && home.exists() {
                    let from_ver = upgrade_transaction::probe_dsh_version(None);
                    // 同步可能在 checkout 到目标 commit 之后才失败（例如新代码缺部署脚本），
                    // 所以结束时必须重新读一次 HEAD；Profile 没被碰过，生效版本沿用上一次的。
                    let cache = home.join("repo");
                    let repo_at_end = head_repo
                        .clone()
                        .or_else(|| cache.exists().then_some(cache));
                    let facts = upgrade_transaction::UpgradeFacts {
                        from_app_commit: from_app_commit.clone(),
                        to_app_commit: repo_at_end
                            .as_deref()
                            .and_then(upgrade_transaction::app_commit),
                        effective_app_commit: previous_effective.clone(),
                        cold_rebuild: None,
                    };
                    let _ = upgrade_transaction::write_upgrade_result_with(
                        &home,
                        "failed",
                        &from_ver,
                        &from_ver,
                        &error,
                        Some(&facts),
                        // --sync 失败时 Profile 没被碰过：生效运行时仍是原来那份未核实的 dsh。
                        None,
                    );
                }
                return Err(error);
            }
        }
    } else {
        repo_root(explicit_repo, &home)?
            .ok_or_else(|| "请在项目 checkout 中运行，或用 --repo 指定项目路径".to_owned())?
    };

    upgrade_transaction::run(&root, &forwarded, from_app_commit.as_deref())
}

fn parse_upgrade_sync_args(
    args: &[OsString],
) -> Result<(bool, Option<String>, Option<String>, Vec<OsString>), String> {
    let mut sync = false;
    let mut repo_url: Option<String> = None;
    let mut repo_ref: Option<String> = None;
    let mut forwarded = Vec::with_capacity(args.len());

    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        match arg.to_str() {
            Some("--sync") => sync = true,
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
            _ => forwarded.push(arg.clone()),
        }
    }
    Ok((sync, repo_url, repo_ref, forwarded))
}

fn is_git_dirty(dir: &Path) -> bool {
    let Ok(output) = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(["status", "--porcelain"])
        .output()
    else {
        return false;
    };
    output.status.success() && !output.stdout.is_empty()
}

/// 默认的安装来源：dsh-assistant 的 GitHub 仓库与分支。
pub(crate) const DEFAULT_REPO_URL: &str = "https://github.com/junjiangao/dsh-ai-assistant.git";
pub(crate) const DEFAULT_REPO_REF: &str = "main";

pub(crate) fn is_checkout(dir: &Path) -> bool {
    dir.join("deploy/install.sh").is_file()
        && dir.join("deploy/upgrade.sh").is_file()
        && dir.join("deploy/bin/doctor.sh").is_file()
}

/// 定位仓库目录：--repo → DSH_ASSISTANT_REPO → 当前目录 → 数据根下的 repo 缓存。
///
/// 返回 `Ok(None)` 表示四处都没有 checkout；调用方决定是自举（install）还是报错。
pub(crate) fn repo_root(explicit: Option<&Path>, home: &Path) -> Result<Option<PathBuf>, String> {
    if let Some(dir) = explicit {
        let root = dir
            .canonicalize()
            .map_err(|error| format!("无法读取仓库路径 {}：{error}", dir.display()))?;
        return if is_checkout(&root) {
            Ok(Some(root))
        } else {
            Err(format!("{} 缺少项目部署脚本", root.display()))
        };
    }
    let cwd = env::current_dir().map_err(|error| format!("无法读取当前目录：{error}"))?;
    if let Some(root) = cwd.ancestors().find(|dir| is_checkout(dir)) {
        return Ok(Some(root.to_path_buf()));
    }
    // install 的默认路径：数据根里的本地缓存（与 deploy/install.sh 的 REPO_CACHE 同一个目录）。
    let cache = home.join("repo");
    if is_checkout(&cache) {
        let root = cache
            .canonicalize()
            .map_err(|error| format!("无法读取仓库路径 {}：{error}", cache.display()))?;
        return Ok(Some(root));
    }
    Ok(None)
}

/// 从参数里取 `<flag> <value>` 或 `<flag>=<value>`；缺值时返回 None。
fn flag_value(args: &[OsString], flag: &str) -> Option<OsString> {
    let prefix = format!("{flag}=");
    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        if arg == flag {
            return iter.next().filter(|value| !value.is_empty()).cloned();
        }
        if let Some(text) = arg.to_str() {
            if let Some(value) = text.strip_prefix(&prefix) {
                if !value.is_empty() {
                    return Some(OsString::from(value));
                }
            }
        }
    }
    None
}

fn has_flag(args: &[OsString], flag: &str) -> bool {
    args.iter().any(|arg| arg == flag)
}

/// 数据根：--home → ASSISTANT_HOME → ~/.dsh-assistant（与 deploy/install.sh 同源）。
pub(crate) fn home_dir(args: &[OsString]) -> Result<PathBuf, String> {
    if let Some(value) = flag_value(args, "--home") {
        return Ok(PathBuf::from(value));
    }
    if let Some(home) = env::var_os("ASSISTANT_HOME").filter(|value| !value.is_empty()) {
        return Ok(PathBuf::from(home));
    }
    let user = env::var_os("HOME")
        .filter(|value| !value.is_empty())
        .ok_or("无法读取 HOME，请用 --home 指定数据根")?;
    Ok(PathBuf::from(user).join(".dsh-assistant"))
}

/// install 自举：把远端仓库同步到数据根内的缓存，返回该目录。
///
/// `--local`、`--link` 和 `--offline` 跳过 Git 同步，因此需要可用的本地 checkout 或缓存。
/// 返回刚同步好的缓存，调用方让 deploy/install.sh 复用它并跳过重复 Git 同步。
fn install_from_remote(args: &[OsString], home: &Path) -> Result<PathBuf, String> {
    let target = home.join("repo");
    if has_flag(args, "--offline") {
        return Err(format!(
            "没有本地 checkout：--offline 需要已有的 {}，或先用 --repo 指定项目路径",
            target.display()
        ));
    }
    if has_flag(args, "--local") || has_flag(args, "--link") {
        return Err(
            "没有本地 checkout：--local/--link 需要在项目目录内运行，或用 --repo 指定项目路径".into(),
        );
    }
    let url = flag_value(args, "--repo-url")
        .or_else(|| env::var_os("DSH_ASSISTANT_REPO_URL").filter(|value| !value.is_empty()))
        .map_or_else(|| OsString::from(DEFAULT_REPO_URL), OsString::from);
    let reference = flag_value(args, "--ref")
        .or_else(|| env::var_os("DSH_ASSISTANT_REPO_REF").filter(|value| !value.is_empty()))
        .map_or_else(|| OsString::from(DEFAULT_REPO_REF), OsString::from);
    let url = url.to_string_lossy().into_owned();
    let reference = reference.to_string_lossy().into_owned();
    sync_repo_cache(home, &url, &reference)
}

/// 将远端仓库同步到 `$DSH_HOME/repo` 缓存目录，返回规范化后的路径。
pub(crate) fn sync_repo_cache(home: &Path, url: &str, reference: &str) -> Result<PathBuf, String> {
    let target = home.join("repo");
    let dir = target.to_string_lossy().into_owned();
    if target.join(".git").is_dir() {
        eprintln!("dsh-assistant: 更新本地缓存 {dir}");
        // 按目标 URL 拉取而不是 fetch origin：缓存里的 origin 可能是上一次的仓库，
        // 换 --repo-url 时必须从新地址取代码。
        git(&["-C", &dir, "fetch", "--depth", "1", url, reference])?;
        git(&["-C", &dir, "checkout", "--force", "--detach", "FETCH_HEAD"])?;
    } else if target.exists() {
        return Err(format!(
            "{} 已存在但不是 git 仓库；移走它，或用 --repo 指定项目路径",
            target.display()
        ));
    } else {
        eprintln!("dsh-assistant: 克隆 {url}（{reference}）到 {dir}");
        fs::create_dir_all(home)
            .map_err(|error| format!("无法准备数据根 {}：{error}", home.display()))?;
        git(&["clone", "--depth", "1", "--branch", reference, url, &dir])?;
    }
    if !is_checkout(&target) {
        return Err(format!(
            "{} 不是有效的项目 checkout（缺少 deploy/install.sh）",
            target.display()
        ));
    }
    target
        .canonicalize()
        .map_err(|error| format!("无法读取仓库路径 {}：{error}", target.display()))
}

fn git(args: &[&str]) -> Result<(), String> {
    let status = Command::new("git")
        .args(args)
        .status()
        .map_err(|error| format!("无法启动 git：{error}（或用 --repo 指定已有的项目目录）"))?;
    if status.success() {
        Ok(())
    } else {
        Err(format!("git {} 失败（{status}）", args.join(" ")))
    }
}

pub(crate) fn exit_status(result: std::io::Result<ExitStatus>, program: &str) -> Result<u8, String> {
    let status = result.map_err(|error| format!("无法启动 {program}：{error}"))?;
    use std::os::unix::process::ExitStatusExt;
    Ok(status
        .code()
        .or_else(|| status.signal().map(|signal| 128 + signal))
        .and_then(|code| u8::try_from(code).ok())
        .unwrap_or(1))
}
