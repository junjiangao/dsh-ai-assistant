mod backup;
mod channel;
mod health;
mod logs;
mod private_runtime;
mod restore;
mod self_update;
mod uninstall;
mod upgrade_transaction;
mod upgrade_target;
mod web;

use std::env;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode, ExitStatus};

pub(crate) const UNIT: &str = "dsh-assistant.service";
const HELP: &str = "\
用法：dsh-assistant [--repo <仓库目录>] <命令> [参数]

  install [参数]        安装助手和用户服务（支持 --channel stable|dev|source、--pin <版本>）
  run --home <目录>     校验活动私有运行时后以 exec 移交给官方 DSH（--profile assistant）
  upgrade [--check|--rollback|--recover]  升级、只读检查、回滚或恢复
  gc [参数]             引用计数保留检查与可恢复隔离清理（默认干跑，--apply 移入隔离区）
  channel [子命令]      查看或切换更新通道（status / set stable|dev|source）
  pin [<版本>|--current] 锁定当前实例版本，跳过后续升级
  unpin                 解除版本锁定，恢复通道追踪
  self-update [参数]    更新 dsh-assistant CLI（--from-release / --from-source）
  backup [参数]         备份已停止的助手实例
  restore [参数]        从备份归档恢复助手实例并重建 Profile
  uninstall [参数]      卸载用户服务（默认保留数据，--purge --yes 一并删除）
  doctor [参数]         检查实例与通道
  status [--home <目录>] 查看部署、最近维护结果与实时健康
  health [参数]         聚合检查服务、心跳、监听与单元 PATH（支持 --json）
  logs [参数]           查看 dsh-assistant.service 日志（包装 journalctl）
  web                   启动用户服务并在浏览器打开控制台
  service <状态操作>    status / start / stop / restart / enable / disable

各子命令均支持 --help。
受管安装需要满足 DSH 基线的 Node.js 和 pnpm 12+，由 CLI 准备私有 DSH。
远端安装默认使用 stable（GitHub Release），可用 channel set dev 跟随 main。
源码安装使用 install --channel source，可用 --repo 指定导入来源。";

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
    let explicit = args.first().is_some_and(|arg| arg == "--repo");
    if explicit {
        if args.len() < 2 || args[1].is_empty() {
            return Err("--repo 需要仓库路径".into());
        }
        repo = Some(PathBuf::from(args.remove(1)));
        args.remove(0);
    }
    if matches!(args.first().and_then(|v| v.to_str()), Some("install" | "upgrade" | "self-update")) {
        if let (Ok(exe), Ok(dest)) = (env::current_exe(), self_update::cli_path(&[])) {
            if exe != dest {
                eprintln!("当前 CLI 位于 {}，请核对 PATH，避免遮蔽 {}", exe.display(), dest.display());
            }
        }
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
        Some("channel") => {
            channel::run_channel(repo.as_deref().filter(|_| explicit), &args[1..]).map(|()| 0)
        }
        Some("pin") => channel::run_pin(&args[1..]).map(|()| 0),
        Some("unpin") => channel::run_unpin(&args[1..]).map(|()| 0),
        Some("restore") => restore::run(repo.as_deref(), &args[1..]).map(|()| 0),
        Some("uninstall") => uninstall::run(&args[1..]).map(|()| 0),
        Some("self-update") => self_update::run(repo.as_deref(), &args[1..]).map(|()| 0),
        Some("logs") => logs::run(&args[1..]),
        Some("status") => {
            let rest = &args[1..];
            if has_flag(rest, "--help") || has_flag(rest, "-h") {
                println!("用法：dsh-assistant status [--home <目录>]");
                return Ok(0);
            }
            let home = deployment_home(rest)?;
            let mut options = vec![OsString::from("status")];
            options.extend_from_slice(rest);
            channel::run_channel(None, &options)?;
            if home.join("run/upgrade-transaction").exists() {
                println!("维护事务未结束，请核对 dsh-assistant upgrade --recover");
            } else if let Ok(last) = private_runtime::model::read_json_file(&home.join("run/upgrade-result.json")) {
                println!("最近维护：{}，计划 {}，生效代 {}",
                    last["status"].as_str().unwrap_or("未知"),
                    last["planId"].as_str().unwrap_or("未记录"),
                    last["effectiveGenerationId"].as_str().unwrap_or("未记录"));
            }
            health::run(rest)
        }
        Some("health") => health::run(&args[1..]),
        Some("web") => web::run(&args[1..]).map(|()| 0),
        Some("run") => private_runtime::resolver::run_command(&args[1..]),
        Some("gc") => private_runtime::gc::run_gc_cmd(&args[1..]),
        Some("__resolve-runtime") => private_runtime::resolver::resolve_runtime_cli(&args[1..]),
        Some("__upgrade-admit") if args.get(1).is_some_and(|a| a == "--protocol") => {
            println!("{}", private_runtime::model::CLI_PROTOCOL_VERSION);
            Ok(0)
        }
        Some("__upgrade-admit") => upgrade_transaction::admit(&home_dir(&args[1..])?)
            .map(|allow| if allow { 0 } else { 1 }),
        Some("__snapshot") => private_runtime::service::snapshot(&home_dir(&args[1..])?).map(|_| 0),
        Some("upgrade") => run_upgrade(if explicit { repo.as_deref() } else { None }, &args[1..]),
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
                ) => {
                    let intent = if action == "stop" {
                        upgrade_transaction::record_operator_stop()
                    } else {
                        Ok(())
                    };
                    let code = exit_status(
                        Command::new("systemctl")
                            .args(["--user", action, UNIT])
                            .status(),
                        "systemctl",
                    )?;
                    // Even if persisting the upgrade-time intention failed, issue
                    // the requested immediate stop, then surface the recording failure.
                    intent?;
                    Ok(code)
                }
                _ => Err(
                    "用法：dsh-assistant service <status|start|stop|restart|enable|disable>".into(),
                ),
            }
        }
        Some("doctor") => {
            let rest = &args[1..];
            let home = deployment_home(rest)?;
            let root = if private_runtime::resolver::is_managed_instance(&home)
                && !has_flag(rest, "--help")
            {
                private_runtime::resolver::resolve_managed_runtime(&home, None)?
                    .artifact_dir
                    .ok_or("活动代缺少助手制品")?
            } else {
                repo_root(repo.as_deref(), &home)?.ok_or("请用 --repo 指定项目路径")?
            };
            require_native_checkout(&root)?;
            exit_status(
                Command::new("bash")
                    .arg(root.join("deploy/bin/doctor.sh"))
                    .args(rest)
                    .status(),
                "doctor",
            )
        }
        Some("install") => {
            use private_runtime::source::Source;
            let rest = &args[1..];
            if has_flag(rest, "--help") || has_flag(rest, "-h") {
                println!("用法：dsh-assistant install [--channel stable|dev|source] [--start]");
                return Ok(0);
            }
            let mut options = rest.iter();
            while let Some(arg) = options.next() {
                let text = arg.to_str().ok_or("无效安装参数")?;
                match text.split('=').next().unwrap() {
                    "--home" | "--channel" | "--bin-dir" | "--bundle" | "--pin" | "--repo-url" => {
                        let value = text
                            .split_once('=')
                            .map(|(_, v)| v)
                            .or_else(|| options.next()?.to_str());
                        if !value.is_some_and(|v| !v.is_empty() && !v.starts_with("--")) {
                            return Err(format!("安装参数 {text} 缺少值"));
                        }
                    }
                    "--start" | "--no-systemd" => {}
                    _ => return Err(format!("未知安装参数 {text}")),
                }
            }
            let home = deployment_home(rest)?;
            let selected = flag_value(rest, "--channel").unwrap_or_else(|| "stable".into());
            if !matches!(selected.to_str(), Some("stable" | "dev" | "source")) {
                return Err("--channel 只支持 stable、dev 或 source".into());
            }
            let guard = upgrade_transaction::UpgradeLock::for_install(&home)?;
            if private_runtime::resolver::is_managed_instance(&home)
                || home.join("repo").symlink_metadata().is_ok()
                || home.join("profiles/assistant").exists()
            {
                return Err("已有部署入口，请使用 dsh-assistant upgrade".into());
            }
            if explicit && selected != "source" {
                return Err("--repo 导入须指定 --channel source".into());
            }
            let url = flag_value(rest, "--repo-url")
                .or_else(|| env::var_os("DSH_ASSISTANT_REPO_URL"))
                .map(|v| v.to_string_lossy().into_owned())
                .unwrap_or_else(|| DEFAULT_REPO_URL.into());
            let source = match selected.to_str() {
                Some("source") => Source::Local(channel::managed_sources(repo.as_deref(), &url)?),
                Some("dev") => Source::Git {
                    url,
                    reference: DEFAULT_REPO_REF.into(),
                },
                _ => Source::Release { url, tag: None },
            };
            private_runtime::bootstrap::install(&home, source, rest, false)?;
            drop(guard);
            if has_flag(rest, "--start") && !has_flag(rest, "--no-systemd") {
                upgrade_transaction::systemctl("start")?;
                private_runtime::service::verify_first_start(&home)?;
            }
            Ok(0)
        }
        _ => Err("未知命令，请运行 dsh-assistant --help".into()),
    }
}

fn run_upgrade(explicit_repo: Option<&Path>, raw_args: &[OsString]) -> Result<u8, String> {
    let check = has_flag(raw_args, "--check");
    if check {
        let mut args = raw_args.iter();
        while let Some(arg) = args.next() {
            match arg.to_str() {
                Some("--check") => (),
                Some("--home") if args.next().is_some_and(|v| !v.is_empty()) => (),
                Some(v) if v.starts_with("--home=") => (),
                _ => return Err("--check 仅支持 --home，不能同时执行维护操作".into()),
            }
        }
        let home = deployment_home(raw_args)?;
        if !private_runtime::resolver::is_managed_instance(&home) {
            return Err("当前实例尚未初始化私有运行时（缺少 run/active.json），请先执行 dsh-assistant install".into());
        }
        let check_args = [
            "--dry-run".into(),
            "--check-target".into(),
            "--home".into(),
            home.into_os_string(),
        ];
        return upgrade_inner(explicit_repo, &check_args, true);
    }
    let result = upgrade_inner(explicit_repo, raw_args, false);
    if result.is_err() && has_flag(raw_args, "--expect-target") {
        if let Ok(home) = deployment_home(raw_args) {
            // 事务尚未建立的失败也要通知原聊天，不能覆盖其他维护事务的结果。
            let _ = private_runtime::switch::record_preflight_failure(&home);
        }
    }
    result
}

fn upgrade_inner(
    explicit_repo: Option<&Path>,
    raw_args: &[OsString],
    human_check: bool,
) -> Result<u8, String> {
    let (expected, fixed, reentered, forwarded) = parse_upgrade_sync_args(raw_args)?;
    let sync = has_flag(&forwarded, "--sync");
    if let Some(plan) = &expected {
        upgrade_target::verify_maintenance(plan)?;
    }
    let home = deployment_home(&forwarded)?;
    let dry_run = has_flag(&forwarded, "--dry-run");
    if has_flag(raw_args, "--check-target") && !dry_run {
        return Err("--check-target 只能配合 --dry-run 使用".into());
    }
    let is_dry_or_help = forwarded
        .iter()
        .any(|arg| arg == "--dry-run" || arg == "--help" || arg == "-h");
    let is_recover = forwarded.iter().any(|arg| arg == "--recover");
    let is_rollback = has_flag(&forwarded, "--rollback");
    let json_output = has_flag(&forwarded, "--json");
    if expected.is_some()
        && (!sync || !has_flag(&forwarded, "--maintenance") || is_dry_or_help || is_recover)
    {
        return Err("--expect-target 只用于 --maintenance --sync 执行已确认计划".into());
    }
    let no_upgrade_dsh = forwarded.iter().any(|arg| arg == "--no-upgrade-dsh");

    if has_flag(&forwarded, "--help") || has_flag(&forwarded, "-h") {
        println!("用法：dsh-assistant upgrade [--check|--rollback|--recover]");
        return Ok(0);
    }

    if is_recover {
        if home
            .join("run/upgrade-transaction/private-state.json")
            .is_file()
        {
            let res = private_runtime::switch::recover_transaction(&home)?;
            if json_output {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&serde_json::json!({
                        "status": res.status,
                        "transactionId": res.transaction_id,
                        "effectiveGenerationId": res.effective_generation_id,
                        "summary": res.summary,
                    }))
                    .map_err(|e| e.to_string())?
                );
            } else {
                println!("upgrade: {}（{}）", res.summary, res.status);
            }
            return Ok(
                if matches!(res.status.as_str(), "committed" | "rolled_back" | "clean") {
                    0
                } else {
                    1
                },
            );
        }
        if !home.join("run/upgrade-transaction").exists() {
            println!("upgrade: 无未决联合升级事务");
            return Ok(0);
        }
        return Err(
            "发现非私有运行时或损坏的升级事务目录（缺少 private-state.json）；请人工核对并清理 run/upgrade-transaction 后重新执行 dsh-assistant install"
                .into(),
        );
    }

    if is_rollback {
        let res = private_runtime::switch::execute_rollback(
            &home,
            None,
            has_flag(&forwarded, "--no-systemd"),
        )?;
        return report_switch(res, json_output);
    }
    private_runtime::resolver::check_conflicting_dsh_overrides(&home, None)?;
    let repair = has_flag(&forwarded, "--repair-repo");
    let verify = has_flag(&forwarded, "--verify-start");
    if repair || verify {
        if repair {
            private_runtime::repo::repair(&home)?;
            println!("已核对并发布活动代 repo");
        } else {
            private_runtime::service::verify_first_start(&home)?;
            println!("已验收当前活动代");
        }
        return Ok(0);
    }
    if !private_runtime::resolver::is_managed_instance(&home) {
        return Err(
            "当前实例尚未初始化私有运行时（缺少 run/active.json），请先执行 dsh-assistant install"
                .into(),
        );
    }
    if explicit_repo.is_some() {
        return Err("升级使用配置通道，请通过 channel set source 导入源码".into());
    }
    {
        let guard = (!dry_run)
            .then(|| upgrade_transaction::UpgradeLock::acquire_exclusive(&home))
            .transpose()?;
        upgrade_transaction::require_clear_transaction(&home)?;
        let current = private_runtime::resolver::resolve_managed_runtime(&home, None)?;
        let selected_channel = channel::load_state(&home)?;
        let source = private_runtime::source::Source::configured(&home, None, None, None, None)?;
        if dry_run {
            let app = &current.manifest["assistant"];
            let old = app["commit"]
                .as_str()
                .filter(|_| app["kind"] == "git" && app["dirty"] != true);
            let target = source.inspect_for(old)?;
            println!("upgrade: 配置通道    {}", selected_channel.channel);
            if no_upgrade_dsh && current.runtime.version != target.pin {
                return Err(format!(
                    "已指定 --no-upgrade-dsh，目标要求 DSH {}",
                    target.pin
                ));
            }
            let running =
                !human_check && !has_flag(&forwarded, "--no-systemd") && health::service_running();
            private_runtime::source::report(&current, &target, running, human_check)?;
            return Ok(0);
        }
        let source = source
            .upgrade_checkout(fixed.as_ref(), reentered)
            .map_err(|e| format!("获取升级制品失败，未停服：{e}"))?;
        if let Some(confirmed) = &expected {
            let identity = match source.kind {
                "git" => serde_json::json!({"kind":"git","commit":source.commit}),
                "release" => {
                    serde_json::json!({"kind":"release","tag":source.tag,"sha256":source.sha256})
                }
                _ => return Err("聊天维护不接受本地可变来源".into()),
            };
            let baseline = std::fs::read_to_string(source.root.join("deploy/gen-preset.mjs"))
                .map_err(|e| e.to_string())?;
            let target_cli = source
                .cli_version
                .clone()
                .or_else(|| self_update::read_cargo_toml_version(&source.root));
            if confirmed["cliVersion"]
                .as_str()
                .is_some_and(|v| Some(v) != target_cli.as_deref())
                || confirmed["dshPin"].as_str() != channel::extract_baseline(&baseline).as_deref()
                || confirmed["currentDsh"] != current.runtime.version
                || confirmed["configuration"]
                    != private_runtime::prepare::compute_user_config_fingerprint(&home)?
                || confirmed["source"] != "private"
                || confirmed["target"] != identity
                || !health::service_running()
                || confirmed["currentGenerationId"] != current.generation_id
                || confirmed["unitRunning"] != true
                || has_flag(&forwarded, "--no-systemd")
            {
                return Err("已确认的升级目标或运行状态已变化，请重新预检".into());
            }
        }
        self_update::maybe_update_cli_and_exec(&source, raw_args, reentered)?;
        let bundle = current.manifest["profile"]["bundle"]
            .as_str()
            .unwrap_or("full")
            .to_owned();
        let req = private_runtime::prepare::PrepareRequest {
            home: home.clone(),
            source_repo: source.root,
            source_kind: source.kind.into(),
            tag: source.tag,
            commit: source.commit,
            repo_url: source.url,
            tarball_sha256: source.sha256,
            dirty: source.dirty,
            bundle,
            no_upgrade_dsh,
            // 受管实例优先沿用已验证的工具链，避免登录 PATH 中的 Node 改变 ABI。
            explicit_node: Some(current.runtime.node.clone()),
            explicit_pnpm: current.manifest["tools"]["pnpm"]
                .as_str()
                .map(PathBuf::from)
                .filter(|path| path.is_absolute() && path.is_file()),
            plan_ttl_secs: None,
        };
        upgrade_transaction::require_clear_transaction(&home)?;
        if channel::load_state(&home)? != selected_channel {
            return Err("更新来源已变化，请重新准备".into());
        }
        let cur = private_runtime::resolver::resolve_managed_runtime(&home, None)?;
        if current.generation_id != cur.generation_id {
            return Err("准备前活动代已变化".into());
        }
        let outcome = match private_runtime::prepare::prepare_upgrade(&req) {
            Err(e) if e.ends_with("无需重复切换") => {
                if json_output {
                    println!(
                        "{}",
                        serde_json::json!({"status":"unchanged","generationId":cur.generation_id})
                    )
                } else {
                    println!("{e}")
                }
                private_runtime::switch::record_unchanged(&cur)?;
                return Ok(0);
            }
            other => other.map_err(|e| format!("准备失败，未停服：{e}"))?,
        };
        if let Some(confirmed) = &expected {
            if confirmed["configuration"] != outcome.plan["userConfigFingerprint"]
                || confirmed["dshPin"] != outcome.plan["dshVersion"]
                || outcome.plan["compatibility"]["allowsActivation"] != true
            {
                return Err("已确认的维护计划发生变化，未切换".into());
            }
        }
        drop(guard);
        if !json_output {
            println!(
                "upgrade: 维护计划 {}，{} → {}",
                outcome.plan_id,
                cur.generation_id,
                outcome.plan["targetGenerationId"]
                    .as_str()
                    .unwrap_or("未知")
            );
        }
        switch_prepared(
            &home,
            &outcome.plan_id,
            &forwarded,
            expected.is_some(),
            json_output,
        )
    }
}

type UpgradeArgs = (
    Option<serde_json::Value>,
    Option<serde_json::Value>,
    bool,
    Vec<OsString>,
);

fn parse_upgrade_sync_args(args: &[OsString]) -> Result<UpgradeArgs, String> {
    let mut expected = None;
    let mut fixed = None;
    let mut reentered = env::var("DSH_ASSISTANT_CLI_REEXECED").as_deref() == Ok("1");
    let mut forwarded = Vec::new();
    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        match arg.to_str() {
            Some("--skip-cli-update") => reentered = true,
            Some("--fixed-target") if reentered => {
                let text = iter.next().and_then(|v| v.to_str()).ok_or("缺少固定目标")?;
                fixed = Some(serde_json::from_str(text).map_err(|_| "固定目标无效")?);
            }
            Some("--expect-target") => {
                if expected.is_some() {
                    return Err("不能重复指定 --expect-target".into());
                }
                let value = iter
                    .next()
                    .and_then(|arg| arg.to_str())
                    .ok_or("--expect-target 缺少 JSON 计划")?;
                let plan: serde_json::Value =
                    serde_json::from_str(value).map_err(|_| "确认计划 JSON 无效")?;
                if plan["schema"] != 1
                    || !plan["target"].is_object()
                    || !plan["dshPin"].as_str().is_some_and(|v| !v.is_empty())
                    || !plan["currentDsh"].as_str().is_some_and(|v| !v.is_empty())
                    || !plan
                        .get("activeAssistant")
                        .is_some_and(|v| v.is_null() || v.is_string())
                {
                    return Err("确认计划格式不受支持".into());
                }
                expected = Some(plan);
            }
            Some("--home" | "--bin-dir") => {
                forwarded.push(arg.clone());
                forwarded.push(
                    iter.next()
                        .filter(|v| !v.is_empty())
                        .ok_or("缺少目录")?
                        .clone(),
                );
            }
            Some(
                "--help" | "-h" | "--rollback" | "--recover" | "--maintenance" | "--sync"
                | "--dry-run" | "--check-target" | "--json" | "--no-systemd" | "--repair-repo"
                | "--verify-start" | "--no-upgrade-dsh",
            ) => forwarded.push(arg.clone()),
            Some(v) if v.starts_with("--home=") || v.starts_with("--bin-dir=") => {
                forwarded.push(arg.clone())
            }
            _ => return Err(format!("未知升级参数 {}", arg.to_string_lossy())),
        }
    }
    let modes = ["--recover", "--rollback", "--repair-repo", "--verify-start"];
    if modes.iter().any(|m| has_flag(&forwarded, m))
        && (expected.is_some()
            || fixed.is_some()
            || forwarded
                .iter()
                .filter(|a| {
                    a.to_str().is_some_and(|v| {
                        v.starts_with("--")
                            && !v.starts_with("--home")
                            && !matches!(v, "--no-systemd" | "--json")
                    })
                })
                .count()
                != 1)
    {
        return Err("恢复、回滚和修复必须单独执行".into());
    }
    Ok((expected, fixed, reentered, forwarded))
}

fn is_git_dirty(dir: &Path) -> Result<bool, String> {
    let output = Command::new("git")
        .args(["--no-optional-locks", "-c", "core.fsmonitor=false", "-C"])
        .arg(dir)
        .args(["status", "--porcelain", "--untracked-files=normal"])
        .output().map_err(|e| e.to_string())?;
    if !output.status.success() {
        return Err("无法核对 Git 工作区状态".into());
    }
    Ok(!output.stdout.is_empty())
}

/// 默认的安装来源：dsh-assistant 的 GitHub 仓库与分支。
pub(crate) const DEFAULT_REPO_URL: &str = "https://github.com/junjiangao/dsh-ai-assistant.git";
pub(crate) const DEFAULT_REPO_REF: &str = "main";

// Release 或源码引用可能仍指向自建消息栈。不可执行其脚本复活旧入口。
pub(crate) fn require_native_checkout(dir: &Path) -> Result<(), String> {
    if dir.join("packages/channel-core/package.json").is_file()
        || dir.join("deploy/im-gateway.mjs").is_file()
    {
        return Err("目标仍使用旧消息栈，请选择包含 DSH 原生 IM 的助手版本".into());
    }
    Ok(())
}

pub(crate) fn is_checkout(dir: &Path) -> bool {
    dir.join("deploy/install.sh").is_file()
        && dir.join("deploy/runtime-utils.mjs").is_file()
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
    // 诊断与恢复可复用活动制品。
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

// A forwarded deployment script takes the last --home, whereas flag_value
// reads the first. Resolve exactly one root before acquiring any lock.
fn deployment_home(args: &[OsString]) -> Result<PathBuf, String> {
    let count = args.iter().filter(|arg| {
        *arg == "--home" || arg.to_str().is_some_and(|s| s.starts_with("--home="))
    }).count();
    if count > 1 || (count == 1 && flag_value(args, "--home").is_none()) {
        return Err("--home 只能指定一个非空数据根".into());
    }
    home_dir(args)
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

pub(crate) fn exit_status(
    result: std::io::Result<ExitStatus>,
    program: &str,
) -> Result<u8, String> {
    let status = result.map_err(|error| format!("无法启动 {program}：{error}"))?;
    use std::os::unix::process::ExitStatusExt;
    Ok(status
        .code()
        .or_else(|| status.signal().map(|signal| 128 + signal))
        .and_then(|code| u8::try_from(code).ok())
        .unwrap_or(1))
}

fn switch_prepared(home: &Path, id: &str, args: &[OsString], im: bool, json: bool) -> Result<u8, String> {
    let opts = private_runtime::switch::SwitchOptions {
        no_systemd: has_flag(args, "--no-systemd"),
        was_running: im,
    };
    let res = private_runtime::switch::execute_plan_switch(home, id, &opts).map_err(|e| {
        let hint = if home.join("run/upgrade-transaction").exists() {
            "请先核对 upgrade --recover"
        } else { "请核对 status 和计划有效期" };
        format!("计划 {id} 切换未完成，{hint}：{e}")
    })?;
    report_switch(res, json)
}

fn report_switch(
    res: private_runtime::switch::SwitchResult,
    json_output: bool,
) -> Result<u8, String> {
    if json_output {
        println!(
            "{}",
            serde_json::json!({"status":res.status,"transactionId":res.transaction_id,"effectiveGenerationId":res.effective_generation_id,"summary":res.summary})
        );
    } else {
        println!("upgrade: {}（{}）", res.summary, res.status);
        println!("upgrade: 生效代 {}，{}", res.effective_generation_id.as_deref().unwrap_or("未核实"),
            match res.status.as_str() {
                "committed" => "可用 dsh-assistant status 查看服务状态",
                "rolled_back" => "已回滚，请检查服务状态和日志后再准备",
                _ => "请检查事务状态和日志，勿重复切换",
            });
    }
    Ok(if res.status == "committed" { 0 } else { 1 })
}
