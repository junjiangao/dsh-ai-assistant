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
