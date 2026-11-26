//! 会话的写锁，与 0.12 同一把，持有到写句柄释放。0.12 与 Rust 宿主同时要写同一个会话时，
//! 后来的一方干净地失败，而不是交错写坏文件。
//!
//! - POSIX：对会话目录里的 `session.lock` 加非阻塞的排他 flock。被占用时短暂重试几次再按被占用失败（见
//!   [`CONTENDED_RETRY_MS`]）。
//! - Windows：名为 `Local\dsh-session-lock-<sha256(小写的锁文件绝对路径)>`、计数为 1 的内核信号量，零超时等待；
//!   不碰文件系统，进程退出时随最后一个句柄销毁（同 0.12 的 acquireLockHandleWin32）。

use std::path::Path;

#[derive(Debug)]
pub struct AlreadyOwned;

impl std::fmt::Display for AlreadyOwned {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("session is already open for writing in another process")
    }
}

impl std::error::Error for AlreadyOwned {}

#[cfg(unix)]
pub struct SessionLock {
    _file: std::fs::File,
}

/// 锁被占用时，按竞争失败之前的几次等待（毫秒）。flock 跟着打开的文件描述走：本进程别的线程正在起子进程时，子进程在
/// exec 关掉继承的描述符之前还引用着刚释放的锁文件，这一刻锁看起来仍被占用（机器很忙时 spawn 变慢，窗口跟着变长）。
/// 等这个窗口过去再加；真被别的进程（0.12）持有时照样失败，只是晚 0.15 秒。
#[cfg(unix)]
const CONTENDED_RETRY_MS: [u64; 4] = [10, 20, 40, 80];

#[cfg(unix)]
pub fn acquire(session_dir: &Path) -> anyhow::Result<SessionLock> {
    use std::os::unix::fs::MetadataExt;
    use std::os::unix::io::AsRawFd;

    let path = session_dir.join(crate::paths::LOCK_FILE);
    let mut waits = CONTENDED_RETRY_MS.iter();
    // 锁文件可能在加锁的同时被换掉：加锁后核对打开的就是现在路径上的那个文件，最多重试三次（同 0.12）
    let mut swapped = 0;
    while swapped < 3 {
        let file = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .open(&path)?;
        // SAFETY: flock 只读写这个仍然打开着的文件描述符
        if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
            let error = std::io::Error::last_os_error();
            if error.kind() != std::io::ErrorKind::WouldBlock {
                return Err(error.into());
            }
            match waits.next() {
                Some(ms) => {
                    drop(file);
                    std::thread::sleep(std::time::Duration::from_millis(*ms));
                    continue;
                }
                None => return Err(AlreadyOwned.into()),
            }
        }
        let held = file.metadata()?;
        match std::fs::metadata(&path) {
            Ok(current) if current.dev() == held.dev() && current.ino() == held.ino() => {
                return Ok(SessionLock { _file: file });
            }
            _ => swapped += 1,
        }
    }
    anyhow::bail!("session lock file keeps changing: {}", path.display())
}

#[cfg(windows)]
pub struct SessionLock {
    handle: windows_sys::Win32::Foundation::HANDLE,
}

// SAFETY: 内核对象句柄在整个进程内有效，可以在任何线程上释放与关闭
#[cfg(windows)]
unsafe impl Send for SessionLock {}

#[cfg(windows)]
impl Drop for SessionLock {
    fn drop(&mut self) {
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::Threading::ReleaseSemaphore;
        // SAFETY: 句柄由 acquire 打开，只在这里归还计数并关闭一次
        unsafe {
            ReleaseSemaphore(self.handle, 1, std::ptr::null_mut());
            CloseHandle(self.handle);
        }
    }
}

/// 信号量名：与 0.12 的 `createHash("sha256").update(resolve(path).toLowerCase())` 相同（Windows 路径不分大小写）。
#[cfg(windows)]
fn semaphore_name(lock_path: &Path) -> anyhow::Result<String> {
    use sha2::{Digest, Sha256};
    use std::fmt::Write;

    let absolute = std::path::absolute(lock_path)?;
    let digest = Sha256::digest(absolute.to_string_lossy().to_lowercase().as_bytes());
    let mut name = String::from("Local\\dsh-session-lock-");
    for byte in digest {
        write!(name, "{byte:02x}")?;
    }
    Ok(name)
}

#[cfg(windows)]
pub fn acquire(session_dir: &Path) -> anyhow::Result<SessionLock> {
    use windows_sys::Win32::Foundation::{CloseHandle, WAIT_OBJECT_0, WAIT_TIMEOUT};
    use windows_sys::Win32::System::Threading::{CreateSemaphoreW, WaitForSingleObject};

    let name = semaphore_name(&session_dir.join(crate::paths::LOCK_FILE))?;
    let wide: Vec<u16> = name.encode_utf16().chain(std::iter::once(0)).collect();
    // SAFETY: 名字是以 0 结尾的 UTF-16，安全属性用默认值；已存在时打开同一个对象
    let handle = unsafe { CreateSemaphoreW(std::ptr::null(), 1, 1, wide.as_ptr()) };
    if handle.is_null() {
        return Err(std::io::Error::last_os_error().into());
    }
    // SAFETY: handle 是上面刚打开的信号量
    match unsafe { WaitForSingleObject(handle, 0) } {
        WAIT_OBJECT_0 => Ok(SessionLock { handle }),
        wait => {
            let error = std::io::Error::last_os_error();
            // SAFETY: 没拿到锁，关闭刚打开的句柄
            unsafe { CloseHandle(handle) };
            if wait == WAIT_TIMEOUT {
                Err(AlreadyOwned.into())
            } else {
                Err(error.into())
            }
        }
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    /// 名字与 0.12 算出的一致：摘要是 Node 里 `createHash("sha256").update("c:\\users\\me\\.dsh\\sessions\\p\\s\\session.lock").digest("hex")`。
    #[test]
    fn semaphore_name_matches_0_12() {
        let name =
            semaphore_name(Path::new(r"C:\Users\Me\.dsh\sessions\p\s\session.lock")).unwrap();
        assert_eq!(
            name,
            "Local\\dsh-session-lock-a3103d7871d227a0926406f36b0c1cc79b9549acaba4b91af0788eaa3dc094d6"
        );
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn a_lock_released_moments_later_is_taken() {
        let dir = tempfile::tempdir().unwrap();
        let held = acquire(dir.path()).unwrap();
        // 别的线程（如正在起的子进程）稍后放开
        let releasing = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(30));
            drop(held);
        });
        assert!(acquire(dir.path()).is_ok());
        releasing.join().unwrap();
    }

    #[test]
    fn a_lock_that_stays_held_fails_as_owned() {
        let dir = tempfile::tempdir().unwrap();
        let _held = acquire(dir.path()).unwrap();
        let error = acquire(dir.path()).err().unwrap();
        assert!(error.downcast_ref::<AlreadyOwned>().is_some(), "{error:#}");
    }
}
