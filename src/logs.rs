use crate::{exit_status, UNIT};
use std::ffi::OsString;
use std::process::Command;

const HELP: &str = "\
用法：dsh-assistant logs [-f|--follow] [-n|--lines <N>] [--since <时间>] [--priority <级别>] [其他 journalctl 参数]

查看 dsh-assistant.service 的 systemd 用户日志。
未指定 -f/--follow 时默认追加 -n 100 --no-pager。";

pub fn run(args: &[OsString]) -> Result<u8, String> {
    let mut follow = false;
    let mut has_lines = false;
    let mut has_pager = false;

    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        match arg.to_str() {
            Some("-h" | "--help") => {
                println!("{HELP}");
                return Ok(0);
            }
            Some("-f" | "--follow") => {
                follow = true;
            }
            Some("-n" | "--lines") => {
                has_lines = true;
                if i + 1 >= args.len() || args[i + 1].is_empty() {
                    return Err(format!("{} 需要行数参数", arg.to_string_lossy()));
                }
                i += 1;
            }
            Some("--since" | "--priority" | "-p") => {
                if i + 1 >= args.len() || args[i + 1].is_empty() {
                    return Err(format!("{} 需要参数值", arg.to_string_lossy()));
                }
                i += 1;
            }
            Some("--no-pager" | "--pager-end") => {
                has_pager = true;
            }
            Some(text) if text.starts_with("--lines=") => {
                has_lines = true;
            }
            Some(text)
                if text.starts_with("-n")
                    && text.len() > 2
                    && text[2..].bytes().all(|b| b.is_ascii_digit()) =>
            {
                has_lines = true;
            }
            _ => {}
        }
        i += 1;
    }

    let mut command = Command::new("journalctl");
    command.args(["--user", "-u", UNIT]);
    if !follow {
        if !has_lines {
            command.args(["-n", "100"]);
        }
        if !has_pager {
            command.arg("--no-pager");
        }
    }
    command.args(args);
    exit_status(command.status(), "journalctl")
}
