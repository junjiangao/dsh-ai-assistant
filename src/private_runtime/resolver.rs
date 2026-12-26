//! Unified private runtime resolver, `dsh-assistant run --home <root>` exec handoff,
//! `__resolve-runtime` script helper, and read-only legacy inventory / adoption.

use crate::private_runtime::model::{
    active_pointer_path, generation_manifest_path, is_valid_id, profile_dir, read_json_file,
    release_dir, ActivePointer,
};
use crate::private_runtime::runtime_store::{
    find_in_path, verify_runtime_dir, VerifiedRuntime,
};
use crate::{home_dir, upgrade, upgrade_transaction, UNIT};
use serde_json::{json, Value};
use std::env;
use std::ffi::OsString;
use std::fs;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;

#[derive(Clone, Debug)]
pub struct ResolvedInstance {
    pub home: PathBuf,
    pub generation_id: String,
    pub manifest: Value,
    pub runtime: VerifiedRuntime,
    pub profile_dir: PathBuf,
    pub artifact_dir: Option<PathBuf>,
    pub active_pointer: Option<ActivePointer>,
}

impl ResolvedInstance {
    pub fn to_json(&self) -> Value {
        json!({
            "managed": true,
            "home": self.home.to_string_lossy(),
            "generationId": self.generation_id,
            "runtimeId": self.runtime.runtime_id,
            "runtimeDir": self.runtime.dir.to_string_lossy(),
            "node": self.runtime.node.to_string_lossy(),
            "nodeAbi": self.runtime.node_abi,
            "entry": self.runtime.entry.to_string_lossy(),
            "dshVersion": self.runtime.version,
            "profileDir": self.profile_dir.to_string_lossy(),
            "artifactId": self.manifest["assistant"]["artifactId"],
            "artifactDir": self.artifact_dir.as_ref().map(|p| p.to_string_lossy().into_owned()),
            "pendingFirstStartVerification": self.active_pointer.as_ref().map(|a| a.pending_first_start_verification).unwrap_or(false),
        })
    }
}

pub fn is_managed_instance(home: &Path) -> bool {
    fs::symlink_metadata(active_pointer_path(home)).is_ok()
}

/// Enforces Section 5.1: managed instances must NEVER silently accept conflicting `DSH_BIN` or `--dsh-bin`.
pub fn check_conflicting_dsh_overrides(
    home: &Path,
    cli_dsh_bin: Option<&Path>,
) -> Result<(), String> {
    if !is_managed_instance(home) {
        return Ok(());
    }
    if let Some(bin) = cli_dsh_bin {
        return Err(format!(
            "实例 {} 已由私有运行时托管，禁止使用 --dsh-bin ({}) 覆盖到外部或全局 DSH；请移除 --dsh-bin 参数。",
            home.display(),
            bin.display()
        ));
    }
    if let Some(env_bin) = env::var_os("DSH_BIN").filter(|v| !v.is_empty()) {
        return Err(format!(
            "实例 {} 已由私有运行时托管，检测到环境变量 DSH_BIN={} 与受管运行时冲突；请取消设置 DSH_BIN 或移除 systemd 单元中的 DSH_BIN 覆盖。",
            home.display(),
            Path::new(&env_bin).display()
        ));
    }
    Ok(())
}

/// Resolves and verifies a managed instance's active (or specified) generation.
/// Never falls back to PATH.
pub fn resolve_managed_runtime(
    home: &Path,
    generation_override: Option<&str>,
) -> Result<ResolvedInstance, String> {
    let home = home
        .canonicalize()
        .map_err(|e| format!("无法解析实例根目录 {}：{e}", home.display()))?;
    let (generation_id, manifest, active_pointer) = match generation_override {
        Some(gen_id) => {
            if !is_valid_id(gen_id) {
                return Err(format!("无效的 generationId：{gen_id}"));
            }
            let manifest_path = generation_manifest_path(&home, gen_id);
            let manifest = read_json_file(&manifest_path)?;
            if manifest["generationId"].as_str() != Some(gen_id) {
                return Err(format!("清单 generationId 与请求代 {gen_id} 不一致"));
            }
            (gen_id.to_owned(), manifest, None)
        }
        None => {
            let active = ActivePointer::load(&home)?.ok_or_else(|| {
                format!(
                    "实例 {} 尚未初始化私有运行时（缺少 run/active.json）",
                    home.display()
                )
            })?;
            let manifest = active.load_verified_manifest(&home)?;
            let gen_id = active.generation_id.clone();
            (gen_id, manifest, Some(active))
        }
    };

    let runtime_id = manifest["runtime"]["id"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or("部署清单缺少 runtime.id")?;
    let expected_version = manifest["runtime"]["version"].as_str();
    let expected_lock = manifest["runtime"]["lockDigest"].as_str();
    let expected_node = manifest["tools"]["node"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);

    let runtime = verify_runtime_dir(
        &home,
        runtime_id,
        expected_version,
        expected_lock,
        expected_node.as_deref(),
    )?;

    let prof = profile_dir(&home);
    if !prof.is_dir() {
        return Err(format!(
            "受管实例缺少正式 Profile 目录：{}",
            prof.display()
        ));
    }

    let artifact_dir = manifest["assistant"]["artifactId"]
        .as_str()
        .filter(|s| is_valid_id(s))
        .map(|id| release_dir(&home, id))
        .filter(|p| p.is_dir());

    Ok(ResolvedInstance {
        home,
        generation_id,
        manifest,
        runtime,
        profile_dir: prof,
        artifact_dir,
        active_pointer,
    })
}

/// Internal single-source-of-truth resolver for `deploy/` scripts:
/// `dsh-assistant __resolve-runtime --home <root> [--generation <genId>] [--json]`
pub fn resolve_runtime_cli(args: &[OsString]) -> Result<u8, String> {
    let mut home_args: Vec<OsString> = Vec::new();
    let mut generation: Option<String> = None;
    let mut _json_out = true;

    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        match arg.to_str() {
            Some("--home") => {
                let v = iter.next().filter(|v| !v.is_empty()).ok_or("--home 需要目录路径")?;
                home_args.push(arg.clone());
                home_args.push(v.clone());
            }
            Some(text) if text.starts_with("--home=") => home_args.push(arg.clone()),
            Some("--generation") => {
                let v = iter
                    .next()
                    .and_then(|v| v.to_str())
                    .filter(|s| !s.is_empty())
                    .ok_or("--generation 需要代 ID")?;
                generation = Some(v.to_owned());
            }
            Some(text) if text.starts_with("--generation=") => {
                let v = text.strip_prefix("--generation=").unwrap_or("");
                if v.is_empty() {
                    return Err("--generation 需要代 ID".into());
                }
                generation = Some(v.to_owned());
            }
            Some("--json") => _json_out = true,
            _ => return Err(format!("未知 __resolve-runtime 参数：{}", arg.to_string_lossy())),
        }
    }

    let home = home_dir(&home_args)?;
    check_conflicting_dsh_overrides(&home, None)?;
    if !is_managed_instance(&home) && generation.is_none() {
        let payload = json!({
            "managed": false,
            "home": home.to_string_lossy(),
            "legacyInventory": legacy_inventory(&home),
        });
        println!(
            "{}",
            serde_json::to_string_pretty(&payload).map_err(|e| e.to_string())?
        );
        return Ok(0);
    }

    let resolved = resolve_managed_runtime(&home, generation.as_deref())?;
    println!(
        "{}",
        serde_json::to_string_pretty(&resolved.to_json()).map_err(|e| e.to_string())?
    );
    Ok(0)
}

const RUN_HELP: &str = "\
用法：dsh-assistant run --home <实例根> [--candidate-txn <事务ID>] [-- <DSH 参数...>]

校验活动私有运行时与部署清单后，在 Linux 上以 exec 移交同一进程给官方 DSH（固定传入 --profile assistant）。
受管实例严禁回退到 PATH 或接受冲突的 DSH_BIN / --dsh-bin。";

/// `dsh-assistant run --home <root> [--candidate-txn <txnId>] [-- <extra-dsh-args>]`
pub fn run_command(args: &[OsString]) -> Result<u8, String> {
    let mut home_args: Vec<OsString> = Vec::new();
    let mut candidate_txn: Option<String> = None;
    let mut cli_dsh_bin: Option<PathBuf> = None;
    let mut extra_args: Vec<OsString> = Vec::new();
    let mut in_extra = false;

    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        if in_extra {
            extra_args.push(arg.clone());
            continue;
        }
        match arg.to_str() {
            Some("-h" | "--help") => {
                println!("{RUN_HELP}");
                return Ok(0);
            }
            Some("--") => in_extra = true,
            Some("--home") => {
                let v = iter
                    .next()
                    .filter(|v| !v.is_empty())
                    .ok_or("--home 需要目录路径")?;
                home_args.push(arg.clone());
                home_args.push(v.clone());
            }
            Some(text) if text.starts_with("--home=") => home_args.push(arg.clone()),
            Some("--candidate-txn") => {
                let v = iter
                    .next()
                    .and_then(|v| v.to_str())
                    .filter(|s| !s.is_empty())
                    .ok_or("--candidate-txn 需要事务 ID")?;
                candidate_txn = Some(v.to_owned());
            }
            Some(text) if text.starts_with("--candidate-txn=") => {
                let v = text.strip_prefix("--candidate-txn=").unwrap_or("");
                if v.is_empty() {
                    return Err("--candidate-txn 需要事务 ID".into());
                }
                candidate_txn = Some(v.to_owned());
            }
            Some("--dsh-bin") => {
                let v = iter
                    .next()
                    .filter(|v| !v.is_empty())
                    .ok_or("--dsh-bin 需要路径")?;
                cli_dsh_bin = Some(PathBuf::from(v));
            }
            Some(text) if text.starts_with("--dsh-bin=") => {
                cli_dsh_bin = Some(PathBuf::from(text.strip_prefix("--dsh-bin=").unwrap_or("")));
            }
            _ => extra_args.push(arg.clone()),
        }
    }

    let home = home_dir(&home_args)?;
    check_conflicting_dsh_overrides(&home, cli_dsh_bin.as_deref())?;

    let dir = home.join("run/upgrade-transaction");
    if dir.join("private-state.json").is_file() {
        if !upgrade_transaction::admit(&home)? {
            return Err("维护期间无有效启动许可".into());
        }
        let state = read_json_file(&dir.join("private-state.json"))?;
        if state["phase"] == "validating" && candidate_txn.is_none() {
            candidate_txn = state["transactionId"].as_str().map(str::to_owned);
        }
    }
    let (resolved, launch_mode) = if let Some(txn_id) = candidate_txn.as_deref() {
        let candidate_gen = verify_and_consume_candidate_permit(&home, txn_id)?;
        let res = resolve_managed_runtime(&home, Some(&candidate_gen))?;
        (res, "candidate")
    } else {
        // Normal `run` must NEVER bypass pending upgrade transaction locks or operator-stop.
        let allowed = upgrade_transaction::admit(&home)?;
        if !allowed {
            return Err(format!(
                "实例 {} 当前存在未决升级事务或主动停服标记，拒绝绕过事务直接启动；请先执行 dsh-assistant upgrade --recover",
                home.display()
            ));
        }
        // Also check phased private-runtime transaction state if present.
        let txn_state_path = home.join("run/upgrade-transaction/private-state.json");
        if txn_state_path.is_file() {
            let state = read_json_file(&txn_state_path)?;
            let phase = state["phase"].as_str().unwrap_or("unknown");
            if !matches!(phase, "committed" | "rolled_back" | "restored") {
                return Err(format!(
                    "实例 {} 存在未结联合升级事务（phase={phase}），普通启动已阻止；请先执行 dsh-assistant upgrade --recover",
                    home.display()
                ));
            }
        }
        let res = resolve_managed_runtime(&home, None)?;
        (res, "active")
    };

    let mut cmd = Command::new(&resolved.runtime.node);
    cmd.arg(&resolved.runtime.entry)
        .args(["--profile", "assistant"])
        .args(&extra_args)
        .env("DSH_HOME", &resolved.home)
        .env("DSH_ASSISTANT_MANAGED", "1")
        .env("DSH_ASSISTANT_GENERATION_ID", &resolved.generation_id)
        .env("DSH_ASSISTANT_RUNTIME_ID", &resolved.runtime.runtime_id)
        .env("DSH_ASSISTANT_LAUNCH_MODE", launch_mode)
        .env_remove("DSH_BIN");

    if let Some(txn_id) = candidate_txn.as_deref() {
        cmd.env("DSH_ASSISTANT_CANDIDATE_TXN", txn_id);
    }

    // On Linux, replace the current process image so MainPID, stop signals, and single-instance lock
    // belong directly to the official DSH host process.
    let err = cmd.exec();
    Err(format!(
        "无法 exec 移交私有 DSH 运行时（{} {}）：{err}",
        resolved.runtime.node.display(),
        resolved.runtime.entry.display()
    ))
}

/// Validates and atomically consumes a single-use candidate launch permit written by the
/// maintenance controller during `validating` phase (Section 6.3.5).
/// Because the permit is consumed on launch, a crashing candidate cannot crash-loop.
fn verify_and_consume_candidate_permit(home: &Path, txn_id: &str) -> Result<String, String> {
    if !is_valid_id(txn_id) {
        return Err(format!("无效的候选事务 ID：{txn_id}"));
    }
    let txn_dir = home.join("run/upgrade-transaction");
    if txn_dir.join("operator-stop").exists() {
        return Err("维护期间已收到主动停服请求，拒绝启动候选实例".into());
    }
    let state = read_json_file(&txn_dir.join("private-state.json"))?;
    if state["transactionId"].as_str() != Some(txn_id) {
        return Err("候选事务 ID 与当前活动事务不匹配".into());
    }
    if state["phase"].as_str() != Some("validating") {
        return Err(format!(
            "候选启动仅允许在 validating 阶段执行，当前阶段为 {:?}",
            state["phase"].as_str()
        ));
    }
    let permit_path = txn_dir.join(format!("candidate-permit-{txn_id}.json"));
    if !permit_path.is_file() {
        return Err("缺少单次候选启动授权（或已消耗，禁止崩溃后自动循环重启候选）".into());
    }
    let permit = read_json_file(&permit_path)?;
    if permit["transactionId"].as_str() != Some(txn_id) {
        return Err("候选启动授权与事务 ID 不匹配".into());
    }
    let gen_id = permit["generationId"]
        .as_str()
        .filter(|s| is_valid_id(s))
        .ok_or("候选启动授权缺少 generationId")?
        .to_owned();
    if state["toGenerationId"] != gen_id {
        return Err("候选代和事务目标不一致".into());
    }
    // Atomically consume the permit by removing it before exec.
    fs::remove_file(&permit_path).map_err(|e| format!("无法消耗单次候选启动授权：{e}"))?;
    Ok(gen_id)
}

/// Read-only legacy inventory (Section 2, Section 8.1, P0).
/// Discovers PATH, npm global, pnpm global, desktop AppImage, systemd unit ExecStart,
/// active Profile packages, and last upgrade result without modifying any file.
pub fn legacy_inventory(home: &Path) -> Value {
    let path_dsh = find_in_path("dsh").map(|p| {
        let is_appimage = is_likely_appimage_wrapper(&p);
        json!({
            "path": p.to_string_lossy(),
            "kind": if is_appimage { "desktop-appimage" } else { "path-bin" },
            "version": probe_binary_version(&p),
        })
    });

    let global_installs = upgrade::discover_legacy_dsh();
    let unit_exec = read_systemd_unit_exec();
    let profile_pkg = read_json_file(&profile_dir(home).join("package.json")).ok();
    let profile_im_bundle = profile_pkg
        .as_ref()
        .and_then(|v| v["dependencies"]["@deepseek-ai/dsh-im-bundle"].as_str())
        .map(str::to_owned);
    let profile_assistant_deps: serde_json::Map<String, Value> = profile_pkg
        .as_ref()
        .and_then(|v| v["dependencies"].as_object())
        .map(|deps| {
            deps.iter()
                .filter(|(k, _)| k.starts_with("@junjiangao/"))
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect()
        })
        .unwrap_or_default();

    let last_result = read_json_file(&home.join("run/upgrade-result.json")).ok();
    let host_pid = fs::read_to_string(home.join("run/host.pid"))
        .ok()
        .and_then(|s| s.trim().parse::<u32>().ok());
    let has_legacy_pending_txn = home.join("run/upgrade-transaction/journal.json").is_file()
        || home.join("run/upgrade-transaction/request.json").is_file();

    let mut differences: Vec<String> = Vec::new();
    if global_installs.len() > 1 {
        differences.push(format!(
            "检测到 {} 个全局 DSH 安装（pnpm/npm 并存）",
            global_installs.len()
        ));
    }
    if let Some(ref pd) = path_dsh {
        if pd["kind"] == "desktop-appimage" {
            differences.push("终端 PATH 默认 dsh 为桌面 AppImage 启动器，不能直接作为受管服务运行时".into());
        }
        if let Some(p_ver) = pd["version"].as_str() {
            if let Some(ref im_ver) = profile_im_bundle {
                if p_ver != im_ver {
                    differences.push(format!(
                        "终端 dsh 版本（{p_ver}）与 Profile IM Bundle（{im_ver}）不一致"
                    ));
                }
            }
        }
    }
    for (pkg, spec) in &profile_assistant_deps {
        if let Some(s) = spec.as_str() {
            if s.starts_with("link:") {
                differences.push(format!(
                    "Profile 依赖 {pkg} 使用可变 link:（{s}），接管前需固定真实来源"
                ));
            }
        }
    }
    if has_legacy_pending_txn {
        differences.push("检测到旧版未决升级事务，接管前须先用兼容恢复流程处理".into());
    }

    json!({
        "managed": is_managed_instance(home),
        "home": home.to_string_lossy(),
        "terminalPathDsh": path_dsh,
        "globalInstallations": global_installs,
        "systemdUnitExecStart": unit_exec,
        "profileImBundle": profile_im_bundle,
        "profileAssistantDependencies": Value::Object(profile_assistant_deps),
        "hostPid": host_pid,
        "lastUpgradeResult": last_result.map(|v| json!({
            "status": v["status"],
            "effectiveAssistant": v["effectiveAssistant"],
            "toDshVersion": v["toDshVersion"],
        })),
        "hasLegacyPendingTransaction": has_legacy_pending_txn,
        "differences": differences,
    })
}

pub(crate) fn is_likely_appimage_wrapper(path: &Path) -> bool {
    let s = path.to_string_lossy();
    if s.contains("AppImage") || s.contains("appimage") {
        return true;
    }
    if let Ok(real) = path.canonicalize() {
        let rs = real.to_string_lossy();
        if rs.contains("AppImage") || rs.contains("appimage") {
            return true;
        }
    }
    if let Ok(content) = fs::read_to_string(path) {
        if content.len() < 4096
            && (content.contains("AppImage")
                || content.contains(".AppImage")
                || content.contains("--appimage-mount")
                || content.contains("TARGET_APPIMAGE")
                || content.contains("APPIMAGE_EXTRACT_AND_RUN"))
        {
            return true;
        }
    }
    false
}

fn probe_binary_version(bin: &Path) -> Option<String> {
    let out = Command::new(bin).arg("--version").output().ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let ver = text.lines().next()?.trim();
    if ver.is_empty() {
        None
    } else {
        Some(ver.to_owned())
    }
}

pub fn read_systemd_unit_exec() -> Option<String> {
    let config = env::var_os("XDG_CONFIG_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| env::var_os("HOME").map(|v| PathBuf::from(v).join(".config")))?;
    let unit_path = config.join("systemd/user").join(UNIT);
    let text = fs::read_to_string(unit_path).ok()?;
    text.lines()
        .find_map(|line| line.strip_prefix("ExecStart="))
        .map(|s| s.trim().to_owned())
}

const LEGACY_HELP: &str = "\
用法：dsh-assistant legacy <inventory|adopt> [--home <数据根>] [--json]

  inventory   只读盘点终端 PATH、npm/pnpm 全局安装、桌面 AppImage、systemd 单元与 Profile 差异（不修改任何文件）
  adopt --prepare  准备同版接管计划，不停服
  adopt       检查旧实例接管前置条件（检测旧版未决事务、link: 依赖与来源核对）";

pub fn run_legacy_cmd(args: &[OsString]) -> Result<u8, String> {
    if args.is_empty() || args.iter().any(|a| a == "-h" || a == "--help") {
        println!("{LEGACY_HELP}");
        return Ok(0);
    }
    let sub = args[0].to_str().unwrap_or("");
    let mut home_args: Vec<OsString> = Vec::new();
    let mut json_out = false;
    let mut prepare_adoption = false;
    let mut iter = args[1..].iter();
    while let Some(arg) = iter.next() {
        match arg.to_str() {
            Some("--home") => {
                let v = iter
                    .next()
                    .filter(|v| !v.is_empty())
                    .ok_or("--home 需要目录路径")?;
                home_args.push(arg.clone());
                home_args.push(v.clone());
            }
            Some(text) if text.starts_with("--home=") => home_args.push(arg.clone()),
            Some("--json") => json_out = true,
            Some("--prepare") if sub == "adopt" => prepare_adoption = true,
            _ => return Err(format!("未知 legacy 参数：{}", arg.to_string_lossy())),
        }
    }
    let home = home_dir(&home_args)?;
    if prepare_adoption {
        return super::adopt::prepare(&home, json_out);
    }
    let inv = legacy_inventory(&home);

    match sub {
        "inventory" => {
            if json_out {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&inv).map_err(|e| e.to_string())?
                );
            } else {
                println!("实例根：{}", home.display());
                println!(
                    "托管状态：{}",
                    if inv["managed"] == true {
                        "已托管（私有运行时）"
                    } else {
                        "旧实例（未托管）"
                    }
                );
                if let Some(diffs) = inv["differences"].as_array() {
                    if diffs.is_empty() {
                        println!("差异：无明显冲突");
                    } else {
                        println!("发现差异：");
                        for d in diffs {
                            if let Some(s) = d.as_str() {
                                println!("  - {s}");
                            }
                        }
                    }
                }
            }
            Ok(0)
        }
        "adopt" => {
            if inv["managed"] == true {
                println!("实例 {} 已由私有运行时托管，无需重复接管。", home.display());
                return Ok(0);
            }
            if inv["hasLegacyPendingTransaction"] == true {
                return Err(
                    "检测到旧版未决升级事务，请先使用兼容恢复工具完成处理，不得覆盖旧事务日志"
                        .into(),
                );
            }
            // Check for mutable link: dependencies (Section 8.1.3).
            if let Some(deps) = inv["profileAssistantDependencies"].as_object() {
                for (k, v) in deps {
                    if v.as_str().is_some_and(|s| s.starts_with("link:")) {
                        return Err(format!(
                            "旧实例 Profile 依赖 {k} 指向可变工作树（{}）；请先固定真实来源后再执行接管",
                            v.as_str().unwrap_or("")
                        ));
                    }
                }
            }
            super::adopt::inspect(&home)?;
            let report = json!({
                "readyForAdoption": true,
                "home": home.to_string_lossy(),
                "recommendedSteps": [
                    "1. 使用 dsh-assistant legacy adopt --prepare --home <root> 准备同基线私有运行时与固定助手制品",
                    "2. 备份受影响的配置与用户单元（dsh-assistant backup --output <file.tar.gz> --home <root>）",
                    "3. 获准维护窗口后执行 dsh-assistant upgrade --maintenance --plan <planId> --home <root> 切换为私有运行时启动",
                    "4. 接管不会修改或删除旧全局 DSH、桌面启动器或其他 Profile"
                ],
                "inventory": inv,
            });
            if json_out {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&report).map_err(|e| e.to_string())?
                );
            } else {
                println!(
                    "旧实例 {} 满足接管前置条件（只读核验通过，未修改任何文件）。",
                    home.display()
                );
                if let Some(steps) = report["recommendedSteps"].as_array() {
                    for s in steps {
                        if let Some(line) = s.as_str() {
                            println!("  {line}");
                        }
                    }
                }
            }
            Ok(0)
        }
        _ => Err(format!("未知 legacy 子命令：{sub}。{LEGACY_HELP}")),
    }
}

/// Helper used by `health.rs` to inspect what binary the installed systemd unit will invoke next.
pub fn describe_next_start_target(home: &Path) -> Value {
    let unit_exec = read_systemd_unit_exec();
    let active = ActivePointer::load(home).ok().flatten();
    let uses_cli_run = unit_exec
        .as_deref()
        .is_some_and(|line| line.contains(" run ") && line.contains("--home"));
    json!({
        "unitExecStart": unit_exec,
        "usesManagedCliRun": uses_cli_run,
        "activeGenerationId": active.as_ref().map(|a| a.generation_id.clone()),
        "pendingFirstStartVerification": active.as_ref().map(|a| a.pending_first_start_verification).unwrap_or(false),
    })
}
