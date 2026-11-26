//! 后台服务（src/daemon.rs）：起真实的宿主可执行文件，测试扮演客户端。不带参数拉起的进程起一个 `--serve` 进程、转交它的
//! `ready` 后退出，宿主是那个 `--serve` 进程（或它交出来的已在跑的宿主）。一个数据目录只有一个宿主，同时拉起的几个客户端连上
//! 同一个；客户端断开后宿主照常运行，只在收到 `shutdown` 时退出；被强杀后下一次拉起换一个新宿主；有效的宿主不会被隐式替换：
//! 启动环境不同照样连上它，另一份安装来拉起只得到 `occupied`，带 `--takeover` 才接管，旧规则的「请退出」被拒绝；可执行文件
//! 被换掉的宿主由下一次拉起催它退出；不响应的宿主被下一次拉起或 `--stop` 强行结束；`--standalone` 的宿主不与后台服务共用数据目录；`--stop` 请宿主退出；
//! `--find` 只看不拉起；分级只数生命周期通道；可执行文件被换掉或删掉时宿主退出。用 `kill` 收尾，只在 Unix 上跑。

#![cfg(unix)]

mod common;

use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Command, ExitStatus, Stdio};
use std::time::{Duration, Instant};

use common::Lifecycle;
use serde_json::{Value, json};

/// 一次拉起：拉起的进程的退出状态与它 stdout 上的第一条消息。
struct Launch {
    status: ExitStatus,
    message: Value,
}

impl Launch {
    fn pid(&self) -> u32 {
        self.message["pid"].as_u64().unwrap() as u32
    }

    fn url(&self) -> &str {
        self.message["url"].as_str().unwrap()
    }
}

/// 测试结束（包括失败）时结束拉起过的宿主：后台服务不会自己退出。只结束仍是本测试的宿主可执行文件的进程，pid 被别的进程
/// 复用了也不误杀。
impl Drop for Launch {
    fn drop(&mut self) {
        if let Some(pid) = self.message["pid"].as_u64().map(|pid| pid as u32)
            && is_host(pid)
        {
            // SAFETY: 只给这个 pid 发信号
            unsafe { libc::kill(pid as i32, libc::SIGKILL) };
        }
    }
}

fn is_host(pid: u32) -> bool {
    Command::new("ps")
        .args(["-o", "command=", "-p", &pid.to_string()])
        .output()
        .is_ok_and(|output| String::from_utf8_lossy(&output.stdout).contains("ftai-rust-host"))
}

fn alive(pid: u32) -> bool {
    // SAFETY: 信号 0 只检查进程在不在
    unsafe { libc::kill(pid as i32, 0) == 0 }
}

/// 等 `pid` 退出，最多 `within`。宿主不是本测试的子进程，退出后由 init 回收。
fn exits_within(pid: u32, within: Duration) -> bool {
    let deadline = Instant::now() + within;
    while alive(pid) {
        if Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    true
}

/// 环境只给这几项，不带进测试进程自己的。
fn host_command(home: &Path) -> Command {
    command_at(Path::new(env!("CARGO_BIN_EXE_ftai-rust-host")), home)
}

/// 同 [`host_command`]，可执行文件在 `executable`。
fn command_at(executable: &Path, home: &Path) -> Command {
    let mut command = Command::new(executable);
    command
        .current_dir(home)
        .env_clear()
        .env("HOME", home)
        .env("PATH", std::env::var_os("PATH").unwrap_or_default())
        .env("FTAI_HOST_HOME", home.join("host"))
        .env("FTAI_HOME", home.join("ftai"))
        .env("FTAI_DEV_FILE_CREDENTIALS", "1")
        .stdin(Stdio::null())
        .stderr(Stdio::null());
    command
}

fn launch_with(home: &Path, args: &[&str], extra_env: &[(&str, &str)]) -> Launch {
    let mut command = host_command(home);
    command.args(args);
    for (name, value) in extra_env {
        command.env(name, value);
    }
    launch_by(command)
}

fn launch_by(mut command: Command) -> Launch {
    command.stdout(Stdio::piped());
    let mut child = command.spawn().unwrap();
    let mut line = String::new();
    BufReader::new(child.stdout.take().unwrap())
        .read_line(&mut line)
        .unwrap();
    let message = serde_json::from_str(&line)
        .unwrap_or_else(|error| panic!("not a host message ({error}): {line:?}"));
    // 拉起的进程转交完 `ready` 就退出，宿主留在后台
    let status = child.wait().unwrap();
    Launch { status, message }
}

fn launch(home: &Path) -> Launch {
    launch_with(home, &[], &[])
}

fn registry_path(home: &Path) -> PathBuf {
    home.join("host").join("daemon").join("host.json")
}

fn registry(home: &Path) -> Option<Value> {
    serde_json::from_slice(&std::fs::read(registry_path(home)).ok()?).ok()
}

#[test]
fn clients_share_one_host_per_data_directory() {
    let home = tempfile::tempdir().unwrap();
    // 同时拉起三个：只有一个 `--serve` 进程成为宿主，另外两个把它交出来
    let launches: Vec<Launch> = std::thread::scope(|scope| {
        let handles: Vec<_> = (0..3)
            .map(|_| scope.spawn(|| launch(home.path())))
            .collect();
        handles
            .into_iter()
            .map(|handle| handle.join().unwrap())
            .collect()
    });
    for launch in &launches {
        assert_eq!(launch.message["type"], "ready", "{}", launch.message);
        assert!(launch.status.success());
    }
    let host = launches[0].pid();
    assert!(launches.iter().all(|launch| launch.pid() == host));
    assert!(
        launches
            .iter()
            .all(|launch| launch.url() == launches[0].url())
    );
    assert!(is_host(host));
    // 登记只给当前用户，写的就是这个宿主
    use std::os::unix::fs::PermissionsExt;
    let mode = |path: &Path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode(&registry_path(home.path())), 0o600);
    assert_eq!(mode(registry_path(home.path()).parent().unwrap()), 0o700);
    let registered = registry(home.path()).unwrap();
    assert_eq!(registered["pid"], host);
    assert!(
        launches[0]
            .url()
            .contains(&format!(":{}/", registered["port"]))
    );
}

#[test]
fn the_host_outlives_its_clients_until_asked_to_shut_down() {
    let home = tempfile::tempdir().unwrap();
    let host = launch(home.path());
    // 宿主离开了拉起者的会话：自成会话与进程组
    let pid = host.pid() as i32;
    // SAFETY: 只读进程的会话与进程组
    unsafe {
        assert_eq!(libc::getsid(pid), pid);
        assert_eq!(libc::getpgid(pid), pid);
    }
    // 客户端连上又断开：宿主照常运行，下一个客户端连上的还是它
    drop(Lifecycle::connect(host.url()));
    std::thread::sleep(Duration::from_millis(300));
    let again = launch(home.path());
    assert_eq!(again.pid(), host.pid());
    // shutdown：宿主退出，登记随之撤掉
    Lifecycle::connect(host.url()).shutdown();
    assert!(exits_within(host.pid(), Duration::from_secs(30)));
    assert!(registry(home.path()).is_none());
}

#[test]
fn a_killed_host_is_replaced_by_the_next_launch() {
    let home = tempfile::tempdir().unwrap();
    let first = launch(home.path());
    // SAFETY: 只给本测试拉起的宿主发信号
    unsafe { libc::kill(first.pid() as i32, libc::SIGKILL) };
    assert!(exits_within(first.pid(), Duration::from_secs(5)));
    // 留下的登记指向已经不在的宿主：下一次拉起拿到锁，自己当宿主
    assert_eq!(registry(home.path()).unwrap()["pid"], first.pid());
    let second = launch(home.path());
    assert_eq!(second.message["type"], "ready", "{}", second.message);
    assert_ne!(second.pid(), first.pid());
    assert!(is_host(second.pid()));
    assert_eq!(registry(home.path()).unwrap()["pid"], second.pid());
}

/// 让宿主不响应：SIGSTOP 暂停它，连接照样进得了内核的队列，却没人答 `/health`，同卡死。
fn freeze(host: &Launch) {
    // SAFETY: 只给本测试拉起的宿主发信号
    unsafe { libc::kill(host.pid() as i32, libc::SIGSTOP) };
}

/// 宿主不响应：下一次拉起在健康检查一直不通过满 10 秒后强行结束它，自己当宿主。
#[test]
fn an_unresponsive_host_is_killed_by_the_next_launch() {
    let home = tempfile::tempdir().unwrap();
    let frozen = launch(home.path());
    freeze(&frozen);
    let started = Instant::now();
    let next = launch(home.path());
    assert_eq!(next.message["type"], "ready", "{}", next.message);
    assert_ne!(next.pid(), frozen.pid());
    assert!(
        started.elapsed() >= Duration::from_secs(10),
        "killed too early: {:?}",
        started.elapsed()
    );
    assert!(exits_within(frozen.pid(), Duration::from_secs(5)));
    assert!(is_host(next.pid()));
    assert_eq!(registry(home.path()).unwrap()["pid"], next.pid());
}

/// `--stop` 遇到不响应的宿主同样强行结束它，并说明是强行结束的。
#[test]
fn stop_kills_an_unresponsive_host() {
    let home = tempfile::tempdir().unwrap();
    let host = launch(home.path());
    freeze(&host);
    let output = host_command(home.path()).arg("--stop").output().unwrap();
    assert!(output.status.success(), "{output:?}");
    let stopped = String::from_utf8(output.stdout).unwrap();
    assert!(
        stopped.starts_with(&format!(
            "killed the unresponsive host (pid {})",
            host.pid()
        )),
        "{stopped}"
    );
    assert!(exits_within(host.pid(), Duration::from_secs(5)));
}

/// 启动环境不算宿主的身份：带着不同的 `FTAI_*` 来拉起，连上的还是在跑的那个。
#[test]
fn a_client_with_another_environment_shares_the_running_host() {
    let home = tempfile::tempdir().unwrap();
    let first = launch(home.path());
    let second = launch_with(home.path(), &[], &[("FTAI_TEST_SWITCH", "on")]);
    assert_eq!(second.message["type"], "ready", "{}", second.message);
    assert_eq!(second.pid(), first.pid());
    assert!(alive(first.pid()));
}

/// 另一份安装：同一个可执行文件在别的目录里的一份。
fn another_installation(home: &Path) -> PathBuf {
    let bin = home.join("another");
    std::fs::create_dir(&bin).unwrap();
    let executable = bin.join("ftai-rust-host");
    std::fs::copy(env!("CARGO_BIN_EXE_ftai-rust-host"), &executable).unwrap();
    executable
}

/// 带令牌给登记里的宿主发一个没有正文的 POST，返回状态码。
fn post(home: &Path, path: &str) -> u16 {
    use std::io::{Read, Write};
    let registry = registry(home).unwrap();
    let mut stream =
        std::net::TcpStream::connect(("127.0.0.1", registry["port"].as_u64().unwrap() as u16))
            .unwrap();
    write!(
        stream,
        "POST {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer {}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        registry["token"].as_str().unwrap()
    )
    .unwrap();
    let mut response = String::new();
    stream.read_to_string(&mut response).unwrap();
    response["HTTP/1.1 ".len()..][..3].parse().unwrap()
}

/// 两份安装共用一个数据目录：后来的那份不动在跑的宿主，只被告知是谁占着；来回拉起多少次都一样，不会互相替换。
#[test]
fn another_installation_does_not_replace_a_valid_host() {
    let home = tempfile::tempdir().unwrap();
    let first = launch(home.path());
    let other = another_installation(home.path());
    // 每次拉起的结果留到测试结束：丢掉它会结束它指向的宿主（Launch 的收尾）
    let mut launches = Vec::new();
    for _ in 0..2 {
        let occupied = launch_by(command_at(&other, home.path()));
        assert!(occupied.status.success());
        assert_eq!(occupied.message["type"], "occupied", "{}", occupied.message);
        assert_eq!(occupied.pid(), first.pid());
        let hosting = std::fs::canonicalize(env!("CARGO_BIN_EXE_ftai-rust-host")).unwrap();
        assert_eq!(occupied.message["executable"], hosting.to_str().unwrap());
        // 原来那份照常连上同一个宿主
        let again = launch(home.path());
        assert_eq!(again.message["type"], "ready", "{}", again.message);
        assert_eq!(again.pid(), first.pid());
        launches.extend([occupied, again]);
    }
    assert!(alive(first.pid()));
    assert_eq!(registry(home.path()).unwrap()["pid"], first.pid());
}

/// 客户端明确要改用这一份安装（`--takeover`）：在跑的宿主退出，这一份的顶上。
#[test]
fn taking_over_replaces_the_host_of_another_installation() {
    let home = tempfile::tempdir().unwrap();
    let old = launch(home.path());
    let other = another_installation(home.path());
    let mut command = command_at(&other, home.path());
    command.arg("--takeover");
    let new = launch_by(command);
    assert_eq!(new.message["type"], "ready", "{}", new.message);
    assert_ne!(new.pid(), old.pid());
    assert!(exits_within(old.pid(), Duration::from_secs(30)));
    assert!(is_host(new.pid()));
    assert_eq!(registry(home.path()).unwrap()["pid"], new.pid());
    // 换过来之后，原来那份成了后来的：同样只被告知占用
    let occupied = launch(home.path());
    assert_eq!(occupied.message["type"], "occupied", "{}", occupied.message);
    assert_eq!(occupied.pid(), new.pid());
}

/// 「你过期了」（`POST /shutdown`，旧规则的拉起者只要构建不同也发它）：有效的宿主拒绝，照常运行；`POST /stop` 才让它退出。
#[test]
fn a_valid_host_refuses_to_be_retired() {
    let home = tempfile::tempdir().unwrap();
    let host = launch(home.path());
    assert_eq!(post(home.path(), "/shutdown"), 409);
    std::thread::sleep(Duration::from_millis(300));
    assert!(alive(host.pid()));
    assert_eq!(registry(home.path()).unwrap()["pid"], host.pid());
    assert_eq!(post(home.path(), "/stop"), 200);
    assert!(exits_within(host.pid(), Duration::from_secs(30)));
}

/// 原地升级：同一路径上的可执行文件换成了新的。下一次拉起不等宿主自己发现（每 10 秒核对一次），当即催它退出、起新的。
#[test]
fn the_next_launch_retires_a_host_whose_executable_was_replaced() {
    let home = tempfile::tempdir().unwrap();
    let executable = another_installation(home.path());
    let old = launch_by(command_at(&executable, home.path()));
    assert_eq!(old.message["type"], "ready", "{}", old.message);
    let replacement = executable.with_extension("new");
    std::fs::copy(env!("CARGO_BIN_EXE_ftai-rust-host"), &replacement).unwrap();
    std::fs::rename(&replacement, &executable).unwrap();
    let started = Instant::now();
    let new = launch_by(command_at(&executable, home.path()));
    assert_eq!(new.message["type"], "ready", "{}", new.message);
    assert_ne!(new.pid(), old.pid());
    assert!(
        started.elapsed() < Duration::from_secs(8),
        "{:?}",
        started.elapsed()
    );
    assert!(!alive(old.pid()));
    assert_eq!(registry(home.path()).unwrap()["pid"], new.pid());
}

#[test]
fn a_standalone_host_does_not_share_the_data_directory() {
    let home = tempfile::tempdir().unwrap();
    let daemon = launch(home.path());
    let standalone = launch_with(home.path(), &["--standalone"], &[]);
    assert_eq!(
        standalone.message["type"], "fatal",
        "{}",
        standalone.message
    );
    assert!(!standalone.status.success());
    // 后台服务不受影响
    assert!(alive(daemon.pid()));
    assert_eq!(registry(home.path()).unwrap()["pid"], daemon.pid());
}

#[test]
fn stop_asks_the_host_to_exit() {
    let home = tempfile::tempdir().unwrap();
    let stop = || {
        let output = host_command(home.path()).arg("--stop").output().unwrap();
        assert!(output.status.success(), "{output:?}");
        String::from_utf8(output.stdout).unwrap()
    };
    let host = launch(home.path());
    let stopped = stop();
    assert!(
        stopped.contains(&format!("pid {}", host.pid())),
        "{stopped}"
    );
    assert!(!alive(host.pid()));
    assert!(registry(home.path()).is_none());
    // 没有宿主在跑时什么也不做
    assert!(stop().starts_with("no host is running"));
}

/// `--find` 只看不动：没有宿主时说没有、不拉起；有时交出同一个宿主；另一份安装的占着时说是谁，不动它。
#[test]
fn find_reports_the_host_without_launching_one() {
    let home = tempfile::tempdir().unwrap();
    let find = |command: Command| {
        let mut command = command;
        command.arg("--find");
        let found = launch_by(command);
        assert!(found.status.success());
        found
    };
    let none = find(host_command(home.path()));
    assert_eq!(none.message["type"], "not-running", "{}", none.message);
    assert!(registry(home.path()).is_none());

    let host = launch(home.path());
    let found = find(host_command(home.path()));
    assert_eq!(found.message["type"], "ready", "{}", found.message);
    assert_eq!(found.url(), host.url());
    let other = another_installation(home.path());
    let occupied = find(command_at(&other, home.path()));
    assert_eq!(occupied.message["type"], "occupied", "{}", occupied.message);
    assert_eq!(occupied.pid(), host.pid());
    assert!(alive(host.pid()));
}

/// 去掉 `host.status` 里随平台的 `commandSandbox`（核对它是这个平台可能的取值）再比其余的：Linux 上看有没有能用的 bwrap。
fn tier_of(mut status: Value) -> Value {
    let sandbox = status
        .as_object_mut()
        .unwrap()
        .remove("commandSandbox")
        .unwrap();
    let possible: &[&str] = if cfg!(target_os = "macos") {
        &["ready"]
    } else if cfg!(windows) {
        &["unsupported"]
    } else {
        &["ready", "missing", "unusable"]
    };
    assert!(possible.contains(&sandbox.as_str().unwrap()), "{sandbox}");
    status
}

/// 等 `host.status` 满足条件，最多 10 秒。
fn status_until(host: &Launch, wanted: impl Fn(&Value) -> bool) -> Value {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let status = common::call(host.url(), "host.status", json!(null));
        if wanted(&status) || Instant::now() >= deadline {
            return status;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// 分级（src/tier.rs）只数生命周期通道：没有客户端时空闲，连上时 attended，都断开后回到空闲；宿主协议的连接（这里读状态用的）
/// 不算。
#[test]
fn the_tier_follows_the_lifecycle_channels() {
    let home = tempfile::tempdir().unwrap();
    let host = launch(home.path());
    assert_eq!(
        tier_of(common::call(host.url(), "host.status", json!(null))),
        json!({ "tier": "idle", "clients": 0 })
    );
    let first = Lifecycle::connect(host.url());
    let second = Lifecycle::connect(host.url());
    let status = status_until(&host, |status| status["clients"] == 2);
    assert_eq!(tier_of(status), json!({ "tier": "attended", "clients": 2 }));
    drop(first);
    let status = status_until(&host, |status| status["clients"] == 1);
    assert_eq!(status["tier"], "attended");
    drop(second);
    let status = status_until(&host, |status| status["tier"] == "idle");
    assert_eq!(tier_of(status), json!({ "tier": "idle", "clients": 0 }));
}

/// 订阅着 `host.attend`（`ftai run` 在跑时）也是 attended，但不算生命周期通道的客户端；连接断开就放下，回到空闲。
#[test]
fn attending_over_the_host_protocol_keeps_the_host_attended() {
    let home = tempfile::tempdir().unwrap();
    let host = launch(home.path());
    let (mut socket, _) = tungstenite::connect(host.url()).unwrap();
    let frame = json!({ "id": 1, "method": "host.attend", "params": null }).to_string();
    socket.send(tungstenite::Message::text(frame)).unwrap();
    let first = loop {
        if let tungstenite::Message::Text(text) = socket.read().unwrap() {
            break serde_json::from_str::<Value>(&text).unwrap();
        }
    };
    assert_eq!(first, json!({ "id": 1, "item": null }));
    let status = status_until(&host, |status| status["tier"] == "attended");
    assert_eq!(tier_of(status), json!({ "tier": "attended", "clients": 0 }));
    drop(socket);
    let status = status_until(&host, |status| status["tier"] == "idle");
    assert_eq!(tier_of(status), json!({ "tier": "idle", "clients": 0 }));
}

/// 宿主的可执行文件被换掉（装了更新、拖入新版、重新编译）：后台服务在下一次核对时（每 10 秒）开始退出，撤掉登记；没有轮次在跑，
/// 随即退出。
#[test]
fn a_daemon_exits_when_its_executable_is_replaced() {
    exits_when_the_executable_goes(|executable| {
        // 同一路径换成另一个文件（新的 inode），同装更新整包换掉
        let replacement = executable.with_extension("new");
        std::fs::copy(env!("CARGO_BIN_EXE_ftai-rust-host"), &replacement).unwrap();
        std::fs::rename(&replacement, executable).unwrap();
    });
}

/// 可执行文件被删掉（macOS 上把应用拖进废纸篓）：同样退出，不在后台跑到注销或重启。
#[test]
fn a_daemon_exits_when_its_executable_is_deleted() {
    exits_when_the_executable_goes(|executable| std::fs::remove_file(executable).unwrap());
}

/// 从临时目录里的一份可执行文件起后台服务，`change` 改动它之后宿主应在 30 秒内退出、撤掉登记。
fn exits_when_the_executable_goes(change: impl FnOnce(&Path)) {
    let home = tempfile::tempdir().unwrap();
    let bin = home.path().join("bin");
    std::fs::create_dir(&bin).unwrap();
    let executable = bin.join("ftai-rust-host");
    std::fs::copy(env!("CARGO_BIN_EXE_ftai-rust-host"), &executable).unwrap();
    let launched = launch_by(command_at(&executable, home.path()));
    assert!(launched.status.success());
    assert!(registry(home.path()).is_some());
    std::thread::sleep(Duration::from_secs(1));
    assert!(alive(launched.pid()));
    change(&executable);
    assert!(
        exits_within(launched.pid(), Duration::from_secs(30)),
        "the host kept running after its executable changed"
    );
    assert!(registry(home.path()).is_none());
}
