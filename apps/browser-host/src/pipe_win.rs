//! Windows Named Pipe 全双工流封装。
//!
//! Windows 同步打开的 Named Pipe 句柄在内核里对并发 `ReadFile` / `WriteFile` 会串行加锁，
//! 双向转发线程若共用同步句柄会互相阻塞死锁；因此这里以 `FILE_FLAG_OVERLAPPED` 打开管道，
//! 每次读写各自挂独立手动重置事件走异步完成，并在收尾时调用 `CancelIoEx` 立刻唤醒另一方向。

use std::io::{self, Read, Write};
use std::os::windows::ffi::OsStrExt;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use windows::Win32::Foundation::{
    CloseHandle, ERROR_BROKEN_PIPE, ERROR_IO_PENDING, ERROR_OPERATION_ABORTED, ERROR_PIPE_BUSY,
    ERROR_PIPE_NOT_CONNECTED, GENERIC_READ, GENERIC_WRITE, GetLastError, HANDLE,
};
use windows::Win32::Storage::FileSystem::{
    CreateFileW, FILE_FLAG_OVERLAPPED, FILE_SHARE_MODE, OPEN_EXISTING, ReadFile,
    SECURITY_IDENTIFICATION, SECURITY_SQOS_PRESENT, WriteFile,
};
use windows::Win32::System::IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED};
use windows::Win32::System::Pipes::{GetNamedPipeServerProcessId, WaitNamedPipeW};
use windows::Win32::System::Threading::CreateEventW;
use windows::core::PCWSTR;

/// 持有已打开的 Named Pipe 句柄与关闭闩锁，最后一个克隆释放时关闭句柄。
struct PipeHandle {
    handle: HANDLE,
    /// 一旦 `shutdown()` 被调用即置为 true，防止 `CancelIoEx` 早于另一线程进入 `ReadFile`/`WriteFile` 时丢失唤醒。
    closed: AtomicBool,
}

// SAFETY: 句柄以 `FILE_FLAG_OVERLAPPED` 打开，允许读写线程各自携带独立 `OVERLAPPED` 并发操作及 `CancelIoEx`。
unsafe impl Send for PipeHandle {}
unsafe impl Sync for PipeHandle {}

impl Drop for PipeHandle {
    fn drop(&mut self) {
        if !self.handle.is_invalid() {
            // SAFETY: 句柄归本结构所有，此处是最后一个持有者。
            let _ = unsafe { CloseHandle(self.handle) };
        }
    }
}

/// 包装手工重置事件句柄，离开作用域自动关闭，防止提前返回时泄漏内核句柄。
struct EventGuard(HANDLE);

impl EventGuard {
    fn new() -> io::Result<Self> {
        // SAFETY: 无安全属性、手动重置、初始未触发、匿名事件。
        let event = unsafe { CreateEventW(None, true, false, PCWSTR::null()) }
            .map_err(|_| io::Error::from_raw_os_error(unsafe { GetLastError() }.0 as i32))?;
        Ok(Self(event))
    }

    fn handle(&self) -> HANDLE {
        self.0
    }
}

impl Drop for EventGuard {
    fn drop(&mut self) {
        if !self.0.is_invalid() {
            let _ = unsafe { CloseHandle(self.0) };
        }
    }
}

/// 已连接的 Windows Named Pipe 客户端流，支持多线程并发读写与 `CancelIoEx` 唤醒。
#[derive(Clone)]
pub struct PipeStream {
    inner: Arc<PipeHandle>,
}

impl PipeStream {
    /// 连接指定名称的 Named Pipe（遇到 `ERROR_PIPE_BUSY` 时短暂等待重试，最长约 2 秒）。
    pub fn connect(pipe_name: &str) -> io::Result<Self> {
        let wide: Vec<u16> = std::ffi::OsStr::new(pipe_name)
            .encode_wide()
            .chain(Some(0))
            .collect();
        for attempt in 0..20 {
            // SAFETY: 以 `FILE_FLAG_OVERLAPPED` 打开已有命名管道，同时设置
            // `SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION` 禁止恶意占坑服务端模拟本客户端令牌。
            let result = unsafe {
                CreateFileW(
                    PCWSTR(wide.as_ptr()),
                    GENERIC_READ.0 | GENERIC_WRITE.0,
                    FILE_SHARE_MODE(0),
                    None,
                    OPEN_EXISTING,
                    FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION,
                    None,
                )
            };
            match result {
                Ok(handle) => {
                    return Ok(Self {
                        inner: Arc::new(PipeHandle {
                            handle,
                            closed: AtomicBool::new(false),
                        }),
                    });
                }
                Err(_error) => {
                    let raw = unsafe { GetLastError() };
                    if raw == ERROR_PIPE_BUSY && attempt < 19 {
                        let _ = unsafe { WaitNamedPipeW(PCWSTR(wide.as_ptr()), 100) };
                        continue;
                    }
                    return Err(io::Error::from_raw_os_error(raw.0 as i32));
                }
            }
        }
        Err(io::Error::new(
            io::ErrorKind::TimedOut,
            "named pipe busy timeout",
        ))
    }

    /// 克隆共享同一底层管道句柄的流（与 `UnixStream::try_clone` 语义一致）。
    pub fn try_clone(&self) -> io::Result<Self> {
        Ok(self.clone())
    }

    /// 返回底层 Win32 句柄值（供测试与对端身份查询校验是否同一连接）。
    pub fn as_raw_handle(&self) -> HANDLE {
        self.inner.handle
    }

    /// 标记流已关闭并取消本句柄上所有未完成的重叠 I/O，立即唤醒另一方向阻塞中的读/写线程。
    /// 先置 `closed` 再调用 `CancelIoEx`，与读写路径的「提交前查 + ERROR_IO_PENDING 后复查」构成无死锁协议。
    pub fn shutdown(&self) {
        self.inner.closed.store(true, Ordering::SeqCst);
        // SAFETY: 句柄有效且传 `None` 表示取消该句柄上所有待决 I/O。
        let _ = unsafe { CancelIoEx(self.inner.handle, None) };
    }

    /// 查询该已连接 Named Pipe 服务端进程的 PID。
    pub fn server_pid(&self) -> Option<u32> {
        let mut pid: u32 = 0;
        // SAFETY: 句柄是已连接的命名管道客户端句柄，pid 指向本地栈变量。
        unsafe { GetNamedPipeServerProcessId(self.inner.handle, &mut pid) }.ok()?;
        (pid > 0).then_some(pid)
    }

    fn read_overlapped(&self, buf: &mut [u8]) -> io::Result<usize> {
        if buf.is_empty() || self.inner.closed.load(Ordering::SeqCst) {
            return Ok(0);
        }
        let event = EventGuard::new()?;
        let mut overlapped = OVERLAPPED {
            hEvent: event.handle(),
            ..Default::default()
        };
        let to_read = buf.len().min(u32::MAX as usize);
        // SAFETY: 重叠 I/O 按 Win32 契约将 lpNumberOfBytesRead 置为 None，由 GetOverlappedResult 取实际字节数；
        // `buf` 与 `overlapped` 在 `GetOverlappedResult` 返回前保持有效。
        let immediate = unsafe {
            ReadFile(
                self.inner.handle,
                Some(&mut buf[..to_read]),
                None,
                Some(&mut overlapped),
            )
        };
        let mut transferred: u32 = 0;
        if immediate.is_ok() {
            // 同步完成时以 bWait=false 取出已传输字节数。
            if unsafe {
                GetOverlappedResult(self.inner.handle, &overlapped, &mut transferred, false)
            }
            .is_ok()
            {
                return Ok(transferred as usize);
            }
        } else {
            let err = unsafe { GetLastError() };
            if err == ERROR_BROKEN_PIPE || err == ERROR_PIPE_NOT_CONNECTED {
                return Ok(0);
            }
            if err == ERROR_OPERATION_ABORTED {
                if self.inner.closed.load(Ordering::SeqCst) {
                    return Ok(0);
                }
                return Err(io::Error::new(
                    io::ErrorKind::ConnectionAborted,
                    "pipe read canceled",
                ));
            }
            if err != ERROR_IO_PENDING {
                return Err(io::Error::from_raw_os_error(err.0 as i32));
            }
            // 若 `shutdown()` 在入口预检与 `ReadFile` 之间触发，这里立即取消本次待决读，消除丢失唤醒窗口。
            if self.inner.closed.load(Ordering::SeqCst) {
                let _ = unsafe { CancelIoEx(self.inner.handle, Some(&overlapped)) };
            }
            // SAFETY: 阻塞等待本次重叠读完成或被 `CancelIoEx` 取消。
            if unsafe {
                GetOverlappedResult(self.inner.handle, &overlapped, &mut transferred, true)
            }
            .is_ok()
            {
                return Ok(transferred as usize);
            }
        }
        let err = unsafe { GetLastError() };
        if err == ERROR_BROKEN_PIPE || err == ERROR_PIPE_NOT_CONNECTED {
            return Ok(0);
        }
        if err == ERROR_OPERATION_ABORTED {
            if self.inner.closed.load(Ordering::SeqCst) {
                return Ok(0);
            }
            return Err(io::Error::new(
                io::ErrorKind::ConnectionAborted,
                "pipe read canceled",
            ));
        }
        Err(io::Error::from_raw_os_error(err.0 as i32))
    }

    fn write_overlapped(&self, buf: &[u8]) -> io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        if self.inner.closed.load(Ordering::SeqCst) {
            return Err(io::Error::new(
                io::ErrorKind::ConnectionAborted,
                "pipe write canceled",
            ));
        }
        let event = EventGuard::new()?;
        let mut overlapped = OVERLAPPED {
            hEvent: event.handle(),
            ..Default::default()
        };
        let to_write = buf.len().min(u32::MAX as usize);
        // SAFETY: 重叠 I/O 将 lpNumberOfBytesWritten 置为 None，由 GetOverlappedResult 读取写入字节数。
        let immediate = unsafe {
            WriteFile(
                self.inner.handle,
                Some(&buf[..to_write]),
                None,
                Some(&mut overlapped),
            )
        };
        let mut transferred: u32 = 0;
        if immediate.is_ok() {
            if unsafe {
                GetOverlappedResult(self.inner.handle, &overlapped, &mut transferred, false)
            }
            .is_ok()
            {
                return Ok(transferred as usize);
            }
        } else {
            let err = unsafe { GetLastError() };
            if err == ERROR_OPERATION_ABORTED {
                return Err(io::Error::new(
                    io::ErrorKind::ConnectionAborted,
                    "pipe write canceled",
                ));
            }
            if err != ERROR_IO_PENDING {
                return Err(io::Error::from_raw_os_error(err.0 as i32));
            }
            if self.inner.closed.load(Ordering::SeqCst) {
                let _ = unsafe { CancelIoEx(self.inner.handle, Some(&overlapped)) };
            }
            // SAFETY: 阻塞等待本次重叠写完成或被 `CancelIoEx` 取消。
            if unsafe {
                GetOverlappedResult(self.inner.handle, &overlapped, &mut transferred, true)
            }
            .is_ok()
            {
                return Ok(transferred as usize);
            }
        }
        let err = unsafe { GetLastError() };
        if err == ERROR_OPERATION_ABORTED {
            return Err(io::Error::new(
                io::ErrorKind::ConnectionAborted,
                "pipe write canceled",
            ));
        }
        Err(io::Error::from_raw_os_error(err.0 as i32))
    }
}

impl Read for PipeStream {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        self.read_overlapped(buf)
    }
}

impl Read for &PipeStream {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        self.read_overlapped(buf)
    }
}

impl Write for PipeStream {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.write_overlapped(buf)
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

impl Write for &PipeStream {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.write_overlapped(buf)
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}
