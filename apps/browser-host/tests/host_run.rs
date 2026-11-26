//! 身份核对的时机与失败表现。
//!
//! - ①不通过：根本不去连 socket；
//! - ②不通过：一个字节都不转发（Chrome 发来的数据不写进 socket，socket 里的数据也不写进 stdout）；
//! - ②核对拿到的必须是 `connector` 返回的那一条连接；
//! - 失败表现：退出码非 0、stderr 写明是哪一条没通过、stdout 不写任何内容。
//! 用内存里的一对 socket 和假的 stdin/stdout 断言；真实系统调用留给实机验收。
#![cfg(unix)]

mod common;

use common::{FakeQuery, caller_argument, extension_id_of, frame, signed};
use ftai_browser_host::host_run::{HostFailure, run_host_for_team};
use ftai_browser_host::identity::{self, Signature, SignatureQuery};
use std::io::{self, BufRead, BufReader, Cursor, Read, Write};
use std::net::Shutdown;
use std::os::unix::io::{AsRawFd, RawFd};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const TEST_TEAM_ID: &str = "TESTTEAM01";

/// 正版 Chrome + 正版 FtAi：正式档下两条核对都过。
fn both_valid() -> FakeQuery {
    FakeQuery {
        launcher: signed(identity::CHROME_TEAM_ID, "com.google.Chrome"),
        peer: signed(TEST_TEAM_ID, identity::FTAI_BUNDLE_ID),
    }
}

/// 在独立线程里跑一遍宿主，最多等 5 秒后放弃：
/// 实现若在某一端阻塞住，测试应当失败并说明原因，而不是把整个测试进程挂死。
fn run_host_with_timeout(
    input: impl Read + Send + 'static,
    caller: Option<String>,
    connector: impl FnOnce() -> io::Result<UnixStream> + Send + 'static,
    query: Box<dyn SignatureQuery + Send>,
) -> (Result<(), HostFailure>, Vec<u8>) {
    let (sender, receiver) = mpsc::channel();
    std::thread::spawn(move || {
        let mut stdout = Vec::new();
        let outcome = run_host_for_team(
            input,
            &mut stdout,
            caller.as_deref(),
            connector,
            query.as_ref(),
            Some(TEST_TEAM_ID),
        );
        let _ = sender.send((outcome, stdout));
    });
    match receiver.recv_timeout(Duration::from_secs(5)) {
        Ok(result) => result,
        // 线程没把结果送回来：实现里多半还是 todo!/panic
        Err(mpsc::RecvTimeoutError::Disconnected) => {
            panic!("宿主线程提前结束（实现里多半是 todo!/panic）")
        }
        Err(mpsc::RecvTimeoutError::Timeout) => panic!("宿主 5 秒内没有结束：检查它在哪一端阻塞"),
    }
}

#[test]
fn failing_launcher_check_never_connects_the_socket() {
    let connected = Arc::new(AtomicBool::new(false));
    let mark = Arc::clone(&connected);
    let query = FakeQuery {
        launcher: Signature::Unsigned,
        peer: signed(TEST_TEAM_ID, identity::FTAI_BUNDLE_ID),
    };
    let caller = caller_argument(&extension_id_of("production"));
    let (outcome, stdout) = run_host_with_timeout(
        Cursor::new(frame(b"{\"id\":1}")),
        Some(caller),
        move || {
            mark.store(true, Ordering::SeqCst);
            UnixStream::pair().map(|(host_side, _other)| host_side)
        },
        Box::new(query),
    );
    assert!(matches!(
        outcome,
        Err(HostFailure::Launcher(
            identity::VerifyFailure::LauncherNotGoogleChrome
        ))
    ));
    assert!(
        !connected.load(Ordering::SeqCst),
        "①不通过时根本不该去连 socket"
    );
    assert!(stdout.is_empty(), "stdout 专门留给 Native Messaging");
}

#[test]
fn failing_peer_check_forwards_not_a_single_byte() {
    let (host_side, mut peer_side) = UnixStream::pair().expect("内存里的 socket 对");
    // socket 里先放一条 FtAi 发来的数据：②不通过时它不该被写进 stdout
    peer_side.write_all(b"{\"id\":2}\n").expect("写入 socket");
    let query = FakeQuery {
        launcher: signed(identity::CHROME_TEAM_ID, "com.google.Chrome"),
        peer: Signature::Unsigned,
    };
    let caller = caller_argument(&extension_id_of("production"));
    let (outcome, stdout) = run_host_with_timeout(
        Cursor::new(frame(b"{\"id\":1}")),
        Some(caller),
        move || Ok(host_side),
        Box::new(query),
    );
    assert!(matches!(
        outcome,
        Err(HostFailure::Peer(identity::VerifyFailure::PeerNotFtAi))
    ));
    assert!(
        stdout.is_empty(),
        "②不通过时 socket 里的数据不许写进 stdout"
    );
    // Chrome 发来的数据同样不许写进 socket：这一端一个字节都读不到。
    // ②不通过时 run_host 直接返回错误、连接随之释放，所以对端读到的大多是 Ok(0)（连接已关闭）；
    // 极少数情况下读的时机更早，拿到的是 WouldBlock（暂时没数据）。两种都表示「没有转发」。
    // 不要求「不通过就断开连接」，所以这里不锁具体是哪一种，只锁「读到 0 个字节」。
    peer_side.set_nonblocking(true).expect("设置非阻塞");
    let mut buffer = [0u8; 32];
    match peer_side.read(&mut buffer) {
        Ok(0) => {}
        Err(error) if error.kind() == io::ErrorKind::WouldBlock => {}
        other => panic!("②不通过时一个字节都不许转发，实际读到：{other:?}"),
    }
}

#[test]
fn dev_channel_skips_both_checks_and_still_forwards_chrome_traffic() {
    let (host_side, peer_side) = UnixStream::pair().expect("内存里的 socket 对");
    // 开发档：两条签名都对不上也必须照常连上（核对整条跳过）
    let query = FakeQuery {
        launcher: Signature::Unsigned,
        peer: Signature::Unsigned,
    };
    let caller = caller_argument(&extension_id_of("dev"));
    let (outcome, _) = run_host_with_timeout(
        Cursor::new(frame(b"{\"id\":1}")),
        Some(caller),
        move || Ok(host_side),
        Box::new(query),
    );
    assert!(outcome.is_ok(), "开发档必须照常连上并转发：{outcome:?}");
    let mut reader = BufReader::new(peer_side);
    let mut line = String::new();
    reader
        .read_line(&mut line)
        .expect("读得到转发进 socket 的那一行");
    assert_eq!(line, "{\"id\":1}\n");
}

#[test]
fn production_channel_with_valid_signatures_forwards_both_ways() {
    let (host_side, mut peer_side) = UnixStream::pair().expect("内存里的 socket 对");
    peer_side
        .set_read_timeout(Some(Duration::from_secs(5)))
        .expect("设置读超时");
    peer_side.write_all(b"{\"id\":2}\n").expect("写入 socket");
    peer_side.shutdown(Shutdown::Write).expect("关掉写方向");
    // stdin 一直不 EOF（pipe 的写端留在测试线程里），让 socket→stdout 这个方向先结束
    let (stdin_reader, _stdin_writer) = io::pipe().expect("管道");
    let caller = caller_argument(&extension_id_of("production"));
    let (outcome, stdout) = run_host_with_timeout(
        stdin_reader,
        Some(caller),
        move || Ok(host_side),
        Box::new(both_valid()),
    );
    assert!(outcome.is_ok(), "两条核对都过就该照常转发：{outcome:?}");
    assert_eq!(
        stdout,
        frame(b"{\"id\":2}"),
        "socket 里的一行要变成 stdout 上的一帧"
    );
}

// ---------------------------------------------------------------- 进程级失败表现

/// 探测字节：写进 `peer_signature` 收到的连接，测试从另一条（`connector` 连接的对端）读回来。
const PROBE: &[u8] = b"!";

/// 探测用的假查询：记下 `peer_signature` 收到的 socket 的文件描述符，并往这条连接里写一个
/// 探测字节 —— 对端读得到，就说明收到的是同一条连接，而不是另外新建的连接。
struct ProbeQuery {
    launcher: Signature,
    peer: Signature,
    seen_fd: Arc<Mutex<Option<RawFd>>>,
}

impl SignatureQuery for ProbeQuery {
    fn launcher_signature(&self) -> Signature {
        self.launcher.clone()
    }

    fn peer_signature(&self, socket: &UnixStream) -> Signature {
        *self.seen_fd.lock().expect("记录收到的 socket") = Some(socket.as_raw_fd());
        // `&UnixStream` 自己实现了 Write，可以直接往这条连接写。
        let mut borrowed = socket;
        let _ = borrowed.write_all(PROBE);
        self.peer.clone()
    }
}

/// `run_host` 连上 socket 以后，交给 `peer_signature` 的必须是
/// **connector 返回的那个 socket**，不是别的连接 —— 审计令牌只在这条连接上。
///
/// 两条断言：文件描述符与 connector 返回的一致；往收到的句柄写的探测字节，测试手里的对端
/// 读得到。②核对这里故意喂 `Unsigned` 让它不通过，于是不会开始转发，探测字节不会被搬运
/// 线程读走，stdout 也应当是空的。
#[test]
fn peer_signature_gets_exactly_the_socket_connector_returned() {
    let (host_side, mut peer_side) = UnixStream::pair().expect("内存里的 socket 对");
    let connector_fd = host_side.as_raw_fd();
    // 读超时必须在 run_host 之前设好：宿主一结束就把那条连接关掉，对端已关闭时
    // setsockopt(SO_RCVTIMEO) 会以 EINVAL 失败，测试会以无关的理由红。
    peer_side
        .set_read_timeout(Some(Duration::from_secs(5)))
        .expect("设置读超时");
    let seen_fd: Arc<Mutex<Option<RawFd>>> = Arc::new(Mutex::new(None));
    let query = ProbeQuery {
        launcher: signed(identity::CHROME_TEAM_ID, "com.google.Chrome"),
        peer: Signature::Unsigned,
        seen_fd: Arc::clone(&seen_fd),
    };
    let caller = caller_argument(&extension_id_of("production"));
    let (outcome, stdout) = run_host_with_timeout(
        Cursor::new(frame(b"{\"id\":1}")),
        Some(caller),
        move || Ok(host_side),
        Box::new(query),
    );
    assert!(matches!(
        outcome,
        Err(HostFailure::Peer(identity::VerifyFailure::PeerNotFtAi))
    ));
    assert!(stdout.is_empty(), "stdout 专门留给 Native Messaging");
    assert_eq!(
        *seen_fd.lock().expect("读回记录的 socket"),
        Some(connector_fd),
        "peer_signature 收到的必须是 connector 返回的那个 socket"
    );
    // 宿主端已经关闭，但先写进去的探测字节还在接收缓冲里，照样读得到。
    let mut probe = [0u8; PROBE.len()];
    peer_side
        .read_exact(&mut probe)
        .expect("对端读得到探测字节：说明收到的是同一条连接");
    assert_eq!(&probe, PROBE);
}

/// 每次用一个新的空 FtAi home：那里没有 browser-host.sock，不会被真的连接串进来。
fn fresh_ftai_home() -> PathBuf {
    let unique = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("系统时间")
        .as_nanos();
    // 路径必须短：unix socket 的路径上限（SUN_LEN）装不下系统临时目录那一长串
    let home = PathBuf::from("/tmp").join(format!("ftai-host-{}-{unique}", std::process::id()));
    std::fs::create_dir_all(&home).expect("建临时 FtAi home");
    home
}

/// 跑真实的宿主二进制，最多等 10 秒后杀掉：失败表现要在进程一级看。
fn run_binary(caller: &str, home: &Path) -> std::process::Output {
    let mut child = Command::new(env!("CARGO_BIN_EXE_ftai-browser-host"))
        .arg(caller)
        .env("FTAI_HOME", home)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("跑得起来宿主二进制");
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if child.try_wait().expect("等待宿主退出").is_some() {
            return child.wait_with_output().expect("收集宿主输出");
        }
        if Instant::now() > deadline {
            let _ = child.kill();
            panic!("宿主 10 秒内没有退出");
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

/// 进程级失败表现：退出码非 0、stderr 写明是哪一条没通过、stdout 不写任何内容。
/// 开发档调用方不因身份被拒（两条核对整条跳过），正式档调用方必须被拒（拉起它的不是正版 Chrome）。
#[test]
fn process_level_failure_reporting() {
    let home = fresh_ftai_home();

    let dev = run_binary(&caller_argument(&extension_id_of("dev")), &home);
    let dev_stderr = String::from_utf8_lossy(&dev.stderr);
    for reason in [
        identity::VerifyFailure::LauncherNotGoogleChrome.reason(),
        identity::VerifyFailure::PeerNotFtAi.reason(),
    ] {
        assert!(
            !dev_stderr.contains(reason),
            "开发档两条核对都跳过，不该以 {reason} 拒绝：{dev_stderr}"
        );
    }
    assert!(
        dev.stdout.is_empty(),
        "stdout 专门留给 Native Messaging，一个字节都不许写"
    );

    let production = run_binary(&caller_argument(&extension_id_of("production")), &home);
    assert!(!production.status.success(), "被拒绝时退出码必须非 0");
    assert!(
        production.stdout.is_empty(),
        "stdout 专门留给 Native Messaging，失败时不许写任何内容"
    );
    let production_stderr = String::from_utf8_lossy(&production.stderr);
    assert!(
        production_stderr.contains(identity::VerifyFailure::LauncherNotGoogleChrome.reason()),
        "stderr 必须写明是哪一条没通过，实际是：{production_stderr}"
    );

    let _ = std::fs::remove_dir_all(&home);
}
