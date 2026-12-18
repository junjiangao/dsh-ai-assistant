use crate::{home_dir, UNIT};
use std::env;
use std::ffi::OsString;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::process::Command;

const HELP: &str = "\
用法：dsh-assistant uninstall [--home <数据根>] [--remove-runtimes] [--purge --yes]

停止并禁用 dsh-assistant.service，移除 systemd 用户单元并重载。
默认保留数据根（~/.dsh-assistant）与配置目录（~/.config/dsh-assistant）；
  --remove-runtimes  仅移除私有运行时与部署制品，保留用户业务数据
  --purge --yes      一并删除数据根与配置目录（未决事务期间禁止删除恢复材料）";
const IM_GATEWAY: &str = "dsh-assistant-im-gateway.service";

pub fn run(args: &[OsString]) -> Result<(), String> {
    let mut purge = false;
    let mut yes = false;
    let mut remove_runtimes = false;
    let mut home_args: Vec<OsString> = Vec::new();

    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        match arg.to_str() {
            Some("-h" | "--help") => {
                println!("{HELP}");
                return Ok(());
            }
            Some("--purge") => purge = true,
            Some("--yes") => yes = true,
            Some("--remove-runtimes") => remove_runtimes = true,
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
                    "未知 uninstall 参数 {}。{HELP}",
                    arg.to_string_lossy()
                ));
            }
        }
    }

    if purge && !yes {
        return Err("--purge 会永久删除数据根与配置目录，请同时传入 --yes 确认".into());
    }

    let home = home_dir(&home_args)?;
    // Section 9: 未决事务期间不得删除恢复材料。
    if (purge || remove_runtimes) && (crate::private_runtime::switch::has_pending_private_txn(&home)
        || home.join("run/upgrade-transaction/journal.json").is_file())
    {
        return Err("检测到未决升级事务，禁止删除恢复材料或清理数据根；请先执行 dsh-assistant upgrade --recover".into());
    }
    let config_dir = config_dir()?;
    let unit_file = unit_file_path()?;

    let unit_dir = unit_file.parent().ok_or("无法定位用户单元目录")?;
    for name in ["dsh-assistant-reconcile-boot.service", "dsh-assistant-reconcile.service"] {
        run_systemctl_best_effort(&["--user", "stop", name]);
    }
    run_systemctl_best_effort(&["--user", "disable", "dsh-assistant-reconcile-boot.service"]);
    run_systemctl_best_effort(&["--user", "stop", UNIT]);
    run_systemctl_best_effort(&["--user", "disable", UNIT]);

    let gateway = unit_dir.join(IM_GATEWAY);
    // 卸载时一并清理同实例残留的旧入口。新安装不再提供此单元。
    // 只停止由当前数据根安装的入口，不碰手写或报告为其他实例的同名单元。
    let stop_gateway = home.canonicalize().ok().is_some_and(|root| {
        let escaped = root.to_string_lossy().replace('%', "%%").replace('\\', "\\\\").replace('"', "\\\"");
        let binding = format!("Environment=\"DSH_HOME={escaped}\"");
        root.join("im-gateway/deploy/im-gateway.mjs").is_file()
            && fs::read_to_string(&gateway).ok().is_some_and(|unit| unit.lines().any(|line| line == binding))
    });
    if stop_gateway {
        let stopped = Command::new("systemctl").args(["--user", "stop", IM_GATEWAY]).status()
            .map_err(|error| format!("无法停止独立消息入口：{error}"))?;
        if !stopped.success() {
            return Err("独立消息入口未能停止，暂不删除它的单元或数据".into());
        }
        run_systemctl_best_effort(&["--user", "disable", IM_GATEWAY]);
    }

    for file in [unit_file.clone(), unit_dir.join("dsh-assistant-reconcile.service"),
        unit_dir.join("dsh-assistant-reconcile-boot.service"), unit_dir.join("dsh-assistant.service.d/50-upgrade-gate.conf")]
        .into_iter().chain(stop_gateway.then_some(gateway)) {
        match fs::remove_file(&file) {
            Ok(()) => println!("已移除用户配置：{}", file.display()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(format!("无法移除 {}：{error}", file.display())),
        }
    }

    run_systemctl_best_effort(&["--user", "daemon-reload"]);

    if purge && yes {
        remove_dir_if_exists(&home, "数据根")?;
        remove_dir_if_exists(&config_dir, "配置目录")?;
        println!("卸载并清理完成。");
    } else if remove_runtimes {
        for sub in ["runtimes", "releases", "deployments", "staging", "rollback", "quarantine"] {
            remove_dir_if_exists(&home.join(sub), sub)?;
        }
        println!("已移除私有程序目录，并保留用户数据根：{}", home.display());
    } else {
        println!("已保留数据根：{}", home.display());
        println!("已保留配置目录：{}", config_dir.display());
        println!("如需彻底删除，请运行：dsh-assistant uninstall --purge --yes");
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

fn unit_file_path() -> Result<PathBuf, String> {
    let base = if let Some(xdg) = env::var_os("XDG_CONFIG_HOME").filter(|v| !v.is_empty()) {
        PathBuf::from(xdg)
    } else {
        let user_home = env::var_os("HOME")
            .filter(|v| !v.is_empty())
            .ok_or("无法读取 HOME")?;
        PathBuf::from(user_home).join(".config")
    };
    Ok(base.join("systemd/user").join(UNIT))
}

fn run_systemctl_best_effort(args: &[&str]) {
    let _ = Command::new("systemctl").args(args).status();
}

fn remove_dir_if_exists(path: &Path, label: &str) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            if meta.is_dir() {
                fs::remove_dir_all(path)
                    .map_err(|error| format!("无法删除{label} {}：{error}", path.display()))?;
            } else {
                fs::remove_file(path)
                    .map_err(|error| format!("无法删除{label} {}：{error}", path.display()))?;
            }
            println!("已删除{label}：{}", path.display());
            Ok(())
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            println!("{label}不存在，跳过：{}", path.display());
            Ok(())
        }
        Err(error) => Err(format!("无法检查{label} {}：{error}", path.display())),
    }
}
