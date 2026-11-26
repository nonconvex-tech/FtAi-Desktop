//! 测试共用：临时目录里的真实仓库，经真实的 git 执行（同 0.12 的测试）。
#![allow(dead_code)]

use std::path::{Path, PathBuf};
use std::process::Command;

use ftai_remote::RemoteError;
use serde_json::Value;

/// 临时目录，取真实路径（避免 macOS 的 /var 别名）；随值释放删除。
pub struct Temp {
    _dir: tempfile::TempDir,
    pub path: PathBuf,
}

impl Temp {
    pub fn join(&self, part: &str) -> PathBuf {
        self.path.join(part)
    }
}

pub fn temp_dir() -> Temp {
    let dir = tempfile::Builder::new()
        .prefix("ftai-git-")
        .tempdir()
        .unwrap();
    let path = dunce::canonicalize(dir.path()).unwrap();
    Temp { _dir: dir, path }
}

/// 执行 git 并要求成功，返回去掉首尾空白的 stdout。
pub fn git(dir: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .args(args)
        .current_dir(dir)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "git {args:?} failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout).trim().to_owned()
}

/// 原始 stdout（不 trim）。
pub fn git_raw(dir: &Path, args: &[&str]) -> Vec<u8> {
    let output = Command::new("git")
        .args(args)
        .current_dir(dir)
        .output()
        .unwrap();
    assert!(output.status.success(), "git {args:?} failed");
    output.stdout
}

/// 在 `repo` 建一个 main 分支的仓库；身份与签名写进仓库配置，提交不依赖本机全局配置。
pub fn init_repo(repo: &Path) {
    std::fs::create_dir_all(repo).unwrap();
    git(repo, &["init", "-q", "--initial-branch=main"]);
    git(repo, &["config", "user.name", "Tester"]);
    git(repo, &["config", "user.email", "test@example.com"]);
    git(repo, &["config", "commit.gpgsign", "false"]);
    git(repo, &["config", "core.autocrlf", "false"]);
}

pub fn write(dir: &Path, path: &str, contents: impl AsRef<[u8]>) {
    std::fs::write(dir.join(path), contents).unwrap();
}

pub fn read(dir: &Path, path: &str) -> String {
    std::fs::read_to_string(dir.join(path)).unwrap()
}

pub fn commit(dir: &Path, message: &str) {
    git(dir, &["commit", "-q", "-m", message]);
}

pub fn commit_all(dir: &Path, message: &str) {
    git(dir, &["add", "-A"]);
    commit(dir, message);
}

/// 断言以给定错误码失败，返回 details。
pub fn failure<T: std::fmt::Debug>(result: Result<T, RemoteError>, code: &str) -> Value {
    let error = result.expect_err(&format!("expected {code}"));
    assert_eq!(error.code, code, "{}", error.message);
    error.details.unwrap_or(Value::Null)
}

/// 不能 trim：每行开头的空格是状态码的一部分。
pub fn status(dir: &Path) -> Vec<String> {
    String::from_utf8_lossy(&git_raw(dir, &["status", "--porcelain"]))
        .split('\n')
        .filter(|line| !line.is_empty())
        .map(str::to_owned)
        .collect()
}

pub fn s(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

/// 以 root 运行时权限位不起作用，读写失败的用例没有意义。
pub fn permissions_enforced() -> bool {
    #[cfg(unix)]
    {
        // SAFETY: geteuid 没有前置条件
        unsafe { libc::geteuid() != 0 }
    }
    #[cfg(not(unix))]
    {
        false
    }
}

#[cfg(unix)]
pub fn chmod(path: &Path, mode: u32) {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
}
