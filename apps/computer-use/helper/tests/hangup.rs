//! 契约（小程序一侧）：调用方关掉连接后，`server::hung_up` 判「已断开」；连接还开着时判「还连着」。
//!
//! 停止电脑操控时宿主丢掉正在等回复的调用，连接随之关闭（宿主一侧的契约在
//! `apps/rust-host/plugins/computer-use/tests/hangup_contract.rs`）；小程序在等待用户停手时靠这个判断发现
//! 调用方已经走了，放弃还没投递的那一步。两侧各锁一半，合起来就是「宿主停止 → 小程序看到断开」。
//!
//! 同一进程里开一对 Unix socket，不起子进程、不等。
#![cfg(target_os = "macos")]

use cu_helper::server::hung_up;
use std::os::unix::io::AsRawFd;
use std::os::unix::net::UnixStream;

#[test]
fn 对端关掉连接后_判已断开() {
    let (helper_end, caller_end) = UnixStream::pair().unwrap();
    drop(caller_end);

    assert!(hung_up(helper_end.as_raw_fd()), "对端已关：应判已断开");
}

#[test]
fn 对端还开着_判还连着() {
    let (helper_end, caller_end) = UnixStream::pair().unwrap();

    assert!(!hung_up(helper_end.as_raw_fd()), "对端还开着：应判还连着");
    drop(caller_end);
}
