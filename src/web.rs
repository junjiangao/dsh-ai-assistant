use std::ffi::OsString;
use std::process::{Command, Stdio};
use std::thread::sleep;
use std::time::{Duration, Instant};

use crate::UNIT;

pub fn run(args: &[OsString]) -> Result<(), String> {
    match args {
        [] => {}
        [help] if help == "--help" || help == "-h" => {
            println!("用法：dsh-assistant web");
            return Ok(());
        }
        _ => return Err("用法：dsh-assistant web".into()),
    }
    let status = Command::new("systemctl")
        .args(["--user", "start", UNIT])
        .status()
        .map_err(|error| format!("无法启动 systemctl：{error}"))?;
    if !status.success() {
        return Err("无法启动助手用户服务，请用 dsh-assistant service status 检查".into());
    }

    let deadline = Instant::now() + Duration::from_secs(15);
    let url = loop {
        if let Some(url) = current_url()? {
            break url;
        }
        if Instant::now() >= deadline {
            return Err("等待 Web 控制台超时，请用 dsh-assistant service status 检查".into());
        }
        sleep(Duration::from_millis(250));
    };
    let opened = Command::new("xdg-open")
        .arg(url)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map_err(|error| format!("无法打开系统浏览器：{error}"))?;
    if !opened.success() {
        return Err("无法打开系统浏览器，请在本机图形会话中运行".into());
    }
    println!("已打开本机 DSH Web 控制台");
    Ok(())
}

fn current_url() -> Result<Option<String>, String> {
    let output = Command::new("systemctl")
        .args(["--user", "show", UNIT, "-p", "InvocationID", "--value"])
        .output()
        .map_err(|error| format!("无法读取用户服务状态：{error}"))?;
    let invocation = String::from_utf8_lossy(&output.stdout);
    let invocation = invocation.trim();
    if !output.status.success()
        || invocation.len() != 32
        || !invocation.bytes().all(|byte| byte.is_ascii_hexdigit())
        || invocation.bytes().all(|byte| byte == b'0')
    {
        return Ok(None);
    }

    let output = Command::new("journalctl")
        .args([
            "--user",
            "--no-pager",
            "--output=cat",
            "--lines=1",
            "--grep=^dsh web: ",
        ])
        .arg(format!("_SYSTEMD_INVOCATION_ID={invocation}"))
        .output()
        .map_err(|error| format!("无法读取当前 Web 控制台入口：{error}"))?;
    if !output.status.success() {
        return Ok(None);
    }
    Ok(String::from_utf8_lossy(&output.stdout)
        .lines()
        .find_map(launch_url)
        .map(str::to_owned))
}

fn launch_url(line: &str) -> Option<&str> {
    let url = line.strip_prefix("dsh web: ")?;
    let endpoint = url
        .strip_prefix("http://127.0.0.1:")
        .or_else(|| url.strip_prefix("https://127.0.0.1:"))?;
    let (port, token) = endpoint.split_once("/?token=")?;
    if port.parse::<u16>().ok()? == 0
        || token.is_empty()
        || !token
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
    {
        return None;
    }
    Some(url)
}
