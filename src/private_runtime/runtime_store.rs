//! Private DSH runtime installation, verification, and coexistence under `<home>/runtimes/<runtimeId>/`.

use crate::private_runtime::hash::{compute_runtime_id, sha256_file, sha256_str};
use crate::private_runtime::model::{
    atomic_write_json, is_valid_id, now_secs, read_json_file, runtime_dir, runtimes_dir,
    SCHEMA_VERSION,
};
use serde_json::{json, Value};
use std::env;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;

pub const DSH_PACKAGE: &str = "@deepseek-ai/dsh";

#[derive(Clone, Debug)]
pub struct ToolchainInfo {
    pub node: PathBuf,
    pub node_version: String,
    pub node_abi: String,
    pub pnpm: PathBuf,
    pub pnpm_version: String,
    pub os: String,
    pub arch: String,
}

#[derive(Clone, Debug)]
pub struct VerifiedRuntime {
    pub runtime_id: String,
    pub dir: PathBuf,
    pub version: String,
    pub entry: PathBuf,
    pub relative_entry: String,
    pub lock_digest: String,
    pub node: PathBuf,
    pub node_abi: String,
    pub web_version: Option<String>,
    pub base_version: Option<String>,
    pub record: Value,
}

pub fn probe_toolchain(explicit_node: Option<&Path>, explicit_pnpm: Option<&Path>) -> Result<ToolchainInfo, String> {
    let node = match explicit_node {
        Some(p) => canonical_executable(p, "node")?,
        None => find_in_path("node")
            .ok_or_else(|| "未找到可用的 node 可执行文件，请先安装受支持的 Node.js".to_owned())?,
    };
    let pnpm = match explicit_pnpm {
        Some(p) => canonical_executable(p, "pnpm")?,
        None => find_in_path("pnpm")
            .ok_or_else(|| "未找到可用的 pnpm 可执行文件，请先安装受支持的 pnpm".to_owned())?,
    };
    let (node_version, node_abi) = query_node_info(&node)?;
    let pnpm_version = query_pnpm_version(&pnpm)?;
    Ok(ToolchainInfo {
        node,
        node_version,
        node_abi,
        pnpm,
        pnpm_version,
        os: env::consts::OS.to_owned(),
        arch: env::consts::ARCH.to_owned(),
    })
}

pub fn query_node_info(node: &Path) -> Result<(String, String), String> {
    let output = Command::new(node)
        .args(["-e", "process.stdout.write(process.version + '\\n' + process.versions.modules)"])
        .output()
        .map_err(|e| format!("无法执行 {} 查询 Node 版本与 ABI：{e}", node.display()))?;
    if !output.status.success() {
        return Err(format!(
            "查询 Node 版本失败：{}",
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let mut lines = text.lines();
    let version = lines
        .next()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or("无法解析 Node 版本")?
        .to_owned();
    let abi = lines
        .next()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or("无法解析 Node ABI")?
        .to_owned();
    Ok((version, abi))
}

fn query_pnpm_version(pnpm: &Path) -> Result<String, String> {
    let output = Command::new(pnpm)
        .arg("--version")
        .output()
        .map_err(|e| format!("无法执行 {} 查询 pnpm 版本：{e}", pnpm.display()))?;
    if !output.status.success() {
        return Err(format!(
            "查询 pnpm 版本失败：{}",
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    let ver = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    if ver.is_empty() {
        return Err("pnpm --version 返回为空".into());
    }
    Ok(ver)
}

pub fn canonical_executable(path: &Path, label: &str) -> Result<PathBuf, String> {
    let real = path
        .canonicalize()
        .map_err(|e| format!("无法解析 {label} 路径 {}：{e}", path.display()))?;
    let meta = fs::metadata(&real)
        .map_err(|e| format!("无法读取 {label} 文件元数据 {}：{e}", real.display()))?;
    if !meta.is_file() || meta.permissions().mode() & 0o111 == 0 {
        return Err(format!("{label} 不可执行：{}", real.display()));
    }
    Ok(real)
}

pub fn find_in_path(name: &str) -> Option<PathBuf> {
    let path_var = env::var_os("PATH")?;
    for dir in env::split_paths(&path_var) {
        let candidate = dir.join(name);
        if let Ok(real) = canonical_executable(&candidate, name) {
            return Some(real);
        }
    }
    None
}

/// Verifies an existing private runtime directory under `<home>/runtimes/<runtimeId>/`.
/// Never falls back to PATH or another installation tree.
pub fn verify_runtime_dir(
    home: &Path,
    runtime_id: &str,
    expected_version: Option<&str>,
    expected_lock_digest: Option<&str>,
    expected_node: Option<&Path>,
) -> Result<VerifiedRuntime, String> {
    if !is_valid_id(runtime_id) {
        return Err(format!("无效的 runtimeId：{runtime_id}"));
    }
    let dir = runtime_dir(home, runtime_id);
    if !dir.is_dir() {
        return Err(format!(
            "私有 DSH 运行时目录不存在：{}（受管实例禁止回退到 PATH）",
            dir.display()
        ));
    }
    let record_path = dir.join("runtime.json");
    if !record_path.is_file() {
        return Err(format!(
            "私有 DSH 运行时缺少核验记录 {}，不可标记为可用",
            record_path.display()
        ));
    }
    let record = read_json_file(&record_path)?;
    if record["schemaVersion"].as_u64() != Some(SCHEMA_VERSION as u64) {
        return Err(format!("运行时 {} 的 runtime.json 协议版本不受支持", runtime_id));
    }
    if record["status"].as_str() != Some("verified") {
        return Err(format!(
            "私有 DSH 运行时 {} 未通过完整性核验（status={:?}）",
            runtime_id,
            record["status"].as_str()
        ));
    }
    if record["runtimeId"].as_str() != Some(runtime_id) {
        return Err(format!(
            "运行时记录 runtimeId 不一致：目录 {} vs 记录 {:?}",
            runtime_id,
            record["runtimeId"].as_str()
        ));
    }
    let version = record["version"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or("runtime.json 缺少 version")?
        .to_owned();
    if let Some(exp) = expected_version {
        if version != exp {
            return Err(format!(
                "私有运行时 {} 版本不匹配（期望 {exp}，实际 {version}）",
                runtime_id
            ));
        }
    }

    let lock_digest = record["lockDigest"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or("runtime.json 缺少 lockDigest")?
        .to_owned();
    if let Some(exp_lock) = expected_lock_digest {
        if lock_digest != exp_lock {
            return Err(format!(
                "私有运行时 {} 锁摘要不匹配（期望 {exp_lock}，实际 {lock_digest}）",
                runtime_id
            ));
        }
    }
    let lock_file = dir.join("pnpm-lock.yaml");
    if lock_file.is_file() {
        let actual_lock = sha256_file(&lock_file)?;
        if actual_lock != lock_digest {
            return Err(format!(
                "私有运行时 {} 的 pnpm-lock.yaml 已被篡改或损坏（期望 {lock_digest}，实际 {actual_lock}）",
                runtime_id
            ));
        }
    }

    let rel_entry = record["entry"]
        .as_str()
        .filter(|s| !s.is_empty() && !Path::new(s).is_absolute() && !s.contains(".."))
        .ok_or("runtime.json 缺少合法的相对入口路径 entry")?
        .to_owned();
    let entry_path = dir.join(&rel_entry);
    let canonical_dir = dir
        .canonicalize()
        .map_err(|e| format!("无法解析运行时目录 {}：{e}", dir.display()))?;
    let real_entry = entry_path
        .canonicalize()
        .map_err(|e| format!("私有运行时入口 {} 不可访问：{e}", entry_path.display()))?;
    if !real_entry.starts_with(&canonical_dir) {
        return Err(format!(
            "私有运行时入口 {} 越出运行时目录 {}",
            real_entry.display(),
            canonical_dir.display()
        ));
    }
    let entry_meta = fs::metadata(&real_entry)
        .map_err(|e| format!("无法读取入口元数据 {}：{e}", real_entry.display()))?;
    if !entry_meta.is_file() {
        return Err(format!("私有运行时入口不是普通文件：{}", real_entry.display()));
    }

    // Verify @deepseek-ai/dsh package.json inside the same private runtime tree.
    let pkg_dir = dir.join("node_modules/@deepseek-ai/dsh");
    let pkg_json_path = pkg_dir.join("package.json");
    let pkg_json = read_json_file(&pkg_json_path).map_err(|e| {
        format!(
            "私有运行时 {} 缺少 @deepseek-ai/dsh/package.json：{e}",
            runtime_id
        )
    })?;
    if pkg_json["name"].as_str() != Some(DSH_PACKAGE) {
        return Err(format!(
            "私有运行时 {} 的包名不是 {DSH_PACKAGE}",
            runtime_id
        ));
    }
    let pkg_version = pkg_json["version"]
        .as_str()
        .unwrap_or("")
        .trim();
    if pkg_version != version {
        return Err(format!(
            "私有运行时 {} 的 package.json 版本（{pkg_version}）与记录（{version}）不一致",
            runtime_id
        ));
    }
    let declared_bin = pkg_json["bin"]["dsh"]
        .as_str()
        .or_else(|| pkg_json["bin"].as_str())
        .ok_or("私有运行时 @deepseek-ai/dsh/package.json 缺少 bin.dsh 声明")?;
    let declared_real = pkg_dir
        .join(declared_bin)
        .canonicalize()
        .map_err(|e| format!("无法解析 bin.dsh 声明路径：{e}"))?;
    if declared_real != real_entry {
        return Err(format!(
            "私有运行时 {} 入口 {} 与 package.json bin.dsh（{}）不一致",
            runtime_id,
            real_entry.display(),
            declared_real.display()
        ));
    }

    let recorded_node = record["node"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);
    let node_path = expected_node
        .map(Path::to_path_buf)
        .or(recorded_node)
        .ok_or("runtime.json 缺少 node 路径")?;
    let real_node = canonical_executable(&node_path, "node")?;
    let recorded_abi = record["nodeAbi"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or("runtime.json 缺少 nodeAbi")?
        .to_owned();
    let (_, actual_abi) = query_node_info(&real_node)?;
    if actual_abi != recorded_abi {
        return Err(format!(
            "系统 Node ABI 已变更：运行时 {} 要求 ABI {}，当前 {} 为 ABI {}（需重新准备或修复工具链）",
            runtime_id,
            recorded_abi,
            real_node.display(),
            actual_abi
        ));
    }

    Ok(VerifiedRuntime {
        runtime_id: runtime_id.to_owned(),
        dir: canonical_dir,
        version,
        entry: real_entry,
        relative_entry: rel_entry,
        lock_digest,
        node: real_node,
        node_abi: recorded_abi,
        web_version: record["webVersion"].as_str().map(str::to_owned),
        base_version: record["baseVersion"].as_str().map(str::to_owned),
        record,
    })
}

/// Checks if a verified private runtime for exact `version` and current Node ABI already exists.
pub fn find_reusable_runtime(
    home: &Path,
    dsh_version: &str,
    toolchain: &ToolchainInfo,
) -> Option<VerifiedRuntime> {
    let root = runtimes_dir(home);
    let entries = fs::read_dir(&root).ok()?;
    let mut candidates: Vec<String> = entries
        .filter_map(|e| e.ok())
        .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
        .filter_map(|e| e.file_name().into_string().ok())
        .collect();
    candidates.sort();
    for id in candidates {
        if let Ok(rt) = verify_runtime_dir(home, &id, Some(dsh_version), None, Some(&toolchain.node))
        {
            if rt.record["os"].as_str() == Some(toolchain.os.as_str())
                && rt.record["arch"].as_str() == Some(toolchain.arch.as_str())
                && rt.node_abi == toolchain.node_abi
            {
                return Some(rt);
            }
        }
    }
    None
}

/// Lists all runtime directories under `<home>/runtimes/` with their verification status.
#[allow(dead_code)]
pub fn list_runtimes(home: &Path) -> Vec<Value> {
    let root = runtimes_dir(home);
    let Ok(entries) = fs::read_dir(&root) else {
        return Vec::new();
    };
    let mut ids: Vec<String> = entries
        .filter_map(|e| e.ok())
        .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
        .filter_map(|e| e.file_name().into_string().ok())
        .collect();
    ids.sort();
    ids.into_iter()
        .map(|id| match verify_runtime_dir(home, &id, None, None, None) {
            Ok(rt) => json!({
                "runtimeId": rt.runtime_id,
                "version": rt.version,
                "verified": true,
                "entry": rt.entry.to_string_lossy(),
                "nodeAbi": rt.node_abi,
                "error": Value::Null,
            }),
            Err(err) => json!({
                "runtimeId": id,
                "verified": false,
                "error": err,
            }),
        })
        .collect()
}

/// Installs an official `@deepseek-ai/dsh` package into an isolated private runtime directory
/// `<home>/runtimes/<runtimeId>/` using directory-local `pnpm install` (never global).
pub fn install_private_runtime(
    home: &Path,
    dsh_version: &str,
    toolchain: &ToolchainInfo,
    repo: Option<&Path>,
    seed_lockfile: Option<&Path>,
) -> Result<VerifiedRuntime, String> {
    if dsh_version.is_empty() || dsh_version.contains(char::is_whitespace) {
        return Err(format!("无效的 DSH 目标版本：{dsh_version}"));
    }
    let root = runtimes_dir(home);
    fs::create_dir_all(&root)
        .map_err(|e| format!("无法创建私有运行时目录 {}：{e}", root.display()))?;

    let stamp = now_secs()?;
    let tmp_dir = root.join(format!(".install-{}-{stamp}", std::process::id()));
    if tmp_dir.exists() {
        let _ = fs::remove_dir_all(&tmp_dir);
    }
    fs::create_dir_all(&tmp_dir)
        .map_err(|e| format!("无法创建临时运行时目录 {}：{e}", tmp_dir.display()))?;

    let install_result = (|| -> Result<VerifiedRuntime, String> {
        let pkg_manifest = json!({
            "name": "dsh-assistant-private-runtime",
            "private": true,
            "version": "1.0.0",
            "dependencies": {
                DSH_PACKAGE: dsh_version
            }
        });
        atomic_write_json(&tmp_dir.join("package.json"), &pkg_manifest, 0o644)?;
        let ws_yaml = format!(
            "packages:\n  - .\n\nnodeLinker: hoisted\nallowBuilds:\n  '@deepseek-ai/dsh-subprocess-local': true\n  koffi: true\n  node-pty: true\n  protobufjs: true\n  esbuild: true\n  better-sqlite3: true\n  sharp: true\nminimumReleaseAgeExclude:\n  - '@deepseek-ai/*@{dsh_version}'\n"
        );
        fs::write(tmp_dir.join("pnpm-workspace.yaml"), ws_yaml)
            .map_err(|e| format!("写入私有运行时 pnpm-workspace.yaml 失败：{e}"))?;
        if let Some(lock) = seed_lockfile.filter(|p| p.is_file()) {
            fs::copy(lock, tmp_dir.join("pnpm-lock.yaml"))
                .map_err(|e| format!("复制目标平台锁文件失败：{e}"))?;
        }

        let mut cmd = Command::new(&toolchain.pnpm);
        cmd.arg("install")
            .current_dir(&tmp_dir)
            .env("npm_config_manage_package_manager_versions", "false");
        if seed_lockfile.is_some() {
            cmd.arg("--frozen-lockfile");
        }
        let output = cmd
            .output()
            .map_err(|e| format!("无法调用 pnpm 安装私有 DSH 运行时：{e}"))?;
        if !output.status.success() {
            return Err(format!(
                "私有 DSH 运行时安装失败（{}）：{}",
                dsh_version,
                String::from_utf8_lossy(&output.stderr).trim()
            ));
        }

        let pkg_dir = tmp_dir.join("node_modules/@deepseek-ai/dsh");
        let pkg_json = read_json_file(&pkg_dir.join("package.json"))?;
        let actual_ver = pkg_json["version"]
            .as_str()
            .unwrap_or("")
            .trim()
            .to_owned();
        if actual_ver != dsh_version {
            return Err(format!(
                "安装的 @deepseek-ai/dsh 版本（{actual_ver}）与目标（{dsh_version}）不一致"
            ));
        }
        let declared_bin = pkg_json["bin"]["dsh"]
            .as_str()
            .or_else(|| pkg_json["bin"].as_str())
            .ok_or("安装的 @deepseek-ai/dsh 缺少 bin.dsh")?;
        let rel_entry = format!("node_modules/@deepseek-ai/dsh/{}", declared_bin.trim_start_matches("./"));

        let lock_path = tmp_dir.join("pnpm-lock.yaml");
        let lock_digest = if lock_path.is_file() {
            sha256_file(&lock_path)?
        } else {
            sha256_file(&pkg_dir.join("package.json"))?
        };
        let integrity = sha256_file(&pkg_dir.join("package.json"))?;
        let build_options = "{}";
        let runtime_id = compute_runtime_id(
            DSH_PACKAGE,
            &actual_ver,
            &integrity,
            &lock_digest,
            &toolchain.os,
            &toolchain.arch,
            &toolchain.node_abi,
            build_options,
        );

        let final_dir = runtime_dir(home, &runtime_id);
        if final_dir.exists() {
            if let Ok(existing) =
                verify_runtime_dir(home, &runtime_id, Some(dsh_version), Some(&lock_digest), Some(&toolchain.node))
            {
                let _ = fs::remove_dir_all(&tmp_dir);
                return Ok(existing);
            }
            // Existing directory with same ID is corrupted and not verified; move aside so active/rollback
            // references are never overwritten in place.
            let broken = root.join(format!(".broken-{runtime_id}-{stamp}"));
            fs::rename(&final_dir, &broken)
                .map_err(|e| format!("无法隔离损坏的运行时目录 {}：{e}", final_dir.display()))?;
        }
        fs::rename(&tmp_dir, &final_dir)
            .map_err(|e| format!("无法将私有运行时就位到 {}：{e}", final_dir.display()))?;

        // Verify entry & version at the final stable path.
        let final_entry = final_dir.join(&rel_entry);
        let ver_out = Command::new(&toolchain.node)
            .arg(&final_entry)
            .arg("--version")
            .output()
            .map_err(|e| format!("无法使用选定 Node 验证私有 DSH 入口：{e}"))?;
        if !ver_out.status.success() {
            return Err(format!(
                "私有 DSH 入口 --version 执行失败：{}",
                String::from_utf8_lossy(&ver_out.stderr).trim()
            ));
        }

        // Check same-tree Web and Base packages.
        let web_version = find_same_tree_package_version(&final_dir, "@deepseek-ai/dsh-web-app");
        let base_version = find_same_tree_package_version(&final_dir, "@deepseek-ai/dsh-base");

        // Optionally run gen-preset.mjs --check against this private runtime tree.
        let mut preset_check_passed = false;
        if let Some(repo_dir) = repo {
            let gen_preset = repo_dir.join("deploy/gen-preset.mjs");
            if gen_preset.is_file() {
                let check = Command::new(&toolchain.node)
                    .arg(&gen_preset)
                    .arg("--check")
                    .arg("--runtime-root")
                    .arg(&final_dir)
                    .env("DSH_RUNTIME_ROOT", &final_dir)
                    .env("DSH_RUNTIME_DIR", &final_dir)
                    .env("DSH_BIN", &final_entry)
                    .output()
                    .map_err(|e| format!("无法执行 gen-preset.mjs --check：{e}"))?;
                if !check.status.success() {
                    return Err(format!(
                        "私有运行时预设检查未通过：{}",
                        String::from_utf8_lossy(&check.stderr).trim()
                    ));
                }
                preset_check_passed = true;
            }
        }

        let record = json!({
            "schemaVersion": SCHEMA_VERSION,
            "status": "verified",
            "runtimeId": runtime_id,
            "package": DSH_PACKAGE,
            "version": actual_ver,
            "integrity": integrity,
            "lockDigest": lock_digest,
            "entry": rel_entry,
            "node": toolchain.node.to_string_lossy(),
            "nodeVersion": toolchain.node_version,
            "nodeAbi": toolchain.node_abi,
            "pnpm": toolchain.pnpm.to_string_lossy(),
            "pnpmVersion": toolchain.pnpm_version,
            "os": toolchain.os,
            "arch": toolchain.arch,
            "buildOptions": build_options,
            "webVersion": web_version,
            "baseVersion": base_version,
            "presetCheckPassed": preset_check_passed,
            "verifiedAt": now_secs()?,
            "recordHash": sha256_str(&format!("{runtime_id}:{actual_ver}:{lock_digest}")),
        });
        atomic_write_json(&final_dir.join("runtime.json"), &record, 0o644)?;

        verify_runtime_dir(home, &runtime_id, Some(dsh_version), Some(&lock_digest), Some(&toolchain.node))
    })();

    if install_result.is_err() {
        let _ = fs::remove_dir_all(&tmp_dir);
    }
    install_result
}

fn find_same_tree_package_version(runtime_root: &Path, pkg_name: &str) -> Option<String> {
    let direct = runtime_root
        .join("node_modules")
        .join(pkg_name)
        .join("package.json");
    if let Ok(v) = read_json_file(&direct) {
        if let Some(ver) = v["version"].as_str() {
            return Some(ver.to_owned());
        }
    }
    let nested = runtime_root
        .join("node_modules/@deepseek-ai/dsh/node_modules")
        .join(pkg_name)
        .join("package.json");
    if let Ok(v) = read_json_file(&nested) {
        if let Some(ver) = v["version"].as_str() {
            return Some(ver.to_owned());
        }
    }
    None
}
