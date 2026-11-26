//! 测试共用：临时目录里的真实仓库。
#![allow(dead_code)]

use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

use ftai_plugin_workspace_changes::git::{GitLimits, GitRunner};

pub fn temp_dir() -> (tempfile::TempDir, PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let path = dunce::canonicalize(dir.path()).unwrap();
    (dir, path)
}

/// 执行 git 并要求成功；身份与签名写在命令行上，不依赖本机全局配置。
pub fn git(dir: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .args([
            "-c",
            "user.name=Tester",
            "-c",
            "user.email=test@example.com",
            "-c",
            "commit.gpgsign=false",
            "-c",
            "core.autocrlf=false",
        ])
        .args(args)
        .current_dir(dir)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout).into_owned()
}

pub fn try_git(dir: &Path, args: &[&str]) -> bool {
    Command::new("git")
        .args([
            "-c",
            "user.name=Tester",
            "-c",
            "user.email=test@example.com",
            "-c",
            "commit.gpgsign=false",
        ])
        .args(args)
        .current_dir(dir)
        .output()
        .unwrap()
        .status
        .success()
}

pub fn runner(timeout: Duration, output_max_bytes: usize) -> GitRunner {
    GitRunner::new(
        PathBuf::from("git"),
        GitLimits {
            timeout,
            output_max_bytes,
        },
    )
}

pub fn default_runner() -> GitRunner {
    runner(Duration::from_secs(30), 1024 * 1024)
}
