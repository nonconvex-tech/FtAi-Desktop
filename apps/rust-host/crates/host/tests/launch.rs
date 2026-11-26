//! 拉起（src/launch.rs）：拉起的进程转交完 `ready` 就退出，它的 stdout、stderr 随之读到结尾，常驻的宿主不攥着拉起者那一边的
//! 管道（Windows 上子进程会继承全部可继承的句柄，没按句柄清单起时宿主会一直攥着）。用 `--stop` 收尾，各平台都跑。

use std::io::Read;
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::Duration;

#[test]
fn the_host_does_not_hold_the_launchers_pipes() {
    let home = tempfile::tempdir().unwrap();
    let command = || {
        let mut command = Command::new(env!("CARGO_BIN_EXE_ftai-rust-host"));
        command
            .current_dir(home.path())
            .env("HOME", home.path())
            .env("FTAI_HOST_HOME", home.path().join("host"))
            .env("FTAI_HOME", home.path().join("ftai"))
            .env("FTAI_DEV_FILE_CREDENTIALS", "1")
            .stdin(Stdio::null());
        command
    };
    let mut launcher = command()
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let (mut stdout, mut stderr) = (
        launcher.stdout.take().unwrap(),
        launcher.stderr.take().unwrap(),
    );
    // 在另一个线程里读到结尾：管道被宿主攥着时永远读不完
    let (sender, receiver) = mpsc::channel();
    std::thread::spawn(move || {
        let mut out = String::new();
        let _ = stdout.read_to_string(&mut out);
        let _ = stderr.read_to_end(&mut Vec::new());
        let _ = sender.send(out);
    });
    let read = receiver.recv_timeout(Duration::from_secs(60));
    let status = launcher.wait().unwrap();
    // 先停掉宿主再断言：失败时也不留后台进程
    let stop = command().arg("--stop").output().unwrap();
    let out = read.expect("the launcher's pipes are still open after it exited");
    assert!(status.success(), "{status}");
    assert!(out.contains(r#""type":"ready""#), "{out}");
    let stopped = String::from_utf8_lossy(&stop.stdout);
    assert!(stopped.starts_with("stopped the host"), "{stopped}");
}
