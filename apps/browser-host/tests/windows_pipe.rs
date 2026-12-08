//! Windows Named Pipe 宿主集成测试：
//! 用真实本机 `CreateNamedPipeW` 服务端验证：
//! - 确定性管道名哈希与 TypeScript 端一致；
//! - ①拉起方核对不通过时不连接管道；
//! - ②对端核对不通过时不转发任何字节，且 `peer_signature` 收到的是当前连接句柄（服务端 PID 为当前测试进程）；
//! - 开发档跳过核对并正常双向转发；
//! - 正式档双端核对通过后全双工双向转发且无死锁。
#![cfg(windows)]

mod common;

use common::{FakeQuery, caller_argument, extension_id_of, frame, signed};
use ftai_browser_host::host_run::{HostFailure, run_host_for_team};
use ftai_browser_host::identity::{
    self, Channel, Counterpart, PeerConnection, Signature, SignatureQuery, VerifyFailure,
};
use ftai_browser_host::pipe_win::PipeStream;
use ftai_browser_host::windows_pipe_name;
use std::io::{self, Cursor, Read, Write};
use std::os::windows::ffi::OsStrExt;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use windows::Win32::Foundation::{
    CloseHandle, ERROR_NO_DATA, ERROR_PIPE_CONNECTED, GetLastError, HANDLE,
};
use windows::Win32::Storage::FileSystem::{
    FlushFileBuffers, PIPE_ACCESS_DUPLEX, ReadFile, WriteFile,
};
use windows::Win32::System::Pipes::{
    ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe, PIPE_READMODE_BYTE, PIPE_TYPE_BYTE,
    PIPE_WAIT,
};
use windows::core::PCWSTR;

const TEST_TEAM_ID: &str = "Test FtAi Corp";

fn unique_pipe_name(label: &str) -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let seq = COUNTER.fetch_add(1, Ordering::Relaxed);
    format!(
        r"\\.\pipe\ftai-browser-host-test-{label}-{}-{seq}",
        std::process::id()
    )
}

struct TestPipeServer {
    handle: HANDLE,
}

unsafe impl Send for TestPipeServer {}

impl TestPipeServer {
    fn create(pipe_name: &str) -> Self {
        let wide: Vec<u16> = std::ffi::OsStr::new(pipe_name)
            .encode_wide()
            .chain(Some(0))
            .collect();
        let handle = unsafe {
            CreateNamedPipeW(
                PCWSTR(wide.as_ptr()),
                PIPE_ACCESS_DUPLEX,
                PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT,
                1,
                64 * 1024,
                64 * 1024,
                0,
                None,
            )
        };
        assert!(!handle.is_invalid(), "CreateNamedPipeW failed");
        Self { handle }
    }

    fn accept(&self) {
        let ok = unsafe { ConnectNamedPipe(self.handle, None) };
        if ok.is_err() {
            let err = unsafe { GetLastError() };
            // 客户端在服务端进入 ConnectNamedPipe 前已连上（ERROR_PIPE_CONNECTED）
            // 或已写完数据并主动关闭句柄（ERROR_NO_DATA，缓冲区数据仍可继续 ReadFile 读取）均属正常时序。
            assert!(
                err == ERROR_PIPE_CONNECTED || err == ERROR_NO_DATA,
                "ConnectNamedPipe failed: {err:?}"
            );
        }
    }

    /// 接受客户端连接；若客户端在 `ConnectNamedPipe` 前已完成连接并主动关管（未写数据），返回 `false`。
    fn accept_allow_early_close(&self) -> bool {
        let ok = unsafe { ConnectNamedPipe(self.handle, None) };
        if ok.is_ok() {
            return true;
        }
        let err = unsafe { GetLastError() };
        if err == ERROR_PIPE_CONNECTED {
            return true;
        }
        if err == ERROR_NO_DATA {
            return false;
        }
        panic!("ConnectNamedPipe failed: {err:?}");
    }

    fn write_all(&self, bytes: &[u8]) {
        let mut written: u32 = 0;
        unsafe { WriteFile(self.handle, Some(bytes), Some(&mut written), None) }
            .expect("server WriteFile");
        assert_eq!(written as usize, bytes.len());
        let _ = unsafe { FlushFileBuffers(self.handle) };
    }

    fn read_available(&self, buf: &mut [u8]) -> usize {
        let mut read: u32 = 0;
        match unsafe { ReadFile(self.handle, Some(buf), Some(&mut read), None) } {
            Ok(()) => read as usize,
            Err(_) => 0,
        }
    }

    fn read_line(&self) -> String {
        let mut collected = Vec::new();
        let mut buf = [0u8; 256];
        while !collected.contains(&b'\n') {
            let n = self.read_available(&mut buf);
            if n == 0 {
                break;
            }
            collected.extend_from_slice(&buf[..n]);
        }
        String::from_utf8_lossy(&collected).into_owned()
    }

    fn disconnect(&self) {
        let _ = unsafe { DisconnectNamedPipe(self.handle) };
    }
}

impl Drop for TestPipeServer {
    fn drop(&mut self) {
        if !self.handle.is_invalid() {
            let _ = unsafe { CloseHandle(self.handle) };
        }
    }
}

fn run_host_with_timeout(
    input: impl Read + Send + 'static,
    caller: Option<String>,
    connector: impl FnOnce() -> io::Result<PeerConnection> + Send + 'static,
    query: Box<dyn SignatureQuery + Send>,
) -> (Result<(), HostFailure>, Vec<u8>) {
    run_host_with_timeout_for_team(input, caller, connector, query, Some(TEST_TEAM_ID))
}

fn run_host_with_timeout_for_team(
    input: impl Read + Send + 'static,
    caller: Option<String>,
    connector: impl FnOnce() -> io::Result<PeerConnection> + Send + 'static,
    query: Box<dyn SignatureQuery + Send>,
    expected_team_id: Option<&'static str>,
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
            expected_team_id,
        );
        let _ = sender.send((outcome, stdout));
    });
    match receiver.recv_timeout(Duration::from_secs(5)) {
        Ok(result) => result,
        Err(mpsc::RecvTimeoutError::Disconnected) => panic!("host thread panicked"),
        Err(mpsc::RecvTimeoutError::Timeout) => {
            panic!("host timed out after 5s (possible pipe deadlock)")
        }
    }
}

#[test]
fn windows_pipe_name_is_deterministic_case_and_slash_insensitive() {
    let a = windows_pipe_name(Path::new(r"C:\Users\Alice\.ftai\browser-host.sock"));
    let b = windows_pipe_name(Path::new("c:/users/alice/.ftai/browser-host.sock"));
    assert_eq!(a, b);
    assert!(a.starts_with(r"\\.\pipe\ftai-browser-host-"));
    assert_eq!(a.len(), r"\\.\pipe\ftai-browser-host-".len() + 16);
    // 已是管道路径的直接规范斜杠返回
    assert_eq!(
        windows_pipe_name(Path::new("//./pipe/custom-pipe")),
        r"\\.\pipe\custom-pipe"
    );
}

#[test]
fn windows_identity_rules_accept_google_chrome_and_ftai_only() {
    let valid_query = FakeQuery {
        launcher: signed("Google LLC", "Chrome.exe"),
        peer: signed(TEST_TEAM_ID, "FtAi Desktop.exe"),
    };
    assert_eq!(
        identity::verify_counterpart_for_team(
            Counterpart::Launcher,
            None,
            &valid_query,
            Some(TEST_TEAM_ID),
        ),
        Ok(())
    );
    assert_eq!(
        identity::channel_for_caller_extension_id(Some(&caller_argument(&extension_id_of("dev")))),
        Channel::Dev
    );
    assert_eq!(
        identity::channel_for_caller_extension_id(Some(&caller_argument(&extension_id_of(
            "production"
        )))),
        Channel::Production
    );

    let bad_launcher = FakeQuery {
        launcher: signed("Other Corp", "chrome.exe"),
        peer: signed(TEST_TEAM_ID, "FtAi Desktop.exe"),
    };
    assert_eq!(
        identity::verify_counterpart_for_team(
            Counterpart::Launcher,
            None,
            &bad_launcher,
            Some(TEST_TEAM_ID),
        ),
        Err(VerifyFailure::LauncherNotGoogleChrome)
    );

    // 未配置编译期签名主体时 FTAI_TEAM_ID 必须默认 None（fail-closed，与 macOS 语义一致）。
    assert_eq!(
        identity::FTAI_TEAM_ID,
        option_env!("FTAI_WINDOWS_SIGNING_SUBJECT").filter(|subject| !subject.is_empty())
    );
}

#[test]
fn peer_fails_closed_when_team_id_is_unconfigured() {
    // 即使两端签名都有效，只要 expected_team_id 为 None，正式档对端核对必须 fail-closed 拒绝且不转发任何字节。
    let pipe_name = unique_pipe_name("team-unconfigured");
    let server = TestPipeServer::create(&pipe_name);
    let server_thread = std::thread::spawn(move || {
        let mut n = 0;
        if server.accept_allow_early_close() {
            let mut buf = [0u8; 64];
            n = server.read_available(&mut buf);
        }
        server.disconnect();
        n
    });

    let valid_query = FakeQuery {
        launcher: signed("Google LLC", "chrome.exe"),
        peer: signed(TEST_TEAM_ID, identity::FTAI_BUNDLE_ID),
    };
    let caller = caller_argument(&extension_id_of("production"));
    let connect_name = pipe_name.clone();
    let (outcome, stdout) = run_host_with_timeout_for_team(
        Cursor::new(frame(b"{\"id\":7}")),
        Some(caller),
        move || PipeStream::connect(&connect_name),
        Box::new(valid_query),
        None,
    );
    assert!(matches!(
        outcome,
        Err(HostFailure::Peer(VerifyFailure::PeerNotFtAi))
    ));
    assert!(stdout.is_empty());
    let received_by_server = server_thread.join().expect("server thread");
    assert_eq!(
        received_by_server, 0,
        "未配置团队 ID 时 fail-closed 拒绝，不许向管道写入任何字节"
    );

    // 直接调用 verify_counterpart_for_team 在 expected_team_id = None 且持真实连接时同样拒绝。
    let pipe_name_direct = unique_pipe_name("team-unconfigured-direct");
    let direct_server = TestPipeServer::create(&pipe_name_direct);
    let (accepted_tx, accepted_rx) = mpsc::channel();
    let direct_thread = std::thread::spawn(move || {
        direct_server.accept();
        let _ = accepted_tx.send(());
        direct_server.disconnect();
    });
    let pipe = PipeStream::connect(&pipe_name_direct).expect("connect direct pipe");
    let direct_query = FakeQuery {
        launcher: signed("Google LLC", "chrome.exe"),
        peer: signed(TEST_TEAM_ID, identity::FTAI_BUNDLE_ID),
    };
    assert_eq!(
        identity::verify_counterpart_for_team(Counterpart::Peer, Some(&pipe), &direct_query, None),
        Err(VerifyFailure::PeerNotFtAi)
    );
    // 等待服务端完成 ConnectNamedPipe 再关闭客户端句柄，避免客户端提前关管触发 ERROR_NO_DATA 竞态。
    accepted_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("server should accept direct pipe");
    drop(pipe);
    direct_thread.join().expect("direct server thread");
}

#[test]
fn failing_launcher_check_never_connects_pipe() {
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
            Err(io::Error::new(io::ErrorKind::Other, "should not connect"))
        },
        Box::new(query),
    );
    assert!(matches!(
        outcome,
        Err(HostFailure::Launcher(
            VerifyFailure::LauncherNotGoogleChrome
        ))
    ));
    assert!(!connected.load(Ordering::SeqCst));
    assert!(stdout.is_empty());
}

#[test]
fn failing_peer_check_receives_connected_pipe_and_forwards_zero_bytes() {
    let pipe_name = unique_pipe_name("peer-fail");
    let server = TestPipeServer::create(&pipe_name);
    let server_thread = std::thread::spawn(move || {
        let mut n = 0;
        if server.accept_allow_early_close() {
            // 服务端主动推一帧测试宿主不会把任何字节转发到 stdout；客户端若已因②核对失败关管则忽略写错。
            let mut written: u32 = 0;
            let _ = unsafe {
                WriteFile(
                    server.handle,
                    Some(b"{\"id\":2}\n"),
                    Some(&mut written),
                    None,
                )
            };
            let mut buf = [0u8; 64];
            n = server.read_available(&mut buf);
        }
        server.disconnect();
        n
    });

    struct PidProbeQuery {
        seen_pid: Arc<Mutex<Option<u32>>>,
    }
    impl SignatureQuery for PidProbeQuery {
        fn launcher_signature(&self) -> Signature {
            signed("Google LLC", "chrome.exe")
        }
        fn peer_signature(&self, pipe: &PeerConnection) -> Signature {
            *self.seen_pid.lock().unwrap() = pipe.server_pid();
            Signature::Unsigned
        }
    }

    let seen_pid = Arc::new(Mutex::new(None));
    let query = PidProbeQuery {
        seen_pid: Arc::clone(&seen_pid),
    };
    let caller = caller_argument(&extension_id_of("production"));
    let connect_name = pipe_name.clone();
    let (outcome, stdout) = run_host_with_timeout(
        Cursor::new(frame(b"{\"id\":1}")),
        Some(caller),
        move || PipeStream::connect(&connect_name),
        Box::new(query),
    );
    assert!(matches!(
        outcome,
        Err(HostFailure::Peer(VerifyFailure::PeerNotFtAi))
    ));
    assert!(stdout.is_empty());
    assert_eq!(*seen_pid.lock().unwrap(), Some(std::process::id()));
    let received_by_server = server_thread.join().expect("server thread");
    assert_eq!(received_by_server, 0, "②核对不通过时不许向管道写入任何字节");
}

#[test]
fn dev_channel_and_production_channel_forward_both_ways_over_named_pipe() {
    for (channel, query) in [
        (
            "dev",
            FakeQuery {
                launcher: Signature::Unsigned,
                peer: Signature::Unsigned,
            },
        ),
        (
            "production",
            FakeQuery {
                launcher: signed("Google LLC", "chrome.exe"),
                peer: signed(TEST_TEAM_ID, identity::FTAI_BUNDLE_ID),
            },
        ),
    ] {
        let pipe_name = unique_pipe_name(channel);
        let server = TestPipeServer::create(&pipe_name);
        let server_thread = std::thread::spawn(move || {
            server.accept();
            let received = server.read_line();
            server.write_all(b"{\"id\":99,\"ok\":true}\n");
            server.disconnect();
            received
        });

        // stdin 写完一帧后保持不 EOF，等服务端回一帧并断开管道（验证全双工并发读写不死锁）
        let (stdin_reader, mut stdin_writer) = io::pipe().expect("io pipe");
        stdin_writer
            .write_all(&frame(b"{\"id\":1,\"method\":\"ping\"}"))
            .expect("write stdin frame");
        let caller = caller_argument(&extension_id_of(channel));
        let connect_name = pipe_name.clone();
        let (outcome, stdout) = run_host_with_timeout(
            stdin_reader,
            Some(caller),
            move || PipeStream::connect(&connect_name),
            Box::new(query),
        );
        drop(stdin_writer);
        assert!(outcome.is_ok(), "{channel} 转发失败：{outcome:?}");
        assert_eq!(stdout, frame(b"{\"id\":99,\"ok\":true}"));
        let received = server_thread.join().expect("server thread");
        assert_eq!(received, "{\"id\":1,\"method\":\"ping\"}\n");
    }
}

#[test]
fn immediate_stdin_eof_shuts_down_named_pipe_without_deadlock() {
    // 复现并回归：stdin 在主线程进入 ReadFile 之前就结束（Chrome 迅速关闭原生端口而 FtAi 服务端保持管道打开）时，
    // `PipeStream::shutdown()` 必须通过原子关闭闩锁 + CancelIoEx 立刻唤醒读线程，绝不挂死。
    for i in 0..20 {
        let pipe_name = unique_pipe_name(&format!("stdin-eof-{i}"));
        let server = TestPipeServer::create(&pipe_name);
        let (done_tx, done_rx) = mpsc::channel();
        let server_thread = std::thread::spawn(move || {
            server.accept();
            let received = server.read_line();
            // 故意保持服务端管道打开，直到宿主端主动退出，验证不依赖服务端先断连。
            let _ = done_rx.recv_timeout(Duration::from_secs(5));
            server.disconnect();
            received
        });

        let query = FakeQuery {
            launcher: Signature::Unsigned,
            peer: Signature::Unsigned,
        };
        let caller = caller_argument(&extension_id_of("dev"));
        let connect_name = pipe_name.clone();
        let (outcome, _stdout) = run_host_with_timeout(
            Cursor::new(frame(b"{\"id\":42}")),
            Some(caller),
            move || PipeStream::connect(&connect_name),
            Box::new(query),
        );
        let _ = done_tx.send(());
        assert!(
            outcome.is_ok(),
            "第 {i} 次 stdin 立即 EOF 应正常退出：{outcome:?}"
        );
        let received = server_thread.join().expect("server thread");
        assert_eq!(received, "{\"id\":42}\n");
    }
}

#[test]
fn real_authenticode_signature_and_rdn_parsing_work_on_windows() {
    use ftai_browser_host::system_signature_win::{
        is_system_cmd_exe, split_subject_rdn_values, verify_executable_signature,
    };

    // 1. 验证真实带嵌入式 Authenticode 签名的 Windows 可执行文件可被 WinVerifyTrust + CryptQueryObject 正确提取主体。
    let signed_candidates = [
        (r"C:\Program Files\nodejs\node.exe", "node.exe"),
        (
            r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
            "msedge.exe",
        ),
        (
            r"C:\Program Files\Google\Chrome\Application\chrome.exe",
            "chrome.exe",
        ),
    ];
    let mut verified_any = false;
    for (candidate, expected_bundle) in signed_candidates {
        let path = Path::new(candidate);
        if !path.is_file() {
            continue;
        }
        let sig = verify_executable_signature(path);
        match sig {
            Signature::Signed { team_id, bundle_id } => {
                assert_eq!(bundle_id, expected_bundle);
                assert!(!team_id.is_empty(), "{candidate} 提取的签名主体不应为空");
                verified_any = true;
            }
            other => {
                panic!("{candidate} 具备有效嵌入式 Authenticode 签名，预期 Signed，实际 {other:?}")
            }
        }
    }
    assert!(
        verified_any,
        "测试机上至少应存在一个可校验的真实已签名可执行文件"
    );

    // 2. 当前未签名的测试二进制自身应返回 Unsigned。
    let self_exe = std::env::current_exe().expect("current_exe");
    assert_eq!(verify_executable_signature(&self_exe), Signature::Unsigned);

    // 3. X.500 Subject RDN 拆分仅提取 CN/O 属性，兼容引号、逗号、"" 转义与中文主体，并忽略 OU/C 等非主体字段。
    assert_eq!(
        split_subject_rdn_values(r#"CN="Google, Inc.", O="Foo ""Bar"" Corp", OU=Google LLC, C=US"#),
        vec!["Google, Inc.", r#"Foo "Bar" Corp"#]
    );
    assert_eq!(
        split_subject_rdn_values("CN=示例科技有限公司, O=示例科技有限公司, C=CN"),
        vec!["示例科技有限公司", "示例科技有限公司"]
    );

    // 4. 系统 cmd.exe 路径判定：仅认可 %SystemRoot%\System32\cmd.exe 与 SysWOW64\cmd.exe，拒绝伪造路径。
    let windir = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".to_string());
    assert!(is_system_cmd_exe(
        &Path::new(&windir).join("System32").join("cmd.exe")
    ));
    assert!(is_system_cmd_exe(
        &Path::new(&windir).join("SysWOW64").join("cmd.exe")
    ));
    assert!(!is_system_cmd_exe(Path::new(r"C:\Temp\cmd.exe")));
    assert!(!is_system_cmd_exe(Path::new(
        r"C:\Program Files\Google\Chrome\Application\chrome.exe"
    )));
}
