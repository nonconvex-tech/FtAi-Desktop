//! Unix socket 服务：单实例、调用方核对、按行收发、闲置退出。只在 macOS 编译。
//!
//! - 单实例：先试连已有 socket，连得上说明已有实例在服务，新的退出；再用文件锁
//!   防两个同时启动互抢。新的退出时不得删掉旧实例的 socket 文件。
//! - socket 文件只给本用户访问（权限位不含组与其他人）。
//! - 调用方核对按服务的 `PeerCheck`：`team` 只认团队签名的对端，`same_user` 只要求同一用户。
//!   没通过的连接收到一行 `peer_rejected` 业务错误后被断开。
//! - 没有任何客户端连着之后，过 `Limits::idle_timeout` 没有新连接就退出，并删掉 socket 文件。
//!   只有真正用过的连接（通过核对、并发过至少一个请求）断开时才重置闲置计时：没通过核对的连接、
//!   新实例启动时的试连（能通过核对，但连上就断、一个请求都不发）不能让服务多活一个闲置时长。
//! - 一行请求超过 `MAX_LINE_BYTES` 就回 -32600 并断开这个连接；读的时候最多读到上限多一点，
//!   不会把一行无限读进内存。
//!
//! 线程模型：`run` 所在的线程只管接受连接与判断退出；每个连接一个线程，按行读、按行回。
//! 多个连接的请求在 `Service` 里排队（全局串行），同一连接的回复天然按请求顺序。客户端断开（哪怕只关了写端）
//! 时，还没投递的那一步不做、也不回：等的那一方超时了、或用户点了停止，照做只会在没人看着时改界面。具体是：
//! - 轮到一个请求时它的客户端已经断开：不执行，一个字节都不回；
//! - 写动作在动手前的等待里（短抢前台前、目标在前台时动真实光标前等用户停手）发现客户端已经断开：不再等，也不回；
//! - 要在前台做的写动作（目标本来就在前台的、要短抢前台的），不论等没等过，准备工作（如提起窗口）之后、
//!   暂扣或直接投递之前的最后一刻再看一次，客户端已经断开就不做了，也不回；
//! - 上面两条都只管这一步还没向目标投递过任何东西的时候。已经投递过一部分的照旧做完、照常回复（回复写不出去
//!   就算了），做到一半停下来比做完更难收拾；读方法、在后台定向投递的动作，开始执行之后对方断开的也照旧做完。
//!
//! 「断开了吗」由 `hung_up` 判（零超时、不消费数据），交给 `Service::handle_line_while`，问几次都不改变连接。
//! 宿主每次调用独占一条连接、停止时丢掉调用就关掉连接，这边据此发现调用方已经走了。
//!
//! 例外是画中画的 `view.stream`（一次请求、多次回复）与 `view.watch`（盯窗口）：每一行都先看
//! 是不是这两个，是就分别交给 `Service::stream_view` / `Service::watch_window`，不经串行锁、不进 `handle_line`。
//! 它们独占这条连接（是第几行都一样）：之后只推帧或等窗口关掉，结束（窗口关掉、取流失败、客户端断开）就关掉连接。

use crate::peer::{self, PeerRejection};
use crate::service::{Peer, Service, ViewSink};
use crate::system::System;
use cu_protocol::{ErrorCode, ErrorData, MAX_LINE_BYTES, PeerCheck, Response, RpcError};
use serde_json::Value;
use std::fs::{File, OpenOptions};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::os::unix::fs::{FileTypeExt, OpenOptionsExt, PermissionsExt};
use std::os::unix::io::AsRawFd;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

/// 接受连接的循环每隔多久醒一次，检查闲置时长与退出标志。只影响退出的及时程度。
const TICK: Duration = Duration::from_millis(100);

/// 收到 SIGTERM / SIGINT 后置位；`run` 看到后走正常的退出清理。
static TERMINATION_REQUESTED: AtomicBool = AtomicBool::new(false);

/// 让 SIGTERM、SIGINT 走正常退出（删 socket、把改过的 AX 开关关回去），而不是直接结束进程。
/// 只在小程序的 `main` 里调用：测试进程里不该改信号处理。
pub fn handle_termination_signals() {
    extern "C" fn on_signal(_signal: libc::c_int) {
        // 信号处理函数里只做原子写，这是异步信号安全的。
        TERMINATION_REQUESTED.store(true, Ordering::SeqCst);
    }
    let handler = on_signal as extern "C" fn(libc::c_int) as libc::sighandler_t;
    // SAFETY: 处理函数只做一次原子写；signal 在 macOS 上是 BSD 语义，处理函数持续有效。
    unsafe {
        libc::signal(libc::SIGTERM, handler);
        libc::signal(libc::SIGINT, handler);
    }
}

#[derive(Debug)]
pub enum BindError {
    /// 已有实例在这个 socket 上服务（或正在启动、持有文件锁）。
    AlreadyRunning,
    Io(io::Error),
}

pub struct Server<S: System> {
    listener: UnixListener,
    socket_path: PathBuf,
    /// 持有期间文件锁一直有效；`Server` 被丢弃（`run` 返回）时文件关闭，锁随之释放；
    /// 进程崩溃时由系统释放。锁文件本身不删：删了会让「打开旧锁文件的进程」与
    /// 「新建锁文件的进程」各自都以为拿到了锁。
    _lock: File,
    service: Arc<Service<S>>,
}

impl<S: System> Server<S> {
    /// 单实例检查并开始监听。返回后客户端即可连上（`run` 之前的连接在队列里等）。
    pub fn bind(socket_path: &Path, service: Service<S>) -> Result<Self, BindError> {
        // 连得上说明已有实例在服务：什么都不动，直接退出。
        if UnixStream::connect(socket_path).is_ok() {
            return Err(BindError::AlreadyRunning);
        }
        // 连不上也可能是另一个实例正在启动（已拿锁、还没绑定），靠文件锁分出先后。
        let lock = acquire_lock(&lock_path(socket_path))?;

        // 拿到锁才确认自己是唯一实例，这时才能清上次崩溃的截图；放在开始监听之前，
        // 客户端连得上时残留已经清完。
        service.clear_stale_screenshots();

        // 拿到锁以后，路径上若还有 socket 文件，就是上一个实例异常退出留下的，删掉重绑。
        // 不是 socket 的文件不碰：那不是我们留下的。
        match std::fs::symlink_metadata(socket_path) {
            Ok(meta) if meta.file_type().is_socket() => {
                std::fs::remove_file(socket_path).map_err(BindError::Io)?;
            }
            Ok(_) => {
                return Err(BindError::Io(io::Error::new(
                    io::ErrorKind::AlreadyExists,
                    "socket 路径上有一个不是 socket 的文件",
                )));
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => return Err(BindError::Io(e)),
        }

        let listener = UnixListener::bind(socket_path).map_err(BindError::Io)?;
        // 只给本用户读写。默认的 socket 目录本身也只给本用户，这里再收一道。
        std::fs::set_permissions(socket_path, std::fs::Permissions::from_mode(0o600))
            .map_err(BindError::Io)?;
        Ok(Server {
            listener,
            socket_path: socket_path.to_path_buf(),
            _lock: lock,
            service: Arc::new(service),
        })
    }

    /// 接受连接并处理请求，直到闲置超时；返回前删掉 socket 文件、释放文件锁。
    pub fn run(self) -> io::Result<()> {
        self.listener.set_nonblocking(true)?;
        let idle_timeout = self.service.idle_timeout();
        let shared = Arc::new(Shared {
            // 从没有客户端连上也算闲置：计时从开始服务算起。
            connections: Mutex::new(Connections {
                pending: 0,
                active: 0,
                idle_since: Instant::now(),
            }),
            stop: AtomicBool::new(false),
        });

        let outcome = loop {
            if TERMINATION_REQUESTED.load(Ordering::SeqCst) {
                log::info!("termination signal received");
                break Ok(());
            }
            if shared.stop.load(Ordering::SeqCst) {
                log::info!("restart required, exiting");
                break Ok(());
            }
            if let Err(e) = wait_readable(&self.listener, TICK) {
                break Err(e);
            }
            self.accept_pending(&shared);
            let idle = {
                let connections = shared.lock();
                connections.pending == 0
                    && connections.active == 0
                    && connections.idle_since.elapsed() >= idle_timeout
            };
            if idle {
                log::info!("idle timeout, exiting");
                break Ok(());
            }
        };

        // 先删 socket 文件再关监听：之后来的客户端直接连不上，而不是连上一个没人接的队列。
        if let Err(e) = std::fs::remove_file(&self.socket_path)
            && e.kind() != io::ErrorKind::NotFound
        {
            log::warn!("failed to remove socket: {e}");
        }
        self.service.cleanup();
        outcome
    }

    /// 把队列里等着的连接都接下来，每个连接起一个线程。
    fn accept_pending(&self, shared: &Arc<Shared>) {
        loop {
            match self.listener.accept() {
                Ok((stream, _)) => {
                    // 监听用的是非阻塞模式，接下来的连接要改回阻塞读写。
                    if let Err(e) = stream.set_nonblocking(false) {
                        log::warn!("failed to configure connection: {e}");
                        continue;
                    }
                    let mut guard = ConnectionGuard::new(Arc::clone(shared));
                    let service = Arc::clone(&self.service);
                    let shared = Arc::clone(shared);
                    thread::spawn(move || {
                        serve_connection(stream, &service, &shared, &mut guard);
                        // guard 在这里（或线程 panic 展开时）丢弃，计数减回去。
                    });
                }
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => return,
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                Err(e) => {
                    // 文件描述符用尽之类的暂时性错误：记一笔，下一轮再接。
                    log::warn!("accept failed: {e}");
                    return;
                }
            }
        }
    }
}

struct Shared {
    connections: Mutex<Connections>,
    /// 某个连接上的请求让服务需要重启（见 `System::needs_restart`）：接受循环看到就退出。
    stop: AtomicBool,
}

impl Shared {
    fn lock(&self) -> std::sync::MutexGuard<'_, Connections> {
        self.connections.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// 连接计数与「最后一个用过的连接断开的时刻」放在同一把锁里，判断闲置时三者一致。
struct Connections {
    /// 接受了、还没核对完的连接。核对期间不闲置退出（免得把刚连上的调用方关在门外），
    /// 但它们断开时不重置闲置计时。
    pending: usize,
    /// 通过核对的连接。
    active: usize,
    idle_since: Instant,
}

/// 一个连接在计数里的登记。连接线程不论正常结束还是 panic，丢弃时都把计数减回去，
/// 不会因为某个连接线程 panic 而永远「有连接」、再也不闲置退出。
struct ConnectionGuard {
    shared: Arc<Shared>,
    authorized: bool,
    /// 发过至少一个请求：只有这样的连接断开时才重置闲置计时（见模块文档）。
    used: bool,
}

impl ConnectionGuard {
    fn new(shared: Arc<Shared>) -> Self {
        shared.lock().pending += 1;
        ConnectionGuard {
            shared,
            authorized: false,
            used: false,
        }
    }

    /// 通过核对：从「核对中」转为「活动」。
    fn authorize(&mut self) {
        let mut connections = self.shared.lock();
        connections.pending -= 1;
        connections.active += 1;
        self.authorized = true;
    }
}

impl Drop for ConnectionGuard {
    fn drop(&mut self) {
        let mut connections = self.shared.lock();
        if !self.authorized {
            connections.pending -= 1;
            return;
        }
        connections.active -= 1;
        if connections.active == 0 && self.used {
            connections.idle_since = Instant::now();
        }
    }
}

/// 处理一个连接：先核对调用方，再按行收发直到对端断开。
fn serve_connection<S: System>(
    stream: UnixStream,
    service: &Service<S>,
    shared: &Shared,
    guard: &mut ConnectionGuard,
) {
    let peer = match authorize(&stream, service.peer_check()) {
        Ok(peer) => peer,
        Err(rejection) => {
            log::warn!("peer rejected: {rejection:?}");
            // 不读对方发来的任何内容：先回一行 peer_rejected，再断开。
            let reply = Response::failure(
                Value::Null,
                RpcError::business(ErrorData::code(ErrorCode::PeerRejected)),
            );
            let mut stream = stream;
            let _ = write_line(&mut stream, &encode(&reply));
            let _ = stream.shutdown(std::net::Shutdown::Both);
            return;
        }
    };

    let mut writer = match stream.try_clone() {
        Ok(writer) => writer,
        Err(e) => {
            log::warn!("failed to clone connection: {e}");
            return;
        }
    };
    guard.authorize();
    let mut reader = BufReader::new(stream);
    let mut buffer = Vec::new();
    loop {
        buffer.clear();
        // 最多读到「上限 + 结尾的 \r\n」：再多就说明这一行超长，不必再往下读。
        let mut bounded = (&mut reader).take(MAX_LINE_BYTES as u64 + 2);
        match bounded.read_until(b'\n', &mut buffer) {
            Ok(0) => return,
            Ok(_) => {}
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => return,
        }
        // 没读到换行却已读满：这一行还没完，超长。读到了换行就看去掉换行后的长度。
        let unfinished = !buffer.ends_with(b"\n") && buffer.len() > MAX_LINE_BYTES;
        if unfinished || trim_line_end(&buffer).len() > MAX_LINE_BYTES {
            log::info!("request line too long; closing connection");
            let reply = Response::failure(
                Value::Null,
                RpcError::invalid_request("request line too long"),
            );
            let _ = write_line(&mut writer, &encode(&reply));
            let _ = writer.shutdown(std::net::Shutdown::Both);
            return;
        }
        let reply = match std::str::from_utf8(trim_line_end(&buffer)) {
            // 空行不算请求，不回复。
            Ok(line) if line.trim().is_empty() => continue,
            Ok(line) => {
                guard.used = true;
                if let Some((method, id, params)) = exclusive_request(line) {
                    // 读端的文件描述符：取流、盯窗口期间不再读请求，只拿它看客户端断没断开。
                    let fd = reader.get_ref().as_raw_fd();
                    let mut sink = ConnectionSink {
                        writer: &mut writer,
                        fd,
                    };
                    if method == cu_protocol::Method::ViewWatch {
                        service.watch_window(id, params, peer, &mut sink);
                    } else {
                        service.stream_view(id, params, peer, &mut sink);
                    }
                    let _ = writer.shutdown(std::net::Shutdown::Both);
                    return;
                }
                // 读下一行时才会发现断开，而这一行还要排队、写动作动手前还可能要等用户停手：轮到它的那一刻、
                // 以及动手前的等待里另外问连接还在不在（见模块说明）。
                let fd = reader.get_ref().as_raw_fd();
                service.handle_line_while(line, peer, &|| !hung_up(fd))
            }
            Err(_) => {
                guard.used = true;
                Some(encode(&Response::failure(
                    Value::Null,
                    RpcError::parse_error("request is not valid UTF-8"),
                )))
            }
        };
        if let Some(reply) = reply
            && write_line(&mut writer, &reply).is_err()
        {
            return;
        }
        if service.needs_restart() {
            // 回完这一个请求就让整个服务退出；对端随后读到断开，下次调用由调用方重新拉起。
            shared.stop.store(true, Ordering::SeqCst);
            let _ = writer.shutdown(std::net::Shutdown::Both);
            return;
        }
    }
}

/// 对端是不是已经不会再发、或已经走了：关了连接，或只关了写端。
///
/// 看 `POLLHUP` 而不是窥一个字节：对端走之前可能还发过别的（同一连接上的后一行请求），窥得到内容不等于还连着。
/// 没断开时缓冲里有没有后一行都不影响。`POLLERR`、`POLLNVAL`（描述符无效）与 `POLLHUP` 一样按断开算；`poll` 本身
/// 出错时按还连着，请求照常执行。
///
/// 只关写端也报 `POLLHUP` 是 macOS 的语义：它的 `poll` 由 kqueue 转换而来，对端只关写端时读端收到 `EV_EOF`，转成
/// `POLLHUP`。Linux 上只关写端报的是 `POLLRDHUP`，要移植到别的系统得改这里。
///
/// `pub` 只为契约测试（`tests/hangup.rs`）：对已关闭的对端判「已断开」，与宿主一侧「丢掉调用即关连接」合起来锁住停止链路。
pub fn hung_up(fd: libc::c_int) -> bool {
    let mut poll = libc::pollfd {
        fd,
        events: libc::POLLIN,
        revents: 0,
    };
    // SAFETY: fd 在这条连接的生命周期内有效；只传一个本地的 pollfd，超时 0 不会等。
    let ready = unsafe { libc::poll(&mut poll, 1, 0) };
    ready > 0 && poll.revents & (libc::POLLHUP | libc::POLLERR | libc::POLLNVAL) != 0
}

/// 这一行是不是要独占连接的请求（`view.stream` 或 `view.watch`）：是的话交回方法、`id` 与参数。
///
/// 只认带 `id` 的请求：通知没人收回复。解析失败、方法名不对的照常交给 `handle_line`，由它按协议回错误。
fn exclusive_request(line: &str) -> Option<(cu_protocol::Method, Value, Option<Value>)> {
    let mut request: Value = serde_json::from_str(line).ok()?;
    let method = request
        .get("method")
        .and_then(Value::as_str)
        .and_then(cu_protocol::Method::parse)
        .filter(|method| {
            matches!(
                method,
                cu_protocol::Method::ViewStream | cu_protocol::Method::ViewWatch
            )
        })?;
    let object = request.as_object_mut()?;
    let id = object.remove("id").filter(|id| !id.is_null())?;
    Some((method, id, object.remove("params")))
}

/// `view.stream` / `view.watch` 接在连接上的输出端。
struct ConnectionSink<'a> {
    writer: &'a mut UnixStream,
    /// 读端的文件描述符（与 `writer` 是同一个 socket）。
    fd: libc::c_int,
}

impl ViewSink for ConnectionSink<'_> {
    fn send(&mut self, line: &str) -> bool {
        write_line(self.writer, line).is_ok()
    }

    /// 窥一个字节、不等：读到 0 是对端关了连接；暂时没有数据（`EAGAIN`）说明连接还在。对端多发了内容也算
    /// 还连着（这条连接之后不再读请求）。其他错误按断开处理。
    fn closed(&self) -> bool {
        let mut byte = 0u8;
        // SAFETY: fd 在这条连接的生命周期内有效；缓冲区是本地的一个字节，MSG_PEEK 不消费数据。
        let read = unsafe {
            libc::recv(
                self.fd,
                (&mut byte as *mut u8).cast(),
                1,
                libc::MSG_PEEK | libc::MSG_DONTWAIT,
            )
        };
        if read > 0 {
            return false;
        }
        if read == 0 {
            return true;
        }
        let error = io::Error::last_os_error();
        !matches!(
            error.kind(),
            io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted
        )
    }
}

fn authorize(stream: &UnixStream, check: PeerCheck) -> Result<Peer, PeerRejection> {
    let (pid, uid) = peer::peer_process(stream).ok_or(PeerRejection::Unknown)?;
    match check {
        PeerCheck::SameUser => {
            // SAFETY: geteuid 无参数、无副作用。
            if uid != unsafe { libc::geteuid() } {
                return Err(PeerRejection::DifferentUser);
            }
        }
        PeerCheck::Team => peer::verify_peer(stream)?,
    }
    Ok(Peer { pid, uid })
}

fn trim_line_end(line: &[u8]) -> &[u8] {
    let line = line.strip_suffix(b"\n").unwrap_or(line);
    line.strip_suffix(b"\r").unwrap_or(line)
}

fn write_line(stream: &mut UnixStream, line: &str) -> io::Result<()> {
    let mut bytes = Vec::with_capacity(line.len() + 1);
    bytes.extend_from_slice(line.as_bytes());
    bytes.push(b'\n');
    stream.write_all(&bytes)?;
    stream.flush()
}

fn encode(response: &Response) -> String {
    // 这里只编码协议层的固定错误，不会失败。
    serde_json::to_string(response).unwrap_or_default()
}

/// 等监听 socket 可读（有连接在等）或超时。被信号打断不算错误。
fn wait_readable(listener: &UnixListener, timeout: Duration) -> io::Result<()> {
    let mut poll_fd = libc::pollfd {
        fd: listener.as_raw_fd(),
        events: libc::POLLIN,
        revents: 0,
    };
    let millis = timeout.as_millis().min(i32::MAX as u128) as libc::c_int;
    // SAFETY: 只传一个指向本地变量的 pollfd，数量为 1。
    let ready = unsafe { libc::poll(&mut poll_fd, 1, millis) };
    if ready < 0 {
        let error = io::Error::last_os_error();
        if error.kind() != io::ErrorKind::Interrupted {
            return Err(error);
        }
    }
    Ok(())
}

/// 锁文件与 socket 放在一起：`<socket>.lock`。
fn lock_path(socket_path: &Path) -> PathBuf {
    let mut path = socket_path.as_os_str().to_owned();
    path.push(".lock");
    PathBuf::from(path)
}

/// 拿独占的文件锁；已被别的实例持有时返回 `AlreadyRunning`。
///
/// 用 `flock`：锁跟着打开的文件走，文件关闭（`Server` 被丢弃）或进程退出（包括崩溃）时释放，
/// 不会留下死锁。
fn acquire_lock(path: &Path) -> Result<File, BindError> {
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .open(path)
        .map_err(BindError::Io)?;
    // SAFETY: fd 来自刚打开的文件，在 file 的生命周期内有效。
    let locked = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
    if locked == 0 {
        return Ok(file);
    }
    let error = io::Error::last_os_error();
    if error.kind() == io::ErrorKind::WouldBlock {
        Err(BindError::AlreadyRunning)
    } else {
        Err(BindError::Io(error))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn shared_idle_since(idle_since: Instant) -> Arc<Shared> {
        Arc::new(Shared {
            connections: Mutex::new(Connections {
                pending: 0,
                active: 0,
                idle_since,
            }),
            stop: AtomicBool::new(false),
        })
    }

    #[test]
    fn 连接线程_panic_时计数也减回去() {
        let shared = shared_idle_since(Instant::now());
        let mut guard = ConnectionGuard::new(Arc::clone(&shared));
        let handle = thread::spawn(move || {
            guard.authorize();
            panic!("连接线程出错");
        });
        assert!(handle.join().is_err());
        let connections = shared.lock();
        assert_eq!((connections.pending, connections.active), (0, 0));
    }

    #[test]
    fn 没用过的连接断开时不重置闲置计时() {
        let long_ago = Instant::now() - Duration::from_secs(600);
        let shared = shared_idle_since(long_ago);

        // 没通过核对的连接。
        drop(ConnectionGuard::new(Arc::clone(&shared)));
        assert_eq!(shared.lock().idle_since, long_ago);

        // 通过核对、但一个请求都没发（新实例的试连就是这样）。
        let mut probe = ConnectionGuard::new(Arc::clone(&shared));
        probe.authorize();
        drop(probe);
        assert_eq!(shared.lock().idle_since, long_ago);

        // 发过请求的连接断开时重置。
        let mut client = ConnectionGuard::new(Arc::clone(&shared));
        client.authorize();
        client.used = true;
        drop(client);
        let connections = shared.lock();
        assert!(connections.idle_since > long_ago);
        assert_eq!((connections.pending, connections.active), (0, 0));
    }
}
