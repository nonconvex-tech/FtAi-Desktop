//! Windows Named Pipe 服务：单实例、调用方核对、按行收发、闲置退出。只在 Windows 编译。
//!
//! 与 macOS 的 `server.rs` 保持一致的契约：
//! - 单实例：用 `<socket_path>.lock` 的独占 `LockFileEx` 锁防并发启动，并先试探 Named Pipe；
//! - 管道安全描述符只允许当前用户 SID 访问，连接后按 `PeerCheck` 校验对端进程身份；
//! - 每个连接独立线程按行收发 JSON-RPC（上限 `MAX_LINE_BYTES`），请求在 `Service` 里全局串行；
//! - 最后一个用过的连接断开后超过 `Limits::idle_timeout` 自动退出，并执行 `service.cleanup()`。

use crate::peer_win::{self, PeerRejection};
use crate::service::{Peer, Service, ViewSink};
use crate::system::System;
use cu_protocol::{
    ErrorCode, ErrorData, MAX_LINE_BYTES, PeerCheck, Response, RpcError, windows_pipe_name,
};
use serde_json::Value;
use std::ffi::OsStr;
use std::fs::{File, OpenOptions};
use std::io::{self, BufRead, BufReader, Read};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::AsRawHandle;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use windows::Win32::Foundation::{
    CloseHandle, ERROR_BROKEN_PIPE, ERROR_IO_PENDING, ERROR_NO_DATA, ERROR_PIPE_CONNECTED,
    ERROR_PIPE_NOT_CONNECTED, HANDLE, HLOCAL, LocalFree, WAIT_OBJECT_0,
};
use windows::Win32::Security::Authorization::ConvertStringSecurityDescriptorToSecurityDescriptorW;
use windows::Win32::Security::{PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES};
use windows::Win32::Storage::FileSystem::{
    FILE_FLAG_FIRST_PIPE_INSTANCE, FILE_FLAG_OVERLAPPED, LOCKFILE_EXCLUSIVE_LOCK,
    LOCKFILE_FAIL_IMMEDIATELY, LockFileEx, PIPE_ACCESS_DUPLEX, ReadFile, WriteFile,
};
use windows::Win32::System::Console::SetConsoleCtrlHandler;
use windows::Win32::System::IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED};
use windows::Win32::System::Pipes::{
    ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe, PIPE_READMODE_BYTE,
    PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE, PIPE_UNLIMITED_INSTANCES, PIPE_WAIT, PeekNamedPipe,
    WaitNamedPipeW,
};
use windows::Win32::System::Threading::{CreateEventW, ResetEvent, WaitForSingleObject};
use windows::core::{BOOL, PCWSTR};

const TICK_MS: u32 = 100;
const SDDL_REVISION_1: u32 = 1;
const PIPE_BUF_SIZE: u32 = 64 * 1024;

static TERMINATION_REQUESTED: AtomicBool = AtomicBool::new(false);

/// 安装控制台/关闭信号处理，让 Ctrl+C / 关机走正常收尾。
pub fn handle_termination_signals() {
    unsafe extern "system" fn on_ctrl(_ctrl_type: u32) -> BOOL {
        TERMINATION_REQUESTED.store(true, Ordering::SeqCst);
        BOOL(1)
    }
    // SAFETY: 回调函数只做原子写，符合 Windows CtrlHandler 要求。
    let _ = unsafe { SetConsoleCtrlHandler(Some(on_ctrl), true) };
}

#[derive(Debug)]
pub enum BindError {
    /// 已有实例在服务（或持有单实例文件锁）。
    AlreadyRunning,
    Io(io::Error),
}

/// 持有尚未交出给 `run()` 循环的首个 Named Pipe 实例句柄，防止 `Server` 提前丢弃时泄漏内核句柄。
struct PipeHandleGuard(Option<HANDLE>);

// SAFETY: Named Pipe 内核句柄可跨线程转移所有权。
unsafe impl Send for PipeHandleGuard {}

impl PipeHandleGuard {
    fn take(&mut self) -> Option<HANDLE> {
        self.0.take()
    }
}

impl Drop for PipeHandleGuard {
    fn drop(&mut self) {
        if let Some(handle) = self.0.take()
            && !handle.is_invalid()
        {
            let _ = unsafe { CloseHandle(handle) };
        }
    }
}

pub struct Server<S: System> {
    pipe_name: String,
    initial_pipe: PipeHandleGuard,
    _lock: File,
    service: Arc<Service<S>>,
}

impl<S: System> Server<S> {
    /// 单实例检查并准备监听。
    pub fn bind(socket_path: &Path, service: Service<S>) -> Result<Self, BindError> {
        let pipe_name = windows_pipe_name(socket_path);
        if pipe_exists(&pipe_name) {
            return Err(BindError::AlreadyRunning);
        }
        if let Some(parent) = socket_path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let lock = acquire_lock(&lock_path(socket_path))?;
        // 首个实例必须携带 `FILE_FLAG_FIRST_PIPE_INSTANCE` 与当前用户独占 ACL，防止恶意进程抢先占坑同名管道。
        let first_pipe = create_pipe_instance(&pipe_name, true).map_err(BindError::Io)?;

        // 拿到独占锁并独占首个管道实例后确认自己是唯一实例，清理上次崩溃遗留的截图。
        service.clear_stale_screenshots();

        Ok(Server {
            pipe_name,
            initial_pipe: PipeHandleGuard(Some(first_pipe)),
            _lock: lock,
            service: Arc::new(service),
        })
    }

    /// 接受连接并处理请求，直到闲置超时、收到终止信号或要求重启。
    pub fn run(mut self) -> io::Result<()> {
        let idle_timeout = self.service.idle_timeout();
        let shared = Arc::new(Shared {
            connections: Mutex::new(Connections {
                pending: 0,
                active: 0,
                idle_since: Instant::now(),
            }),
            stop: AtomicBool::new(false),
        });

        let event =
            unsafe { CreateEventW(None, true, false, PCWSTR::null()) }.map_err(win_err_to_io)?;

        let outcome = loop {
            if should_stop(&shared, idle_timeout) {
                break Ok(());
            }

            let pipe = match self.initial_pipe.take() {
                Some(h) => h,
                None => match create_pipe_instance(&self.pipe_name, false) {
                    Ok(h) => h,
                    Err(e) => break Err(e),
                },
            };

            let _ = unsafe { ResetEvent(event) };
            let mut overlapped = OVERLAPPED {
                hEvent: event,
                ..Default::default()
            };

            let connected = match unsafe { ConnectNamedPipe(pipe, Some(&mut overlapped)) } {
                Ok(()) => true,
                Err(err) => {
                    let code = err.code().0 as u32 & 0xFFFF;
                    if code == ERROR_PIPE_CONNECTED.0 {
                        true
                    } else if code == ERROR_NO_DATA.0 {
                        // 客户端在服务端进入 ConnectNamedPipe 前已连上并主动关闭，直接回收实例进入下一轮监听。
                        false
                    } else if code == ERROR_IO_PENDING.0 {
                        // 轮询等待客户端连上，同时响应退出与闲置超时。
                        let mut got_client = false;
                        loop {
                            let wait = unsafe { WaitForSingleObject(event, TICK_MS) };
                            if wait == WAIT_OBJECT_0 {
                                let mut transferred = 0u32;
                                if unsafe {
                                    GetOverlappedResult(pipe, &overlapped, &mut transferred, false)
                                }
                                .is_ok()
                                {
                                    got_client = true;
                                }
                                break;
                            }
                            if should_stop(&shared, idle_timeout) {
                                let _ = unsafe { CancelIoEx(pipe, Some(&overlapped)) };
                                let mut transferred = 0u32;
                                let _ = unsafe {
                                    GetOverlappedResult(pipe, &overlapped, &mut transferred, true)
                                };
                                break;
                            }
                        }
                        got_client
                    } else {
                        // 不在此处提前 CloseHandle：统一交由下方 `if !connected` 关闭，避免双重关闭句柄。
                        log::warn!("ConnectNamedPipe failed: {err}");
                        thread::sleep(Duration::from_millis(50));
                        false
                    }
                }
            };

            if !connected {
                let _ = unsafe { CloseHandle(pipe) };
                if should_stop(&shared, idle_timeout) {
                    break Ok(());
                }
                continue;
            }

            let mut guard = ConnectionGuard::new(Arc::clone(&shared));
            let service = Arc::clone(&self.service);
            let shared_ref = Arc::clone(&shared);
            let raw_pipe = pipe.0 as usize;
            thread::spawn(move || {
                let handle = HANDLE(raw_pipe as *mut core::ffi::c_void);
                serve_connection(handle, &service, &shared_ref, &mut guard);
            });
        };

        let _ = unsafe { CloseHandle(event) };
        self.service.cleanup();
        outcome
    }
}

fn should_stop(shared: &Shared, idle_timeout: Duration) -> bool {
    if TERMINATION_REQUESTED.load(Ordering::SeqCst) {
        log::info!("termination signal received");
        return true;
    }
    if shared.stop.load(Ordering::SeqCst) {
        log::info!("restart required, exiting");
        return true;
    }
    let connections = shared.lock();
    if connections.pending == 0
        && connections.active == 0
        && connections.idle_since.elapsed() >= idle_timeout
    {
        log::info!("idle timeout, exiting");
        return true;
    }
    false
}

struct Shared {
    connections: Mutex<Connections>,
    stop: AtomicBool,
}

impl Shared {
    fn lock(&self) -> std::sync::MutexGuard<'_, Connections> {
        self.connections.lock().unwrap_or_else(|e| e.into_inner())
    }
}

struct Connections {
    pending: usize,
    active: usize,
    idle_since: Instant,
}

struct ConnectionGuard {
    shared: Arc<Shared>,
    authorized: bool,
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

/// 封装带 `FILE_FLAG_OVERLAPPED` 的 Named Pipe 句柄，提供同步 `Read`/`Write` 实现。
/// Windows 上以 `FILE_FLAG_OVERLAPPED` 打开的句柄不能直接交给 `std::fs::File` 做不带 OVERLAPPED 的读写。
struct OverlappedPipe {
    handle: HANDLE,
    read_event: HANDLE,
    write_event: HANDLE,
}

impl OverlappedPipe {
    fn new(handle: HANDLE) -> io::Result<Self> {
        let read_event = match unsafe { CreateEventW(None, true, false, PCWSTR::null()) } {
            Ok(ev) => ev,
            Err(err) => {
                // 首个事件创建失败时必须回收传入的管道句柄，避免泄漏。
                let _ = unsafe { CloseHandle(handle) };
                return Err(win_err_to_io(err));
            }
        };
        let write_event = match unsafe { CreateEventW(None, true, false, PCWSTR::null()) } {
            Ok(ev) => ev,
            Err(err) => {
                let _ = unsafe { CloseHandle(read_event) };
                let _ = unsafe { CloseHandle(handle) };
                return Err(win_err_to_io(err));
            }
        };
        Ok(Self {
            handle,
            read_event,
            write_event,
        })
    }

    fn write_all_overlapped(&self, mut buf: &[u8]) -> io::Result<()> {
        while !buf.is_empty() {
            let _ = unsafe { ResetEvent(self.write_event) };
            let mut ov = OVERLAPPED {
                hEvent: self.write_event,
                ..Default::default()
            };
            let mut written = 0u32;
            // SAFETY: 重叠 I/O 按 Win32 契约将 lpNumberOfBytesWritten 置为 None，由 GetOverlappedResult 取写入字节数。
            let res = unsafe { WriteFile(self.handle, Some(buf), None, Some(&mut ov)) };
            match res {
                Ok(()) => {
                    unsafe { GetOverlappedResult(self.handle, &ov, &mut written, false) }
                        .map_err(win_err_to_io)?;
                }
                Err(err) => {
                    let code = err.code().0 as u32 & 0xFFFF;
                    if code == ERROR_IO_PENDING.0 {
                        unsafe { GetOverlappedResult(self.handle, &ov, &mut written, true) }
                            .map_err(win_err_to_io)?;
                    } else {
                        return Err(win_err_to_io(err));
                    }
                }
            }
            if written == 0 {
                return Err(io::Error::new(io::ErrorKind::WriteZero, "pipe write zero"));
            }
            buf = &buf[written as usize..];
        }
        // 不调用同步阻塞的 `FlushFileBuffers`：对 Named Pipe 而言它会一直卡到客户端把全部字节读空，
        // 若客户端慢读或挂起会锁死整个服务端线程。
        Ok(())
    }
}

fn is_pipe_eof(code: u32) -> bool {
    code == ERROR_BROKEN_PIPE.0 || code == ERROR_PIPE_NOT_CONNECTED.0 || code == ERROR_NO_DATA.0
}

impl Read for &OverlappedPipe {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        let _ = unsafe { ResetEvent(self.read_event) };
        let mut ov = OVERLAPPED {
            hEvent: self.read_event,
            ..Default::default()
        };
        let mut read = 0u32;
        // SAFETY: 重叠 I/O 按 Win32 契约将 lpNumberOfBytesRead 置为 None，由 GetOverlappedResult 取读取字节数。
        let res = unsafe { ReadFile(self.handle, Some(buf), None, Some(&mut ov)) };
        match res {
            Ok(()) => match unsafe { GetOverlappedResult(self.handle, &ov, &mut read, false) } {
                Ok(()) => Ok(read as usize),
                Err(e) if is_pipe_eof(e.code().0 as u32 & 0xFFFF) => Ok(0),
                Err(e) => Err(win_err_to_io(e)),
            },
            Err(err) => {
                let code = err.code().0 as u32 & 0xFFFF;
                if is_pipe_eof(code) {
                    return Ok(0);
                }
                if code == ERROR_IO_PENDING.0 {
                    match unsafe { GetOverlappedResult(self.handle, &ov, &mut read, true) } {
                        Ok(()) => Ok(read as usize),
                        Err(e) if is_pipe_eof(e.code().0 as u32 & 0xFFFF) => Ok(0),
                        Err(e) => Err(win_err_to_io(e)),
                    }
                } else {
                    Err(win_err_to_io(err))
                }
            }
        }
    }
}

impl Drop for OverlappedPipe {
    fn drop(&mut self) {
        let _ = unsafe { DisconnectNamedPipe(self.handle) };
        let _ = unsafe { CloseHandle(self.handle) };
        let _ = unsafe { CloseHandle(self.read_event) };
        let _ = unsafe { CloseHandle(self.write_event) };
    }
}

fn serve_connection<S: System>(
    pipe: HANDLE,
    service: &Service<S>,
    shared: &Shared,
    guard: &mut ConnectionGuard,
) {
    // 每条连接独立线程入口统一初始化 COM MTA，确保访问缓存 `WinNode` 时线程套间已就绪并在退出时配对释放。
    let _com_guard = match crate::windows::uia::ComGuard::init_mta() {
        Ok(com) => Some(com),
        Err(e) => {
            log::warn!("failed to initialize COM MTA on connection thread: {e:?}");
            None
        }
    };
    let conn = match OverlappedPipe::new(pipe) {
        Ok(c) => c,
        Err(e) => {
            log::warn!("failed to initialize pipe events: {e}");
            return;
        }
    };
    let peer = match authorize(conn.handle, service.peer_check()) {
        Ok(peer) => peer,
        Err(rejection) => {
            log::warn!("peer rejected: {rejection:?}");
            let reply = Response::failure(
                Value::Null,
                RpcError::business(ErrorData::code(ErrorCode::PeerRejected)),
            );
            let _ = write_line(&conn, &encode(&reply));
            return;
        }
    };

    guard.authorize();
    let mut reader = BufReader::new(&conn);
    let mut buffer = Vec::new();
    loop {
        buffer.clear();
        let mut bounded = (&mut reader).take(MAX_LINE_BYTES as u64 + 2);
        match bounded.read_until(b'\n', &mut buffer) {
            Ok(0) => break,
            Ok(_) => {}
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
        let unfinished = !buffer.ends_with(b"\n") && buffer.len() > MAX_LINE_BYTES;
        if unfinished || trim_line_end(&buffer).len() > MAX_LINE_BYTES {
            log::info!("request line too long; closing connection");
            let reply = Response::failure(
                Value::Null,
                RpcError::invalid_request("request line too long"),
            );
            let _ = write_line(&conn, &encode(&reply));
            break;
        }
        let reply = match std::str::from_utf8(trim_line_end(&buffer)) {
            Ok(line) if line.trim().is_empty() => continue,
            Ok(line) => {
                guard.used = true;
                // `view.stream` 与 `view.watch` 独占当前 Named Pipe 连接持续推行，直到窗口关闭或客户端断开。
                if let Some((method, id, params)) = exclusive_request(line) {
                    let mut sink = PipeSink { conn: &conn };
                    if method == cu_protocol::Method::ViewWatch {
                        service.watch_window(id, params, peer, &mut sink);
                    } else {
                        service.stream_view(id, params, peer, &mut sink);
                    }
                    break;
                }
                service.handle_line_while(line, peer, &|| !pipe_closed(conn.handle))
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
            && write_line(&conn, &reply).is_err()
        {
            break;
        }
        if service.needs_restart() {
            shared.stop.store(true, Ordering::SeqCst);
            break;
        }
    }
}

/// 识别独占连接的流式请求（`view.stream` / `view.watch`），行为对齐 `server.rs`。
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

/// 挂在 Named Pipe 上的流式输出端：写行失败或 `PeekNamedPipe` 检测到对端断开时立即终止取流/盯窗。
struct PipeSink<'a> {
    conn: &'a OverlappedPipe,
}

impl ViewSink for PipeSink<'_> {
    fn send(&mut self, line: &str) -> bool {
        write_line(self.conn, line).is_ok()
    }

    fn closed(&self) -> bool {
        pipe_closed(self.conn.handle)
    }
}

/// 通过 `PeekNamedPipe` 非阻塞检查对端是否已断开连接（不消费管道内字节）。
fn pipe_closed(handle: HANDLE) -> bool {
    let mut avail = 0u32;
    // SAFETY: `handle` 在当前连接生命周期内有效，仅查询管道状态。
    unsafe { PeekNamedPipe(handle, None, 0, None, Some(&mut avail), None) }.is_err()
}

fn authorize(pipe: HANDLE, check: PeerCheck) -> Result<Peer, PeerRejection> {
    let pid = match check {
        PeerCheck::SameUser => {
            let pid = peer_win::peer_pid(pipe).ok_or(PeerRejection::Unknown)?;
            peer_win::verify_same_user(pid)?;
            pid
        }
        PeerCheck::Team => peer_win::verify_peer(pipe)?,
    };
    Ok(Peer {
        pid: pid as i32,
        uid: 0,
    })
}

fn trim_line_end(line: &[u8]) -> &[u8] {
    let line = line.strip_suffix(b"\n").unwrap_or(line);
    line.strip_suffix(b"\r").unwrap_or(line)
}

fn write_line(pipe: &OverlappedPipe, line: &str) -> io::Result<()> {
    let mut bytes = Vec::with_capacity(line.len() + 1);
    bytes.extend_from_slice(line.as_bytes());
    bytes.push(b'\n');
    pipe.write_all_overlapped(&bytes)
}

fn encode(response: &Response) -> String {
    serde_json::to_string(response).unwrap_or_default()
}

fn pipe_exists(pipe_name: &str) -> bool {
    let wide = to_wide(pipe_name);
    // SAFETY: WaitNamedPipeW 仅探活（超时 1ms），不建立连接。
    unsafe { WaitNamedPipeW(PCWSTR(wide.as_ptr()), 1) }.as_bool()
}

fn create_pipe_instance(pipe_name: &str, first_instance: bool) -> io::Result<HANDLE> {
    let wide = to_wide(pipe_name);
    // 安全边界 fail-closed：构造不出当前用户独占安全描述符时绝不退回默认 DACL。
    let sddl = peer_win::current_user_sddl().ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::PermissionDenied,
            "failed to build current-user SDDL for named pipe",
        )
    })?;
    let sddl_w = to_wide(&sddl);
    let mut sd = PSECURITY_DESCRIPTOR::default();
    // SAFETY: 将当前用户独占 SDDL 转成二进制安全描述符；成功分配的内存必须在下方 LocalFree 释放。
    unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            PCWSTR(sddl_w.as_ptr()),
            SDDL_REVISION_1,
            &mut sd,
            None,
        )
    }
    .map_err(|err| {
        io::Error::new(
            io::ErrorKind::PermissionDenied,
            format!("failed to convert named pipe SDDL: {err}"),
        )
    })?;
    let sa = SECURITY_ATTRIBUTES {
        nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: sd.0,
        bInheritHandle: BOOL(0),
    };
    let mut open_mode = PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED;
    if first_instance {
        open_mode |= FILE_FLAG_FIRST_PIPE_INSTANCE;
    }
    // SAFETY: wide 为以 NUL 结尾的管道名，sa 生命周期覆盖本次调用。
    let handle = unsafe {
        CreateNamedPipeW(
            PCWSTR(wide.as_ptr()),
            open_mode,
            PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
            PIPE_UNLIMITED_INSTANCES,
            PIPE_BUF_SIZE,
            PIPE_BUF_SIZE,
            0,
            Some(&sa as *const SECURITY_ATTRIBUTES),
        )
    };
    // SAFETY: sd 由 ConvertStringSecurityDescriptorToSecurityDescriptorW 分配。
    let _ = unsafe { LocalFree(Some(HLOCAL(sd.0))) };
    if handle.is_invalid() {
        return Err(io::Error::last_os_error());
    }
    Ok(handle)
}

fn lock_path(socket_path: &Path) -> PathBuf {
    let mut path = socket_path.as_os_str().to_owned();
    path.push(".lock");
    PathBuf::from(path)
}

fn acquire_lock(path: &Path) -> Result<File, BindError> {
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(path)
        .map_err(BindError::Io)?;
    let mut overlapped = OVERLAPPED::default();
    // SAFETY: 独占非阻塞锁定锁文件首字节；进程退出或崩溃时系统自动释放。
    let locked = unsafe {
        LockFileEx(
            HANDLE(file.as_raw_handle()),
            LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY,
            None,
            1,
            0,
            &mut overlapped,
        )
    };
    if locked.is_ok() {
        Ok(file)
    } else {
        Err(BindError::AlreadyRunning)
    }
}

fn to_wide(s: &str) -> Vec<u16> {
    OsStr::new(s).encode_wide().chain(Some(0)).collect()
}

fn win_err_to_io(err: windows::core::Error) -> io::Error {
    io::Error::other(err.to_string())
}
