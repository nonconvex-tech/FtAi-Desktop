//! 正式构建（不带 `dev-peer`）不认 `--socket`、`--idle-secs`。
//! 这两个参数能把小程序引到任意 socket 路径、改掉闲置时长，只给开发版与测试用；
//! 正式构建见到它们就按参数错误退出（退出码 2），不建 socket。
//!
//! 只在不带 `dev-peer` 时编译：Cargo 在同一次运行里按同一组 feature 编译包里的二进制，
//! 所以 `CARGO_BIN_EXE_ftai-computer-use` 在这里一定是正式构建。
//! 运行方式：在 `apps/computer-use/` 里跑不带 `--all-features` 的 `cargo test --workspace`。
#![cfg(all(target_os = "macos", not(feature = "dev-peer")))]

mod common;

use common::socket::*;
use cu_helper::config::default_socket_path;
use std::ffi::OsStr;
use std::process::{Command, ExitStatus, Stdio};
use std::time::Duration;

/// 带参数拉起正式构建，等它退出。`HOME` 指向测试临时目录，万一它没退出而开了日志也不落进开发者目录。
fn run_release(dir: &TempDir, args: &[&OsStr]) -> ExitStatus {
    let mut child = Command::new(env!("CARGO_BIN_EXE_ftai-computer-use"))
        .env("HOME", dir.home())
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("拉起正式构建");
    let mut status = None;
    let exited = wait_until(Duration::from_secs(10), || {
        status = child.try_wait().ok().flatten();
        status.is_some()
    });
    if !exited {
        let _ = child.kill();
        let _ = child.wait();
        panic!("正式构建带着开发版参数没有退出，像是把参数认下了");
    }
    status.expect("已退出")
}

#[test]
fn 正式构建不认_socket_参数() {
    let dir = TempDir::new();
    let socket = dir.socket();
    let status = run_release(&dir, &[OsStr::new("--socket"), socket.as_os_str()]);
    assert_eq!(status.code(), Some(2), "参数错误的退出码为 2：{status}");
    assert!(!socket.exists(), "不得在给定路径上建 socket");
}

#[test]
fn 正式构建不认_idle_secs_参数() {
    let dir = TempDir::new();
    // 没给 --socket：万一参数被认下，它会去绑默认路径。只读检查默认路径，不碰它。
    let default_socket = default_socket_path().expect("取得到默认路径");
    let existed_before = default_socket.exists();
    let status = run_release(&dir, &[OsStr::new("--idle-secs"), OsStr::new("1")]);
    assert_eq!(status.code(), Some(2), "参数错误的退出码为 2：{status}");
    if !existed_before {
        assert!(
            !default_socket.exists(),
            "不得在默认路径上建 socket：{}",
            default_socket.display()
        );
    }
}
