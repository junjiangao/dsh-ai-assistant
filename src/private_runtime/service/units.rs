//! 在停服前渲染并核验，事务只写固定的单元文件，不遍历或重写用户配置。
use super::*;
use std::io::Write;
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
use std::process::Stdio;

const FILES: [&str; 4] = [
    "dsh-assistant-reconcile.service",
    "dsh-assistant-reconcile-boot.service",
    "dsh-assistant.service.d/50-upgrade-gate.conf",
    "dsh-assistant.service",
];

fn read(path: &Path) -> Result<Value, String> {
    match fs::symlink_metadata(path) {
        Ok(m) if m.is_file() => {
            let text = fs::read_to_string(path).map_err(|e| e.to_string())?;
            Ok(json!({"text":text,"mode":m.permissions().mode() & 0o777}))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Value::Null),
        _ => Err(format!("单元 {} 不是普通文件或不可读", path.display())),
    }
}

fn unit_dir() -> Result<PathBuf, String> {
    let runtime = unit_path()?;
    let dropins = runtime.parent().ok_or("无效的服务目录")?;
    if dropins.is_symlink() {
        return Err("用户单元覆盖目录是软链接，保留原件".into());
    }
    Ok(dropins.parent().ok_or("缺少服务目录")?.to_owned())
}

fn render(target: &ResolvedInstance, script: &Path, old: &Value) -> Result<Value, String> {
    let pnpm = target.manifest["tools"]["pnpm"]
        .as_str()
        .ok_or("缺少 pnpm 路径")?;
    let mut child = Command::new(&target.runtime.node)
        .arg(script)
        .arg("upgrade")
        .arg(&target.home)
        .arg(std::env::current_exe().map_err(|e| e.to_string())?)
        .arg(&target.runtime.node)
        .arg(pnpm)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("无法启动单元渲染器：{e}"))?;
    let mut input = json!({});
    for name in FILES {
        input[name] = old[name]["text"].clone();
    }
    let sent = child
        .stdin
        .take()
        .ok_or("无法传入单元")?
        .write_all(input.to_string().as_bytes());
    let out = child.wait_with_output().map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err(format!(
            "服务配置预检失败，未停服：{}",
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    sent.map_err(|e| e.to_string())?;
    let files: Value = serde_json::from_slice(&out.stdout).map_err(|e| e.to_string())?;
    let mut next = json!({});
    for name in FILES {
        let text = files[name]
            .as_str()
            .filter(|s| s.starts_with("# dsh-assistant managed sha256="))
            .ok_or("目标单元缺失")?;
        next[name] = json!({"text":text,"mode":old[name]["mode"].as_u64().unwrap_or(0o644)});
    }
    Ok(next)
}

fn verify(home: &Path, next: &Value, runtime: &Value) -> Result<(), String> {
    let dir = home
        .join("run")
        .join(format!("unit-check-{}-{}", std::process::id(), now_ms()?));
    fs::DirBuilder::new()
        .mode(0o700)
        .create(&dir)
        .map_err(|e| e.to_string())?;
    let result = (|| {
        let mut cmd = Command::new("systemd-analyze");
        cmd.args(["--user", "verify", "--man=no"]);
        for name in FILES {
            if let Some(text) = next[name]["text"].as_str() {
                atomic_write_bytes(&dir.join(name), text.as_bytes(), 0o600)?;
                if name.ends_with(".service") {
                    cmd.arg(dir.join(name));
                }
            }
        }
        atomic_write_bytes(
            &dir.join("dsh-assistant.service.d/90-private-runtime.conf"),
            runtime["next"].as_str().ok_or("缺少启动入口")?.as_bytes(),
            0o600,
        )?;
        let out = match cmd.output() {
            Ok(out) => out,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                eprintln!("upgrade: 未安装 systemd-analyze，跳过静态语法检查");
                return Ok(());
            }
            Err(e) => return Err(e.to_string()),
        };
        let diagnostics = String::from_utf8_lossy(&out.stderr);
        if !out.status.success()
            || diagnostics
                .lines()
                .any(|line| line.contains(&*dir.to_string_lossy()))
        {
            return Err(
                "候选 systemd 单元未通过 systemd-analyze --user verify，请检查模板和启动路径"
                    .into(),
            );
        }
        Ok(())
    })();
    let _ = fs::remove_dir_all(dir);
    result
}

pub(super) fn prepare(target: &ResolvedInstance, state: &mut Value) -> Result<(), String> {
    let home = &target.home;
    let script = target
        .artifact_dir
        .as_ref()
        .ok_or("缺少制品")?
        .join("deploy/systemd/render.mjs");
    let rollback = state["kind"] == "explicit-rollback";
    let snapshot = rollback_dir(home, &target.generation_id).join("units.json");
    let meta = if rollback {
        read_json_file(&snapshot.with_file_name("rollback.json"))?
    } else {
        Value::Null
    };
    let saved = !meta["unitDigest"].is_null();
    if !script.is_file() && !saved {
        // 旧制品没有渲染器，继续使用已验证的主单元及受管启动覆盖项。
        return Ok(());
    }
    let dir = unit_dir()?;
    if Path::new(&property("FragmentPath")?) != dir.join(UNIT) {
        return Err("主服务来自其他目录，不能覆盖".into());
    }
    let mut old = json!({});
    for name in FILES {
        old[name] = read(&dir.join(name))?;
    }
    let next = if saved {
        let record = read_json_file(&snapshot)?;
        if record["generation"] != target.generation_id
            || record["home"] != json!(home)
            || meta["unitDigest"] != super::super::hash::sha256_file(&snapshot)?
            || record["cli"] != state["unitChange"]["cli"]
        {
            return Err("回滚单元快照与目标代或 CLI 不匹配".into());
        }
        // 不能用快照覆盖手工修改。跨多代回退时允许已核实的受管模板差异。
        if old != record["next"] {
            let current = resolve_managed_runtime(home, None)?;
            let renderer = current
                .artifact_dir
                .as_ref()
                .ok_or("缺少当前制品")?
                .join("deploy/systemd/render.mjs");
            render(&current, &renderer, &old)?;
        }
        record["old"].clone()
    } else {
        render(target, &script, &old)?
    };
    if !next[UNIT]["text"].is_string() {
        return Err("缺少主单元".into());
    }
    verify(home, &next, &state["unitChange"])?;
    state["unitFiles"] = json!({"home":home,"dir":dir,"cli":state["unitChange"]["cli"],
        "generation":state["fromGenerationId"],"old":old,"next":next});
    Ok(())
}

pub(super) fn apply(change: &Value, restore: bool) -> Result<(), String> {
    if change.is_null() {
        return Ok(());
    }
    let dir = unit_dir()?;
    if change["dir"] != json!(dir) {
        return Err("用户单元目录发生变化".into());
    }
    apply_in(&dir, change, restore)
}

fn apply_in(dir: &Path, change: &Value, restore: bool) -> Result<(), String> {
    for name in FILES {
        let path = dir.join(name);
        let actual = read(&path)?;
        let desired = &change[if restore { "old" } else { "next" }][name];
        if &actual == desired {
            continue;
        }
        if actual != change[if restore { "next" } else { "old" }][name] {
            return Err(format!("维护期间 {name} 被修改，保留原件"));
        }
        if desired.is_null() {
            fs::remove_file(&path).map_err(|e| e.to_string())?;
            sync_dir(path.parent().ok_or("缺少单元目录")?)?;
        } else {
            let mode = desired["mode"].as_u64().ok_or("缺少文件权限")? as u32 & 0o777;
            atomic_write_bytes(
                &path,
                desired["text"].as_str().ok_or("缺少单元内容")?.as_bytes(),
                mode,
            )?;
        }
    }
    Ok(())
}

#[test]
fn partial_update_restores_files_modes_and_preserves_user_edits() {
    let dir = std::env::temp_dir().join(format!(
        "unit-test-{}-{}",
        std::process::id(),
        now_ms().unwrap()
    ));
    fs::create_dir(&dir).unwrap();
    atomic_write_bytes(&dir.join(UNIT), b"original", 0o640).unwrap();
    let mut change = json!({"old":{},"next":{}});
    for name in FILES {
        change["old"][name] = read(&dir.join(name)).unwrap();
        change["next"][name] = json!({"text":"candidate","mode":0o644});
    }
    atomic_write_bytes(&dir.join(FILES[0]), b"candidate", 0o644).unwrap();
    apply_in(&dir, &change, true).unwrap();
    assert!(!dir.join(FILES[0]).exists());
    apply_in(&dir, &change, false).unwrap();
    apply_in(&dir, &change, false).unwrap();
    fs::write(dir.join(UNIT), "edited").unwrap();
    assert!(apply_in(&dir, &change, true).is_err());
    assert_eq!(fs::read_to_string(dir.join(UNIT)).unwrap(), "edited");
    fs::write(dir.join(UNIT), "candidate").unwrap();
    apply_in(&dir, &change, true).unwrap();
    apply_in(&dir, &change, true).unwrap();
    assert_eq!(read(&dir.join(UNIT)).unwrap(), change["old"][UNIT]);
    fs::remove_dir_all(dir).unwrap();
}
