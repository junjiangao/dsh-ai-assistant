mod backup;
mod channel;
mod health;
mod logs;
mod private_runtime;
mod restore;
mod self_update;
mod uninstall;
mod upgrade;
mod upgrade_transaction;
mod upgrade_target;
mod web;

use std::env;
use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode, ExitStatus};

pub(crate) const UNIT: &str = "dsh-assistant.service";
const HELP: &str = "\
用法：dsh-assistant [--repo <仓库目录>] <命令> [参数]

  install [参数]        安装助手和用户服务（支持 --channel stable|dev|local、--pin <版本>）
  run --home <目录>     校验活动私有运行时后以 exec 移交给官方 DSH（--profile assistant）
  upgrade [参数]        检查、准备或维护升级 DSH 和助手（--prepare / --maintenance --plan / --rollback / --recover）
  legacy <子命令>       只读盘点或检查旧实例接管条件（inventory / adopt）
  gc [参数]             引用计数保留检查与可恢复隔离清理（默认干跑，--apply 移入隔离区）
  channel [子命令]      查看或切换更新通道（status / set stable|dev|local）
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
源码安装（--local / --repo）默认绑定 local，已有实例使用 channel set local <源码目录>。";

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
        Some("legacy") => private_runtime::resolver::run_legacy_cmd(&args[1..]),
        Some("gc") => private_runtime::gc::run_gc_cmd(&args[1..]),
        Some("__resolve-runtime") => private_runtime::resolver::resolve_runtime_cli(&args[1..]),
        Some("__upgrade-admit") if args.get(1).is_some_and(|a| a == "--protocol") => {
            println!("{}", private_runtime::model::CLI_PROTOCOL_VERSION);
            Ok(0)
        }
        Some("__upgrade-admit") => upgrade_transaction::admit(&home_dir(&args[1..])?)
            .map(|allow| if allow { 0 } else { 1 }),
        Some("__upgrade-probe") => upgrade::probe(&args[1..]).map(|()| 0),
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
        Some(command @ ("install" | "doctor")) => {
            let script = match command {
                "install" => "deploy/install.sh",
                _ => "deploy/bin/doctor.sh",
            };
            let (install_channel, install_pin, rest_owned) = if command == "install" {
                parse_install_channel_args(&args[1..])?
            } else {
                (None, None, args[1..].to_vec())
            };
            let rest = rest_owned.as_slice();
            let home = deployment_home(rest)?;
            if install_channel.as_deref() == Some("local")
                && (has_flag(rest, "--link")
                    || has_flag(rest, "--offline")
                    || flag_value(rest, "--repo-url").is_some()
                    || flag_value(rest, "--ref").is_some()
                    || flag_value(rest, "--runtime-root").is_some()
                    || flag_value(rest, "--dsh-bin").is_some()
                    || env::var_os("DSH_BIN").is_some())
            {
                return Err(
                    "local 通道需要独立的受管源码安装，不能混用缓存、链接、外部运行时或远端参数"
                        .into(),
                );
            }
            let is_help = has_flag(rest, "--help") || has_flag(rest, "-h");
            let is_dry_or_help = has_flag(rest, "--dry-run") || is_help;
            // Keep the same lock across cache bootstrap, installation and
            // recording the active release. An initial read is not a lease.
            let _install_guard = (command == "install" && !is_dry_or_help)
                .then(|| upgrade_transaction::UpgradeLock::for_install(&home))
                .transpose()?;
            let install_uses_existing_source = install_channel.as_deref() == Some("local")
                || ["--local", "--offline", "--link"]
                    .iter()
                    .any(|flag| has_flag(rest, flag));
            if command == "install"
                && !is_dry_or_help
                && private_runtime::resolver::is_managed_instance(&home)
            {
                return Err("已托管，请使用 upgrade --maintenance --sync 更新或 upgrade --repair-repo 修复链接".into());
            }
            // 事务提交后 repo 是活动版本指针，不能由 install 原地重新同步或替换。
            // 在 Rust 端挡住稳版下载/替换；直接调用部署脚本也有相同的 Git 同步守卫。
            if command == "install"
                && !is_help
                && !install_uses_existing_source
                && fs::symlink_metadata(home.join("repo"))
                    .is_ok_and(|metadata| metadata.file_type().is_symlink())
            {
                return Err("repo 是已安装版本的符号链接；更新请使用 dsh-assistant upgrade --maintenance --sync".into());
            }
            if command == "install"
                && !is_dry_or_help
                && !has_flag(rest, "--link")
                && !has_flag(rest, "--offline")
                && !has_flag(rest, "--runtime-root")
                && flag_value(rest, "--runtime-root").is_none()
                && !has_flag(rest, "--dsh-bin")
                && flag_value(rest, "--dsh-bin").is_none()
                && env::var_os("DSH_BIN").is_none()
                && !home.join("profiles/assistant").exists()
                && !home.join("repo").exists()
                && !private_runtime::resolver::is_managed_instance(&home)
            {
                use private_runtime::source::Source;
                let local = repo.is_some()
                    || has_flag(rest, "--local")
                    || install_channel.as_deref() == Some("local");
                let source = if local {
                    Source::Local(
                        repo_root(repo.as_deref(), &home)?
                            .ok_or("没有本地 checkout，请指定 --repo")?,
                    )
                } else {
                    Source::configured(
                        &home,
                        install_channel.as_deref(),
                        flag_value(rest, "--repo-url").map(|s| s.to_string_lossy().into_owned()),
                        flag_value(rest, "--ref").map(|s| s.to_string_lossy().into_owned()),
                        None,
                    )?
                };
                let binding = match &source {
                    Source::Local(root) => Some(channel::local_root(&home, root)?),
                    _ => None,
                };
                let result = private_runtime::bootstrap::install(&home, source, rest, false)?;
                if result != 0 {
                    return Ok(result);
                }
                let mut state = channel::load_state(&home);
                state.local_repo = binding;
                if let Some(ch) = install_channel {
                    state.channel = ch
                } else if local {
                    state.channel = "local".into()
                } else if !local && state.current_version.is_none() {
                    state.channel = "dev".into()
                }
                if !private_runtime::resolver::is_managed_instance(&home) {
                    state.current_commit = upgrade_transaction::app_commit(&home.join("repo"));
                }
                if let Some(url) = flag_value(rest, "--repo-url") {
                    state.repo_url = url.to_string_lossy().into_owned();
                }
                state.pinned = install_pin;
                channel::save_state(&home, &state)?;
                drop(_install_guard);
                if private_runtime::resolver::is_managed_instance(&home)
                    && has_flag(rest, "--start")
                    && !has_flag(rest, "--no-systemd")
                {
                    upgrade_transaction::systemctl("start")?;
                    private_runtime::service::verify_first_start(&home)?;
                }
                return Ok(0);
            }
            if !is_dry_or_help && install_channel.as_deref() == Some("local") {
                return Err("已有实例请使用 channel set local <源码目录>，旧实例需先接管".into());
            }
            // 自举或默认缓存同步模式下，先由 CLI 准备 ~/.dsh-assistant/repo，再用新版脚本执行，
            // 避免运行旧缓存里的 install.sh 去渲染新版模板，且同一次安装不再重复联网拉取。
            let mut skip_repo_sync = false;
            let mut installed_bundle: Option<channel::ReleaseBundle> = None;
            let mut install_mode = "source";
            let install_syncs_cache = command == "install"
                && repo.is_none()
                && !install_uses_existing_source
                && !is_dry_or_help
                && (home.join("repo").join(".git").is_dir()
                    || install_channel.as_deref() == Some("stable"));
            let root = if command == "doctor"
                && private_runtime::resolver::is_managed_instance(&home)
                && !is_help
            {
                private_runtime::resolver::resolve_managed_runtime(&home, None)?
                    .artifact_dir
                    .ok_or("活动代缺少助手制品")?
            } else if install_syncs_cache {
                skip_repo_sync = true;
                install_mode = "cli";
                let (dir, bundle) = install_from_remote(rest, &home, install_channel.as_deref())?;
                installed_bundle = bundle;
                dir
            } else {
                match repo_root(repo.as_deref(), &home)? {
                    Some(root) => root,
                    None if command == "install" && is_help => {
                        println!("用法：dsh-assistant install [--home <目录>] [--channel stable|dev|local] [--pin <版本>] [--local|--offline|--link] [--dry-run] [--no-systemd] [--start]");
                        return Ok(0);
                    }
                    None if command == "install" && is_dry_or_help => {
                        return Err("没有本地 checkout，安装预检不会下载或创建仓库；请用 --repo 指定项目路径".into());
                    }
                    // 没有本地 checkout 时只有 install 能给出明确参数提示或尝试自举。
                    None if command == "install" => {
                        skip_repo_sync = true;
                        install_mode = "cli";
                        let (dir, bundle) =
                            install_from_remote(rest, &home, install_channel.as_deref())?;
                        installed_bundle = bundle;
                        dir
                    }
                    None => return Err("请在项目 checkout 中运行，或用 --repo 指定项目路径".into()),
                }
            };
            require_native_checkout(&root)?;
            let mut child = Command::new("bash");
            child.arg(root.join(script)).args(rest);
            if skip_repo_sync {
                child.env("DSH_ASSISTANT_SKIP_REPO_SYNC", "1");
            }
            let code = exit_status(child.status(), script)?;
            if command == "install" && code == 0 && !is_dry_or_help && home.exists() {
                let mut state = channel::load_state(&home);
                state.install_mode = install_mode.to_owned();
                if let Some(ch) = install_channel {
                    state.channel = ch;
                } else if installed_bundle.is_some() {
                    state.channel = "stable".to_owned();
                } else if has_flag(rest, "--ref") || flag_value(rest, "--ref").is_some() {
                    state.channel = "dev".to_owned();
                }
                if let Some(url) = flag_value(rest, "--repo-url") {
                    state.repo_url = url.to_string_lossy().into_owned();
                }
                if let Some(bundle) = &installed_bundle {
                    state.current_version = Some(bundle.version.clone());
                    state.current_commit = bundle.commit.clone();
                    state.current_sha256 = Some(bundle.tarball_sha256.clone());
                } else if let Some(commit) = upgrade_transaction::app_commit(&root) {
                    state.current_commit = Some(commit);
                    state.current_version = None;
                    state.current_sha256 = None;
                }
                if let Some(pin) = install_pin {
                    state.pinned = Some(pin);
                }
                let _ = channel::save_state(&home, &state);
            }
            Ok(code)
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
            return Err("请先执行 legacy inventory 核对旧实例".into());
        }
        let check_args = ["--dry-run".into(), "--check-target".into(), "--home".into(), home.into_os_string()];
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

fn upgrade_inner(explicit_repo: Option<&Path>, raw_args: &[OsString], human_check: bool) -> Result<u8, String> {
    let (sync, repo_url, repo_ref, to_version, explicit_channel, expected, forwarded) =
        parse_upgrade_sync_args(raw_args)?;
    // 原生 IM 进程持有平台连接，重启不是无损交接。先拒绝，再谈下载、加锁或停服。
    if has_flag(&forwarded, "--channel-online")
        || expected
            .as_ref()
            .is_some_and(|plan| plan["mode"] == "channel-online")
    {
        return Err(upgrade_target::refuse_online());
    }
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
    let is_prepare = has_flag(&forwarded, "--prepare");
    let skip_cli_update = has_flag(&forwarded, "--skip-cli-update");
    let confirm = has_flag(&forwarded, "--confirm");
    if confirm && (!is_prepare || has_flag(&forwarded, "--json") || has_flag(&forwarded, "--no-systemd")) {
        return Err("--confirm 仅用于交互式 --prepare，不能与 --json 或 --no-systemd 同用".into());
    }
    if forwarded.iter().any(|arg| {
        *arg == "--compatibility-evidence"
            || arg
                .to_str()
                .is_some_and(|s| s.starts_with("--compatibility-evidence="))
    }) {
        return Err("--compatibility-evidence 已移除；代码绑定版本变化即代表已完成适配，无需手工声明兼容性".into());
    }
    let is_rollback = has_flag(&forwarded, "--rollback");
    let plan_id = flag_value(&forwarded, "--plan").map(|v| v.to_string_lossy().into_owned());
    let rollback_target_gen =
        flag_value(&forwarded, "--to-generation").map(|v| v.to_string_lossy().into_owned());
    let json_output = has_flag(&forwarded, "--json");
    if expected.is_some()
        && (!sync || !has_flag(&forwarded, "--maintenance") || is_dry_or_help || is_recover)
    {
        return Err("--expect-target 只用于 --maintenance --sync 执行已确认计划".into());
    }
    let no_upgrade_dsh = forwarded.iter().any(|arg| arg == "--no-upgrade-dsh");
    let cli_dsh_bin_arg = flag_value(&forwarded, "--dsh-bin").map(PathBuf::from);

    if has_flag(&forwarded, "--help") || has_flag(&forwarded, "-h") {
        println!("用法：dsh-assistant upgrade [参数]
  --check                        只读比较受管实例与配置的更新目标
  --channel stable|dev|local     选择本次更新通道
  --to <tag>                     受管安装本次使用指定 Release，不改通道或版本锁，不能与 --ref 同用
  --repo-url <url>               指定同步仓库
  --ref <ref>                    指定 Git 引用
  --rollback [--to-generation <genId>]  安全回滚到上一可用快照
  --repair-repo                  按活动代修复受管 repo 链接
  --verify-start                 验收离线切换后的首次启动
  --recover                      幂等恢复未完成的升级事务");
        return Ok(0);
    }

    // Managed instances reject conflicting --dsh-bin / DSH_BIN overrides (Section 5.1).
    private_runtime::resolver::check_conflicting_dsh_overrides(&home, cli_dsh_bin_arg.as_deref())?;

    // Private runtime: `upgrade --recover` checks phased private transaction first.
    if is_recover {
        if dry_run
            || sync
            || is_rollback
            || has_flag(&forwarded, "--maintenance")
            || has_flag(&forwarded, "--verify-start")
            || has_flag(&forwarded, "--repair-repo")
        {
            return Err("--recover 必须单独执行".into());
        }
        if has_flag(raw_args, "--prepare")
            || has_flag(raw_args, "--rollback")
            || plan_id.is_some()
            || to_version.is_some()
            || repo_ref.is_some()
        {
            return Err("--recover 不能与其他目标或准备参数同时指定".into());
        }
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
            "发现旧版非私有运行时升级事务目录（缺少 private-state.json），旧全局升级脚本已退场；请先人工核对并清理 run/upgrade-transaction 后执行 dsh-assistant legacy adopt --prepare 或重新安装"
                .into(),
        );
    }

    let managed = private_runtime::resolver::is_managed_instance(&home);
    let remote_args = sync
        || repo_url.is_some()
        || repo_ref.is_some()
        || to_version.is_some()
        || explicit_channel.is_some();
    if dry_run && (is_rollback || plan_id.is_some()) {
        return Err("--dry-run 不能与切换或回滚同时执行".into());
    }
    if !managed && home.join("run/managed-repo.json").is_file() && !is_recover {
        return Err("受管实例缺少活动指针，请恢复部署清单，拒绝使用全局 DSH".into());
    }
    if (has_flag(&forwarded, "--plan") && plan_id.is_none())
        || (is_rollback && plan_id.is_some())
        || (rollback_target_gen.is_some() && !is_rollback)
    {
        return Err("切换计划或回滚参数不完整".into());
    }
    let repair = has_flag(&forwarded, "--repair-repo");
    let verify = has_flag(&forwarded, "--verify-start");
    if repair || verify {
        if repair && verify
            || is_prepare
            || remote_args
            || dry_run
            || is_rollback
            || is_recover
            || plan_id.is_some()
            || has_flag(&forwarded, "--maintenance")
        {
            return Err("修复和首次启动验收必须单独执行".into());
        }
        if repair {
            private_runtime::repo::repair(&home)?;
            println!("已核对并发布活动代 repo");
        } else {
            private_runtime::service::verify_first_start(&home)?;
            println!("已验收当前活动代");
        }
        return Ok(0);
    }
    if is_recover && managed && !home.join("run/upgrade-transaction").exists() {
        return Ok(0);
    }
    if !managed && explicit_channel.as_deref() == Some("local") {
        return Err("local 更新需要受管实例".into());
    }
    if !managed && expected.as_ref().is_some_and(|p| p["source"] == "private") {
        return Err("活动代已变化，拒绝回退到旧升级路径".into());
    }
    if managed && remote_args && (is_rollback || plan_id.is_some()) {
        return Err("不能同时指定远端和已准备的计划或回滚目标".into());
    }
    let immediate = managed && !is_prepare && !is_rollback && !is_recover && !dry_run && plan_id.is_none();
    if is_prepare || (managed && dry_run) || immediate {
        use private_runtime::source::Source;
        if is_prepare
            && (dry_run
                || plan_id.is_some()
                || is_rollback
                || has_flag(&forwarded, "--maintenance"))
        {
            return Err("--prepare 不能与预检、切换或回滚同时执行".into());
        }
        if !managed {
            return Err("尚未接管，先执行 legacy inventory 和 legacy adopt --prepare".into());
        }
        let current = managed
            .then(|| private_runtime::resolver::resolve_managed_runtime(&home, None))
            .transpose()?;
        let selected_channel = channel::load_state(&home);
        let source = if explicit_repo.is_some() || (!managed && !remote_args) {
            if explicit_repo.is_some()
                && (repo_url.is_some()
                    || repo_ref.is_some()
                    || to_version.is_some()
                    || explicit_channel.as_deref().is_some_and(|c| c != "local"))
            {
                return Err("--repo 指定本地源码，不能同时指定远端升级参数".into());
            }
            Source::Local(
                repo_root(explicit_repo, &home)?
                    .ok_or("请在项目 checkout 中运行，或用 --repo 指定项目路径")?,
            )
        } else {
            Source::configured(
                &home,
                explicit_channel.as_deref(),
                repo_url,
                repo_ref.clone(),
                to_version,
            )?
        };
        if let Source::Local(path) = &source {
            if selected_channel.pinned.is_some() {
                return Err("本地更新前请先解除版本锁定".into());
            }
            channel::local_root(&home, path)?;
            if dry_run {
                println!(
                    "upgrade: 本地工作区 {}（{}）",
                    path.display(),
                    if is_git_dirty(path) {
                        "包含未提交修改"
                    } else {
                        "本地快照"
                    }
                );
            }
        }
        if dry_run {
            upgrade_transaction::require_clear_transaction(&home)?;
            let current = current.as_ref().ok_or("缺少活动私有运行时")?;
            let app = &current.manifest["assistant"];
            let old = app["commit"].as_str().filter(|_| app["kind"] == "git" && app["dirty"] != true);
            let target = source.inspect_for(old)?;
            println!("upgrade: 配置通道    {}", selected_channel.channel);
            if no_upgrade_dsh && current.runtime.version != target.pin {
                return Err(format!(
                    "已指定 --no-upgrade-dsh，目标要求 DSH {}",
                    target.pin
                ));
            }
            let running = !human_check && !has_flag(&forwarded, "--no-systemd") && health::service_running();
            private_runtime::source::report(current, &target, running, human_check)?;
            return Ok(0);
        }
        let source = source.checkout().map_err(|e| format!("获取升级制品失败，未停服：{e}"))?;
        if let Some(confirmed) = &expected {
            let cur = current.as_ref().ok_or("未找到已确认的活动代")?;
            let identity = match source.kind {
                "git" => serde_json::json!({"kind":"git","commit":source.commit}),
                "release" => {
                    serde_json::json!({"kind":"release","tag":source.tag,"sha256":source.sha256})
                }
                _ => return Err("聊天维护不接受本地可变来源".into()),
            };
            if confirmed["configuration"]
                != private_runtime::prepare::compute_user_config_fingerprint(&home)?
                || confirmed["source"] != "private"
                || confirmed["target"] != identity
                || !health::service_running()
                || confirmed["currentGenerationId"] != cur.generation_id
                || confirmed["unitRunning"] != true
                || has_flag(&forwarded, "--no-systemd")
            {
                return Err("已确认的升级目标或运行状态已变化，请重新预检".into());
            }
        }
        if !skip_cli_update && !is_recover && !dry_run {
            let mut exec_args: Vec<OsString> = Vec::with_capacity(raw_args.len());
            for a in raw_args {
                if a != "--skip-cli-update" {
                    exec_args.push(a.clone());
                }
            }
            self_update::maybe_update_cli_and_exec(
                &home,
                source.kind,
                &source.root,
                source.tag.as_deref(),
                source.url.as_deref(),
                explicit_repo,
                &exec_args,
            )?;
        }
        let bundle = flag_value(&forwarded, "--bundle")
            .and_then(|v| v.to_str().map(str::to_owned))
            .or_else(|| {
                current.as_ref()?.manifest["profile"]["bundle"]
                    .as_str()
                    .map(str::to_owned)
            })
            .unwrap_or_else(|| "full".to_owned());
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
            explicit_node: current.as_ref().map(|c| c.runtime.node.clone()),
            explicit_pnpm: current
                .as_ref()
                .and_then(|c| c.manifest["tools"]["pnpm"].as_str())
                .map(PathBuf::from)
                .filter(|path| path.is_absolute() && path.is_file()),
            plan_ttl_secs: None,
        };
        let guard = upgrade_transaction::UpgradeLock::acquire_exclusive(&home)?;
        upgrade_transaction::require_clear_transaction(&home)?;
        if channel::load_state(&home) != selected_channel {
            return Err("更新来源已变化，请重新准备".into());
        }
        let cur = private_runtime::resolver::resolve_managed_runtime(&home, None)?;
        if current
            .as_ref()
            .map_or(true, |v| v.generation_id != cur.generation_id)
        {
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
        if immediate && !json_output {
            println!("upgrade: 维护计划 {}，{} → {}", outcome.plan_id, cur.generation_id,
                outcome.plan["targetGenerationId"].as_str().unwrap_or("未知"));
        }
        if !immediate && json_output {
            println!(
                "{}",
                serde_json::to_string_pretty(&outcome.plan).map_err(|e| e.to_string())?
            );
        } else if !immediate {
            println!("upgrade: 已准备计划 {}", outcome.plan_id);
            println!(
                "upgrade: 目标助手    {} {}",
                req.source_kind,
                req.commit.as_deref().or(req.tag.as_deref()).unwrap_or("-")
            );
            println!(
                "upgrade: 目标代      {}",
                outcome.plan["targetGenerationId"].as_str().unwrap_or("-")
            );
            println!(
                "upgrade: DSH 运行时  {}（复用={}）",
                outcome.plan["runtimeId"].as_str().unwrap_or("-"),
                outcome.plan["runtimeReused"]
            );
            println!(
                "upgrade: 兼容性      {}",
                outcome.plan["compatibility"]["class"]
                    .as_str()
                    .unwrap_or("unknown")
            );
            println!(
                "upgrade: 下一步      dsh-assistant upgrade --maintenance --plan {} --home {}",
                outcome.plan_id,
                shell_path(&home)
            );
        }
        if !immediate {
            if !confirm { return Ok(0); }
            use std::io::IsTerminal;
            let stdin = std::io::stdin();
            if !confirm_maintenance(stdin.is_terminal(), stdin.lock())? {
                println!("upgrade: 已保留计划，未执行切换");
                return Ok(0);
            }
        }
        return switch_prepared(&home, &outcome.plan_id, &forwarded, expected.is_some(), json_output);
    }

    // Private runtime: `upgrade --maintenance --plan <planId>` (P3).
    if let Some(pid) = plan_id.as_deref() {
        if !has_flag(&forwarded, "--maintenance") {
            return Err("--plan 必须配合 --maintenance 使用".into());
        }
        return switch_prepared(&home, pid, &forwarded, false, json_output);
    }

    // Private runtime: `upgrade --rollback [--to-generation <genId>]` (P3/P4).
    if is_rollback {
        let res = private_runtime::switch::execute_rollback(
            &home,
            rollback_target_gen.as_deref(),
            has_flag(&forwarded, "--no-systemd"),
        )?;
        return report_switch(res, json_output);
    }
    if managed {
        return Err(
            "受管实例请使用 --prepare、--maintenance --plan 或 --maintenance --sync".into(),
        );
    }
    Err(
        "当前实例尚未初始化私有运行时（缺少 run/active.json），旧全局升级脚本已退场；请先执行 dsh-assistant legacy adopt --prepare 接管为私有运行时，或重新执行 dsh-assistant install"
            .into(),
    )
}

fn parse_install_channel_args(
    args: &[OsString],
) -> Result<(Option<String>, Option<String>, Vec<OsString>), String> {
    let mut channel_opt: Option<String> = None;
    let mut pin_opt: Option<String> = None;
    let mut forwarded = Vec::with_capacity(args.len());

    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        match arg.to_str() {
            Some("--channel") => {
                let value = iter
                    .next()
                    .and_then(|v| v.to_str())
                    .filter(|v| matches!(*v, "stable" | "dev" | "local"))
                    .ok_or("--channel 只支持 stable、dev 或 local")?;
                channel_opt = Some(value.to_owned());
            }
            Some(text) if text.starts_with("--channel=") => {
                let value = text.strip_prefix("--channel=").unwrap_or("");
                if !matches!(value, "stable" | "dev" | "local") {
                    return Err("--channel 只支持 stable、dev 或 local".into());
                }
                channel_opt = Some(value.to_owned());
            }
            Some("--pin") => {
                let value = iter
                    .next()
                    .filter(|v| !v.is_empty())
                    .ok_or("--pin 需要版本号或提交哈希")?;
                pin_opt = Some(value.to_string_lossy().into_owned());
            }
            Some(text) if text.starts_with("--pin=") => {
                let value = text.strip_prefix("--pin=").unwrap_or("");
                if value.is_empty() {
                    return Err("--pin 需要版本号或提交哈希".into());
                }
                pin_opt = Some(value.to_owned());
            }
            _ => forwarded.push(arg.clone()),
        }
    }
    Ok((channel_opt, pin_opt, forwarded))
}

fn parse_upgrade_sync_args(
    args: &[OsString],
) -> Result<
    (
        bool,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<serde_json::Value>,
        Vec<OsString>,
    ),
    String,
> {
    let mut sync = false;
    let mut repo_url: Option<String> = None;
    let mut repo_ref: Option<String> = None;
    let mut to_version: Option<String> = None;
    let mut explicit_channel: Option<String> = None;
    let mut expected: Option<serde_json::Value> = None;
    let mut forwarded = Vec::with_capacity(args.len());

    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        match arg.to_str() {
            Some("--sync" | "--check-target") => sync = true,
            Some("--expect-target") => {
                if expected.is_some() { return Err("不能重复指定 --expect-target".into()); }
                let value = iter.next().and_then(|arg| arg.to_str()).ok_or("--expect-target 缺少 JSON 计划")?;
                let plan: serde_json::Value = serde_json::from_str(value).map_err(|_| "确认计划 JSON 无效")?;
                if plan["schema"] != 1 || !plan["target"].is_object()
                    || !plan["dshPin"].as_str().is_some_and(|v| !v.is_empty())
                    || !plan["currentDsh"].as_str().is_some_and(|v| !v.is_empty())
                    || !plan.get("activeAssistant").is_some_and(|v| v.is_null() || v.is_string()) {
                    return Err("确认计划格式不受支持".into());
                }
                expected = Some(plan);
            }
            Some("--to") => {
                let value = iter
                    .next()
                    .filter(|v| !v.is_empty())
                    .ok_or("--to 需要目标版本号（如 v2026.12.07）")?;
                to_version = Some(value.to_string_lossy().into_owned());
            }
            Some(text) if text.starts_with("--to=") => {
                let value = text.strip_prefix("--to=").unwrap_or("");
                if value.is_empty() {
                    return Err("--to 需要目标版本号（如 v2026.12.07）".into());
                }
                to_version = Some(value.to_owned());
            }
            Some("--channel") => {
                let value = iter
                    .next()
                    .and_then(|v| v.to_str())
                    .filter(|v| matches!(*v, "stable" | "dev" | "local"))
                    .ok_or("--channel 只支持 stable、dev 或 local")?;
                explicit_channel = Some(value.to_owned());
            }
            Some(text) if text.starts_with("--channel=") => {
                let value = text.strip_prefix("--channel=").unwrap_or("");
                if !matches!(value, "stable" | "dev" | "local") {
                    return Err("--channel 只支持 stable、dev 或 local".into());
                }
                explicit_channel = Some(value.to_owned());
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
            _ => forwarded.push(arg.clone()),
        }
    }
    if to_version.is_some() && repo_ref.is_some() {
        return Err("--to 指定 Release 标签，不能与 Git --ref 同用".into());
    }
    Ok((
        sync,
        repo_url,
        repo_ref,
        to_version,
        explicit_channel,
        expected,
        forwarded,
    ))
}

fn is_git_dirty(dir: &Path) -> bool {
    let Ok(output) = Command::new("git")
        .args(["--no-optional-locks", "-c", "core.fsmonitor=false", "-C"])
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

/// install 自举：把远端仓库同步到数据根内的缓存，返回该目录。
///
/// `--local`、`--link` 和 `--offline` 跳过 Git 同步，因此需要可用的本地 checkout 或缓存。
/// 返回刚同步好的缓存，调用方让 deploy/install.sh 复用它并跳过重复 Git 同步。
fn install_from_remote(
    args: &[OsString],
    home: &Path,
    install_channel: Option<&str>,
) -> Result<(PathBuf, Option<channel::ReleaseBundle>), String> {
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
    let url = url.to_string_lossy().into_owned();
    let explicit_ref = flag_value(args, "--ref")
        .or_else(|| env::var_os("DSH_ASSISTANT_REPO_REF").filter(|value| !value.is_empty()));

    let wants_stable = install_channel == Some("stable")
        || (install_channel.is_none()
            && explicit_ref.is_none()
            && (env::var_os("DSH_ASSISTANT_RELEASE_API_URL").is_some()
                || channel::github_slug(&url).is_some()));

    if wants_stable {
        match channel::fetch_release_manifest(&url, None) {
            Ok(mut bundle) => {
                let dsh_bin = env::var_os("DSH_BIN")
                    .filter(|v| !v.is_empty())
                    .map(PathBuf::from);
                let local_dsh = upgrade_transaction::probe_dsh_version(dsh_bin.as_deref());
                if local_dsh.is_empty() {
                    return Err(
                        "安装前提未满足：宿主机未检测到可用的 dsh，请先通过 npm 12 / pnpm 12 全局安装 @deepseek-ai/dsh"
                            .into(),
                    );
                }
                if local_dsh != bundle.dsh_baseline {
                    return Err(format!(
                        "DSH 版本不匹配：稳定版 {} 锁定 DSH {}，当前本机为 {}；请先安装/升级 @deepseek-ai/dsh@{}",
                        bundle.version, bundle.dsh_baseline, local_dsh, bundle.dsh_baseline
                    ));
                }
                let dir = channel::install_release_tarball(home, &mut bundle)?;
                return Ok((dir, Some(bundle)));
            }
            Err(error) if install_channel == Some("stable") => return Err(error),
            Err(error) => {
                eprintln!(
                    "dsh-assistant: 未拉取到稳定版 Release（{error}），回退到 Git 仓库同步"
                );
            }
        }
    }

    let reference = explicit_ref
        .map_or_else(|| DEFAULT_REPO_REF.to_owned(), |v| v.to_string_lossy().into_owned());
    let dir = sync_repo_cache(home, &url, &reference)?;
    Ok((dir, None))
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

fn confirm_maintenance(terminal: bool, mut input: impl std::io::BufRead) -> Result<bool, String> {
    if !terminal {
        return Err("未连接交互终端，已保留计划，未切换".into());
    }
    eprintln!("即将停服切换，输入 yes 并回车确认，其他输入仅保留计划：");
    let mut answer = String::new();
    input.read_line(&mut answer).map_err(|e| e.to_string())?;
    Ok(answer.trim() == "yes")
}

fn shell_path(path: &Path) -> String {
    let value = path.to_string_lossy();
    if value.bytes().all(|b| b.is_ascii_alphanumeric() || b"/._-@".contains(&b)) {
        value.into_owned()
    } else {
        format!("'{}'", value.replace("'", "'\\''"))
    }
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
