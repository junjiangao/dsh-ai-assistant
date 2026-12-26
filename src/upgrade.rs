use serde_json::{json, Value};
use std::collections::BTreeSet;
use std::env;
use std::ffi::OsString;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};

const DSH: &str = "@deepseek-ai/dsh";
const NODE_PACKAGE: &str = "node_modules/@deepseek-ai/dsh";

struct Installation {
    kind: &'static str,
    root: PathBuf,
    entry: PathBuf,
    version: String,
    prefix: Option<PathBuf>,
    global_root: Option<PathBuf>,
}

pub fn probe(args: &[OsString]) -> Result<(), String> {
    let [bin, node, mode] = args else {
        return Err("升级探测需要 dsh 路径、Node 路径和选择方式".into());
    };
    let bin = Path::new(bin);
    let real = executable(bin).ok_or_else(|| format!("无法读取可执行文件 {}", bin.display()))?;
    if crate::private_runtime::resolver::is_likely_appimage_wrapper(bin)
        || crate::private_runtime::resolver::is_likely_appimage_wrapper(&real)
    {
        return Err(format!(
            "检测到 {} 是桌面 AppImage 包装脚本，不支持通过旧版全局 npm/pnpm 升级路径直接修改；请使用私有运行时接管（dsh-assistant legacy adopt --prepare）或通过 --dsh-bin 指定 npm/pnpm 全局安装的 dsh",
            bin.display()
        ));
    }
    let config = Config::read();
    let pnpm = config.pnpm_installations();
    let npm = config.npm_installations(bin, &real, Path::new(node));
    if mode == "path" && !pnpm.is_empty() && !npm.is_empty() {
        return Err("pnpm 全局与 npm 全局均安装了 DSH。请用 --dsh-bin 明确选择要升级的安装".into());
    }

    let install = pnpm
        .into_iter()
        .find(|(shim, _)| shim == &real)
        .map(|(_, install)| install)
        .or_else(|| npm.into_iter().find(|install| install.entry == real))
        .ok_or_else(|| {
            format!(
                "无法从磁盘确认 {} 的 DSH 安装来源。仅支持宿主机 npm 12 / pnpm 12 全局安装的 @deepseek-ai/dsh",
                bin.display()
            )
        })?;

    println!(
        "{}",
        json!({
            "kind": install.kind,
            "real": utf8(&real)?,
            "root": utf8(&install.root)?,
            "version": install.version,
            "entry": utf8(&install.entry)?,
            "prefix": install.prefix.as_deref().map(utf8).transpose()?,
            "globalRoot": install.global_root.as_deref().map(utf8).transpose()?,
        })
    );
    Ok(())
}

/// Read-only discovery of global pnpm/npm DSH installations for legacy inventory (P0, Section 8.1).
pub fn discover_legacy_dsh() -> Vec<Value> {
    let config = Config::read();
    let mut results = Vec::new();
    for (shim, install) in config.pnpm_installations() {
        results.push(json!({
            "kind": install.kind,
            "shim": shim.to_string_lossy(),
            "root": install.root.to_string_lossy(),
            "version": install.version,
            "entry": install.entry.to_string_lossy(),
            "globalRoot": install.global_root.as_ref().map(|p| p.to_string_lossy().into_owned()),
        }));
    }
    let dummy = Path::new("");
    let node_path = crate::private_runtime::runtime_store::find_in_path("node")
        .unwrap_or_else(|| PathBuf::from("/usr/bin/node"));
    for install in config.npm_installations(dummy, dummy, &node_path) {
        results.push(json!({
            "kind": install.kind,
            "root": install.root.to_string_lossy(),
            "version": install.version,
            "entry": install.entry.to_string_lossy(),
            "prefix": install.prefix.as_ref().map(|p| p.to_string_lossy().into_owned()),
        }));
    }
    results
}

struct Config {
    home: Option<PathBuf>,
    config_home: Option<PathBuf>,
    user_config: Option<PathBuf>,
    pnpm_home: Option<PathBuf>,
}

impl Config {
    fn read() -> Self {
        let home = env_path("HOME");
        let config_home =
            env_path("XDG_CONFIG_HOME").or_else(|| home.as_ref().map(|dir| dir.join(".config")));
        let user_config = env_path("npm_config_userconfig")
            .or_else(|| env_path("NPM_CONFIG_USERCONFIG"))
            .or_else(|| home.as_ref().map(|dir| dir.join(".npmrc")));
        let pnpm_home = env_path("PNPM_HOME")
            .or_else(|| env_path("XDG_DATA_HOME").map(|dir| dir.join("pnpm")))
            .or_else(|| home.as_ref().map(|dir| dir.join(".local/share/pnpm")));
        Self {
            home,
            config_home,
            user_config,
            pnpm_home,
        }
    }

    fn pnpm_path(&self, lower: &str, upper: &str, ini: &str, yaml: &str) -> Option<PathBuf> {
        env_path(lower)
            .or_else(|| env_path(upper))
            .or_else(|| {
                let dir = self.config_home.as_ref()?.join("pnpm");
                config_value(&dir.join("config.yaml"), ':', yaml)
                    .or_else(|| config_value(&dir.join("rc"), '=', ini))
            })
            .or_else(|| config_value(self.user_config.as_ref()?, '=', ini))
    }

    fn pnpm_installations(&self) -> Vec<(PathBuf, Installation)> {
        let root = self
            .pnpm_path(
                "npm_config_global_dir",
                "NPM_CONFIG_GLOBAL_DIR",
                "global-dir",
                "globalDir",
            )
            .or_else(|| self.pnpm_home.as_ref().map(|dir| dir.join("global")));
        let Some(root) = root.and_then(|dir| dir.canonicalize().ok()) else {
            return Vec::new();
        };
        let bins = self
            .pnpm_path(
                "npm_config_global_bin_dir",
                "NPM_CONFIG_GLOBAL_BIN_DIR",
                "global-bin-dir",
                "globalBinDir",
            )
            .map(|dir| vec![dir])
            .or_else(|| {
                self.pnpm_home
                    .as_ref()
                    .map(|dir| vec![dir.clone(), dir.join("bin")])
            })
            .unwrap_or_default();

        bins.iter()
            .filter_map(|dir| {
                let shim = executable(&dir.join("dsh"))?;
                let target = shim_target(&shim)?;
                let entry = executable(&target)?;
                let install = find_pnpm_package(&root, &target, &entry)?;
                Some((shim, install))
            })
            .collect()
    }

    fn npm_installations(&self, bin: &Path, real: &Path, node: &Path) -> Vec<Installation> {
        let mut prefixes = Vec::new();
        prefixes.extend(
            bin.parent()
                .filter(|dir| dir.ends_with("bin"))
                .and_then(Path::parent)
                .map(Path::to_path_buf),
        );
        prefixes.extend(
            real.ancestors()
                .find(|dir| dir.ends_with("lib/node_modules/@deepseek-ai/dsh"))
                .and_then(|dir| dir.ancestors().nth(4))
                .map(Path::to_path_buf),
        );
        prefixes.extend(env_path("npm_config_prefix").or_else(|| env_path("NPM_CONFIG_PREFIX")));
        prefixes.extend(
            self.user_config
                .as_ref()
                .and_then(|file| config_value(file, '=', "prefix")),
        );
        prefixes.extend(self.home.as_ref().map(|dir| dir.join(".local")));
        prefixes.extend(node.parent().and_then(Path::parent).map(Path::to_path_buf));
        if let Some(path) = env::var_os("PATH") {
            prefixes.extend(env::split_paths(&path).filter_map(|dir| {
                dir.ends_with("bin")
                    .then(|| dir.parent().map(Path::to_path_buf))
                    .flatten()
            }));
        }

        let mut seen_prefixes: BTreeSet<PathBuf> = BTreeSet::new();
        prefixes
            .into_iter()
            .filter_map(|prefix| {
                let prefix = prefix.canonicalize().ok()?;
                if !seen_prefixes.insert(prefix.clone()) {
                    return None;
                }
                // 通过包内入口显式指定安装时，允许 npm 的顶层符号链接尚未恢复。
                let entry = prefix
                    .join("bin/dsh")
                    .canonicalize()
                    .unwrap_or_else(|_| real.to_owned());
                let mut install = package(&prefix.join("lib").join(NODE_PACKAGE), &entry, "npm")?;
                install.prefix = Some(prefix);
                Some(install)
            })
            .collect()
    }
}

fn find_pnpm_package(root: &Path, target: &Path, entry: &Path) -> Option<Installation> {
    // pnpm v11/v12+ 的 shim 进入 global/v<N>/<importer> 符号链接，包本体可能在独立的全局虚拟 store。
    // 从原始 target 的祖先找 import 记录，再用 realpath 比对实际入口。
    for importer in target.ancestors() {
        let Some(parent) = importer.parent().and_then(|dir| dir.canonicalize().ok()) else {
            continue;
        };
        if parent.parent() != Some(root) {
            continue;
        }
        let is_versioned_store = parent
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| {
                name.starts_with('v')
                    && name.len() > 1
                    && name[1..].bytes().all(|b| b.is_ascii_digit())
            });
        if !is_versioned_store {
            continue;
        }
        if let Some(mut install) = pnpm_package(importer, entry) {
            install.global_root = Some(parent);
            return Some(install);
        }
    }

    // v10 shim 可以直接指向虚拟 store 内的包或 link: 的外部入口。
    let global_v10 = root.join("5");
    let mut install = pnpm_package(&global_v10, entry)?;
    install.global_root = Some(global_v10.join("node_modules"));
    Some(install)
}

fn pnpm_package(importer: &Path, entry: &Path) -> Option<Installation> {
    let manifest = read_json(&importer.join("package.json"))?;
    manifest["dependencies"][DSH].as_str()?;
    package(&importer.join(NODE_PACKAGE), entry, "pnpm")
}

fn package(dir: &Path, entry: &Path, kind: &'static str) -> Option<Installation> {
    let manifest = read_json(&dir.join("package.json"))?;
    if manifest["name"].as_str()? != DSH {
        return None;
    }
    let declared = manifest["bin"]["dsh"]
        .as_str()
        .or_else(|| manifest["bin"].as_str())?;
    if executable(&dir.join(declared))? != entry {
        return None;
    }
    let version = manifest["version"].as_str()?.trim();
    if version.is_empty() {
        return None;
    }
    Some(Installation {
        kind,
        root: dir.canonicalize().ok()?,
        entry: entry.to_owned(),
        version: version.to_owned(),
        prefix: None,
        global_root: None,
    })
}

fn shim_target(shim: &Path) -> Option<PathBuf> {
    let text = fs::read_to_string(shim).ok()?;
    if let Some(declared) = text
        .lines()
        .find_map(|line| line.strip_prefix("# cmd-shim-target="))
    {
        let path = Path::new(declared.trim());
        return path.is_absolute().then(|| path.to_owned());
    }
    let dir = shim.parent()?;
    text.lines().map(str::trim).find_map(|line| {
        if !line.starts_with("exec ") {
            return None;
        }
        let leading = line
            .strip_suffix(r#" "$@""#)?
            .trim_end()
            .strip_suffix('"')?;
        let (_, target) = leading.rsplit_once('"')?;
        let path = Path::new(target);
        if path.is_absolute() {
            Some(path.to_owned())
        } else {
            Some(dir.join(target.strip_prefix("$basedir/")?))
        }
    })
}

fn executable(path: &Path) -> Option<PathBuf> {
    let path = path.canonicalize().ok()?;
    let meta = fs::metadata(&path).ok()?;
    (meta.is_file() && meta.permissions().mode() & 0o111 != 0).then_some(path)
}

fn env_path(name: &str) -> Option<PathBuf> {
    env::var_os(name)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

fn config_value(file: &Path, separator: char, name: &str) -> Option<PathBuf> {
    fs::read_to_string(file)
        .ok()?
        .lines()
        .filter_map(|line| {
            let (key, value) = line.split_once(separator)?;
            if key.trim() != name {
                return None;
            }
            let value = value.trim().trim_matches(&['"', '\''][..]);
            let path = Path::new(value);
            path.is_absolute().then(|| path.to_owned())
        })
        .next_back()
}

fn read_json(path: &Path) -> Option<Value> {
    serde_json::from_slice(&fs::read(path).ok()?).ok()
}

fn utf8(path: &Path) -> Result<&str, String> {
    path.as_os_str()
        .to_str()
        .ok_or_else(|| format!("升级脚本需要 UTF-8 路径：{}", path.display()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(tag: &str) -> PathBuf {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = env::temp_dir().join(format!("dsh-upgrade-{tag}-{}-{stamp}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn appimage_wrapper_is_detected_and_probe_gives_clear_guidance() {
        let root = temp_dir("appimage");
        let dsh_wrapper = root.join("dsh");
        fs::write(
            &dsh_wrapper,
            r#"#!/bin/bash
image='/home/user/.local/share/deepseek-harness/launch'
coproc { exec /usr/bin/env -u APPIMAGE_EXTRACT_AND_RUN -u TARGET_APPIMAGE -- "$image" --appimage-mount; }
exec "$mount/resources/runtime/cli/bin/dsh" "$@"
"#,
        )
        .unwrap();
        fs::set_permissions(&dsh_wrapper, fs::Permissions::from_mode(0o755)).unwrap();

        assert!(crate::private_runtime::resolver::is_likely_appimage_wrapper(
            &dsh_wrapper
        ));

        let err = probe(&[
            dsh_wrapper.clone().into_os_string(),
            OsString::from("/usr/bin/node"),
            OsString::from("explicit"),
        ])
        .unwrap_err();
        assert!(
            err.contains("AppImage") && err.contains("legacy adopt --prepare"),
            "unexpected probe error: {err}"
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn pnpm_v12_global_layout_is_supported() {
        let root = temp_dir("pnpm-v12");
        let global_root = root.join("global");
        let pkg_dir = global_root.join("v12/1/node_modules/@deepseek-ai/dsh");
        fs::create_dir_all(pkg_dir.join("lib")).unwrap();
        let entry = pkg_dir.join("lib/bin.js");
        fs::write(&entry, "#!/usr/bin/env node\n").unwrap();
        fs::set_permissions(&entry, fs::Permissions::from_mode(0o755)).unwrap();
        fs::write(
            global_root.join("v12/1/package.json"),
            r#"{"dependencies":{"@deepseek-ai/dsh":"0.4.0-alpha.2"}}"#,
        )
        .unwrap();
        fs::write(
            pkg_dir.join("package.json"),
            r#"{"name":"@deepseek-ai/dsh","version":"0.4.0-alpha.2","bin":{"dsh":"lib/bin.js"}}"#,
        )
        .unwrap();

        let canonical_root = global_root.canonicalize().unwrap();
        let canonical_entry = entry.canonicalize().unwrap();
        let install = find_pnpm_package(&canonical_root, &canonical_entry, &canonical_entry)
            .expect("should discover pnpm v12 global dsh");
        assert_eq!(install.kind, "pnpm");
        assert_eq!(install.version, "0.4.0-alpha.2");
        assert_eq!(install.global_root, Some(canonical_root.join("v12")));

        let _ = fs::remove_dir_all(&root);
    }
}
