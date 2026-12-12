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
        "data/channels/device-inbox",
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
        "deploy/upgrade.sh",
        "deploy/bin/doctor.sh",
    ] {
        fixture.file(script, "printf '%s\n' \"$@\"\nexit 12\n");
    }
    let checkout: &Path = &fixture.0;
    for command in ["install", "upgrade", "doctor"] {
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
}

#[test]
fn deployment_subcommands_use_the_home_repo_cache_without_a_checkout() {
    let fixture = Fixture::new("repo-cache");
    for script in [
        "deploy/install.sh",
        "deploy/upgrade.sh",
        "deploy/bin/doctor.sh",
    ] {
        fixture.file(
            &format!("assistant data/repo/{script}"),
            "printf '%s\\n' \"$@\"\nexit 12\n",
        );
    }
    // 当前目录不是 checkout，--repo / DSH_ASSISTANT_REPO 也没给：应回落到 $DSH_HOME/repo。
    for command in ["install", "doctor"] {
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
        assert!(stderr.contains("没有本地 checkout"), "{flag}: {stderr}");
    }
}

#[test]
fn install_bootstraps_the_cache_and_then_hands_it_over_offline() {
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
    fixture.file("source/deploy/upgrade.sh", "");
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
    // 当前目录不是 checkout：install 先把远端同步到 $DSH_HOME/repo，再把这份缓存交给
    // deploy/install.sh（通过 DSH_ASSISTANT_SKIP_REPO_SYNC=1 避免二次 fetch，但不注入 --offline）。
    let output = fixture
        .cli()
        .args(["install", "--repo-url"])
        .arg(&source)
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(12));
    assert_eq!(
        String::from_utf8_lossy(&output.stdout),
        format!("--repo-url\n{}\nSKIP=1\n", source.display())
    );
    assert!(fixture
        .0
        .join("assistant data/repo/deploy/install.sh")
        .is_file());
}

#[test]
fn upgrade_restores_previous_profile_and_unit_after_failed_start_or_interruption() {
    for scenario in ["prepare", "start", "doctor", "interrupt", "success"] {
        let fixture = Fixture::new(scenario);
        fixture.file(
            "assistant data/profiles/assistant/package.json",
            "previous-profile",
        );
        fixture.file("assistant data/sessions/conversation", "persistent-session");
        fixture.file("service", "active");
        fixture.file("unit", "previous-unit");
        if scenario == "prepare" {
            fixture.file("assistant data/run/upgrade-result.json", r#"{"effectiveAppCommit":"last-working"}"#);
        }
        fixture.file("deploy/install.sh", "");
        fixture.file("deploy/bin/doctor.sh", "");
        fixture.file("deploy/upgrade-lib.mjs", r#"
import { readFileSync } from 'node:fs';
if (process.argv[2] === 'unit-state') {
  const state = readFileSync('service','utf8');
  console.log(state === 'active' ? 'activeState\tactive\nmainPid\t401' : 'activeState\tinactive\nsafe\tyes');
} else if (process.argv[2] === 'unit-binding') console.log('exists\tyes');
else if (process.argv[2] === 'pid') console.log('state\tgone');
else if (process.argv[2] === 'heartbeat') console.log('state\tok');
"#);
        fixture.file(
            "systemctl",
            r#"#!/bin/sh
printf '%s\n' "$2" >> calls
case "$2" in
  stop) printf inactive > service ;;
  start)
    if [ "$SCENARIO" = start ] && [ "$(cat unit)" = target-unit ]; then exit 1; fi
    printf active > service ;;
esac
"#,
        );
        fs::set_permissions(
            fixture.0.join("systemctl"),
            fs::Permissions::from_mode(0o700),
        )
        .unwrap();
        fixture.file(
            "deploy/upgrade.sh",
            r#"
set -eu
if [ "$SCENARIO" = prepare ]; then printf '%s' missing > "$DSH_ASSISTANT_UPGRADE_TRANSACTION/pnpm-preflight"; exit 11; fi
"$DSH_ASSISTANT_UPGRADE_PROBE" __upgrade-checkpoint "$PWD" "$ASSISTANT_HOME" "$PWD/unit" yes yes 3
printf target-profile > "$ASSISTANT_HOME/profiles/assistant/package.json"
printf target-unit > unit
if [ "$SCENARIO" = interrupt ]; then kill -KILL "$PPID"; exit 13; fi
"$DSH_ASSISTANT_UPGRADE_PROBE" __upgrade-start
if [ "$SCENARIO" = doctor ]; then exit 14; fi
"$DSH_ASSISTANT_UPGRADE_PROBE" __upgrade-commit
"#,
        );
        let path = std::env::join_paths(
            std::iter::once(fixture.0.clone())
                .chain(std::env::split_paths(&std::env::var_os("PATH").unwrap())),
        )
        .unwrap();
        let result = fixture
            .cli()
            .env("PATH", &path)
            .env("SCENARIO", scenario)
            .args(["upgrade", "--maintenance"])
            .output()
            .unwrap();
        if scenario == "success" {
            assert_success(result);
            assert_eq!(
                fs::read_to_string(fixture.0.join("unit")).unwrap(),
                "target-unit"
            );
        } else {
            assert!(!result.status.success());
        }
        let journal = fixture.0.join("assistant data/run/upgrade-transaction");
        if scenario == "interrupt" {
            assert!(journal.is_dir());
            assert_success(
                fixture
                    .cli()
                    .env("PATH", &path)
                    .args(["upgrade", "--recover"])
                    .output()
                    .unwrap(),
            );
        }
        assert!(!journal.exists(), "遗留事务：{scenario}");
        assert_eq!(
            fs::read_to_string(fixture.0.join("service")).unwrap(),
            "active"
        );
        assert_eq!(
            fs::read_to_string(fixture.0.join("assistant data/sessions/conversation")).unwrap(),
            "persistent-session"
        );
        let profile = fs::read_to_string(
            fixture
                .0
                .join("assistant data/profiles/assistant/package.json"),
        )
        .unwrap();
        if scenario == "success" {
            assert_eq!(profile, "target-profile");
        } else {
            assert_eq!(profile, "previous-profile", "{scenario}");
            assert_eq!(
                fs::read_to_string(fixture.0.join("unit")).unwrap(),
                "previous-unit"
            );
        }
        if scenario == "prepare" {
            assert!(!fixture.0.join("calls").exists());
            let result = read_upgrade_result(&fixture);
            assert_eq!(result["status"], "failed");
            assert_eq!(result["effectiveAppCommit"], "last-working");
            assert!(result["summary"].as_str().unwrap().contains("找不到 pnpm"));
            assert!(!fixture.0.join("assistant data/run/upgrade-transaction").exists());
        }
    }
}

#[test]
fn upgrade_dry_run_reads_npm_and_pnpm_without_running_them() {
    for layout in ["npm", "pnpm10", "pnpm11"] {
        let fixture = Fixture::new(layout);
        prepare_upgrade_checkout(&fixture);
        let home = fixture.0.join("user");
        fs::create_dir(&home).unwrap();
        fixture.file(
            "assistant data/profiles/assistant/package.json",
            r#"{"dependencies":{"@junjiangao/assistant-bundle":"file:/checkout/bundle"}}"#,
        );
        for name in ["npm", "pnpm", "corepack"] {
            write_executable(
                &fixture,
                &format!("tools/{name}"),
                "#!/bin/sh\ntouch \"$UNEXPECTED_CALL\"\nexit 98\n",
            );
        }
        write_executable(&fixture, "tools/systemctl", "#!/bin/sh\nexit 1\n");

        let (bin, expected) = match layout {
            "npm" => {
                write_dsh(&fixture, "npm/lib/node_modules/@deepseek-ai/dsh");
                fs::create_dir(fixture.0.join("npm/bin")).unwrap();
                std::os::unix::fs::symlink(
                    "../lib/node_modules/@deepseek-ai/dsh/lib/bin.js",
                    fixture.0.join("npm/bin/dsh"),
                )
                .unwrap();
                ("npm/bin/dsh", "npm")
            }
            "pnpm10" => {
                let pkg = "pnpm/global/5/node_modules/@deepseek-ai/dsh";
                write_dsh(&fixture, pkg);
                fixture.file(
                    "pnpm/global/5/package.json",
                    r#"{"dependencies":{"@deepseek-ai/dsh":"1.0.0"}}"#,
                );
                write_executable(
                    &fixture,
                    "pnpm/dsh",
                    "#!/bin/sh\nexec node  \"$basedir/global/5/node_modules/@deepseek-ai/dsh/lib/bin.js\" \"$@\"\n",
                );
                ("pnpm/dsh", "pnpm")
            }
            _ => {
                let pkg = "shared store/v11/links/@deepseek-ai/dsh/1.0.0/hash/node_modules/@deepseek-ai/dsh";
                write_dsh(&fixture, pkg);
                fixture.file(
                    "pnpm/global/v11/generation/package.json",
                    r#"{"dependencies":{"@deepseek-ai/dsh":"1.0.0"}}"#,
                );
                let scope = fixture
                    .0
                    .join("pnpm/global/v11/generation/node_modules/@deepseek-ai");
                fs::create_dir_all(&scope).unwrap();
                std::os::unix::fs::symlink(fixture.0.join(pkg), scope.join("dsh")).unwrap();
                std::os::unix::fs::symlink("generation", fixture.0.join("pnpm/global/v11/current"))
                    .unwrap();
                let target = fixture
                    .0
                    .join("pnpm/global/v11/current/node_modules/@deepseek-ai/dsh/lib/bin.js");
                write_executable(
                    &fixture,
                    "pnpm/bin/dsh",
                    &format!(
                        "#!/bin/sh\n# cmd-shim-target={}\ntouch \"$UNEXPECTED_CALL\"\nexit 98\n",
                        target.display()
                    ),
                );
                ("pnpm/bin/dsh", "pnpm")
            }
        };

        let mut paths = vec![fixture.0.join("tools")];
        paths.extend(std::env::split_paths(&std::env::var_os("PATH").unwrap()));
        let unexpected_call = fixture.0.join("unexpected-call");
        let result = fixture
            .cli()
            .arg("--repo")
            .arg(fixture.0.join("repo"))
            .args(["upgrade", "--dry-run", "--no-systemd", "--dsh-bin"])
            .arg(fixture.0.join(bin))
            .env("PATH", std::env::join_paths(paths).unwrap())
            .env("HOME", &home)
            .env("XDG_CONFIG_HOME", home.join(".config"))
            .env("PNPM_HOME", fixture.0.join("pnpm"))
            .env("npm_config_cache", home.join("cache"))
            .env("UNEXPECTED_CALL", &unexpected_call)
            .env_remove("npm_config_global_dir")
            .env_remove("npm_config_global_bin_dir")
            .env_remove("NPM_CONFIG_GLOBAL_DIR")
            .env_remove("NPM_CONFIG_GLOBAL_BIN_DIR")
            .env_remove("DSH_SOURCE_DIR")
            .output()
            .unwrap();

        let stdout = String::from_utf8_lossy(&result.stdout).into_owned();
        assert_success(result);
        assert!(
            stdout.contains(&format!("DSH 来源    {expected}")),
            "{stdout}"
        );
        assert!(stdout.contains("当前版本    1.0.0"), "{stdout}");
        assert!(stdout.contains("[dry-run] 计划如上"), "{stdout}");
        assert!(
            !unexpected_call.exists(),
            "{layout} executed a package manager or dsh"
        );
        assert_eq!(
            home.read_dir().unwrap().count(),
            0,
            "{layout} wrote to HOME"
        );
    }
}

#[test]
fn upgrade_help_lists_cli_target_options_before_install() {
    let f = Fixture::new("upgrade-help");
    let out = f.cli().args(["upgrade", "--help"]).output().unwrap();
    let help = String::from_utf8_lossy(&out.stdout);
    for flag in ["--dry-run --check-target", "--sync", "--ref", "--to <tag>"] {
        assert!(help.contains(flag), "{help}");
    }
    assert_success(out);
    assert!(!f.0.join("assistant data").exists());
}

#[test]
fn upgrade_check_target_compares_remote_pin_without_changing_checkout() {
    let f = Fixture::new("check-target");
    prepare_upgrade_checkout(&f);
    let remote = f.0.join("repo");
    let cache = f.0.join("assistant data/repo");
    f.file("assistant data/profiles/assistant/package.json",
           r#"{"dependencies":{"@junjiangao/assistant-bundle":"file:/bundle"}}"#);
    // old source pin and generator; the generator must NOT run against a different pin.
    f.file("repo/deploy/gen-preset.mjs", "const BASELINE_VERSION = '0.9.0';\nprocess.exit(77);\n");
    run_git(&remote,&["-c","user.email=test@example.invalid","-c","user.name=fixture","commit","-qam","old"]);
    run_git(&f.0,&["clone","--quiet",remote.to_str().unwrap(),cache.to_str().unwrap()]);
    let old_head = git_stdout(&cache, &["rev-parse", "HEAD"]);
    let update = |pin: &str| {
        f.file("repo/deploy/gen-preset.mjs",&format!("const BASELINE_VERSION = '{pin}';\n"));
        run_git(&remote,&["-c","user.email=test@example.invalid","-c","user.name=fixture","commit","-qam",pin]);
    };
    write_dsh(&f, "npm/lib/node_modules/@deepseek-ai/dsh");
    fs::create_dir(f.0.join("npm/bin")).unwrap();
    std::os::unix::fs::symlink("../lib/node_modules/@deepseek-ai/dsh/lib/bin.js",f.0.join("npm/bin/dsh")).unwrap();
    for tool in ["pnpm","npm","corepack"] {
        write_executable(&f,&format!("tools/{tool}"),"#!/bin/sh\ntouch \"$ASSISTANT_HOME/unexpected-call\"\nexit 72\n");
    }
    let mut paths=vec![f.0.join("tools")];
    paths.extend(std::env::split_paths(&std::env::var_os("PATH").unwrap()));
    let check = |extra: &[&str]| {
        f.cli().env("PATH",std::env::join_paths(&paths).unwrap())
            .env("HOME",f.0.join("user")).env("DSH_BIN",f.0.join("npm/bin/dsh"))
            .args(["upgrade","--dry-run","--no-systemd"]).args(extra).output().unwrap()
    };
    let plan_from = |stdout: &str| -> serde_json::Value {
        serde_json::from_str(stdout.lines().find_map(|line| line.strip_prefix("upgrade: target-plan ")).unwrap()).unwrap()
    };
    let mut git_plan = serde_json::Value::Null;
    for (pin, flag, result) in [("1.0.0","--check-target","跳过 DSH 包安装"),("2.0.0","--sync","升级至 2.0.0")] {
        update(pin);
        let out=check(&[flag,"--channel","dev","--repo-url",remote.to_str().unwrap(),"--ref","master"]);
        let stdout=String::from_utf8_lossy(&out.stdout).to_string();
        assert_success(out);
        let short=git_stdout(&remote,&["rev-parse","--short=12","HEAD"]);
        assert!(stdout.contains(&format!("目标助手    Git {}",short.trim())), "{stdout}");
        let plan = plan_from(&stdout);
        assert_eq!(plan["target"]["commit"], git_stdout(&remote,&["rev-parse","HEAD"]).trim());
        assert_eq!(plan["dshPin"], pin);
        assert_eq!(plan["currentDsh"], "1.0.0");
        assert_eq!(plan["mode"], "maintenance");
        assert_eq!(plan["executable"], true);
        assert!(plan["reason"].is_null());
        assert_eq!(plan["source"], "npm");
        assert_eq!(plan["unitRunning"], false);
        assert!(!stdout.contains("probe-v1"));
        git_plan = plan;
        assert!(stdout.contains(result), "{stdout}");
        assert_eq!(git_stdout(&cache,&["rev-parse","HEAD"]),old_head);
        assert!(!cache.join(".git/FETCH_HEAD").exists());
        assert!(!f.0.join("assistant data/unexpected-call").exists());
    }
    // 有 manifest、无 tarball：检查只能读 manifest，既不能下载发布包，也不能回退 Git。
    let manifest = f.0.join("manifest.json");
    f.file("manifest.json", &serde_json::json!({"version":"v1","dshBaseline":"1.0.0",
        "tarball":{"name":"assistant.tar.gz","sha256":"0".repeat(64)}}).to_string());
    let api = f.0.join("release.json");
    f.file("release.json", &serde_json::json!({"tag_name":"v1","assets":[
        {"name":"release-manifest.json","browser_download_url":format!("file://{}",manifest.display())},
        {"name":"assistant.tar.gz","browser_download_url":"file:///not-downloaded/assistant.tar.gz"}
    ]}).to_string());
    let stable = f.cli().env("PATH",std::env::join_paths(&paths).unwrap())
        .env("HOME",f.0.join("user")).env("DSH_BIN",f.0.join("npm/bin/dsh"))
        .env("DSH_ASSISTANT_RELEASE_API_URL",format!("file://{}",api.display()))
        .args(["upgrade","--dry-run","--check-target","--channel","stable","--no-systemd"]).output().unwrap();
    let stdout = String::from_utf8_lossy(&stable.stdout).to_string();
    assert_success(stable);
    assert!(stdout.contains("目标助手    Release v1") && stdout.contains("跳过 DSH 包安装"), "{stdout}");
    assert_eq!(git_stdout(&cache,&["rev-parse","HEAD"]),old_head);
    let stable_plan = plan_from(&stdout);
    assert_eq!(stable_plan["target"]["tag"], "v1");
    assert_eq!(stable_plan["target"]["sha256"], "0".repeat(64));
    // 旧 stable 无 .git 且拒绝新参数。仅此用法错误可走 CLI 内置预检；
    // 同路径的普通预检失败仍须原样返回。两者都不写缓存、不调用包管理器。
    let script = cache.join("deploy/upgrade.sh");
    let original = fs::read(&script).unwrap();
    fs::rename(cache.join(".git"), f.0.join("saved-git")).unwrap();
    let legacy_check = || f.cli().env("PATH", std::env::join_paths(&paths).unwrap())
        .env("HOME", f.0.join("user")).env("DSH_BIN", f.0.join("npm/bin/dsh"))
        .env("DSH_ASSISTANT_RELEASE_API_URL", format!("file://{}", api.display()))
        .args(["upgrade", "--dry-run", "--check-target", "--channel", "stable", "--no-systemd"])
        .output().unwrap();
    let legacy = "echo 'upgrade: 未知参数 --check-target-baseline' >&2; exit 2\n";
    fs::write(&script, legacy).unwrap();
    let hop = legacy_check();
    let first_plan = String::from_utf8_lossy(&hop.stdout).into_owned();
    assert_success(hop);
    assert_eq!(plan_from(&first_plan), stable_plan);
    assert_eq!(fs::read_to_string(&script).unwrap(), legacy);
    fs::write(&script, "echo 'upgrade: 未知参数 --report-probe-v1' >&2; exit 2\n").unwrap();
    let interim = legacy_check();
    assert_eq!(plan_from(&String::from_utf8_lossy(&interim.stdout)), stable_plan);
    assert_success(interim);
    fs::write(&script, String::from_utf8_lossy(&original).replace("当前版本", "installed version")).unwrap();
    let localized = legacy_check();
    assert_eq!(plan_from(&String::from_utf8_lossy(&localized.stdout)), stable_plan);
    assert_success(localized);
    fs::write(&script, "echo 'upgrade: 当前版本    1.0.0'\n").unwrap();
    let missing = legacy_check();
    assert!(!missing.status.success());
    assert!(!String::from_utf8_lossy(&missing.stdout).contains("target-plan"));
    fs::write(&script, "echo 'upgrade: 服务未就绪' >&2; exit 2\n").unwrap();
    let refused = legacy_check();
    assert!(!refused.status.success());
    assert!(String::from_utf8_lossy(&refused.stderr).contains("服务未就绪"));
    fs::write(&script, original).unwrap();
    fs::rename(f.0.join("saved-git"), cache.join(".git")).unwrap();
    // 指定一次性发布标签时，即使旧缓存是 Git、通道为 dev 也不能改用分支。
    let check_tag = |tag: &str| {
        f.cli().env("PATH", std::env::join_paths(&paths).unwrap())
            .env("HOME", f.0.join("user")).env("DSH_BIN", f.0.join("npm/bin/dsh"))
            .env("DSH_ASSISTANT_RELEASE_API_URL", format!("file://{}", api.display()))
            .args(["upgrade", "--dry-run", "--to", tag, "--channel", "dev",
                "--no-systemd", "--repo-url", remote.to_str().unwrap()]).output().unwrap()
    };
    let tagged = check_tag("v1");
    let tagged_stdout = String::from_utf8_lossy(&tagged.stdout).into_owned();
    assert_success(tagged);
    assert_eq!(plan_from(&tagged_stdout)["target"], stable_plan["target"]);
    let wrong_tag = check_tag("v2");
    assert!(!wrong_tag.status.success());
    assert!(String::from_utf8_lossy(&wrong_tag.stderr).contains("请求的版本"));
    let unavailable=check(&["--check-target","--channel","dev","--repo-url",remote.to_str().unwrap(),"--ref","unknown-fixture-ref"]);
    assert!(!unavailable.status.success());
    assert!(!String::from_utf8_lossy(&unavailable.stdout).contains("已匹配"));
    assert_eq!(git_stdout(&cache,&["rev-parse","HEAD"]),old_head);
    assert!(!f.0.join("assistant data/run").exists());

    let apply = |plan: &serde_json::Value, extra: &[&str]| {
        f.cli().env("PATH",std::env::join_paths(&paths).unwrap())
            .env("HOME",f.0.join("user")).env("DSH_BIN",f.0.join("npm/bin/dsh"))
            .args(["upgrade","--maintenance","--sync","--no-systemd","--expect-target"])
            .arg(plan.to_string()).args(extra).output().unwrap()
    };
    let git_args = ["--channel","dev","--repo-url",remote.to_str().unwrap(),"--ref","master"];
    // A different commit with the same DSH pin still requires confirmation.
    f.file("repo/notes.md", "new assistant code");
    run_git(&remote,&["add","notes.md"]);
    run_git(&remote,&["-c","user.email=test@example.invalid","-c","user.name=fixture","commit","-qm","new target"]);
    let drift = apply(&git_plan, &git_args);
    assert!(!drift.status.success());
    assert!(String::from_utf8_lossy(&drift.stderr).contains("助手升级目标已变化"));
    assert_eq!(git_stdout(&cache,&["rev-parse","HEAD"]),old_head);

    // A republished same-tag Release with a replaced asset isn't the confirmed release.
    f.file("manifest.json", &serde_json::json!({"version":"v1","dshBaseline":"1.0.0",
        "tarball":{"name":"assistant.tar.gz","sha256":"1".repeat(64)}}).to_string());
    let drift = f.cli().env("PATH",std::env::join_paths(&paths).unwrap())
        .env("HOME",f.0.join("user")).env("DSH_BIN",f.0.join("npm/bin/dsh"))
        .env("DSH_ASSISTANT_RELEASE_API_URL",format!("file://{}",api.display()))
        .args(["upgrade","--maintenance","--sync","--channel","stable","--no-systemd","--expect-target"])
        .arg(stable_plan.to_string()).output().unwrap();
    assert!(!drift.status.success());
    assert!(String::from_utf8_lossy(&drift.stderr).contains("助手升级目标已变化"));
    assert_eq!(git_stdout(&cache,&["rev-parse","HEAD"]),old_head);

    // A normal local DSH or effective Assistant upgrade invalidates the old confirmation.
    let new = check(&["--check-target","--channel","dev","--repo-url",remote.to_str().unwrap(),"--ref","master"]);
    let plan = plan_from(&String::from_utf8_lossy(&new.stdout));
    assert_success(new);
    f.file("npm/lib/node_modules/@deepseek-ai/dsh/package.json",r#"{"name":"@deepseek-ai/dsh","version":"1.0.1","bin":{"dsh":"lib/bin.js"}}"#);
    let local = apply(&plan, &git_args);
    assert!(!local.status.success());
    assert!(String::from_utf8_lossy(&local.stderr).contains("DSH 版本已变化"));
    f.file("assistant data/run/channel.json",r#"{"currentCommit":"recorded-active-assistant-after-upgrade"}"#);
    let active = apply(&plan, &git_args);
    assert!(!active.status.success());
    assert!(String::from_utf8_lossy(&active.stderr).contains("已生效的助手版本已变化"));
    assert_eq!(git_stdout(&cache,&["rev-parse","HEAD"]),old_head);
    assert!(!f.0.join("assistant data/unexpected-call").exists());

}

#[test]
fn verified_release_uses_generator_without_requiring_a_git_worktree() {
    let f = Fixture::new("verified-release-shell");
    prepare_upgrade_checkout(&f);
    fs::rename(f.0.join("repo/.git"),f.0.join("fixture-git")).unwrap();
    f.file("assistant data/profiles/assistant/package.json", r#"{"dependencies":{"@junjiangao/assistant-bundle":"file:/bundle"}}"#);
    f.file("repo/deploy/gen-preset.mjs","const BASELINE_VERSION = '1.0.0';\nif (process.argv.includes('--check')) { console.error('fixture-generator-checked'); process.exit(1); }\n");
    write_dsh(&f, "npm/lib/node_modules/@deepseek-ai/dsh");
    write_executable(&f, "npm/lib/node_modules/@deepseek-ai/dsh/lib/bin.js", "#!/bin/sh\necho 1.0.0\n");
    fs::create_dir(f.0.join("npm/bin")).unwrap();
    std::os::unix::fs::symlink("../lib/node_modules/@deepseek-ai/dsh/lib/bin.js",f.0.join("npm/bin/dsh")).unwrap();
    write_executable(&f, "tools/pnpm", "#!/bin/sh\nexit 73\n");
    let mut paths=vec![f.0.join("tools")];
    paths.extend(std::env::split_paths(&std::env::var_os("PATH").unwrap()));
    for verified in [false, true] {
        let mut cmd = Command::new("bash");
        cmd.current_dir(&f.0).arg("repo/deploy/upgrade.sh").args(["--dry-run", "--no-systemd", "--home"])
            .arg(f.0.join("assistant data")).arg("--dsh-bin").arg(f.0.join("npm/bin/dsh"))
            .env("HOME",f.0.join("user")).env("PATH",std::env::join_paths(&paths).unwrap())
            .env_remove("DSH_ASSISTANT_VERIFIED_RELEASE_PIN");
        if verified { cmd.env("DSH_ASSISTANT_VERIFIED_RELEASE_PIN","1.0.0"); }
        let result=cmd.output().unwrap();
        assert!(!result.status.success());
        let stderr=String::from_utf8_lossy(&result.stderr);
        assert!(stderr.contains(if verified { "fixture-generator-checked" } else { "git status 失败" }), "{stderr}");
    }
}

fn write_executable(fixture: &Fixture, path: &str, content: &str) {
    fixture.file(path, content);
    fs::set_permissions(fixture.0.join(path), fs::Permissions::from_mode(0o755)).unwrap();
}

fn write_dsh(fixture: &Fixture, path: &str) {
    fixture.file(
        &format!("{path}/package.json"),
        r#"{"name":"@deepseek-ai/dsh","version":"1.0.0","bin":{"dsh":"lib/bin.js"}}"#,
    );
    write_executable(
        fixture,
        &format!("{path}/lib/bin.js"),
        "#!/bin/sh\ntouch \"$UNEXPECTED_CALL\"\nexit 98\n",
    );
}

fn prepare_upgrade_checkout(fixture: &Fixture) {
    // upgrade-lib.mjs 顶层 import ./local-packages.mjs：少了它，dry-run 里连 pid 锁都读不出来。
    for script in ["upgrade.sh", "upgrade-lib.mjs", "local-packages.mjs"] {
        fixture.file(
            &format!("repo/deploy/{script}"),
            &fs::read_to_string(
                Path::new(env!("CARGO_MANIFEST_DIR"))
                    .join("deploy")
                    .join(script),
            )
            .unwrap(),
        );
    }
    fixture.file("repo/deploy/install.sh", "");
    fixture.file("repo/deploy/bin/doctor.sh", "");
    fixture.file(
        "repo/deploy/gen-preset.mjs",
        "const BASELINE_VERSION = '1.0.0';\n",
    );
    fixture.file(
        "repo/packages/assistant-bundle/generated/preset-standard.patch.yml",
        "# fixture\n",
    );
    init_git(&fixture.0.join("repo"));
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
fn upgrade_sync_syncs_cache_protects_local_and_writes_upgrade_result() {
    let fixture = Fixture::new("upgrade-sync");
    // 创建“远端”仓库
    fixture.file("remote/deploy/install.sh", "#!/bin/sh\nexit 0\n");
    fixture.file("remote/deploy/bin/doctor.sh", "#!/bin/sh\nexit 0\n");
    fixture.file(
        "remote/deploy/upgrade.sh",
        "#!/usr/bin/env bash\nset -euo pipefail\n\"$DSH_ASSISTANT_UPGRADE_PROBE\" __upgrade-checkpoint \"$(dirname \"$0\")/..\" \"$ASSISTANT_HOME\" /tmp/unused no no 5\n\"$DSH_ASSISTANT_UPGRADE_PROBE\" __upgrade-commit\n",
    );
    fs::set_permissions(
        fixture.0.join("remote/deploy/upgrade.sh"),
        fs::Permissions::from_mode(0o755),
    )
    .unwrap();
    // upgrade_transaction::checkpoint 调用 node deploy/upgrade-lib.mjs pid --file ...
    fixture.file(
        "remote/deploy/upgrade-lib.mjs",
        "console.log('state\\tgone');\n",
    );
    init_git(&fixture.0.join("remote"));

    // 准备目标数据根 + 假 dsh
    fixture.file("assistant data/profiles/assistant/package.json", "{}\n");
    fixture.file("bin/dsh", "#!/bin/sh\necho '0.2.3-alpha.4'\n");
    fs::set_permissions(
        fixture.0.join("bin/dsh"),
        fs::Permissions::from_mode(0o755),
    )
    .unwrap();

    // 1. --sync 从空缓存克隆并执行升级，写入 upgrade-result.json
    let outcome = fixture
        .cli()
        .env("DSH_BIN", fixture.0.join("bin/dsh"))
        .env("DSH_ASSISTANT_UPGRADE_LOG", "/tmp/test-upgrade.log")
        .args(["upgrade", "--sync", "--repo-url"])
        .arg(fixture.0.join("remote"))
        .args(["--ref", "master"])
        .output()
        .unwrap();
    assert_success(outcome);
    assert!(fixture.0.join("assistant data/repo/.git").is_dir());

    let result_json: serde_json::Value = serde_json::from_slice(
        &fs::read(fixture.0.join("assistant data/run/upgrade-result.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(result_json["status"], "committed");
    assert_eq!(result_json["fromDshVersion"], "0.2.3-alpha.4");
    assert_eq!(result_json["toDshVersion"], "0.2.3-alpha.4");
    assert_eq!(result_json["logPath"], "/tmp/test-upgrade.log");
    assert!(result_json["finishedAt"].as_u64().unwrap_or(0) > 0);
    assert!(!result_json["summary"].as_str().unwrap_or("").is_empty());

    // 2. 本地脏开发仓库传 --sync 时必须拒绝覆盖
    fixture.file("local-dev/deploy/install.sh", "#!/bin/sh\n");
    fixture.file("local-dev/deploy/upgrade.sh", "#!/bin/sh\n");
    fixture.file("local-dev/deploy/bin/doctor.sh", "#!/bin/sh\n");
    init_git(&fixture.0.join("local-dev"));
    fixture.file("local-dev/dirty.txt", "uncommitted\n");

    let refused = fixture
        .cli()
        .args(["--repo"])
        .arg(fixture.0.join("local-dev"))
        .args(["upgrade", "--sync", "--repo-url"])
        .arg(fixture.0.join("remote"))
        .args(["--ref", "master"])
        .output()
        .unwrap();
    assert!(!refused.status.success());
    assert!(String::from_utf8_lossy(&refused.stderr).contains("未提交改动"));
}

#[test]
fn self_update_from_release_and_from_source() {
    let fixture = Fixture::new("self-update");
    let release_bin = fixture.0.join("release-asset.bin");
    fs::write(&release_bin, "#!/bin/sh\necho 'dsh-assistant 9.9.9'\n").unwrap();
    fs::set_permissions(&release_bin, fs::Permissions::from_mode(0o755)).unwrap();

    let arch = std::env::consts::ARCH;
    let release_json = fixture.0.join("release.json");
    fs::write(
        &release_json,
        format!(
            r#"{{"assets":[{{"name":"dsh-assistant-linux-{arch}","browser_download_url":"https://mock.invalid/bin"}}]}}"#
        ),
    )
    .unwrap();

    // Mock curl：遇到 -o <out> 复制 release_bin，否则输出 release.json
    fixture.file(
        "mock-bin/curl",
        &format!(
            "#!/bin/sh\nwhile [ \"$#\" -gt 0 ]; do\n  if [ \"$1\" = \"-o\" ]; then cp '{}' \"$2\"; exit 0; fi\n  shift\ndone\ncat '{}'\n",
            release_bin.display(),
            release_json.display()
        ),
    );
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

    // 无匹配产物时 --from-release 明确提示改用 --from-source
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
    assert!(String::from_utf8_lossy(&no_asset.stderr).contains("--from-source"));

    // --from-source 调用 cargo install --root <parent_of_bin_dir> --path <repo> --locked
    fixture.file("src-repo/Cargo.toml", "[package]\nname=\"dsh-assistant\"\n");
    fixture.file("src-repo/deploy/install.sh", "");
    fixture.file("src-repo/deploy/upgrade.sh", "");
    fixture.file("src-repo/deploy/bin/doctor.sh", "");
    fixture.file(
        "mock-bin/cargo",
        &format!(
            "#!/bin/sh\nprintf '%s\n' \"$*\" > '{}'\n",
            fixture.0.join("cargo-args.txt").display()
        ),
    );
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
    assert!(cargo_args.contains("install --root"));
    assert!(cargo_args.contains(&fixture.0.join("install-root").display().to_string()));
    assert!(cargo_args.contains("--locked"));
}

// A committed deployment uses a repo symlink to one immutable generation checkout.
fn release_with_new_source(fixture: &Fixture) -> (PathBuf, PathBuf, PathBuf) {
    let active = "assistant data/assistant-releases/active/repo";
    let home = fixture.0.join("assistant data");
    for (path, text) in [
        ("deploy/install.sh", "exit 12\n"),
        ("deploy/upgrade.sh", ""),
        ("deploy/bin/doctor.sh", ""),
        ("Cargo.toml", "[package]\nname = \"dsh-assistant\"\n"),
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
    assert!(String::from_utf8_lossy(&cli.stderr).contains("upgrade --maintenance --sync"));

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
        assert_eq!(output.status.code(), Some(12), "{opt}");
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
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--path" ]; then
    printf '%s\n' "$2" > "$SOURCE_PATH"
    cat "$2/identity" > "$SOURCE_IDENTITY"
    exit $?
  fi
  shift
done
exit 1
"#);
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
fn strict_device_marker_prevents_legacy_upgrade_install_and_restore() {
    let f = app_commit_fixture("device-guard", r#"touch "$ASSISTANT_HOME/unexpected""#);
    f.file("deploy/install.sh", r#"touch "$ASSISTANT_HOME/unexpected""#);
    f.file("assistant data/channels/device-required.json", r#"{"version":1}"#);
    assert_success(f.cli().args(["backup","-o","snapshot.tar.gz"]).output().unwrap());
    for args in [
        &["upgrade", "--maintenance", "--no-systemd"][..],
        &["install", "--local", "--no-systemd"],
        &["restore", "--input", "snapshot.tar.gz", "--home", "restored", "--no-systemd"],
    ] {
        let out = f.cli().env_remove("DSH_IM_DEVICE_MODE").args(args).output().unwrap();
        assert!(!out.status.success());
        assert!(String::from_utf8_lossy(&out.stderr).contains("设备配对"));
    }
    assert_eq!(read_upgrade_result(&f)["status"], "failed");
    assert!(!f.0.join("assistant data/unexpected").exists());
    assert!(!f.0.join("restored").exists());
    assert!(f.0.join("assistant data/channels/device-required.json").exists());
    f.file("packages/channel-core/src/device-mode.js", "export const DEVICE_GATE_VERSION = 1;\n");
    assert_success(f.cli().args(["install","--local","--no-systemd"]).output().unwrap());
    assert!(f.0.join("assistant data/unexpected").exists());

    // An older backup can contain a registry. Never import it, including to
    // a brand-new home. Keep the strict flag so the latter must re-pair.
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
        assert!(target.join("channels/device-required.json").exists());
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
    fixture.file("mock-repo/deploy/upgrade.sh", "");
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
    assert!(!gateway.exists());
    assert!(!guard.exists() && !boot.exists() && !dropin.join("50-upgrade-gate.conf").exists());
    assert!(dropin.join("operator.conf").exists(), "retain operator drop-ins");
    assert!(data_home.exists());
    assert!(cfg_dir.exists());
    let calls = fs::read_to_string(fixture.0.join("sys-calls.txt")).unwrap();
    assert!(calls.contains("--user stop dsh-assistant.service"));
    assert!(calls.contains("--user disable dsh-assistant.service"));
    assert!(calls.find("--user stop dsh-assistant.service\n").unwrap() < calls.find("--user stop dsh-assistant-im-gateway.service\n").unwrap());
    assert!(calls.contains("--user disable dsh-assistant-im-gateway.service"));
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


/// 冷重建的两个中断断点：都在事务里留下"做了一半"的状态，都必须能纯离线恢复。
///
///   before-rename：journal 已写 coldRebuild.state=moving，node_modules 还在原位
///   after-rename ：node_modules 已在 <journal>/stale-node-modules，journal 仍停 moving
#[test]
fn upgrade_cold_rebuild_interruptions_recover_offline() {
    for scenario in ["before-rename", "after-rename"] {
        let fixture = Fixture::new(&format!("cold-recover-{scenario}"));
        fixture.file(
            "assistant data/profiles/assistant/package.json",
            "previous-profile",
        );
        fixture.file(
            "assistant data/profiles/assistant/node_modules/@junjiangao/assistant-bundle/index.js",
            "previous-modules",
        );
        fixture.file("assistant data/sessions/conversation", "persistent-session");
        fixture.file("service", "inactive");
        fixture.file("unit", "previous-unit");
        fixture.file("deploy/install.sh", "");
        fixture.file("deploy/bin/doctor.sh", "");
        fixture.file("deploy/upgrade-lib.mjs", r#"
if (process.argv[2] === 'unit-state') {
  console.log('activeState\tinactive\nmainPid\t0\ncontrolPid\t0\nsafe\tyes');
} else if (process.argv[2] === 'unit-binding') console.log('exists\tyes');
else if (process.argv[2] === 'pid') console.log('state\tgone');
else if (process.argv[2] === 'heartbeat') console.log('state\tok');
"#);
        fixture.file("systemctl", "#!/bin/sh\nexit 0\n");
        fs::set_permissions(
            fixture.0.join("systemctl"),
            fs::Permissions::from_mode(0o700),
        )
        .unwrap();
        let mutate = r#"
node -e '
const fs = require("node:fs");
const journal = process.argv[1];
const file = journal + "/state.json";
const record = JSON.parse(fs.readFileSync(file, "utf8"));
record.coldRebuild = { attempted: true, state: "moving", backupPath: journal + "/stale-node-modules", reason: "test", moved: false };
fs.writeFileSync(file, JSON.stringify(record));
' "$DSH_ASSISTANT_UPGRADE_TRANSACTION"
"#;
        let prepare = if scenario == "before-rename" {
            ""
        } else {
            r#"
"$DSH_ASSISTANT_UPGRADE_PROBE" __upgrade-cold-rebuild-prepare "state=stale missing=src/schedule-routes.js"
"#
        };
        fixture.file(
            "deploy/upgrade.sh",
            &format!(
                r#"
set -eu
"$DSH_ASSISTANT_UPGRADE_PROBE" __upgrade-checkpoint "$PWD" "$ASSISTANT_HOME" "$PWD/unit" no no 3
printf target-profile > "$ASSISTANT_HOME/profiles/assistant/package.json"
{prepare}{mutate}
kill -KILL "$PPID"
exit 13
"#
            ),
        );
        let result = fixture
            .cli()
            .args(["upgrade", "--maintenance"])
            .output()
            .unwrap();
        assert!(!result.status.success(), "{scenario}");
        let journal = fixture.0.join("assistant data/run/upgrade-transaction");
        assert!(journal.is_dir(), "{scenario} 没有留下事务目录");
        let modules = fixture
            .0
            .join("assistant data/profiles/assistant/node_modules/@junjiangao/assistant-bundle/index.js");
        if scenario == "before-rename" {
            assert!(modules.is_file(), "{scenario}: rename 还没发生，node_modules 必须还在原位");
            assert!(!journal.join("stale-node-modules").exists(), "{scenario}");
        } else {
            assert!(
                journal.join("stale-node-modules").is_dir(),
                "{scenario}: 旧 node_modules 应已在事务目录"
            );
            assert!(!modules.exists(), "{scenario}");
        }

        assert_success(
            fixture
                .cli()
                .args(["upgrade", "--recover"])
                .output()
                .unwrap(),
        );
        assert!(!journal.exists(), "{scenario}: 恢复后不应留下事务目录");
        assert_eq!(
            fs::read_to_string(
                fixture
                    .0
                    .join("assistant data/profiles/assistant/package.json")
            )
            .unwrap(),
            "previous-profile",
            "{scenario}"
        );
        assert_eq!(
            fs::read_to_string(modules).unwrap(),
            "previous-modules",
            "{scenario}: 恢复必须把旧 node_modules 一起带回来（不联网、不调 pnpm）"
        );
        assert_eq!(
            fs::read_to_string(fixture.0.join("assistant data/sessions/conversation")).unwrap(),
            "persistent-session"
        );
        assert_eq!(
            fs::read_to_string(fixture.0.join("service")).unwrap(),
            "inactive",
            "{scenario}: 原实例本来就没运行，恢复后必须仍是停止状态"
        );
    }
}

/// 结果路径写入失败时，Profile 只恢复一次，原请求和结果凭据仍在。
#[test]
fn interrupted_upgrade_recovery_retains_notice_and_does_not_repeat_restore() {
    let fixture = app_commit_fixture(
        "recover-terminal-write-fails",
        r#"
set -eu
"$DSH_ASSISTANT_UPGRADE_PROBE" __upgrade-checkpoint "$PWD" "$ASSISTANT_HOME" "$PWD/unit" no no 3
printf target-profile > "$ASSISTANT_HOME/profiles/assistant/package.json"
kill -KILL "$PPID"
exit 13
"#,
    );
    let result_path = fixture.0.join("assistant data/run/upgrade-result.json");
    let log_path = fixture.0.join("original-telegram-thread.log");
    let interrupted = fixture
        .cli()
        .env("DSH_ASSISTANT_UPGRADE_LOG", &log_path)
        .args(["upgrade", "--maintenance"])
        .output()
        .unwrap();
    assert!(!interrupted.status.success());
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&fs::read(journal_state_path(&fixture)).unwrap()).unwrap()["phase"],
        "protected",
    );

    // 让结果的原子 rename 失败，但允许恢复 Profile 本身。
    fs::create_dir(&result_path).unwrap();
    let recover = || fixture
        .cli()
        .env_remove("DSH_ASSISTANT_UPGRADE_LOG")
        .args(["upgrade", "--recover"])
        .output()
        .unwrap();
    let output = recover();
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("写入升级结果失败"));
    let journal = journal_state_path(&fixture);
    let record: serde_json::Value = serde_json::from_slice(&fs::read(&journal).unwrap()).unwrap();
    assert_eq!(record["phase"], "recovered");
    let profile = fixture.0.join("assistant data/profiles/assistant/package.json");
    assert_eq!(fs::read_to_string(&profile).unwrap(), "previous-profile");

    // 第一次恢复之后的本地变动不会被「仅补结果」的下一次恢复覆盖。
    fs::write(&profile, "edited-after-recovery").unwrap();
    fs::remove_dir(&result_path).unwrap();
    assert_success(recover());
    let result = read_upgrade_result(&fixture);
    assert_eq!(result["status"], "rolled_back");
    assert_eq!(result["logPath"], log_path.to_str().unwrap());
    assert_eq!(result["toDshVersion"], "", "未验证旧全局 DSH 的版本不能假报");
    assert!(!journal.exists());
    assert_eq!(fs::read_to_string(&profile).unwrap(), "edited-after-recovery");
    assert_success(recover());
    assert_eq!(read_upgrade_result(&fixture), result);
}

#[test]
fn interrupted_upgrade_before_checkpoint_reports_failure_without_claiming_rollback() {
    let fixture = app_commit_fixture("recover-preparing", "kill -KILL \"$PPID\"\nexit 13\n");
    let log_path = fixture.0.join("original-upgrade.log");
    let interrupted = fixture
        .cli()
        .env("DSH_ASSISTANT_UPGRADE_LOG", &log_path)
        .args(["upgrade", "--maintenance"])
        .output()
        .unwrap();
    assert!(!interrupted.status.success());
    assert!(!journal_state_path(&fixture).exists());
    assert_success(fixture.cli()
        .env_remove("DSH_ASSISTANT_UPGRADE_LOG")
        .args(["upgrade", "--recover"])
        .output().unwrap());
    let result = read_upgrade_result(&fixture);
    assert_eq!(result["status"], "failed");
    assert_eq!(result["logPath"], log_path.to_str().unwrap());
    assert_eq!(
        fs::read_to_string(fixture.0.join("assistant data/profiles/assistant/package.json")).unwrap(),
        "previous-profile",
    );
}

/// 冷重建成功路径：提交后事务目录（含 stale-node-modules）不留残留，
/// 升级结果要能区分 repo 已同步的 commit 与 Profile 实际生效的 commit。
#[test]
fn upgrade_cold_rebuild_commits_and_records_app_commits() {
    let fixture = Fixture::new("cold-commit");
    fixture.file(
        "assistant data/profiles/assistant/package.json",
        "previous-profile",
    );
    fixture.file(
        "assistant data/profiles/assistant/node_modules/@junjiangao/assistant-bundle/index.js",
        "previous-modules",
    );
    fixture.file("service", "inactive");
    fixture.file("unit", "previous-unit");
    fixture.file("deploy/install.sh", "");
    fixture.file("deploy/bin/doctor.sh", "");
    fixture.file("deploy/upgrade-lib.mjs", r#"
if (process.argv[2] === 'unit-state') {
  console.log('activeState\tinactive\nmainPid\t0\ncontrolPid\t0\nsafe\tyes');
} else if (process.argv[2] === 'unit-binding') console.log('exists\tyes');
else if (process.argv[2] === 'pid') console.log('state\tgone');
else if (process.argv[2] === 'heartbeat') console.log('state\tok');
"#);
    fixture.file("systemctl", "#!/bin/sh\nexit 0\n");
    fs::set_permissions(
        fixture.0.join("systemctl"),
        fs::Permissions::from_mode(0o700),
    )
    .unwrap();
    fixture.file(
        "deploy/upgrade.sh",
        r#"
set -eu
"$DSH_ASSISTANT_UPGRADE_PROBE" __upgrade-checkpoint "$PWD" "$ASSISTANT_HOME" "$PWD/unit" no no 3
"$DSH_ASSISTANT_UPGRADE_PROBE" __upgrade-cold-rebuild-prepare "state=stale missing=src/schedule-routes.js"
mkdir -p "$ASSISTANT_HOME/profiles/assistant/node_modules/@junjiangao/assistant-bundle"
printf rebuilt > "$ASSISTANT_HOME/profiles/assistant/node_modules/@junjiangao/assistant-bundle/index.js"
"$DSH_ASSISTANT_UPGRADE_PROBE" __upgrade-cold-rebuild-done
printf target-profile > "$ASSISTANT_HOME/profiles/assistant/package.json"
git -c user.name=Test -c user.email=test@example.invalid add -A > /dev/null
git -c user.name=Test -c user.email=test@example.invalid commit -q --allow-empty -m "app next"
"$DSH_ASSISTANT_UPGRADE_PROBE" __upgrade-commit
"#,
    );
    init_git(&fixture.0);
    let from_commit = git_stdout(&fixture.0, &["rev-parse", "HEAD"]);
    assert_success(
        fixture
            .cli()
            .args(["upgrade", "--maintenance"])
            .output()
            .unwrap(),
    );
    let journal = fixture.0.join("assistant data/run/upgrade-transaction");
    assert!(!journal.exists(), "提交后不应留下事务目录");
    assert_eq!(
        fs::read_to_string(
            fixture
                .0
                .join("assistant data/profiles/assistant/node_modules/@junjiangao/assistant-bundle/index.js")
        )
        .unwrap(),
        "rebuilt",
        "冷重建后的新 node_modules 必须保留"
    );
    let to_commit = git_stdout(&fixture.0, &["rev-parse", "HEAD"]);
    assert_ne!(from_commit, to_commit);
    let result: serde_json::Value = serde_json::from_str(
        &fs::read_to_string(fixture.0.join("assistant data/run/upgrade-result.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(result["status"], "committed");
    assert_eq!(result["fromAppCommit"], from_commit.as_str());
    assert_eq!(result["toAppCommit"], to_commit.as_str());
    assert_eq!(
        result["effectiveAppCommit"],
        to_commit.as_str(),
        "提交后生效的是装完的代码，而不是 repo 同步前的 commit"
    );
    assert_eq!(result["coldRebuild"]["state"], "rebuilt");
    assert_eq!(result["coldRebuild"]["attempted"], true);
}

/// 冷重建绝不"删了再装"：备份位置不可用或本次已尝试过时直接失败，旧 node_modules 保持不动。
#[test]
fn upgrade_cold_rebuild_refuses_to_retry_or_overwrite() {
    for scenario in ["backup-exists", "second-attempt"] {
        let fixture = Fixture::new(&format!("cold-guard-{scenario}"));
        fixture.file(
            "assistant data/profiles/assistant/package.json",
            "previous-profile",
        );
        fixture.file(
            "assistant data/profiles/assistant/node_modules/@junjiangao/assistant-bundle/index.js",
            "previous-modules",
        );
        fixture.file("service", "inactive");
        fixture.file("unit", "previous-unit");
        fixture.file("deploy/install.sh", "");
        fixture.file("deploy/bin/doctor.sh", "");
        fixture.file("deploy/upgrade-lib.mjs", r#"
if (process.argv[2] === 'unit-state') {
  console.log('activeState\tinactive\nmainPid\t0\ncontrolPid\t0\nsafe\tyes');
} else if (process.argv[2] === 'unit-binding') console.log('exists\tyes');
else if (process.argv[2] === 'pid') console.log('state\tgone');
else if (process.argv[2] === 'heartbeat') console.log('state\tok');
"#);
        fixture.file("systemctl", "#!/bin/sh\nexit 0\n");
        fs::set_permissions(
            fixture.0.join("systemctl"),
            fs::Permissions::from_mode(0o700),
        )
        .unwrap();
        let body = if scenario == "backup-exists" {
            r#"
mkdir -p "$DSH_ASSISTANT_UPGRADE_TRANSACTION/stale-node-modules/filled"
printf stale > "$DSH_ASSISTANT_UPGRADE_TRANSACTION/stale-node-modules/filled/file"
"$DSH_ASSISTANT_UPGRADE_PROBE" __upgrade-cold-rebuild-prepare "state=stale"
"#
        } else {
            r#"
"$DSH_ASSISTANT_UPGRADE_PROBE" __upgrade-cold-rebuild-prepare "first"
"$DSH_ASSISTANT_UPGRADE_PROBE" __upgrade-cold-rebuild-prepare "second"
"#
        };
        fixture.file(
            "deploy/upgrade.sh",
            &format!(
                r#"
set -eu
"$DSH_ASSISTANT_UPGRADE_PROBE" __upgrade-checkpoint "$PWD" "$ASSISTANT_HOME" "$PWD/unit" no no 3
{body}
exit 0
"#
            ),
        );
        let result = fixture
            .cli()
            .args(["upgrade", "--maintenance"])
            .output()
            .unwrap();
        let stderr = String::from_utf8_lossy(&result.stderr).into_owned();
        assert!(!result.status.success(), "{scenario} 应当失败：{stderr}");
        // 失败原因必须来自冷重建自身的保护，而不是"根本没跑到"。
        let needle = if scenario == "backup-exists" { "拒绝覆盖" } else { "拒绝重试" };
        assert!(stderr.contains(needle), "{scenario}: {stderr}");
        let journal = fixture.0.join("assistant data/run/upgrade-transaction");
        assert!(!journal.exists(), "{scenario}: 失败后应回滚并清掉事务目录");
        assert_eq!(
            fs::read_to_string(
                fixture
                    .0
                    .join("assistant data/profiles/assistant/node_modules/@junjiangao/assistant-bundle/index.js")
            )
            .unwrap(),
            "previous-modules",
            "{scenario}: 旧代码不能被删除，必须离线恢复"
        );
        assert_eq!(
            fs::read_to_string(
                fixture
                    .0
                    .join("assistant data/profiles/assistant/package.json")
            )
            .unwrap(),
            "previous-profile",
            "{scenario}"
        );
    }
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

/// 最小可回滚的升级夹具：只提供 checkpoint 需要的 unit/pid/心跳桩，脚本内容由调用方给。
fn app_commit_fixture(name: &str, script: &str) -> Fixture {
    let fixture = Fixture::new(name);
    fixture.file("assistant data/profiles/assistant/package.json", "previous-profile");
    fixture.file("service", "inactive");
    fixture.file("unit", "previous-unit");
    fixture.file("deploy/install.sh", "");
    fixture.file("deploy/bin/doctor.sh", "");
    fixture.file(
        "deploy/upgrade-lib.mjs",
        r#"
if (process.argv[2] === 'unit-state') {
  console.log('activeState\tinactive\nmainPid\t0\ncontrolPid\t0\nsafe\tyes');
} else if (process.argv[2] === 'unit-binding') console.log('exists\tyes');
else if (process.argv[2] === 'pid') console.log('state\tgone');
else if (process.argv[2] === 'heartbeat') console.log('state\tok');
"#,
    );
    fixture.file("deploy/upgrade.sh", script);
    fixture.file("systemctl", "#!/bin/sh\nexit 0\n");
    fs::set_permissions(
        fixture.0.join("systemctl"),
        fs::Permissions::from_mode(0o700),
    )
    .unwrap();
    init_git(&fixture.0);
    fixture
}

fn read_upgrade_result(fixture: &Fixture) -> serde_json::Value {
    serde_json::from_str(
        &fs::read_to_string(fixture.0.join("assistant data/run/upgrade-result.json")).unwrap(),
    )
    .unwrap()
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

const UPDATE_OK_SCRIPT: &str = r#"
set -eu
"$DSH_ASSISTANT_UPGRADE_PROBE" __upgrade-checkpoint "$PWD" "$ASSISTANT_HOME" "$PWD/unit" no no 3
printf upgraded > "$ASSISTANT_HOME/profiles/assistant/package.json"
"$DSH_ASSISTANT_UPGRADE_PROBE" __upgrade-commit
"#;

const UPDATE_FAIL_SCRIPT: &str = r#"
set -eu
"$DSH_ASSISTANT_UPGRADE_PROBE" __upgrade-checkpoint "$PWD" "$ASSISTANT_HOME" "$PWD/unit" no no 3
printf broken > "$ASSISTANT_HOME/profiles/assistant/package.json"
exit 1
"#;

/// 没有历史记录时，升级失败回滚后不能声称"Profile 生效的是某个 commit"。
#[test]
fn failed_upgrade_without_history_reports_null_effective_commit() {
    let fixture = app_commit_fixture("app-commit-null", UPDATE_FAIL_SCRIPT);
    let head = git_stdout(&fixture.0, &["rev-parse", "HEAD"]);
    let outcome = fixture
        .cli()
        .args(["upgrade", "--maintenance"])
        .output()
        .unwrap();
    assert!(!outcome.status.success());
    let result = read_upgrade_result(&fixture);
    assert_eq!(result["status"], "rolled_back");
    assert_eq!(result["fromAppCommit"], head.as_str());
    assert_eq!(result["toAppCommit"], head.as_str());
    assert_eq!(
        result["effectiveAppCommit"],
        serde_json::Value::Null,
        "首次升级没有可继承的历史，生效版本必须写 null 而不是拿 repo HEAD 顶上"
    );
    assert_eq!(
        fs::read_to_string(fixture.0.join("assistant data/profiles/assistant/package.json")).unwrap(),
        "previous-profile"
    );
}

/// 连续两次失败回滚：repo 已经跟着 --sync/git pull 走到 B，但 Profile 里生效的仍是上次提交的 A。
#[test]
fn consecutive_failed_upgrades_keep_previous_effective_commit() {
    let fixture = app_commit_fixture("app-commit-chain", UPDATE_OK_SCRIPT);
    let commit_a = git_stdout(&fixture.0, &["rev-parse", "HEAD"]);
    assert_success(
        fixture
            .cli()
            .args(["upgrade", "--maintenance"])
            .output()
            .unwrap(),
    );
    let first = read_upgrade_result(&fixture);
    assert_eq!(first["status"], "committed");
    assert_eq!(first["effectiveAppCommit"], commit_a.as_str());

    // 仓库前进到 B（等同运维先 git pull / --sync 到新 commit）。
    fixture.file("marker.txt", "b\n");
    commit_all(&fixture.0, "app next");
    let commit_b = git_stdout(&fixture.0, &["rev-parse", "HEAD"]);
    assert_ne!(commit_a, commit_b);
    // 之后两次升级都失败并回滚（repo 停在 B）。
    fixture.file("deploy/upgrade.sh", UPDATE_FAIL_SCRIPT);
    for attempt in ["first", "second"] {
        let outcome = fixture
            .cli()
            .args(["upgrade", "--maintenance"])
            .output()
            .unwrap();
        assert!(!outcome.status.success(), "{attempt} 次应当失败");
        let result = read_upgrade_result(&fixture);
        assert_eq!(result["status"], "rolled_back");
        assert_eq!(result["fromAppCommit"], commit_b.as_str(), "{attempt}");
        assert_eq!(result["toAppCommit"], commit_b.as_str(), "{attempt}");
        assert_eq!(
            result["effectiveAppCommit"],
            commit_a.as_str(),
            "{attempt} 次回滚后 Profile 里生效的仍是上次提交的 A，不能跟着 repo HEAD 变成 B"
        );
    }
}

/// 回滚本身失败时，Profile 里是什么内容没人知道：生效版本必须是 null。
#[test]
fn failed_rollback_reports_null_effective_commit() {
    let fixture = app_commit_fixture(
        "app-commit-rb-fail",
        r#"
set -eu
"$DSH_ASSISTANT_UPGRADE_PROBE" __upgrade-checkpoint "$PWD" "$ASSISTANT_HOME" "$PWD/unit" no no 3
rm -rf "$DSH_ASSISTANT_UPGRADE_TRANSACTION/previous-profile"
exit 1
"#,
    );
    write_executable(
        &fixture,
        "bin/global-dsh",
        "#!/bin/sh\nprintf '0.2.3-alpha.4\\n'\n",
    );
    let head = git_stdout(&fixture.0, &["rev-parse", "HEAD"]);
    let outcome = fixture
        .cli()
        // 全局安装上有一个无关版本：回滚都失败时绝不能把它写成"已恢复到的版本"。
        .env("DSH_BIN", fixture.0.join("bin/global-dsh"))
        .args(["upgrade", "--maintenance"])
        .output()
        .unwrap();
    assert!(!outcome.status.success());
    let result = read_upgrade_result(&fixture);
    assert_eq!(result["status"], "failed");
    assert_eq!(
        result["toDshVersion"], "",
        "回滚失败时状态未定，不写版本（更不盲探 DSH_BIN/PATH）"
    );
    assert_eq!(result["fromAppCommit"], head.as_str());
    assert_eq!(result["toAppCommit"], head.as_str());
    assert_eq!(
        result["effectiveAppCommit"],
        serde_json::Value::Null,
        "回滚失败不能声称 Profile 已恢复到某个 commit"
    );
    assert!(
        result["summary"]
            .as_str()
            .unwrap_or("")
            .contains("回滚失败"),
        "{}",
        result["summary"]
    );
}

/// --sync 已经把缓存 checkout 到 B 但后续校验失败：结束时 HEAD 是 B，不能写"三个都一样"。
#[test]
fn sync_failure_after_candidate_checkout_preserves_active_cache() {
    let fixture = Fixture::new("sync-app-commit");
    fixture.file("remote/deploy/install.sh", "#!/bin/sh\nexit 0\n");
    fixture.file("remote/deploy/bin/doctor.sh", "#!/bin/sh\nexit 0\n");
    fixture.file("remote/deploy/upgrade.sh", "#!/bin/sh\nexit 0\n");
    init_git(&fixture.0.join("remote"));
    let commit_a = git_stdout(&fixture.0.join("remote"), &["rev-parse", "HEAD"]);

    // 缓存先停在 A（等同上一次升级留下的状态）。
    let cache = fixture.0.join("assistant data/repo");
    fs::create_dir_all(cache.parent().unwrap()).unwrap();
    assert_success(
        Command::new("git")
            .args(["clone", "--depth", "1", "--branch", "master"])
            .arg(fixture.0.join("remote"))
            .arg(&cache)
            .output()
            .unwrap(),
    );
    fs::create_dir_all(fixture.0.join("assistant data/profiles/assistant")).unwrap();
    fs::write(
        fixture.0.join("assistant data/profiles/assistant/package.json"),
        "{}\n",
    )
    .unwrap();

    // 远端前进到 B，但 B 缺部署脚本：checkout 成功、仓库校验失败。
    fs::remove_file(fixture.0.join("remote/deploy/bin/doctor.sh")).unwrap();
    commit_all(&fixture.0.join("remote"), "broken checkout");
    let commit_b = git_stdout(&fixture.0.join("remote"), &["rev-parse", "HEAD"]);
    assert_ne!(commit_a, commit_b);

    let outcome = fixture
        .cli()
        .args(["upgrade", "--sync", "--repo-url"])
        .arg(fixture.0.join("remote"))
        .args(["--ref", "master"])
        .output()
        .unwrap();
    assert!(!outcome.status.success());
    assert!(
        String::from_utf8_lossy(&outcome.stderr).contains("不是有效的项目 checkout"),
        "{}",
        String::from_utf8_lossy(&outcome.stderr)
    );
    assert_eq!(
        git_stdout(&cache, &["rev-parse", "HEAD"]),
        commit_a,
        "坏候选 B 不得替换活动代码 A"
    );
    let result = read_upgrade_result(&fixture);
    assert_eq!(result["status"], "failed");
    assert_eq!(result["fromAppCommit"], commit_a.as_str());
    assert_eq!(
        result["toAppCommit"],
        commit_b.as_str(),
        "报告已下载到暂存目录的 B，不得误认为它已生效"
    );
    assert_eq!(
        result["effectiveAppCommit"],
        serde_json::Value::Null,
        "同步失败没碰 Profile，也没有历史生效版本可继承"
    );
}

fn write_upgrade_result_stub(fixture: &Fixture, effective: &str) {
    fixture.file(
        "assistant data/run/upgrade-result.json",
        &format!("{{\"status\":\"committed\",\"effectiveAppCommit\":\"{effective}\"}}\n"),
    );
}

/// 制造"提交阶段写完 journal 却没能落盘结果"的残留事务（提交与清理之间崩溃）。
fn write_committed_journal(fixture: &Fixture, app_commit: &str) {
    let repo = fixture.0.display().to_string();
    fixture.file(
        "assistant data/run/upgrade-transaction/state.json",
        &format!(
            "{{\"phase\":\"committed\",\"appCommit\":\"{app_commit}\",\"repo\":\"{repo}\",\"managed\":false,\"running\":false,\"wait\":5}}\n"
        ),
    );
}

fn journal_state_path(fixture: &Fixture) -> std::path::PathBuf {
    fixture
        .0
        .join("assistant data/run/upgrade-transaction/state.json")
}

/// 残留 committed journal 时 --recover 必须先补齐结果再清理事务目录；之后的回滚继承它。
#[test]
fn recover_fills_result_from_committed_journal_before_cleanup() {
    let fixture = app_commit_fixture("recover-committed", UPDATE_FAIL_SCRIPT);
    write_upgrade_result_stub(&fixture, "commit-old-a");
    write_committed_journal(&fixture, "commit-new-b");
    assert_success(
        fixture
            .cli()
            .args(["upgrade", "--recover"])
            .output()
            .unwrap(),
    );
    let recovered = read_upgrade_result(&fixture);
    assert_eq!(recovered["status"], "committed");
    assert_eq!(
        recovered["effectiveAppCommit"],
        "commit-new-b",
        "已提交事务的 appCommit 才是 Profile 实际内容"
    );
    assert!(
        !journal_state_path(&fixture).exists(),
        "结果补齐并落盘后才允许清理事务目录"
    );

    // 之后一次失败回滚：生效版本继承 B，不退回旧的 A。
    let failed = fixture
        .cli()
        .args(["upgrade", "--maintenance"])
        .output()
        .unwrap();
    assert!(!failed.status.success());
    let rolled_back = read_upgrade_result(&fixture);
    assert_eq!(rolled_back["status"], "rolled_back");
    assert_eq!(rolled_back["effectiveAppCommit"], "commit-new-b");
}

/// 新一次 --sync 先结算残留的 committed journal；准备失败仍须继承先前已提交版本。
#[test]
fn sync_failure_prefers_residual_committed_journal_over_stale_result() {
    let fixture = Fixture::new("sync-residual-committed");
    fixture.file("remote/deploy/install.sh", "#!/bin/sh\nexit 0\n");
    fixture.file("remote/deploy/bin/doctor.sh", "#!/bin/sh\nexit 0\n");
    fixture.file("remote/deploy/upgrade.sh", "#!/bin/sh\nexit 0\n");
    init_git(&fixture.0.join("remote"));
    let commit_a = git_stdout(&fixture.0.join("remote"), &["rev-parse", "HEAD"]);

    let cache = fixture.0.join("assistant data/repo");
    fs::create_dir_all(cache.parent().unwrap()).unwrap();
    assert_success(
        Command::new("git")
            .args(["clone", "--depth", "1", "--branch", "master"])
            .arg(fixture.0.join("remote"))
            .arg(&cache)
            .output()
            .unwrap(),
    );
    fixture.file("assistant data/profiles/assistant/package.json", "{}\n");
    // 残留 committed journal（B）压着旧结果（A）。
    write_upgrade_result_stub(&fixture, "commit-old-a");
    write_committed_journal(&fixture, "commit-new-b");

    fs::remove_file(fixture.0.join("remote/deploy/bin/doctor.sh")).unwrap();
    commit_all(&fixture.0.join("remote"), "broken checkout");
    let commit_b = git_stdout(&fixture.0.join("remote"), &["rev-parse", "HEAD"]);
    assert_ne!(commit_a, commit_b);

    let outcome = fixture
        .cli()
        .args(["upgrade", "--sync", "--repo-url"])
        .arg(fixture.0.join("remote"))
        .args(["--ref", "master"])
        .output()
        .unwrap();
    assert!(!outcome.status.success());
    let result = read_upgrade_result(&fixture);
    assert_eq!(result["status"], "failed");
    assert_eq!(result["toAppCommit"], commit_b.as_str());
    assert_eq!(
        result["effectiveAppCommit"],
        "commit-new-b",
        "Profile 里装的仍是残留事务提交的代码，不能报成旧的 A"
    );
    assert!(
        !journal_state_path(&fixture).exists(),
        "已持久化上一笔结果后才能准备新候选，继承旧事务版本，无须保留旧日志"
    );
}

/// 提交阶段写 upgrade-result.json 失败：命令必须失败，且 committed journal 留在磁盘上。
#[test]
fn commit_keeps_journal_when_result_write_fails() {
    let fixture = app_commit_fixture("commit-result-fail", UPDATE_OK_SCRIPT);
    // 把结果路径占成目录：原子的 rename 一定失败。
    fs::create_dir_all(fixture.0.join("assistant data/run/upgrade-result.json")).unwrap();
    let outcome = fixture
        .cli()
        .args(["upgrade", "--maintenance"])
        .output()
        .unwrap();
    assert!(
        !outcome.status.success(),
        "结果写不进去不能宣告升级成功"
    );
    assert!(
        String::from_utf8_lossy(&outcome.stderr).contains("写入升级结果失败"),
        "{}",
        String::from_utf8_lossy(&outcome.stderr)
    );
    let journal: serde_json::Value = serde_json::from_str(
        &fs::read_to_string(journal_state_path(&fixture))
            .expect("写结果失败时必须保留 committed journal 作为恢复依据"),
    )
    .unwrap();
    assert_eq!(journal["phase"], "committed");
    assert!(
        journal["appCommit"].as_str().unwrap_or("").len() > 0,
        "journal 里要留着这次装进去的 HEAD"
    );
}

/// 脚本在 __upgrade-commit 之后才失败（例如最后一行输出/收尾出错）：
/// Profile 已经是新内容，不能当"回滚成功"把生效版本写回上一版。
#[test]
fn post_commit_script_failure_keeps_effective_commit_and_skips_rollback() {
    let fixture = app_commit_fixture("commit-then-exit", UPDATE_OK_SCRIPT);
    let commit_a = git_stdout(&fixture.0, &["rev-parse", "HEAD"]);
    assert_success(
        fixture
            .cli()
            .args(["upgrade", "--maintenance"])
            .output()
            .unwrap(),
    );
    assert_eq!(
        read_upgrade_result(&fixture)["effectiveAppCommit"],
        commit_a.as_str()
    );

    fixture.file(
        "deploy/upgrade.sh",
        r#"
set -eu
"$DSH_ASSISTANT_UPGRADE_PROBE" __upgrade-checkpoint "$PWD" "$ASSISTANT_HOME" "$PWD/unit" no no 3
printf upgraded > "$ASSISTANT_HOME/profiles/assistant/package.json"
git -c user.name=Test -c user.email=test@example.invalid -c commit.gpgsign=false commit -q --allow-empty -m "app b"
"$DSH_ASSISTANT_UPGRADE_PROBE" __upgrade-commit
exit 1
"#,
    );
    let outcome = fixture
        .cli()
        .args(["upgrade", "--maintenance"])
        .output()
        .unwrap();
    assert!(!outcome.status.success());
    assert_eq!(outcome.status.code(), Some(1), "原样返回脚本的退出码");
    let commit_b = git_stdout(&fixture.0, &["rev-parse", "HEAD"]);
    assert_ne!(commit_a, commit_b);
    let result = read_upgrade_result(&fixture);
    assert_eq!(
        result["status"], "failed",
        "已提交生效就不能写成 rolled_back"
    );
    assert!(
        result["summary"]
            .as_str()
            .unwrap_or("")
            .contains("升级已提交生效，但提交后收尾失败"),
        "{}",
        result["summary"]
    );
    assert_eq!(
        result["effectiveAppCommit"],
        commit_b.as_str(),
        "Profile 里装的就是这次提交的 B"
    );
    assert_eq!(result["fromAppCommit"], commit_a.as_str());
    assert!(
        !journal_state_path(&fixture).exists(),
        "结果落盘之后才允许清理事务目录"
    );

    // 紧接着一次普通失败回滚：仍继承 B，而不是退回 A。
    fixture.file("deploy/upgrade.sh", UPDATE_FAIL_SCRIPT);
    let failed = fixture
        .cli()
        .args(["upgrade", "--maintenance"])
        .output()
        .unwrap();
    assert!(!failed.status.success());
    let rolled_back = read_upgrade_result(&fixture);
    assert_eq!(rolled_back["status"], "rolled_back");
    assert_eq!(rolled_back["effectiveAppCommit"], commit_b.as_str());
}

/// 目标运行时（隔离暂存/源码产物）与 DSH_BIN 不是同一份时：结果文件必须写核实过的目标版本与路径。
///
/// 实测场景：受管升级把 0.2.3-alpha.4 装进 <home>/dsh-releases，而 DSH_BIN/PATH 上仍是全局安装的
/// 0.2.3-alpha.3。提交时盲探 DSH_BIN 会把 toDshVersion 写成旧版本（"升级完成"却说没升级）。
#[test]
fn commit_records_the_verified_target_runtime_instead_of_dsh_bin() {
    let fixture = app_commit_fixture("app-commit-target-runtime", "");
    write_executable(&fixture, "bin/old-dsh", "#!/bin/sh\nprintf '0.2.3-alpha.3\\n'\n");
    write_executable(
        &fixture,
        "bin/target-dsh",
        "#!/bin/sh\nprintf '0.2.3-alpha.4\\n'\n",
    );
    let target = fixture.0.join("bin/target-dsh");
    fixture.file(
        "deploy/upgrade.sh",
        &format!(
            r#"
set -eu
export DSH_ASSISTANT_UPGRADE_FROM_VERSION=0.2.3-alpha.3
"$DSH_ASSISTANT_UPGRADE_PROBE" __upgrade-checkpoint "$PWD" "$ASSISTANT_HOME" "$PWD/unit" no no 3
printf upgraded > "$ASSISTANT_HOME/profiles/assistant/package.json"
"$DSH_ASSISTANT_UPGRADE_PROBE" __upgrade-commit --target-dsh-bin "{target}" --target-dsh-version 0.2.3-alpha.4
"#,
            target = target.display()
        ),
    );
    let outcome = fixture
        .cli()
        // DSH_BIN 指向旧的那一份：提交若盲探它，toDshVersion 就会写成 0.2.3-alpha.3。
        .env("DSH_BIN", fixture.0.join("bin/old-dsh"))
        .args(["upgrade", "--maintenance"])
        .output()
        .unwrap();
    assert_success(outcome);
    let result = read_upgrade_result(&fixture);
    assert_eq!(result["status"], "committed");
    assert_eq!(
        result["fromDshVersion"], "0.2.3-alpha.3",
        "from 取预检核实过的当前版本"
    );
    assert_eq!(
        result["toDshVersion"], "0.2.3-alpha.4",
        "to 必须是 commit 时核实过的目标运行时版本，不能跟着 DSH_BIN 走"
    );
    assert_eq!(
        result["effectiveDshBin"].as_str().map(Path::new),
        Some(target.as_path()),
        "结果要能复现当时实际跑的是哪份 dsh"
    );
}

/// channel / pin / unpin 控制更新通道与锁定跳过逻辑。
#[test]
fn channel_pin_and_unpin_control_upgrade_skipping() {
    let fixture = app_commit_fixture(
        "channel-pin-skip",
        r#"
set -eu
touch "$ASSISTANT_HOME/upgrade-ran"
"$DSH_ASSISTANT_UPGRADE_PROBE" __upgrade-checkpoint "$PWD" "$ASSISTANT_HOME" "$PWD/unit" no no 3
"$DSH_ASSISTANT_UPGRADE_PROBE" __upgrade-commit --target-dsh-bin "$PWD/dsh" --target-dsh-version 0.2.3-alpha.4
"#,
    );
    // 默认 stable，切换为 dev 再检查 status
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

    // 锁定版本后 upgrade 直接跳过，不执行 deploy/upgrade.sh
    let pin = fixture
        .cli()
        .args(["pin", "v2026.12.07"])
        .output()
        .unwrap();
    assert_success(pin);
    write_upgrade_result_stub(&fixture, "last-active-commit");
    let log_path = fixture.0.join("assistant data/logs/upgrade-pinned.log");
    let skipped = fixture
        .cli()
        .env("DSH_ASSISTANT_UPGRADE_LOG", &log_path)
        .args(["upgrade", "--maintenance", "--sync", "--no-upgrade-dsh"])
        .output()
        .unwrap();
    let skipped_out = String::from_utf8_lossy(&skipped.stdout).into_owned();
    assert_success(skipped);
    assert!(skipped_out.contains("跳过升级"), "{skipped_out}");
    let receipt = read_upgrade_result(&fixture);
    assert_eq!(receipt["status"], "skipped");
    assert_eq!(receipt["logPath"].as_str().map(Path::new), Some(log_path.as_path()));
    assert_eq!(receipt["effectiveAppCommit"], "last-active-commit");
    assert!(receipt["summary"].as_str().unwrap().contains("v2026.12.07"));
    assert!(
        !fixture.0.join("assistant data/upgrade-ran").exists(),
        "锁定版本时不得执行升级脚本"
    );
    let plan = serde_json::json!({
        "schema": 1,
        "target": {"kind": "git", "commit": "a".repeat(40)},
        "activeAssistant": null,
        "currentDsh": "0.2.3-alpha.4",
        "dshPin": "0.2.3-alpha.4"
    });
    let confirmed = fixture.cli()
        .env("DSH_ASSISTANT_UPGRADE_LOG", &log_path)
        .args(["upgrade", "--maintenance", "--sync", "--no-upgrade-dsh", "--channel-online", "--expect-target"])
        .arg(plan.to_string())
        .output().unwrap();
    assert!(!confirmed.status.success(), "版本锁在预检后出现，已确认的计划必须拒绝");
    let receipt = read_upgrade_result(&fixture);
    assert_eq!(receipt["status"], "skipped");
    assert_eq!(receipt["logPath"].as_str().map(Path::new), Some(log_path.as_path()));
    assert!(receipt["summary"].as_str().unwrap().contains("重新预检"));
    assert!(!fixture.0.join("assistant data/upgrade-ran").exists());

    // 用户在自管 checkout 内点名 Release 时，不能绕过锁后改装本地 HEAD。
    let local = fixture.cli()
        .args(["upgrade", "--maintenance", "--to", "v2026.12.08"])
        .output().unwrap();
    assert!(!local.status.success());
    assert!(String::from_utf8_lossy(&local.stderr).contains("自管"));
    assert!(!fixture.0.join("assistant data/upgrade-ran").exists());

    assert_eq!(read_upgrade_result(&fixture)["status"], "failed");
    let conflict = fixture.cli()
        .args(["upgrade", "--dry-run", "--to=v1", "--ref=main"])
        .output().unwrap();
    assert!(!conflict.status.success());
    assert!(String::from_utf8_lossy(&conflict.stderr).contains("--ref"));

    // 解除锁定后 upgrade 正常执行
    let unpin = fixture.cli().args(["unpin"]).output().unwrap();
    assert_success(unpin);
    let ran = fixture
        .cli()
        .args(["upgrade", "--maintenance"])
        .output()
        .unwrap();
    assert_success(ran);
    assert!(
        fixture.0.join("assistant data/upgrade-ran").exists(),
        "解除锁定后必须正常执行升级"
    );
}

/// 稳定版 Release 升级：先校验 DSH 版本门禁（不匹配则拒绝，不覆盖本地 repo），
/// 匹配时校验 tarball sha256 并解压替换后执行升级。
#[test]
fn upgrade_stable_release_checks_dsh_gate_and_verifies_tarball() {
    stable_release_upgrade(false, false, true, false);
}

#[test]
fn upgrade_to_release_does_not_create_a_pin() {
    stable_release_upgrade(true, false, true, false);
}

#[test]
fn recover_committed_release_does_not_create_or_replace_a_pin() {
    stable_release_upgrade(true, true, true, true);
    stable_release_upgrade(true, true, false, false);
}

fn stable_release_upgrade(explicit_target: bool, interrupt_after_commit: bool, manifest_has_commit: bool, already_pinned: bool) {
    let fixture = Fixture::new(match (explicit_target, interrupt_after_commit, manifest_has_commit) {
        (false, _, _) => "stable-release-upgrade",
        (true, false, _) => "stable-release-explicit-target",
        (true, true, true) => "stable-release-recover-commit",
        (true, true, false) => "stable-release-recover-digest",
    });
    let home = fixture.0.join("assistant data");
    fs::create_dir_all(home.join("profiles/assistant")).unwrap();
    fs::write(home.join("profiles/assistant/package.json"), "old").unwrap();

    // 构建一份模拟的稳定版源码压缩包
    let pkg_root = fixture.0.join("release-src/dsh-ai-assistant-v2026.12.07");
    fs::create_dir_all(pkg_root.join("deploy/bin")).unwrap();
    fs::write(pkg_root.join("deploy/gen-preset.mjs"), "const BASELINE_VERSION = '0.2.3-alpha.4';\n").unwrap();
    fs::write(
        pkg_root.join("deploy/install.sh"),
        "#!/bin/sh\nexit 0\n",
    )
    .unwrap();
    fs::write(
        pkg_root.join("deploy/bin/doctor.sh"),
        "#!/bin/sh\nexit 0\n",
    )
    .unwrap();
    fs::write(
        pkg_root.join("deploy/upgrade-lib.mjs"),
        "process.stdout.write('state\\tgone\\n');\n",
    )
    .unwrap();
    fs::write(
        pkg_root.join("deploy/upgrade.sh"),
        r#"#!/bin/sh
set -eu
REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
"$DSH_ASSISTANT_UPGRADE_PROBE" __upgrade-checkpoint "$REPO_DIR" "$ASSISTANT_HOME" "$REPO_DIR/unit" no no 3
[ "$DSH_ASSISTANT_VERIFIED_RELEASE_PIN" = "0.2.3-alpha.4" ]
printf 'from-release-v2026.12.07' > "$ASSISTANT_HOME/profiles/assistant/package.json"
"$DSH_ASSISTANT_UPGRADE_PROBE" __upgrade-commit --target-dsh-bin "$DSH_BIN" --target-dsh-version 0.2.3-alpha.4
if [ "${RELEASE_FIXTURE_INTERRUPT:-}" = yes ]; then kill -KILL "$PPID"; fi
"#,
    )
    .unwrap();
    for rel in ["deploy/install.sh", "deploy/bin/doctor.sh", "deploy/upgrade.sh"] {
        let mut perms = fs::metadata(pkg_root.join(rel)).unwrap().permissions();
        perms.set_mode(0o755);
        fs::set_permissions(pkg_root.join(rel), perms).unwrap();
    }
    let tarball = fixture.0.join("dsh-ai-assistant-v2026.12.07.tar.gz");
    let tar_status = Command::new("tar")
        .args(["-czf"])
        .arg(&tarball)
        .args(["-C"])
        .arg(fixture.0.join("release-src"))
        .arg("dsh-ai-assistant-v2026.12.07")
        .status()
        .unwrap();
    assert!(tar_status.success());

    let sha_out = Command::new("sha256sum").arg(&tarball).output().unwrap();
    let sha = String::from_utf8_lossy(&sha_out.stdout)
        .split_whitespace()
        .next()
        .unwrap()
        .to_owned();

    let release_commit = "1111111111111111111111111111111111111111";
    let manifest_commit = serde_json::json!(manifest_has_commit.then_some(release_commit));
    let manifest_path = fixture.0.join("release-manifest.json");
    fs::write(
        &manifest_path,
        format!(
            r#"{{
  "schemaVersion": 1,
  "version": "v2026.12.07",
  "commit": {manifest_commit},
  "dshBaseline": "0.2.3-alpha.4",
  "dshChannel": "alpha",
  "engines": {{ "node": "^24.22.3 || >=26.13.1" }},
  "tarball": {{
    "name": "dsh-ai-assistant-v2026.12.07.tar.gz",
    "sha256": "{sha}"
  }}
}}"#
        ),
    )
    .unwrap();
    let release_json_path = fixture.0.join("release.json");
    fs::write(
        &release_json_path,
        format!(
            r#"{{
  "tag_name": "v2026.12.07",
  "assets": [
    {{
      "name": "release-manifest.json",
      "browser_download_url": "file://{}"
    }},
    {{
      "name": "dsh-ai-assistant-v2026.12.07.tar.gz",
      "browser_download_url": "file://{}"
    }}
  ]
}}"#,
            manifest_path.display(),
            tarball.display()
        ),
    )
    .unwrap();

    // 1) DSH 版本不匹配 + --no-upgrade-dsh：必须被门禁拦截，不解压 repo
    write_executable(&fixture, "bin/dsh-old", "#!/bin/sh\nprintf '0.2.3-alpha.3\\n'\n");
    let blocked = fixture
        .cli()
        .env(
            "DSH_ASSISTANT_RELEASE_API_URL",
            format!("file://{}", release_json_path.display()),
        )
        .env("DSH_BIN", fixture.0.join("bin/dsh-old"))
        .args(["upgrade", "--sync", "--no-upgrade-dsh", "--maintenance"])
        .output()
        .unwrap();
    assert!(!blocked.status.success(), "DSH 不匹配时必须拒绝升级");
    let blocked_err = String::from_utf8_lossy(&blocked.stderr);
    assert!(
        blocked_err.contains("DSH 版本门禁未通过"),
        "{blocked_err}"
    );
    assert!(
        !home.join("repo").exists(),
        "门禁未通过时不得下载或解压稳定版压缩包"
    );

    // 2) DSH 版本匹配：校验 sha256、解压并提交升级，channel.json 记录版本号
    write_executable(&fixture, "bin/dsh-new", "#!/bin/sh\nprintf '0.2.3-alpha.4\\n'\n");
    if interrupt_after_commit {
        fixture.file("assistant data/run/channel.json", r#"{"currentVersion":"v2026.12.06"}"#);
        write_upgrade_result_stub(&fixture, "old-installed-commit");
    }
    if already_pinned {
        assert_success(fixture.cli().args(["channel", "set", "dev"]).output().unwrap());
        assert_success(fixture.cli().args(["pin", "--current"]).output().unwrap());
    }
    let mut perform = fixture.cli();
    perform.env("DSH_ASSISTANT_RELEASE_API_URL", format!("file://{}", release_json_path.display()))
        .env("DSH_BIN", fixture.0.join("bin/dsh-new"))
        .args(["upgrade", "--sync", "--maintenance"]);
    if interrupt_after_commit { perform.env("RELEASE_FIXTURE_INTERRUPT", "yes"); }
    if explicit_target { perform.args(["--to", "v2026.12.07"]); }
    if already_pinned {
        // 即使错误地选择 Git，也只会访问夹具内的本地路径。
        perform.arg("--repo-url").arg(fixture.0.join("no-git-repo"));
    }
    let outcome = perform.output().unwrap();
    if interrupt_after_commit {
        assert!(!outcome.status.success());
        assert!(journal_state_path(&fixture).exists());
        assert_eq!(read_upgrade_result(&fixture)["effectiveAppCommit"], "old-installed-commit");
        let pre_recover: serde_json::Value = serde_json::from_slice(&fs::read(home.join("run/channel.json")).unwrap()).unwrap();
        assert_eq!(pre_recover["currentVersion"], "v2026.12.06");
        // A committed journal left behind by an older CLI must not restore its implicit pin.
        let request_path = home.join("run/upgrade-transaction/request.json");
        let mut request: serde_json::Value = serde_json::from_slice(&fs::read(&request_path).unwrap()).unwrap();
        request["targetRelease"]["pin"] = serde_json::json!(true);
        fs::write(&request_path, request.to_string()).unwrap();
        assert_success(fixture.cli().args(["upgrade", "--recover"]).output().unwrap());
        assert!(!journal_state_path(&fixture).exists());
    } else {
        assert_success(outcome);
    }
    assert_eq!(
        fs::read_to_string(home.join("profiles/assistant/package.json")).unwrap(),
        "from-release-v2026.12.07"
    );
    let channel_json: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(home.join("run/channel.json")).unwrap()).unwrap();
    assert_eq!(channel_json["currentVersion"], "v2026.12.07");
    assert_eq!(channel_json["currentCommit"], manifest_commit);
    assert_eq!(channel_json["currentSha256"], sha);
    let pin = serde_json::json!(already_pinned.then_some("v2026.12.06"));
    assert_eq!(channel_json["pinned"], pin);
    if already_pinned { assert_eq!(channel_json["channel"], "dev"); }
    let result = read_upgrade_result(&fixture);
    assert_eq!(result["status"], "committed");
    assert_eq!(result["effectiveAppCommit"], manifest_commit);
    assert_eq!(result["toAppCommit"], manifest_commit);
    assert_eq!(result["effectiveAssistant"], format!("release:v2026.12.07@sha256:{sha}"));
    assert!(!home.join("repo/.git").exists());
}

#[test]
fn managed_sync_failure_keeps_old_cache_and_only_recovers_with_compatible_dsh() {
    for drift in [false, true] {
        let fixture = Fixture::new(if drift { "candidate-dsh-drift" } else { "candidate-rollback" });
        let home = fixture.0.join("assistant data");
        fixture.file("assistant data/repo/deploy/install.sh", "#!/bin/sh\nexit 0\n");
        fixture.file("assistant data/repo/deploy/upgrade.sh", "#!/bin/sh\nexit 0\n");
        fixture.file("assistant data/repo/deploy/bin/doctor.sh", "#!/bin/sh\nexit 0\n");
        fixture.file("assistant data/repo/old-source", "previous-cache");
        init_git(&home.join("repo"));
        let old_commit = git_stdout(&home.join("repo"), &["rev-parse", "HEAD"]);
        write_upgrade_result_stub(&fixture, &old_commit);
        fixture.file("assistant data/profiles/assistant/package.json", "old-profile");
        fixture.file("assistant data/sessions/conversation", "existing data");
        fixture.file("remote/deploy/install.sh", "#!/bin/sh\nexit 0\n");
        fixture.file("remote/deploy/bin/doctor.sh", "#!/bin/sh\nexit 0\n");
        fixture.file("remote/deploy/upgrade-lib.mjs", "console.log('state\\tgone');\n");
        fixture.file("remote/deploy/upgrade.sh", r#"
set -eu
repo="$(cd "$(dirname "$0")/.." && pwd)"
test -f "$ASSISTANT_HOME/repo/old-source"
test ! -f "$ASSISTANT_HOME/repo/new-source"
"$DSH_ASSISTANT_UPGRADE_PROBE" __upgrade-checkpoint "$repo" "$ASSISTANT_HOME" /tmp/unused no no 5
test -f "$ASSISTANT_HOME/repo/new-source"
test ! -f "$ASSISTANT_HOME/repo/old-source"
printf partial > "$ASSISTANT_HOME/profiles/assistant/package.json"
if [ "$FIXTURE_DSH_DRIFT" = "yes" ]; then printf 0.2.3-alpha.5 > "$FIXTURE_DSH_VERSION"; fi
exit 17
"#);
        fixture.file("remote/new-source", "next-cache");
        init_git(&fixture.0.join("remote"));
        fixture.file("dsh-version", "0.2.3-alpha.4");
        write_executable(&fixture, "bin/dsh", "#!/bin/sh\ncat \"$FIXTURE_DSH_VERSION\"\n");
        let run = |args: &[&str]| {
            let mut command = fixture.cli();
            command.env("DSH_BIN", fixture.0.join("bin/dsh"))
                .env("FIXTURE_DSH_VERSION", fixture.0.join("dsh-version"))
                .env("FIXTURE_DSH_DRIFT", if drift { "yes" } else { "no" })
                .args(args);
            command
        };
        let result = run(&["upgrade", "--sync", "--maintenance", "--ref", "master", "--repo-url"])
            .arg(fixture.0.join("remote"))
            .output().unwrap();
        assert!(!result.status.success());
        let journal = home.join("run/upgrade-transaction");
        assert_eq!(fs::read_to_string(home.join("repo/old-source")).unwrap(), "previous-cache");
        assert_eq!(fs::read_to_string(home.join("profiles/assistant/package.json")).unwrap(), "old-profile");
        assert_eq!(fs::read_to_string(home.join("sessions/conversation")).unwrap(), "existing data");
        if drift {
            assert!(String::from_utf8_lossy(&result.stderr).contains("无法验证原全局 DSH"));
            assert_eq!(read_upgrade_result(&fixture)["status"], "failed");
            assert!(journal.is_dir());
            assert_eq!(fs::read_to_string(fixture.0.join("dsh-version")).unwrap(), "0.2.3-alpha.5");
            // Strict mode was adopted while the old transaction was pending.
            fixture.file("assistant data/channels/device-required.json", r#"{"version":1}"#);
            let incompatible = run(&["upgrade", "--recover"]).output().unwrap();
            assert!(!incompatible.status.success());
            assert!(String::from_utf8_lossy(&incompatible.stderr).contains("设备配对"));
            assert!(journal.is_dir());
            fixture.file("assistant data/repo/packages/channel-core/src/device-mode.js",
                "export const DEVICE_GATE_VERSION = 1;\n");
            // Only an operator can put the compatible global DSH back.
            fixture.file("dsh-version", "0.2.3-alpha.4");
            assert_success(run(&["upgrade", "--recover"]).output().unwrap());
        } else {
            assert_eq!(read_upgrade_result(&fixture)["status"], "rolled_back", "{:?}", result);
            assert_eq!(read_upgrade_result(&fixture)["effectiveAppCommit"], old_commit);
        }
        assert!(!journal.exists());
        assert_eq!(fs::read_dir(home.join("assistant-releases")).unwrap().count(), 0);
    }
}

/// The CLI which a nonblocking user-manager job would launch is a separate
/// process. The fake systemctl only records/authorizes jobs; no host D-Bus.
#[test]
fn supervised_recovery_waits_for_worker_and_respects_stop_and_start_gate() {
    use std::process::Stdio;
    use std::time::{Duration, Instant};
    let wait_file = |p: &Path| {
        let limit = Instant::now() + Duration::from_secs(5);
        while !p.exists() { assert!(Instant::now() < limit, "waiting for {}", p.display()); std::thread::sleep(Duration::from_millis(10)); }
    };
    for scenario in ["resume", "operator-stop", "originally-stopped", "wrong-dsh"] {
        let f = app_commit_fixture(&format!("supervised-{scenario}"), r#"
set -eu
"$DSH_ASSISTANT_UPGRADE_PROBE" __upgrade-checkpoint "$PWD" "$ASSISTANT_HOME" "$PWD/unit" yes "$WAS_RUNNING" 2
printf candidate > "$ASSISTANT_HOME/profiles/assistant/package.json"
touch protected
while [ ! -f interrupt ]; do sleep 0.02; done
kill -KILL "$PPID"
"#);
        let home = f.0.join("assistant data");
        let cfg = f.0.join("xdg");
        let journal = home.join("run/upgrade-transaction");
        f.file("xdg/systemd/user/dsh-assistant-reconcile.service", &format!(
            "[Unit]\nConditionDirectoryNotEmpty={}/run/upgrade-transaction\n", home.display()
        ));
        f.file("service", if scenario == "originally-stopped" { "inactive" } else { "active" });
        f.file("version", "v1");
        f.file("dsh", "#!/bin/sh\ncat version\n");
        f.file("deploy/upgrade-lib.mjs", r#"
import { readFileSync } from 'node:fs';
if (process.argv[2] === 'unit-state') console.log(readFileSync('service','utf8') === 'active' ? 'activeState\tactive\nmainPid\t101' : 'activeState\tinactive\nsafe\tyes');
else if (process.argv[2] === 'unit-binding') console.log('exists\tyes');
else if (process.argv[2] === 'pid') console.log('state\tgone');
else if (process.argv[2] === 'heartbeat') console.log('state\tok');
"#);
        f.file("systemctl", r#"#!/bin/sh
set -eu
printf '%s\n' "$*" >> calls
case "$2" in
  --no-block) test "$3" = restart && test "$4" = dsh-assistant-reconcile.service; touch queued;;
  start) "$TEST_CLI" __upgrade-admit; printf active > service;;
  stop) printf inactive > service;;
esac
"#);
        for executable in ["dsh", "systemctl"] {
            fs::set_permissions(f.0.join(executable), fs::Permissions::from_mode(0o700)).unwrap();
        }
        let path = std::env::join_paths(std::iter::once(f.0.clone())
            .chain(std::env::split_paths(&std::env::var_os("PATH").unwrap()))).unwrap();
        let cli = || {
            let mut c = f.cli();
            c.env("XDG_CONFIG_HOME", &cfg).env("TEST_CLI", env!("CARGO_BIN_EXE_dsh-assistant"))
                .env("DSH_ASSISTANT_UPGRADE_FROM_BIN", f.0.join("dsh"))
                .env("DSH_ASSISTANT_UPGRADE_FROM_VERSION", "v1")
                .env("WAS_RUNNING", if scenario == "originally-stopped" { "no" } else { "yes" })
                .env("PATH", &path);
            c
        };
        let mut worker = cli().env("DSH_ASSISTANT_UPGRADE_LOG", "original-request.log")
            .args(["upgrade", "--maintenance"]).stdout(Stdio::null()).stderr(Stdio::null()).spawn().unwrap();
        wait_file(&f.0.join("queued"));
        let mut guard = cli().env("DSH_ASSISTANT_AUTO_RECOVER", "1").args(["upgrade", "--recover"])
            .stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().unwrap();
        wait_file(&f.0.join("protected"));
        assert!(guard.try_wait().unwrap().is_none(), "must wait for live worker lock");
        // Simulate stale permit files from a previous boot and a dead helper on this boot.
        fs::write(journal.join("allow-start-prior-boot"), "").unwrap();
        let boot = fs::read_to_string("/proc/sys/kernel/random/boot_id").unwrap();
        fs::write(journal.join(format!("allow-start-{}", boot.trim())), "").unwrap();
        assert!(!cli().arg("__upgrade-admit").status().unwrap().success(), "no unverified boot");
        if scenario == "operator-stop" {
            assert_success(cli().args(["service", "stop"]).output().unwrap());
            assert!(journal.join("operator-stop").exists());
        }
        if scenario == "wrong-dsh" { f.file("version", "v2"); }
        f.file("interrupt", "worker exits");
        assert!(!worker.wait().unwrap().success());
        let result = guard.wait_with_output().unwrap();
        if scenario == "wrong-dsh" {
            assert!(!result.status.success());
            assert!(journal.exists());
            assert_eq!(read_upgrade_result(&f)["status"], "failed");
            assert_eq!(read_upgrade_result(&f)["logPath"], "original-request.log");
            assert_eq!(fs::read_to_string(f.0.join("service")).unwrap(), "inactive");
            // No package manager or automatic retries: repair the pin then use the public entry point.
            f.file("version", "v1");
            assert_success(cli().args(["upgrade", "--recover"]).output().unwrap());
        } else { assert_success(result); }
        assert!(!journal.exists());
        assert_eq!(read_upgrade_result(&f)["status"], "rolled_back");
        assert_eq!(read_upgrade_result(&f)["logPath"], "original-request.log");
        assert_eq!(fs::read_to_string(home.join("profiles/assistant/package.json")).unwrap(), "previous-profile");
        assert_eq!(fs::read_to_string(f.0.join("service")).unwrap(),
            if matches!(scenario, "resume" | "wrong-dsh") { "active" } else { "inactive" });
        assert!(!fs::read_to_string(f.0.join("calls")).unwrap().contains("reset-failed"));
    }
}

/// Start at the actual check/confirm entry points against local Git and a private
/// relay. The only fakes are systemd, DSH and the platform-neutral gateway.
#[test]
fn channel_online_upgrade_keeps_ingress_and_requires_all_accounts() {
    for scenario in ["commit", "rollback", "recover", "recover-active", "old-restarted"] {
        let f=Fixture::new(&format!("relay-{}-{scenario}",std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        let repo=f.0.join("source"); let home=f.0.join("assistant data"); let cache=home.join("repo");
        let capability = "export const DEVICE_GATE_VERSION = 1;\n";
        if scenario == "rollback" {
            f.file("assistant data/channels/device-required.json", r#"{"version":1}"#);
            f.file("source/packages/channel-core/src/device-mode.js", capability);
            f.file("strict-owner", "active");
        }
        f.file("source/deploy/install.sh", "");f.file("source/deploy/bin/doctor.sh", "");
        f.file("source/deploy/gen-preset.mjs","const BASELINE_VERSION = '1.0.0';\n");
        f.file("source/deploy/plugin-catalog.json",r#"{"slots":[{"name":"@junjiangao/channel-core"}]}"#);
        f.file("source/packages/channel-core/package.json",r#"{"name":"@junjiangao/channel-core","exports":{".":"./entry.js"},"dshAssistant":{"gatewayWorkerProtocol":1,"gatewayWorkerEntry":"./worker.js"}}"#);
        f.file("source/packages/channel-core/entry.js","export { createGatewayWorker } from './worker.js'; throw Error('smoke must never execute the candidate');");
        f.file("source/packages/channel-core/worker.js","export function createGatewayWorker() {}");
        f.file("source/deploy/upgrade.sh",r#"
set -eu
case " $* " in *' --dry-run '*)
  version=1.0.0
  if [ -f "$FIXTURE/mismatched" ]; then version=0.9.0; fi
  printf 'upgrade: probe-v1\t%s\t1.0.0\tnpm\t1\n' "$version"; exit 0;; esac
repo=$(cd "$(dirname "$0")/.." && pwd -P)
export DSH_ASSISTANT_UPGRADE_FROM_BIN="$DSH_BIN" DSH_ASSISTANT_UPGRADE_FROM_VERSION=1.0.0
"$DSH_ASSISTANT_UPGRADE_PROBE" __upgrade-checkpoint "$repo" "$ASSISTANT_HOME" "$FIXTURE/unit" yes yes 2
printf 'candidate' > "$ASSISTANT_HOME/profiles/assistant/state"
"$DSH_ASSISTANT_UPGRADE_PROBE" __upgrade-start
"$DSH_ASSISTANT_UPGRADE_PROBE" __upgrade-commit --target-dsh-bin "$DSH_BIN" --target-dsh-version 1.0.0
"#);
        f.file("source/deploy/upgrade-lib.mjs",r#"
import {readFileSync} from 'node:fs';
const pid=Number(readFileSync(process.env.FIXTURE+'/service','utf8'));
switch(process.argv[2]){
case 'unit-state': console.log('activeState\t'+(pid?'active':'inactive')+'\nmainPid\t'+pid+'\ncontrolPid\t0\nsafe\t'+(pid?'no':'yes'));break;
case 'unit-binding':console.log('exists\tyes');break;
case 'heartbeat':console.log('state\tok');break;
case 'pid':console.log('state\tgone');break;
}
"#);
        f.file("unit","old-unit");f.file("service","111");f.file("events","");
        f.file("assistant data/profiles/assistant/state","original");
        write_executable(&f, "bin/dsh", "#!/bin/sh\necho 1.0.0\n");
        write_executable(&f,"bin/systemctl",r#"#!/bin/sh
case "$2" in
stop) echo 0 > "$FIXTURE/service"; echo stop >> "$FIXTURE/events";;
start)
if [ "$(cat "$ASSISTANT_HOME/profiles/assistant/state")" = candidate ]; then n=222; else n=333; fi
echo "$n" > "$FIXTURE/service"; echo "start $n" >> "$FIXTURE/events";;
esac
"#);
        init_git(&repo);
        run_git(&f.0,&["clone","--quiet",repo.to_str().unwrap(),cache.to_str().unwrap()]);
        let original=git_stdout(&cache,&["rev-parse","HEAD"]);
        let real_node=Command::new("node").args(["-p","process.execPath"]).output().unwrap();
        let node=String::from_utf8_lossy(&real_node.stdout);
        let fake=Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/support/upgrade-relay.mjs");
        // Only inject the synthetic RPC for the transition client; the candidate
        // is checked with the real Node permission model and no preload.
        write_executable(&f,"bin/node",&format!("#!/bin/sh\ncase \"$1\" in --input-type=module) exec '{}' --import '{}' \"$@\";; esac\nexec '{}' \"$@\"\n",node.trim(),fake.display(),node.trim()));
        let socket=f.0.join("control.sock");
        let mut paths=vec![f.0.join("bin")]; paths.extend(std::env::split_paths(&std::env::var_os("PATH").unwrap()));
        let call=|args:&[&str]|f.cli().env("PATH",std::env::join_paths(&paths).unwrap())
            .env("DSH_BIN",f.0.join("bin/dsh")).env("FIXTURE",&f.0)
            .env("DSH_ASSISTANT_CHANNEL_GATEWAY_SOCKET",&socket)
            .args(["upgrade","--channel-online","--channel","dev","--repo-url",repo.to_str().unwrap(),"--ref","HEAD"])
            .args(args).output().unwrap();
        let plan=||{
            let output=call(&["--dry-run","--check-target"]);
            let text=String::from_utf8_lossy(&output.stdout).to_string();assert_success(output);
            assert!(text.contains("upgrade: channel-online-ready 1"),"{text}");
            text.lines().find_map(|line|line.strip_prefix("upgrade: target-plan ")).unwrap().to_string()
        };
        let apply=|p:&str|call(&["--maintenance","--sync","--no-upgrade-dsh","--expect-target",p]);
        let p=plan();
        let accepted: serde_json::Value = serde_json::from_str(&p).unwrap();
        assert_eq!(accepted["mode"], "channel-online");
        assert_eq!(accepted["executable"], true);
        let rejected = |reason: &str| {
            let output = call(&["--dry-run","--check-target"]);
            assert!(!output.status.success());
            let text = String::from_utf8_lossy(&output.stdout);
            assert!(!text.contains("channel-online-ready") && !text.contains("control.sock"));
            let json = text.lines().find_map(|line| line.strip_prefix("upgrade: target-plan ")).unwrap();
            let denied: serde_json::Value = serde_json::from_str(json).unwrap();
            assert_eq!(denied["executable"], false);
            assert_eq!(denied["reason"], reason);
            assert!(!apply(json).status.success());
        };
        if scenario == "rollback" {
            f.file("mismatched","old pin");
            rejected("dsh_pin_mismatch");
            fs::remove_file(f.0.join("mismatched")).unwrap();
            f.file("standby","worker not active");
            rejected("worker_inactive");
            fs::remove_file(f.0.join("standby")).unwrap();
        }
        f.file("missing","worker b unavailable");
        rejected("accounts_not_ready");
        assert!(!apply(&p).status.success());
        assert!(fs::read_to_string(f.0.join("events")).unwrap().is_empty());
        fs::remove_file(f.0.join("missing")).unwrap();
        if scenario == "commit" {
            f.file("assistant data/channels/device-required.json", r#"{"version":1}"#);
            rejected("gateway_device_required");
            let legacy = apply(&p);
            assert!(!legacy.status.success());
            assert!(String::from_utf8_lossy(&legacy.stderr).contains("共享入口未启用设备配对"));
            assert!(fs::read_to_string(f.0.join("events")).unwrap().is_empty());
            f.file("strict-owner", "active");
            let old = apply(&p);
            assert!(!old.status.success());
            assert!(String::from_utf8_lossy(&old.stderr).contains("设备配对"));
            assert!(fs::read_to_string(f.0.join("events")).unwrap().is_empty());
            f.file("source/packages/channel-core/src/device-mode.js", capability);
            f.file("assistant data/repo/packages/channel-core/src/device-mode.js", capability);
        }
        // Reject an incompatible older release before any fence/stop.
        let pkg="source/packages/channel-core/package.json";let worker_pkg=fs::read_to_string(f.0.join(pkg)).unwrap();
        f.file(pkg,r#"{"name":"@junjiangao/channel-core","exports":{".":"./entry.js"}}"#);
        commit_all(&repo,"old worker");
        let unsupported=apply(&plan());
        assert!(!unsupported.status.success() && String::from_utf8_lossy(&unsupported.stderr).contains("共享网关 worker"));
        assert!(fs::read_to_string(f.0.join("events")).unwrap().is_empty());
        f.file(pkg,&worker_pkg); f.file("source/new.txt","candidate");commit_all(&repo,"new worker");
        if scenario=="rollback" {f.file("candidate-not-ready","1");}
        if scenario=="recover" {f.file("temporarily-unavailable","relay resume unreachable");}
        if scenario=="recover-active" {f.file("recovering-ledger","1");}
        if scenario=="old-restarted" {f.file("old-worker-restarted","1");}
        let mut output=apply(&plan());
        if scenario=="old-restarted" {
            assert!(!output.status.success());
            assert_eq!(read_upgrade_result(&f)["status"],"failed");
            assert_eq!(fs::read_to_string(f.0.join("events")).unwrap(),"fence worker-111\nresume worker-444\n");
            assert_eq!(git_stdout(&cache,&["rev-parse","HEAD"]),original);
            assert!(!home.join("run/upgrade-transaction").exists());
            continue;
        }
        if scenario.starts_with("recover") {
            assert!(!output.status.success());
            assert_eq!(serde_json::from_str::<serde_json::Value>(
                &fs::read_to_string(home.join("run/upgrade-transaction/state.json")).unwrap()).unwrap()["phase"], "committed");
            let blocked=if scenario=="recover" {"temporarily-unavailable"} else {"recovering-ledger"};
            fs::remove_file(f.0.join(blocked)).unwrap();
            // No original IM environment. Recover the exact relay from journal;
            // do not stop/start a healthy candidate again.
            output=f.cli().env("PATH",std::env::join_paths(&paths).unwrap())
                .env("DSH_BIN",f.0.join("bin/dsh")).env("FIXTURE",&f.0)
                .args(["upgrade","--recover"]).output().unwrap();
        }
        let events=fs::read_to_string(f.0.join("events")).unwrap();
        assert!(events.starts_with("fence worker-111\nstop\nstart 222\n"),"{events}: {}",String::from_utf8_lossy(&output.stderr));
        let result=read_upgrade_result(&f);
        if scenario!="rollback" {assert_success(output);assert_eq!(result["status"],"committed");
            assert!(events.ends_with("resume worker-222\n"),"{events}");
            if scenario=="recover-active" {assert_eq!(events.matches("resume worker-222").count(),1);}}
        else {assert!(!output.status.success());assert_eq!(result["status"],"rolled_back","{result}: {}",String::from_utf8_lossy(&output.stderr));
            assert!(events.ends_with("stop\nstart 333\nresume worker-333\n"),"{events}");
            assert_eq!(git_stdout(&cache,&["rev-parse","HEAD"]),original);}
        assert!(!home.join("run/upgrade-transaction").exists());
    }
}
