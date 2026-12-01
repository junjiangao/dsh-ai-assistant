mod backup;
mod upgrade;
mod upgrade_transaction;
mod web;

use std::env;
use std::ffi::OsString;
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
部署命令从 --repo、DSH_ASSISTANT_REPO 或当前目录定位项目 checkout。";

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
        Some("upgrade") => upgrade_transaction::run(&repo_root(repo.as_deref())?, &args[1..]),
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
            let root = repo_root(repo.as_deref())?;
            let mut child = Command::new("bash");
            child.arg(root.join(script)).args(&args[1..]);
            exit_status(child.status(), script)
        }
        _ => Err("未知命令，请运行 dsh-assistant --help".into()),
    }
}

fn repo_root(explicit: Option<&Path>) -> Result<PathBuf, String> {
    let is_repo = |dir: &Path| {
        dir.join("deploy/install.sh").is_file()
            && dir.join("deploy/upgrade.sh").is_file()
            && dir.join("deploy/bin/doctor.sh").is_file()
    };
    if let Some(dir) = explicit {
        let root = dir
            .canonicalize()
            .map_err(|error| format!("无法读取仓库路径 {}：{error}", dir.display()))?;
        return if is_repo(&root) {
            Ok(root)
        } else {
            Err(format!("{} 缺少项目部署脚本", root.display()))
        };
    }
    let cwd = env::current_dir().map_err(|error| format!("无法读取当前目录：{error}"))?;
    cwd.ancestors()
        .find(|dir| is_repo(dir))
        .map(Path::to_path_buf)
        .ok_or_else(|| "请在项目 checkout 中运行，或用 --repo 指定项目路径".into())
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
