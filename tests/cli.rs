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
fn upgrade_dry_run_reads_npm_pnpm_and_source_without_running_them() {
    for layout in ["npm", "pnpm10", "pnpm11", "source"] {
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
            "pnpm11" => {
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
            _ => {
                write_dsh(&fixture, "source/apps/cli");
                let checkout = fixture.0.join("source");
                init_git(&checkout);
                run_git(
                    &checkout,
                    &[
                        "remote",
                        "add",
                        "origin",
                        "https://github.com/deepseek-ai/deepseek-harness",
                    ],
                );
                run_git(
                    &checkout,
                    &["update-ref", "refs/remotes/origin/master", "HEAD"],
                );
                run_git(&checkout, &["tag", "dsh-v1.0.0"]);
                ("source/apps/cli/lib/bin.js", "source")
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
    for script in ["upgrade.sh", "upgrade-lib.mjs"] {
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
