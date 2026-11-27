//! 走真实 Unix socket 的夹具：临时目录、按行收发的客户端、进程内起服务、拉起小程序二进制。
//! 只在 macOS 编译。

use super::FakeSystem;
use cu_helper::config::Limits;
use cu_helper::server::Server;
use cu_helper::service::Service;
use cu_protocol::PeerCheck;
use serde_json::Value;
use std::io::{self, BufRead, BufReader, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

/// 每次读回复最多等多久。服务卡住时让测试失败而不是挂住。
const READ_TIMEOUT: Duration = Duration::from_secs(10);

/// 只有本用户能访问的临时目录，用完删掉。放在系统临时目录下，
/// 保证 socket 路径不超过 macOS 的 104 字节上限。
pub struct TempDir(PathBuf);

impl TempDir {
    pub fn new() -> TempDir {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let n = NEXT.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!("cu-{}-{n}", std::process::id()));
        let _ = std::fs::remove_dir_all(&path);
        std::fs::create_dir_all(&path).expect("建临时目录");
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700))
            .expect("临时目录只给本用户");
        TempDir(path)
    }

    pub fn path(&self) -> &Path {
        &self.0
    }

    /// 给小程序当 `HOME` 的目录：小程序的日志目录由 `HOME` 推出，
    /// 测试拉起的小程序把日志写在这里，不碰开发者自己的 `~/Library/Logs`。
    pub fn home(&self) -> PathBuf {
        let home = self.0.join("home");
        std::fs::create_dir_all(&home).expect("建测试用的 HOME");
        home
    }

    pub fn socket(&self) -> PathBuf {
        let socket = self.0.join("s.sock");
        assert!(
            socket.as_os_str().len() < 104,
            "socket 路径太长：{}",
            socket.display()
        );
        socket
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// 按行收发 JSON-RPC 的客户端。
pub struct Client {
    writer: UnixStream,
    reader: BufReader<UnixStream>,
}

impl Client {
    pub fn connect(path: &Path) -> io::Result<Client> {
        let stream = UnixStream::connect(path)?;
        stream.set_read_timeout(Some(READ_TIMEOUT))?;
        let reader = BufReader::new(stream.try_clone()?);
        Ok(Client {
            writer: stream,
            reader,
        })
    }

    /// 原样写出（调用方自己带换行）；写失败（对端已关）不算错，由后面的读来判断。
    pub fn send_raw(&mut self, text: &str) {
        let _ = self.writer.write_all(text.as_bytes());
        let _ = self.writer.flush();
    }

    /// 读一行回复并解析；超时或连接已断都让测试失败。
    pub fn read_reply(&mut self) -> Value {
        let mut line = String::new();
        let read = self
            .reader
            .read_line(&mut line)
            .unwrap_or_else(|e| panic!("读回复失败：{e}"));
        assert!(read > 0, "连接已断开，没收到回复");
        assert!(line.ends_with('\n'), "回复要以换行结尾：{line:?}");
        super::parse_reply(line.trim_end_matches('\n'))
    }

    pub fn call(&mut self, id: Value, method: &str, params: Option<Value>) -> Value {
        let line = super::request_line(id, method, params);
        self.send_raw(&format!("{line}\n"));
        self.read_reply()
    }

    /// 最多等 `within` 读一行回复：等不到回 `None`（连接还开着、对端没说话）。读完把读超时改回默认。
    pub fn read_reply_within(&mut self, within: Duration) -> Option<Value> {
        self.reader
            .get_ref()
            .set_read_timeout(Some(within))
            .unwrap();
        let mut line = String::new();
        let read = self.reader.read_line(&mut line);
        // 对端回完这一行就关了连接时，macOS 上再设读超时回 EINVAL；之后只会读到 EOF，改不回来也无妨。
        let _ = self.reader.get_ref().set_read_timeout(Some(READ_TIMEOUT));
        match read {
            Ok(0) => panic!("连接已断开"),
            Ok(_) => Some(super::parse_reply(line.trim_end_matches('\n'))),
            Err(error)
                if matches!(
                    error.kind(),
                    io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
                ) =>
            {
                None
            }
            Err(error) => panic!("读回复失败：{error}"),
        }
    }

    /// 对端是否已关闭连接（下一次读到 0 字节）。
    pub fn at_eof(&mut self) -> bool {
        let mut line = String::new();
        matches!(self.reader.read_line(&mut line), Ok(0))
    }
}

/// 在 `within` 内反复检查，条件成立返回 true。
pub fn wait_until(within: Duration, mut condition: impl FnMut() -> bool) -> bool {
    let deadline = Instant::now() + within;
    loop {
        if condition() {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        thread::sleep(Duration::from_millis(20));
    }
}

/// socket 文件的权限位。
pub fn socket_mode(path: &Path) -> u32 {
    std::fs::metadata(path)
        .expect("socket 文件存在")
        .permissions()
        .mode()
        & 0o777
}

// ---------- 进程内起服务 ----------

/// 进程内绑定并在后台线程里跑服务，返回线程句柄（`run` 的结果）。
pub fn start_server(
    system: FakeSystem,
    limits: Limits,
    peer_check: PeerCheck,
    socket: &Path,
) -> JoinHandle<io::Result<()>> {
    let server = match Server::bind(socket, Service::new(system, limits, peer_check)) {
        Ok(server) => server,
        Err(e) => panic!("绑定 {} 失败：{e:?}", socket.display()),
    };
    thread::spawn(move || server.run())
}

/// 等服务线程在 `within` 内结束并取出 `run` 的结果。
pub fn join_within(handle: JoinHandle<io::Result<()>>, within: Duration) -> io::Result<()> {
    assert!(
        wait_until(within, || handle.is_finished()),
        "服务没有在 {within:?} 内退出"
    );
    handle.join().expect("服务线程不得 panic")
}

// ---------- 拉起小程序二进制（dev-peer 构建） ----------

/// 带 `--socket`、`--idle-secs` 拉起的小程序进程；测试结束时结束它。
pub struct HelperProcess {
    child: Child,
}

impl HelperProcess {
    /// socket 用 `dir.socket()`，`HOME` 指向 `dir.home()`。同一个 `dir` 可以拉起多个，
    /// 它们抢的是同一个 socket。
    pub fn spawn(dir: &TempDir, idle_secs: u64) -> HelperProcess {
        let child = Command::new(env!("CARGO_BIN_EXE_ftai-computer-use"))
            .env("HOME", dir.home())
            .arg("--socket")
            .arg(dir.socket())
            .arg("--idle-secs")
            .arg(idle_secs.to_string())
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            // stderr 照常输出：小程序崩溃时的信息直接出现在测试输出里。
            .stderr(Stdio::inherit())
            .spawn()
            .expect("拉起小程序");
        HelperProcess { child }
    }

    pub fn running(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(None))
    }

    /// 发 SIGTERM：走小程序的正常退出，与 `kill`（SIGKILL）不同。
    pub fn terminate(&self) {
        // SAFETY: 只给自己拉起的子进程发信号。
        let sent = unsafe { libc::kill(self.child.id() as libc::pid_t, libc::SIGTERM) };
        assert_eq!(sent, 0, "发不出 SIGTERM");
    }

    pub fn wait_exit(&mut self, within: Duration) -> Option<ExitStatus> {
        let mut status = None;
        wait_until(within, || {
            status = self.child.try_wait().ok().flatten();
            status.is_some()
        });
        status
    }

    /// 等小程序在 socket 上就绪并连上；小程序提前退出时立刻失败，不白等。
    pub fn connect_when_ready(&mut self, socket: &Path) -> Client {
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            if let Ok(client) = Client::connect(socket) {
                return client;
            }
            if let Ok(Some(status)) = self.child.try_wait() {
                panic!("小程序还没就绪就退出了：{status}");
            }
            assert!(Instant::now() < deadline, "小程序 10 秒内没有就绪");
            thread::sleep(Duration::from_millis(20));
        }
    }
}

impl Drop for HelperProcess {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
