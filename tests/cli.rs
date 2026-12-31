use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

struct Fixture(PathBuf);

impl Fixture {
    fn new(name: &str) -> Self {
        let path =
            std::env::temp_dir().join(format!("dsh-assistant-{name}-{}", std::process::id()));
        fs::create_dir(&path).unwrap();
        Self(path)
    }

    fn file(&self, path: &str, content: &str) {
        let file = self.0.join(path);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(file, content).unwrap();
    }

    fn cli(&self) -> Command {
        let mut command = Command::new(env!("CARGO_BIN_EXE_dsh-assistant"));
        command
            .current_dir(&self.0)
            .env_remove("DSH_ASSISTANT_REPO")
            .env("ASSISTANT_HOME", self.0.join("assistant data"))
            .env("ASSISTANT_CONFIG_DIR", "local config");
        let probes = self.0.join("fixture-bin");
        if probes.is_dir() {
            let path = std::env::var_os("PATH").unwrap_or_default();
            let paths = std::iter::once(probes).chain(std::env::split_paths(&path));
            command
                .env_remove("DSH_BIN")
                .env("PATH", std::env::join_paths(paths).unwrap());
        }
        command
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn assert_success(output: Output) {
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
}

#[test]
fn backup_round_trip_and_no_overwrite() {
    let fixture = Fixture::new("backup");
    for (path, content) in [
        ("profiles/assistant/package.json", "{}"),
        (
            "sessions/workspace/session/session.v4.jsonl.zstd",
            "session",
        ),
        ("storages/schedule/tasks.json", "schedule"),
        ("storages/im/records", "native receipts"),
        ("assistant/tasks.json", "tasks"),
        ("memory/MEMORY.md", "memory"),
        ("profiles/assistant/node_modules/pkg.js", "cached"),
        ("sessions/workspace/session/session.lock", "transient"),
        ("dsh-releases/release/lib/bin.js", "built"),
        ("assistant-releases/release/deploy/install.sh", "versioned code"),
        ("im-gateway/deploy/im-gateway.mjs", "gateway code"),
        // install.sh 同步下来的代码缓存：可从远端重新拉取，不该进备份。
        ("repo/deploy/install.sh", "cached-checkout"),
        ("devices/hardware-issuer.pem", "local issuer"),
        ("devices/pairing.json", "local approval"),
        ("channels/device-inbox/held.json", "local result"),
        ("run/heartbeat.json", "{}"),
    ] {
        fixture.file(&format!("assistant data/{path}"), content);
    }
    fixture.file("local config/env", "TEST_VALUE=example");

    assert_success(
        fixture
            .cli()
            .args(["backup", "-o", "backup.tar.gz", "--include-env"])
            .output()
            .unwrap(),
    );
    let archive = fixture.0.join("backup.tar.gz");
    assert_eq!(
        fs::metadata(&archive).unwrap().permissions().mode() & 0o777,
        0o600
    );
    assert!(!fixture.0.join("assistant data/run/host.pid").exists());

    let recover = fixture.0.join("recover");
    fs::create_dir(&recover).unwrap();
    assert_success(
        Command::new("tar")
            .arg("-xzf")
            .arg(&archive)
            .arg("-C")
            .arg(&recover)
            .output()
            .unwrap(),
    );
    for (path, content) in [
        ("data/profiles/assistant/package.json", "{}"),
        (
            "data/sessions/workspace/session/session.v4.jsonl.zstd",
            "session",
        ),
        ("data/storages/schedule/tasks.json", "schedule"),
        ("data/storages/im/records", "native receipts"),
        ("data/assistant/tasks.json", "tasks"),
        ("data/memory/MEMORY.md", "memory"),
        ("config/env", "TEST_VALUE=example"),
    ] {
        assert_eq!(fs::read_to_string(recover.join(path)).unwrap(), content);
    }
    for path in [
        "data/run",
        "data/dsh-releases",
        "data/assistant-releases",
        "data/im-gateway",
        "data/repo",
        "data/devices",
        "data/channels",
        "data/profiles/assistant/node_modules",
        "data/sessions/workspace/session/session.lock",
    ] {
        assert!(!recover.join(path).exists(), "{path}");
    }

    let original = fs::read(&archive).unwrap();
    let repeat = fixture
        .cli()
        .args(["backup", "-o", "backup.tar.gz"])
        .output()
        .unwrap();
    assert!(!repeat.status.success());
    assert_eq!(fs::read(&archive).unwrap(), original);
    assert_success(
        fixture
            .cli()
            .args(["backup", "-o", "data-only.tar.gz"])
            .output()
            .unwrap(),
    );
    let listed = Command::new("tar")
        .args(["-tzf", "data-only.tar.gz"])
        .current_dir(&fixture.0)
        .output()
        .unwrap();
    assert!(listed.status.success());
    assert!(!String::from_utf8_lossy(&listed.stdout).contains("config/env"));
}

#[test]
fn backup_refuses_an_instance_with_a_pid_lock() {
    let fixture = Fixture::new("occupied");
    fixture.file("assistant data/profiles/assistant/package.json", "{}");
    fixture.file(
        "assistant data/run/host.pid",
        &std::process::id().to_string(),
    );
    let result = fixture
        .cli()
        .args(["backup", "-o", "backup.tar.gz"])
        .output()
        .unwrap();
    assert!(!result.status.success());
    assert!(String::from_utf8_lossy(&result.stderr).contains("PID 锁已存在"));
    assert!(!fixture.0.join("backup.tar.gz").exists());
    assert!(fixture.0.join("assistant data/run/host.pid").exists());
}

#[test]
fn web_starts_the_unit_and_opens_its_current_private_url() {
    let fixture = Fixture::new("web-launch");
    for (name, script) in [
        (
            "systemctl",
            "#!/bin/sh\nprintf '%s\n' \"$*\" >> calls\nif [ \"$2\" = show ]; then printf '%s\n' bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb; fi\n",
        ),
        (
            "journalctl",
            "#!/bin/sh\nprintf '%s\n' \"$*\" >> calls\nprintf '%s\n' 'dsh web: http://127.0.0.1:3091/?token=fake-test-token'\n",
        ),
        (
            "xdg-open",
            "#!/bin/sh\nprintf '%s\n' \"$1\" > opened\nprintf '%s\n' \"$1\" >&2\n",
        ),
    ] {
        fixture.file(name, script);
        fs::set_permissions(fixture.0.join(name), fs::Permissions::from_mode(0o700)).unwrap();
    }
    let outcome = fixture
        .cli()
        .env("PATH", &fixture.0)
        .arg("web")
        .output()
        .unwrap();
    assert!(outcome.status.success());
    assert!(outcome.stderr.is_empty());
    assert!(!String::from_utf8_lossy(&outcome.stdout).contains("fake-test-token"));
    assert_eq!(
        fs::read_to_string(fixture.0.join("opened")).unwrap(),
        "http://127.0.0.1:3091/?token=fake-test-token\n"
    );
    let calls = fs::read_to_string(fixture.0.join("calls")).unwrap();
    assert!(calls.starts_with("--user start dsh-assistant.service\n"));
    assert!(calls.contains("_SYSTEMD_INVOCATION_ID=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"));
}

#[test]
fn deployment_subcommands_forward_arguments_and_status() {
    let fixture = Fixture::new("deployment");
    fixture.file("instance with spaces/profiles/assistant/package.json", "{}");
    for script in [
        "deploy/install.sh",
        "deploy/runtime-utils.mjs",
        "deploy/bin/doctor.sh",
    ] {
        fixture.file(script, "printf '%s\n' \"$@\"\nexit 12\n");
    }
    let checkout: &Path = &fixture.0;
    for command in ["doctor"] {
        let output = fixture
            .cli()
            .arg("--repo")
            .arg(checkout)
            .args([command, "--home", "instance with spaces"])
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(12));
        assert_eq!(output.stdout, b"--home\ninstance with spaces\n");
    }
    // Unmanaged instance running `upgrade` must guide to initializing private runtime.
    let unmanaged = fixture
        .cli()
        .arg("--repo")
        .arg(checkout)
        .args(["upgrade", "--home", "instance with spaces"])
        .output()
        .unwrap();
    assert!(!unmanaged.status.success());
    let stderr = String::from_utf8_lossy(&unmanaged.stderr);
    assert!(
        stderr.contains("run/active.json") && stderr.contains("dsh-assistant install"),
        "unexpected stderr: {stderr}"
    );
}

#[test]
fn deployment_subcommands_use_the_home_repo_cache_without_a_checkout() {
    let fixture = Fixture::new("repo-cache");
    for script in [
        "deploy/install.sh",
        "deploy/runtime-utils.mjs",
        "deploy/bin/doctor.sh",
    ] {
        fixture.file(
            &format!("assistant data/repo/{script}"),
            "printf '%s\\n' \"$@\"\nexit 12\n",
        );
    }
    // 当前目录不是 checkout，--repo / DSH_ASSISTANT_REPO 也没给：应回落到 $DSH_HOME/repo。
    for command in ["doctor"] {
        let output = fixture
            .cli()
            .args([command, "--home", "assistant data", "--local"])
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(12), "{command}");
        assert_eq!(
            output.stdout,
            b"--home\nassistant data\n--local\n",
            "{command}"
        );
    }
}

#[test]
fn install_without_a_checkout_refuses_offline_and_local() {
    let fixture = Fixture::new("no-checkout");
    fs::create_dir_all(fixture.0.join("assistant data")).unwrap();
    for flag in ["--offline", "--local", "--link"] {
        let output = fixture
            .cli()
            .args(["install", "--home", "assistant data", flag])
            .output()
            .unwrap();
        assert!(!output.status.success(), "{flag}");
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(stderr.contains("未知安装参数"), "{flag}: {stderr}");
    }
}

#[test]
fn install_rejects_legacy_git_installer() {
    if Command::new("git").arg("--version").output().is_err() {
        eprintln!("跳过：本机没有 git");
        return;
    }
    let fixture = Fixture::new("bootstrap");
    let source = fixture.0.join("source");
    fixture.file(
        "source/deploy/install.sh",
        "printf '%s\n' \"$@\" \"SKIP=${DSH_ASSISTANT_SKIP_REPO_SYNC:-0}\"\nexit 12\n",
    );
    fixture.file("source/deploy/runtime-utils.mjs", "");
    fixture.file("source/deploy/bin/doctor.sh", "");
    for args in [
        &["init", "-q", "-b", "main"][..],
        &["add", "-A"][..],
        &[
            "-c",
            "user.email=test@example.com",
            "-c",
            "user.name=test",
            "commit",
            "-qm",
            "init",
        ][..],
    ] {
        let status = Command::new("git")
            .arg("-C")
            .arg(&source)
            .args(args)
            .status()
            .unwrap();
        assert!(status.success(), "git {args:?}");
    }
    let output = fixture.cli().args(["install", "--channel", "dev", "--repo-url"])
        .arg(&source).output().unwrap();
    assert!(String::from_utf8_lossy(&output.stderr).contains("不支持私有运行时初始化"));
    assert!(!fixture.0.join("assistant data/repo").exists());
}

#[test]
fn upgrade_help_lists_cli_target_options_before_install() {
    let f = Fixture::new("upgrade-help");
    let out = f.cli().args(["upgrade", "--help"]).output().unwrap();
    let help = String::from_utf8_lossy(&out.stdout);
    for flag in ["--check", "--rollback", "--recover"] {
        assert!(help.contains(flag), "{help}");
    }
    for hidden in ["--to", "--skip-cli-update", "--compatibility-evidence", "--prepare", "--maintenance", "--sync"] {
        assert!(!help.contains(hidden), "help should hide {hidden}: {help}");
    }
    assert_success(out);
    assert!(!f.0.join("assistant data").exists());
}

fn init_git(checkout: &Path) {
    run_git(checkout, &["init", "--initial-branch=master"]);
    run_git(checkout, &["add", "."]);
    run_git(
        checkout,
        &[
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.invalid",
            "-c",
            "commit.gpgsign=false",
            "commit",
            "-m",
            "test fixture",
        ],
    );
}

fn run_git(checkout: &Path, args: &[&str]) {
    assert_success(
        Command::new("git")
            .current_dir(checkout)
            .args(args)
            .output()
            .unwrap(),
    );
}

#[test]
fn service_supports_enable_and_disable() {
    let fixture = Fixture::new("service-enable");
    fixture.file(
        "systemctl",
        "#!/bin/sh\nprintf '%s\n' \"$*\" >> calls\n",
    );
    fs::set_permissions(
        fixture.0.join("systemctl"),
        fs::Permissions::from_mode(0o700),
    )
    .unwrap();

    for action in ["enable", "disable"] {
        assert_success(
            fixture
                .cli()
                .env("PATH", &fixture.0)
                .args(["service", action])
                .output()
                .unwrap(),
        );
    }
    let calls = fs::read_to_string(fixture.0.join("calls")).unwrap();
    assert_eq!(
        calls,
        "--user enable dsh-assistant.service\n--user disable dsh-assistant.service\n"
    );
}

#[test]
fn logs_wraps_journalctl_with_defaults_and_follow() {
    let fixture = Fixture::new("logs");
    fixture.file(
        "journalctl",
        "#!/bin/sh\nprintf '%s\n' \"$*\" >> calls\n",
    );
    fs::set_permissions(
        fixture.0.join("journalctl"),
        fs::Permissions::from_mode(0o700),
    )
    .unwrap();

    assert_success(
        fixture
            .cli()
            .env("PATH", &fixture.0)
            .arg("logs")
            .output()
            .unwrap(),
    );
    assert_success(
        fixture
            .cli()
            .env("PATH", &fixture.0)
            .args(["logs", "-f", "--since", "10m ago"])
            .output()
            .unwrap(),
    );
    assert_success(
        fixture
            .cli()
            .env("PATH", &fixture.0)
            .args(["logs", "-n", "25", "--priority", "err"])
            .output()
            .unwrap(),
    );

    let calls = fs::read_to_string(fixture.0.join("calls")).unwrap();
    let lines: Vec<&str> = calls.lines().collect();
    assert_eq!(
        lines[0],
        "--user -u dsh-assistant.service -n 100 --no-pager"
    );
    assert_eq!(
        lines[1],
        "--user -u dsh-assistant.service -f --since 10m ago"
    );
    assert_eq!(
        lines[2],
        "--user -u dsh-assistant.service --no-pager -n 25 --priority err"
    );
}

#[test]
fn health_aggregates_service_heartbeat_listeners_and_unit_path() {
    let fixture = Fixture::new("health");
    let fake_home = fixture.0.join("fake-user-home");
    let local_bin = fake_home.join(".local/bin");
    let tools = fixture.0.join("tools");
    fs::create_dir_all(&local_bin).unwrap();
    fs::create_dir_all(&tools).unwrap();

    for tool in ["node", "pnpm"] {
        let p = tools.join(tool);
        fs::write(&p, "#!/bin/sh\nexit 0\n").unwrap();
        fs::set_permissions(&p, fs::Permissions::from_mode(0o755)).unwrap();
    }

    let unit_state_file = fixture.0.join("unit-state.txt");
    let systemctl_script = format!(
        "#!/bin/sh\ncat '{}'\n",
        unit_state_file.display()
    );
    fixture.file("bin/systemctl", &systemctl_script);
    fs::set_permissions(
        fixture.0.join("bin/systemctl"),
        fs::Permissions::from_mode(0o755),
    )
    .unwrap();

    fixture.file(
        "bin/ss",
        "#!/bin/sh\nprintf 'LISTEN 0 511 127.0.0.1:18080 0.0.0.0:* users:((\"node\",pid=4242,fd=21))\n'\n",
    );
    fs::set_permissions(
        fixture.0.join("bin/ss"),
        fs::Permissions::from_mode(0o755),
    )
    .unwrap();

    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64;
    let data_home = fixture.0.join("assistant data");
    fixture.file("assistant data/run/host.pid", "4242\n");
    fixture.file(
        "assistant data/run/heartbeat.json",
        &format!(
            r#"{{"ts":{},"pid":4242,"inFlight":1,"queueDepth":0,"lastError":null,"adapters":{{"telegram":{{"ok":true}}}}}}"#,
            now_ms - 5000
        ),
    );

    fs::write(
        &unit_state_file,
        format!(
            "ActiveState=active\nSubState=running\nMainPID=4242\nNRestarts=0\nActiveEnterTimestamp=Mon 2026-01-01\nEnvironment=PATH={}:{}\n",
            tools.display(),
            local_bin.display()
        ),
    )
    .unwrap();

    let test_path = format!("{}:/usr/bin:/bin", fixture.0.join("bin").display());

    // 1. healthy
    let ok = fixture
        .cli()
        .env("HOME", &fake_home)
        .env("PATH", &test_path)
        .args(["health", "--json"])
        .output()
        .unwrap();
    assert!(
        ok.status.success(),
        "expected healthy exit 0, stdout={} stderr={}",
        String::from_utf8_lossy(&ok.stdout),
        String::from_utf8_lossy(&ok.stderr)
    );
    let parsed: serde_json::Value = serde_json::from_slice(&ok.stdout).unwrap();
    assert_eq!(parsed["status"], "healthy");
    assert_eq!(parsed["heartbeat"]["pidMatches"], true);
    assert_eq!(parsed["heartbeat"]["stale"], false);
    assert_eq!(parsed["unitPath"]["ok"], true);
    assert_eq!(parsed["process"]["loopbackOnly"], true);
    assert_eq!(parsed["diagnostics"]["localOk"], true);
    assert_eq!(parsed["diagnostics"]["externalOk"], true);

    // 1b. degraded due to external IM transient disconnect ONLY (localOk stays true)
    fixture.file(
        "assistant data/run/heartbeat.json",
        &format!(
            r#"{{"ts":{},"pid":4242,"inFlight":0,"queueDepth":0,"lastError":null,"adapters":{{"im":[{{"platform":"telegram","state":"reconnecting"}},{{"platform":"wecom","state":"online"}}]}},"runtime":{{"plugins":[{{"name":"@junjiangao/assistant-startup","status":"loaded","error":null}},{{"name":"@junjiangao/assistant-runtime","status":"loaded","error":null}},{{"name":"@junjiangao/assistant-native-im","status":"loaded","error":null}},{{"name":"@deepseek-ai/dsh-im","status":"loaded","error":null}},{{"name":"@deepseek-ai/dsh-im-connector","status":"loaded","error":null}},{{"name":"@junjiangao/assistant-stt","status":"pending","error":"optional"}}]}}}}"#,
            now_ms - 5000
        ),
    );
    let ext_degraded = fixture
        .cli()
        .env("HOME", &fake_home)
        .env("PATH", &test_path)
        .args(["health", "--home"])
        .arg(&data_home)
        .arg("--json")
        .output()
        .unwrap();
    assert!(!ext_degraded.status.success());
    let parsed: serde_json::Value = serde_json::from_slice(&ext_degraded.stdout).unwrap();
    assert_eq!(parsed["status"], "degraded");
    assert_eq!(parsed["diagnostics"]["localOk"], true);
    assert_eq!(parsed["diagnostics"]["externalOk"], false);
    assert_eq!(parsed["diagnostics"]["im"]["status"], "degraded");
    assert_eq!(parsed["diagnostics"]["plugins"]["status"], "degraded");
    assert_eq!(
        parsed["diagnostics"]["plugins"]["optionalPending"]
            .as_array()
            .unwrap()
            .len(),
        1
    );

    // 2. degraded (stale heartbeat)
    fixture.file(
        "assistant data/run/heartbeat.json",
        &format!(
            r#"{{"ts":{},"pid":4242,"inFlight":0,"queueDepth":0,"lastError":null,"adapters":{{}}}}"#,
            now_ms.saturating_sub(120_000)
        ),
    );
    let degraded = fixture
        .cli()
        .env("HOME", &fake_home)
        .env("PATH", &test_path)
        .args(["health", "--home"])
        .arg(&data_home)
        .arg("--json")
        .output()
        .unwrap();
    assert!(!degraded.status.success());
    let parsed: serde_json::Value = serde_json::from_slice(&degraded.stdout).unwrap();
    assert_eq!(parsed["status"], "degraded");
    assert_eq!(parsed["heartbeat"]["stale"], true);

    // 3. down (inactive service)
    fs::write(
        &unit_state_file,
        "ActiveState=inactive\nSubState=dead\nMainPID=0\nNRestarts=1\nActiveEnterTimestamp=\nEnvironment=\n",
    )
    .unwrap();
    let down = fixture
        .cli()
        .env("HOME", &fake_home)
        .env("PATH", &test_path)
        .args(["health", "--json"])
        .output()
        .unwrap();
    assert!(!down.status.success());
    let parsed: serde_json::Value = serde_json::from_slice(&down.stdout).unwrap();
    assert_eq!(parsed["status"], "down");
}

#[test]
fn self_update_from_release_and_from_source() {
    let fixture = Fixture::new("self-update");
    let release_bin = fixture.0.join("release-asset.bin");
    fs::write(&release_bin, "#!/bin/sh\necho 'dsh-assistant 9.9.9'\n").unwrap();
    fs::set_permissions(&release_bin, fs::Permissions::from_mode(0o755)).unwrap();

    let arch = std::env::consts::ARCH;
    let release_json = fixture.0.join("release.json");
    let hash = Command::new("sha256sum").arg(&release_bin).output().unwrap();
    let sha = String::from_utf8_lossy(&hash.stdout).split_whitespace().next().unwrap().to_string();
    let release = serde_json::json!({"tag_name":"v2026.12.31","assets":[
        {"name":"release-manifest.json","browser_download_url":"manifest"},
        {"name":"app.tar.gz","browser_download_url":"archive"},
        {"name":"cli","browser_download_url":"binary"}]});
    fs::write(&release_json, release.to_string()).unwrap();
    let manifest = serde_json::json!({"version":"v2026.12.31","assistantCliVersion":"9.9.9",
        "dshBaseline":"0.4.1","tarball":{"name":"app.tar.gz","sha256":"0".repeat(64)},
        "cliAssets":[{"name":"cli","arch":arch,"os":"linux","minGlibc":"2.9","sha256":sha}]});
    fixture.file("manifest.json", &manifest.to_string());
    fixture.file("mock-bin/curl", r#"#!/bin/sh
case "$*" in
  *manifest) cat manifest.json ;;
  *binary) cp release-asset.bin "$3" ;;
  *) cat release.json ;;
esac
"#);
    fs::set_permissions(
        fixture.0.join("mock-bin/curl"),
        fs::Permissions::from_mode(0o755),
    )
    .unwrap();

    let target_bin_dir = fixture.0.join("install-root/bin");
    let test_path = format!("{}:/usr/bin:/bin", fixture.0.join("mock-bin").display());
    let ok = fixture
        .cli()
        .env("PATH", &test_path)
        .env("DSH_ASSISTANT_RELEASE_API_URL", "https://mock.invalid/api")
        .args(["self-update", "--from-release", "--bin-dir"])
        .arg(&target_bin_dir)
        .output()
        .unwrap();
    assert_success(ok);
    let installed = target_bin_dir.join("dsh-assistant");
    assert!(installed.is_file());
    let ver = Command::new(&installed).arg("--version").output().unwrap();
    assert_eq!(String::from_utf8_lossy(&ver.stdout).trim(), "dsh-assistant 9.9.9");

    // 下载摘要与版本校验失败时均保留原 CLI。
    for (key, wrong) in [("assistantCliVersion", "9.9.8"), ("sha256", &"1".repeat(64))] {
        let mut bad = manifest.clone();
        if key == "sha256" {
            bad["cliAssets"][0][key] = wrong.into();
        } else {
            bad[key] = wrong.into();
        }
        fixture.file("manifest.json", &bad.to_string());
        let output = fixture.cli().env("PATH", &test_path)
            .env("DSH_ASSISTANT_RELEASE_API_URL", "https://mock.invalid/api")
            .args(["self-update", "--from-release", "--bin-dir"]).arg(&target_bin_dir)
            .output().unwrap();
        assert!(!output.status.success());
        assert_eq!(fs::read(&installed).unwrap(), fs::read(&release_bin).unwrap());
    }

    // 无清单时拒绝使用未绑定版本的产物
    fs::write(&release_json, r#"{"assets":[]}"#).unwrap();
    let no_asset = fixture
        .cli()
        .env("PATH", &test_path)
        .env("DSH_ASSISTANT_RELEASE_API_URL", "https://mock.invalid/api")
        .args(["self-update", "--from-release", "--bin-dir"])
        .arg(&target_bin_dir)
        .output()
        .unwrap();
    assert!(!no_asset.status.success());
    assert!(String::from_utf8_lossy(&no_asset.stderr).contains("release-manifest.json"));

    fixture.file("src-repo/Cargo.toml", "[package]\nname=\"dsh-assistant\"\nversion=\"1.0.0\"\n");
    fixture.file("src-repo/deploy/install.sh", "");
    fixture.file("src-repo/deploy/runtime-utils.mjs", "");
    fixture.file("src-repo/deploy/bin/doctor.sh", "");
    fixture.file("mock-bin/cargo", r#"#!/bin/sh
[ "$1" = --version ] && exit 0
echo "$*" > ../cargo-args.txt
mkdir -p target/release
printf '#!/bin/sh\necho dsh-assistant 1.0.0\n' > target/release/dsh-assistant
"#);
    std::os::unix::fs::symlink("cargo", fixture.0.join("mock-bin/rustc")).unwrap();
    fs::set_permissions(
        fixture.0.join("mock-bin/cargo"),
        fs::Permissions::from_mode(0o755),
    )
    .unwrap();

    let from_src = fixture
        .cli()
        .env("PATH", &test_path)
        .args(["--repo"])
        .arg(fixture.0.join("src-repo"))
        .args(["self-update", "--from-source", "--bin-dir"])
        .arg(&target_bin_dir)
        .output()
        .unwrap();
    assert_success(from_src);
    let cargo_args = fs::read_to_string(fixture.0.join("cargo-args.txt")).unwrap();
    assert_eq!(cargo_args.trim(), "build --release --locked");
}

// A committed deployment uses a repo symlink to one immutable generation checkout.
fn release_with_new_source(fixture: &Fixture) -> (PathBuf, PathBuf, PathBuf) {
    let active = "assistant data/assistant-releases/active/repo";
    let home = fixture.0.join("assistant data");
    for (path, text) in [
        ("deploy/install.sh", "exit 12\n"),
        ("deploy/runtime-utils.mjs", ""),
        ("deploy/bin/doctor.sh", ""),
        ("Cargo.toml", "[package]\nname = \"dsh-assistant\"\nversion=\"1.0.0\"\n"),
        ("identity", "A\n"),
    ] {
        fixture.file(&format!("{active}/{path}"), text);
    }
    let active = fixture.0.join(active);
    init_git(&active);
    std::os::unix::fs::symlink(&active, home.join("repo")).unwrap();

    let source = fixture.0.join("source");
    run_git(&fixture.0, &["clone", active.to_str().unwrap(), source.to_str().unwrap()]);
    run_git(&source, &["checkout", "-b", "new-branch"]);
    fixture.file("source/identity", "B\n");
    commit_all(&source, "new revision");
    (home, active, source)
}

#[test]
fn install_preserves_the_managed_release_repo_symlink() {
    let fixture = Fixture::new("active-repo-install");
    let (home, active, source) = release_with_new_source(&fixture);
    let before = git_stdout(&active, &["rev-parse", "HEAD"]);
    let args = ["--repo-url", source.to_str().unwrap(), "--ref", "new-branch"];

    let cli = fixture.cli().arg("install").args(args).output().unwrap();
    assert!(!cli.status.success());
    assert!(String::from_utf8_lossy(&cli.stderr).contains("未知安装参数"));

    let shell = Command::new("bash")
        .arg(Path::new(env!("CARGO_MANIFEST_DIR")).join("deploy/install.sh"))
        .current_dir(&fixture.0)
        .arg("--home")
        .arg(&home)
        .args(args)
        .output()
        .unwrap();
    assert!(!shell.status.success());
    assert!(String::from_utf8_lossy(&shell.stderr).contains("upgrade --maintenance --sync"));

    for opt in ["--offline", "--local"] {
        let output = fixture.cli().args(["install", opt]).output().unwrap();
        assert!(!output.status.success(), "{opt}");
    }

    assert_eq!(fs::read_link(home.join("repo")).unwrap(), active);
    assert_eq!(git_stdout(&active, &["rev-parse", "HEAD"]), before);
    assert_eq!(fs::read_to_string(active.join("identity")).unwrap(), "A\n");
    assert!(!active.join(".git/FETCH_HEAD").exists());
}

#[test]
fn self_update_checks_out_new_source_without_changing_the_managed_release() {
    let fixture = Fixture::new("active-repo-self-update");
    let (home, active, source) = release_with_new_source(&fixture);
    let before = git_stdout(&active, &["rev-parse", "HEAD"]);
    fixture.file("mock-bin/cargo", r#"#!/bin/sh
[ "$1" = --version ] && exit 0
pwd > "$SOURCE_PATH"
cat identity > "$SOURCE_IDENTITY"
mkdir -p target/release
printf '#!/bin/sh\necho dsh-assistant 1.0.0\n' > target/release/dsh-assistant
"#);
    std::os::unix::fs::symlink("cargo", fixture.0.join("mock-bin/rustc")).unwrap();
    fs::set_permissions(fixture.0.join("mock-bin/cargo"), fs::Permissions::from_mode(0o755)).unwrap();
    let recorded_path = fixture.0.join("source-path");
    let recorded_identity = fixture.0.join("source-identity");

    let result = fixture.cli()
        .env("PATH", format!("{}:/usr/bin:/bin", fixture.0.join("mock-bin").display()))
        .env("SOURCE_PATH", &recorded_path)
        .env("SOURCE_IDENTITY", &recorded_identity)
        // Use environment defaults to exercise lookup of the installed checkout.
        .env("DSH_ASSISTANT_REPO_URL", &source)
        .env("DSH_ASSISTANT_REPO_REF", "new-branch")
        .args(["self-update", "--from-source", "--bin-dir"])
        .arg(fixture.0.join("toolchain/bin"))
        .output()
        .unwrap();
    assert_success(result);
    assert_eq!(fs::read_to_string(recorded_identity).unwrap(), "B\n");
    let checkout = fs::read_to_string(recorded_path).unwrap();
    assert_ne!(Path::new(checkout.trim()), active);
    assert!(!Path::new(checkout.trim()).exists(), "temporary source should be removed");
    assert_eq!(fs::read_link(home.join("repo")).unwrap(), active);
    assert_eq!(git_stdout(&active, &["rev-parse", "HEAD"]), before);
    assert_eq!(fs::read_to_string(active.join("identity")).unwrap(), "A\n");
    assert!(!active.join(".git/FETCH_HEAD").exists());
}

#[test]
fn native_restore_preserves_dsh_storage_without_importing_retired_credentials() {
    let f = Fixture::new("restore-native");
    f.file("deploy/install.sh", "exit 0");
    f.file("deploy/runtime-utils.mjs", "export {};\n");
    f.file("deploy/bin/doctor.sh", "exit 0");
    f.file("data/storages/im/records", "dsh-native");
    f.file("data/im-gateway/deploy/im-gateway.mjs", "retired");
    f.file("data/channels/device-required.json", r#"{"version":1}"#);
    f.file("data/devices/pairing.json", "previously approved");
    f.file("data/devices/instance-id", "previous identity");
    f.file("data/channels/device-inbox/held.json", "previous result");
    f.file("restored/devices/pairing.json", "revoked");
    assert_success(Command::new("tar").current_dir(&f.0)
        .args(["-czf","old.tar.gz","data"]).output().unwrap());
    for name in ["restored","fresh"] {
        assert_success(f.cli().args(["restore","--input","old.tar.gz","--home",name,"--no-systemd"])
            .output().unwrap());
        let target = f.0.join(name);
        assert_eq!(fs::read_to_string(target.join("storages/im/records")).unwrap(), "dsh-native");
        assert!(!target.join("im-gateway").exists());
        assert!(!target.join("channels/device-required.json").exists());
        assert!(!target.join("devices/instance-id").exists());
        assert!(!target.join("channels/device-inbox/held.json").exists());
    }
    assert_eq!(fs::read_to_string(f.0.join("restored/devices/pairing.json")).unwrap(), "revoked");
    assert!(!f.0.join("fresh/devices").exists());
}

#[test]
fn restore_round_trip_validates_archive_and_protects_env() {
    let fixture = Fixture::new("restore");
    fixture.file("assistant data/profiles/assistant/package.json", "{}\n");
    fixture.file(
        "assistant data/profiles/assistant/pnpm-lock.yaml",
        "lockfileVersion: '9.0'\n",
    );
    fixture.file("assistant data/memory/MEMORY.md", "restored memory\n");
    fixture.file("local config/env", "SECRET=original\n");

    // 1. 先创建标准备份归档
    assert_success(
        fixture
            .cli()
            .args(["backup", "-o", "backup.tar.gz", "--include-env"])
            .output()
            .unwrap(),
    );

    // 2. 准备模拟 repo（记录 install.sh 调用参数）
    fixture.file(
        "mock-repo/deploy/install.sh",
        &format!(
            "#!/bin/sh\nprintf '%s\n' \"$*\" > '{}'\n",
            fixture.0.join("install-args.txt").display()
        ),
    );
    fixture.file("mock-repo/deploy/runtime-utils.mjs", "");
    fixture.file("mock-repo/deploy/bin/doctor.sh", "");

    // 3. 恢复到新目录，已有 env 时无 --force 应拒绝覆盖
    let target_home = fixture.0.join("restored-home");
    let target_cfg = fixture.0.join("target-config");
    fs::create_dir_all(&target_cfg).unwrap();
    fs::write(target_cfg.join("env"), "SECRET=existing\n").unwrap();

    let blocked = fixture
        .cli()
        .env("ASSISTANT_CONFIG_DIR", &target_cfg)
        .args(["--repo"])
        .arg(fixture.0.join("mock-repo"))
        .args([
            "restore",
            "--input",
            "backup.tar.gz",
            "--home",
        ])
        .arg(&target_home)
        .args(["--include-env", "--no-systemd"])
        .output()
        .unwrap();
    assert!(!blocked.status.success());
    assert!(String::from_utf8_lossy(&blocked.stderr).contains("--force"));
    assert_eq!(
        fs::read_to_string(target_cfg.join("env")).unwrap(),
        "SECRET=existing\n"
    );

    // 4. 传入 --force 后恢复 data/、0600 env、移开旧 pnpm-lock.yaml 并调用 install.sh
    assert_success(
        fixture
            .cli()
            .env("ASSISTANT_CONFIG_DIR", &target_cfg)
            .args(["--repo"])
            .arg(fixture.0.join("mock-repo"))
            .args(["restore", "--input", "backup.tar.gz", "--home"])
            .arg(&target_home)
            .args(["--include-env", "--no-systemd", "--force"])
            .output()
            .unwrap(),
    );
    assert_eq!(
        fs::read_to_string(target_home.join("memory/MEMORY.md")).unwrap(),
        "restored memory\n"
    );
    assert_eq!(
        fs::read_to_string(target_cfg.join("env")).unwrap(),
        "SECRET=original\n"
    );
    assert_eq!(
        fs::metadata(target_cfg.join("env"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o600
    );
    assert!(!target_home.join("profiles/assistant/pnpm-lock.yaml").exists());
    assert!(!target_home.join("run/host.pid").exists());
    let install_args = fs::read_to_string(fixture.0.join("install-args.txt")).unwrap();
    assert!(install_args.contains("--local"));
    assert!(install_args.contains("--no-systemd"));

    // 5. 含路径穿越的归档必须被拒绝
    fixture.file("evil-src/escape.txt", "bad");
    assert_success(
        Command::new("tar")
            .args(["-czf", "evil.tar.gz", "--transform=s|^escape.txt|../escape.txt|", "-C", "evil-src", "escape.txt"])
            .current_dir(&fixture.0)
            .output()
            .unwrap(),
    );
    let evil = fixture
        .cli()
        .args(["--repo"])
        .arg(fixture.0.join("mock-repo"))
        .args(["restore", "--input", "evil.tar.gz", "--home"])
        .arg(fixture.0.join("evil-home"))
        .output()
        .unwrap();
    assert!(!evil.status.success());
    assert!(String::from_utf8_lossy(&evil.stderr).contains("路径穿越"));
}

#[test]
fn uninstall_removes_unit_keeps_data_by_default_and_purges_with_yes() {
    let fixture = Fixture::new("uninstall");
    let fake_home = fixture.0.join("user-home");
    let data_home = fake_home.join(".dsh-assistant");
    let cfg_dir = fake_home.join(".config/dsh-assistant");
    let unit_file = fake_home.join(".config/systemd/user/dsh-assistant.service");
    fs::create_dir_all(&data_home).unwrap();
    fs::create_dir_all(&cfg_dir).unwrap();
    fs::create_dir_all(unit_file.parent().unwrap()).unwrap();
    fs::write(data_home.join("keep.txt"), "data").unwrap();
    fs::write(cfg_dir.join("env"), "KEY=1").unwrap();
    fs::write(&unit_file, "[Unit]\n").unwrap();
    let units = unit_file.parent().unwrap();
    let gateway = units.join("dsh-assistant-im-gateway.service");
    fs::write(&gateway, format!("[Service]\nEnvironment=\"DSH_HOME={}\"\n", data_home.canonicalize().unwrap().display())).unwrap();
    fs::create_dir_all(data_home.join("im-gateway/deploy")).unwrap();
    fs::write(data_home.join("im-gateway/deploy/im-gateway.mjs"), "// test copy").unwrap();
    let guard = units.join("dsh-assistant-reconcile.service");
    let boot = units.join("dsh-assistant-reconcile-boot.service");
    let dropin = units.join("dsh-assistant.service.d");
    fs::create_dir_all(&dropin).unwrap();
    for file in [&guard, &boot, &dropin.join("50-upgrade-gate.conf"), &dropin.join("operator.conf")] {
        fs::write(file, "[Unit]\n").unwrap();
    }

    fixture.file(
        "mock-bin/systemctl",
        &format!(
            "#!/bin/sh\nprintf '%s\n' \"$*\" >> '{}'\n",
            fixture.0.join("sys-calls.txt").display()
        ),
    );
    fs::set_permissions(
        fixture.0.join("mock-bin/systemctl"),
        fs::Permissions::from_mode(0o755),
    )
    .unwrap();
    let test_path = format!("{}:/usr/bin:/bin", fixture.0.join("mock-bin").display());

    // 1. 默认卸载：移除 unit，保留数据根与配置目录
    let out = fixture
        .cli()
        .env("HOME", &fake_home)
        .env("PATH", &test_path)
        .env_remove("ASSISTANT_HOME")
        .env_remove("ASSISTANT_CONFIG_DIR")
        .env_remove("XDG_CONFIG_HOME")
        .arg("uninstall")
        .output()
        .unwrap();
    assert_success(out);
    assert!(!unit_file.exists());
    assert!(gateway.exists());
    assert!(!guard.exists() && !boot.exists() && !dropin.join("50-upgrade-gate.conf").exists());
    assert!(dropin.join("operator.conf").exists(), "retain operator drop-ins");
    assert!(data_home.exists());
    assert!(cfg_dir.exists());
    let calls = fs::read_to_string(fixture.0.join("sys-calls.txt")).unwrap();
    assert!(calls.contains("--user stop dsh-assistant.service"));
    assert!(calls.contains("--user disable dsh-assistant.service"));
    assert!(!calls.contains("im-gateway"));
    assert!(calls.contains("--user daemon-reload"));

    // 2. 仅 --purge 无 --yes 拒绝执行
    let denied = fixture
        .cli()
        .env("HOME", &fake_home)
        .env("PATH", &test_path)
        .env_remove("ASSISTANT_HOME")
        .env_remove("ASSISTANT_CONFIG_DIR")
        .env_remove("XDG_CONFIG_HOME")
        .args(["uninstall", "--purge"])
        .output()
        .unwrap();
    assert!(!denied.status.success());
    assert!(data_home.exists());
    assert!(cfg_dir.exists());

    // 3. --purge --yes 一并清理
    assert_success(
        fixture
            .cli()
            .env("HOME", &fake_home)
            .env("PATH", &test_path)
            .env_remove("ASSISTANT_HOME")
            .env_remove("ASSISTANT_CONFIG_DIR")
            .env_remove("XDG_CONFIG_HOME")
            .args(["uninstall", "--purge", "--yes"])
            .output()
            .unwrap(),
    );
    assert!(!data_home.exists());
    assert!(!cfg_dir.exists());
}


fn git_stdout(checkout: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .current_dir(checkout)
        .args(args)
        .output()
        .unwrap();
    assert_success(output.clone());
    String::from_utf8_lossy(&output.stdout).trim().to_owned()
}

fn commit_all(checkout: &Path, message: &str) {
    run_git(checkout, &["add", "-A"]);
    run_git(
        checkout,
        &[
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.invalid",
            "-c",
            "commit.gpgsign=false",
            "commit",
            "-q",
            "-m",
            message,
        ],
    );
}

#[test]
fn channel_pin_and_unpin_state_cli() {
    let fixture = Fixture::new("channel-pin-state");

    let set_dev = fixture
        .cli()
        .args(["channel", "set", "dev"])
        .output()
        .unwrap();
    assert_success(set_dev);
    let status = fixture.cli().args(["channel", "status"]).output().unwrap();
    let status_out = String::from_utf8_lossy(&status.stdout).into_owned();
    assert_success(status);
    assert!(status_out.contains("更新通道：dev"), "{status_out}");

    let pin = fixture
        .cli()
        .args(["pin", "v2026.12.07"])
        .output()
        .unwrap();
    assert_success(pin);
    let status = fixture.cli().args(["channel", "status"]).output().unwrap();
    let status_out = String::from_utf8_lossy(&status.stdout).into_owned();
    assert_success(status);
    assert!(status_out.contains("v2026.12.07"), "{status_out}");

    let conflict = fixture
        .cli()
        .args(["upgrade", "--dry-run", "--to=v1", "--ref=main"])
        .output()
        .unwrap();
    assert!(!conflict.status.success());
    assert!(String::from_utf8_lossy(&conflict.stderr).contains("--to"));

    let unpin = fixture.cli().args(["unpin"]).output().unwrap();
    assert_success(unpin);
    let status = fixture.cli().args(["channel", "status"]).output().unwrap();
    let status_out = String::from_utf8_lossy(&status.stdout).into_owned();
    assert_success(status);
    assert!(!status_out.contains("v2026.12.07"), "{status_out}");
}

#[test]
fn retired_intake_cannot_run_as_install_and_legacy_txn_fails_cleanly() {
    let f = Fixture::new("native-only");
    f.file("assistant data/profiles/assistant/package.json", "{}");
    f.file("deploy/install.sh", "exit 0");
    f.file("deploy/runtime-utils.mjs", "export {};\n");
    f.file("deploy/bin/doctor.sh", "exit 0");
    f.file("deploy/im-gateway.mjs", "// retired");
    let out = f
        .cli()
        .args(["--repo", ".", "doctor"])
        .output()
        .unwrap();
    assert!(!out.status.success());
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(stderr.contains("旧消息栈"), "unexpected stderr: {stderr}");

    let journal = "assistant data/run/upgrade-transaction/relay.json";
    f.file(journal, "{}");
    let out = f.cli().args(["upgrade", "--recover"]).output().unwrap();
    assert!(!out.status.success());
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(
        stderr.contains("private-state.json") && stderr.contains("dsh-assistant install"),
        "unexpected stderr: {stderr}"
    );
    assert!(f.0.join(journal).exists());
}

#[test]
fn source_update_finds_rustup_proxies_without_shell_path() {
    use std::os::unix::fs::{symlink, PermissionsExt};
    let fixture = Fixture::new("cargo-discovery");
    for name in [
        "deploy/install.sh",
        "deploy/runtime-utils.mjs",
        "deploy/bin/doctor.sh",
        "Cargo.toml",
    ] {
        fixture.file(&format!("source/{name}"), "");
    }
    fixture.file("source/Cargo.toml", "[package]\nversion='1.0.0'\n");
    for custom in [true, false] {
        let home = fixture.0.join("user home");
        let cargo = if custom {
            fixture.0.join("custom cargo")
        } else {
            home.join(".cargo")
        };
        let bin = cargo.join("bin");
        let run = || {
            let mut cmd = fixture.cli();
            cmd.env("HOME", &home)
                .env_remove("CARGO_HOME")
                .env_remove("RUSTC")
                .env("PATH", "/absent");
            if custom {
                cmd.env("CARGO_HOME", &cargo);
            }
            cmd.arg("--repo")
                .arg(fixture.0.join("source"))
                .args(["self-update", "--from-source", "--bin-dir"])
                .arg(fixture.0.join("install/bin"))
                .output()
                .unwrap()
        };
        assert!(!run().status.success());
        fs::create_dir_all(&bin).unwrap();
        let proxy = bin.join("rustup");
        for name in ["cargo", "rustc"] {
            symlink("rustup", bin.join(name)).unwrap();
        }
        fs::write(&proxy, "#!/bin/sh\nexit 1\n").unwrap();
        assert!(!run().status.success());
        fs::set_permissions(&proxy, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(String::from_utf8_lossy(&run().stderr).contains("工具链不可用"));
        fs::write(
            &proxy,
            r#"#!/bin/sh
if [ "$1" = --version ]; then exit 0; fi
[ "$1" = build ] && [ "$RUSTC" = "${0%/*}/rustc" ] && [ "$0" = "${0%/*}/cargo" ] || exit 1
/bin/mkdir -p target/release
printf '#!/bin/sh\necho dsh-assistant 1.0.0\n' > target/release/dsh-assistant
"#,
        )
        .unwrap();
        assert_success(run());
    }
}

#[test]
fn old_and_unknown_channels_require_explicit_selection() {
    let f = Fixture::new("old-channel");
    for name in ["local", "unknown"] {
        f.file(
            "assistant data/run/channel.json",
            &serde_json::json!({"channel":name,"pinned":"keep"}).to_string(),
        );
        let status = f.cli().args(["channel", "status"]).output().unwrap();
        assert!(!status.status.success());
        assert!(String::from_utf8_lossy(&status.stderr).contains("channel set source"));
        assert_success(f.cli().args(["upgrade", "--recover"]).output().unwrap());
        assert_success(f.cli().args(["channel", "set", "dev"]).output().unwrap());
        let status = f.cli().args(["channel", "status"]).output().unwrap();
        assert!(String::from_utf8_lossy(&status.stdout).contains("keep"));
    }
}

#[test]
fn uninstall_checks_transaction_stop_and_managed_links() {
    let f = Fixture::new("uninstall-guard");
    let home = f.0.join("assistant data");
    f.file("assistant data/run/active.json", "{}");
    f.file(
        "assistant data/run/upgrade-transaction/private-state.json",
        "{}",
    );
    f.file("mock-bin/systemctl", "#!/bin/sh\nexit 1\n");
    let ctl = f.0.join("mock-bin/systemctl");
    fs::set_permissions(&ctl, fs::Permissions::from_mode(0o755)).unwrap();
    std::os::unix::fs::symlink("releases/a", home.join("repo")).unwrap();
    let run = |args: &[&str]| {
        f.cli()
            .env("HOME", &f.0)
            .env_remove("XDG_CONFIG_HOME")
            .env("PATH", f.0.join("mock-bin"))
            .arg("uninstall")
            .args(args)
            .output()
            .unwrap()
    };
    assert!(String::from_utf8_lossy(&run(&[]).stderr).contains("upgrade --recover"));
    fs::remove_file(home.join("run/upgrade-transaction/private-state.json")).unwrap();
    assert!(String::from_utf8_lossy(&run(&["--remove-runtimes"]).stderr).contains("无法停止"));
    assert!(home.join("run/active.json").exists());
    assert!(home.join("repo").is_symlink());
    for dir in ["/", f.0.to_str().unwrap()] {
        assert!(
            String::from_utf8_lossy(&run(&["--home", dir, "--purge", "--yes"]).stderr)
                .contains("拒绝清理")
        );
    }
    fs::write(ctl, "#!/bin/sh\nexit 0\n").unwrap();
    assert_success(run(&["--remove-runtimes"]));
    assert!(!home.join("run/active.json").exists());
    assert!(!home.join("repo").is_symlink());
}
