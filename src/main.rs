mod backup;
mod upgrade;
mod upgrade_transaction;
mod web;

use std::env;
use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode, ExitStatus};

const UNIT: &str = "dsh-assistant.service";
const HELP: &str = "\
用法：dsh-assistant [--repo <仓库目录>] <命令> [参数]

  install [参数]        安装助手和用户服务
  upgrade [参数]        检查或升级 DSH 和助手
  backup [参数]         备份已停止的助手实例
  doctor [参数]         检查实例与通道
  web                   启动用户服务并在浏览器打开控制台
  service <状态操作>    status / start / stop / restart

install、upgrade、backup、doctor 支持 --help。
部署命令依次从 --repo、DSH_ASSISTANT_REPO、当前目录、数据根下的 repo 缓存定位项目 checkout；
install 找不到本地 checkout 时，按 --repo-url（默认 GitHub）与 --ref（默认 main）同步到
数据根下的 repo（数据根由 --home / ASSISTANT_HOME 决定，默认 ~/.dsh-assistant）。
--local / --offline 交给 deploy/install.sh：前者用当前 checkout，后者只用已有缓存、不联网。";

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
        Some("web") => web::run(&args[1..]).map(|()| 0),
        Some("__upgrade-probe") => upgrade::probe(&args[1..]).map(|()| 0),
        Some("__upgrade-checkpoint") => upgrade_transaction::checkpoint(&args[1..]).map(|()| 0),
        Some("__upgrade-commit") => upgrade_transaction::commit().map(|()| 0),
        Some("__upgrade-start") => upgrade_transaction::start().map(|()| 0),
        Some("__upgrade-stage-runtime") => {
            upgrade_transaction::stage_runtime(&args[1..]).map(|()| 0)
        }
        Some("upgrade") => {
            let home = home_dir(&args[1..])?;
            let root = repo_root(repo.as_deref(), &home)?.ok_or_else(|| {
                "请在项目 checkout 中运行，或用 --repo 指定项目路径".to_owned()
            })?;
            upgrade_transaction::run(&root, &args[1..])
        }
        Some("service") => {
            if args
                .get(1)
                .is_some_and(|arg| arg == "--help" || arg == "-h")
            {
                println!("用法：dsh-assistant service <status|start|stop|restart>");
                return Ok(0);
            }
            match (args.len(), args.get(1).and_then(|arg| arg.to_str())) {
                (2, Some(action @ ("status" | "start" | "stop" | "restart"))) => exit_status(
                    Command::new("systemctl")
                        .args(["--user", action, UNIT])
                        .status(),
                    "systemctl",
                ),
                _ => Err("用法：dsh-assistant service <status|start|stop|restart>".into()),
            }
        }
        Some(command @ ("install" | "doctor")) => {
            let script = match command {
                "install" => "deploy/install.sh",
                _ => "deploy/bin/doctor.sh",
            };
            let rest = &args[1..];
            let home = home_dir(rest)?;
            // 自举时把已同步的缓存交给 deploy/install.sh，同一次安装不再联网 fetch 第二遍，
            // 同时不篡改 --offline（首次缓存仍需联网安装部署脚本依赖）。
            let mut skip_repo_sync = false;
            let root = match repo_root(repo.as_deref(), &home)? {
                Some(root) => root,
                // 没有本地 checkout 时只有 install 能自举：先把仓库同步到数据根内的缓存。
                None if command == "install" => {
                    skip_repo_sync = true;
                    install_from_remote(rest, &home)?
                }
                None => return Err("请在项目 checkout 中运行，或用 --repo 指定项目路径".into()),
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

/// 默认的安装来源：dsh-assistant 的 GitHub 仓库与分支。
const DEFAULT_REPO_URL: &str = "https://github.com/junjiangao/dsh-ai-assistant.git";
const DEFAULT_REPO_REF: &str = "main";

fn is_checkout(dir: &Path) -> bool {
    dir.join("deploy/install.sh").is_file()
        && dir.join("deploy/upgrade.sh").is_file()
        && dir.join("deploy/bin/doctor.sh").is_file()
}

/// 定位仓库目录：--repo → DSH_ASSISTANT_REPO → 当前目录 → 数据根下的 repo 缓存。
///
/// 返回 `Ok(None)` 表示四处都没有 checkout；调用方决定是自举（install）还是报错。
fn repo_root(explicit: Option<&Path>, home: &Path) -> Result<Option<PathBuf>, String> {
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
fn home_dir(args: &[OsString]) -> Result<PathBuf, String> {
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
/// `--local` / `--link` / `--offline` 都表达"不联网"，此时必须已有本地 checkout，直接报错。
/// 返回值是刚同步好的缓存目录；调用方会让 deploy/install.sh 以 `--offline` 复用它。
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
    let dir = target.to_string_lossy().into_owned();
    if target.join(".git").is_dir() {
        eprintln!("dsh-assistant: 更新本地缓存 {dir}");
        // 按目标 URL 拉取而不是 fetch origin：缓存里的 origin 可能是上一次的仓库，
        // 换 --repo-url 时必须从新地址取代码。
        git(&["-C", &dir, "fetch", "--depth", "1", &url, &reference])?;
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
        git(&["clone", "--depth", "1", "--branch", &reference, &url, &dir])?;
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

fn exit_status(result: std::io::Result<ExitStatus>, program: &str) -> Result<u8, String> {
    let status = result.map_err(|error| format!("无法启动 {program}：{error}"))?;
    use std::os::unix::process::ExitStatusExt;
    Ok(status
        .code()
        .or_else(|| status.signal().map(|signal| 128 + signal))
        .and_then(|code| u8::try_from(code).ok())
        .unwrap_or(1))
}
