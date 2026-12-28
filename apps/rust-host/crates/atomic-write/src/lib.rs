//! 原子替换文件与跨进程写锁。协议与 0.12 的 `atomic-write` 逐项一致，并存期 0.12 宿主与 Rust 宿主
//! 写 FTAI_HOST_HOME 下的同一个文件时互相排斥：
//!
//! - [`write_file_atomic`]：先以独占新建写一个随机后缀的兄弟文件（带调用方给的权限位），再改名覆盖目标。读者只会看到
//!   完整的旧内容或新内容，不需要加锁。
//! - [`with_file_lock`]：写者在操作期间持有 `<文件>.lock`（独占新建，内容是持有者的 `<pid>\n`）。锁里记的进程已经
//!   不存在时由竞争者接管；其余情况一律等待，超时报错，不猜测锁是否还有主人。
//! - [`load`]：读会被改写的小文件，坏掉的先留底再从空的开始，读不了的不许改写（recover.rs）。

mod recover;

pub use recover::{KEPT_BACKUPS, Loaded, ReadOnly, Rejected, load};

use std::ffi::OsString;
use std::fs::{self, OpenOptions};
use std::future::Future;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use sha2::{Digest, Sha256};

/// 调用方不给等待上限时的默认值：只够一次「渲染加改名」的文件操作（同 0.12）。
pub const DEFAULT_LOCK_WAIT: Duration = Duration::from_millis(2_000);

const LOCK_RETRY_INITIAL: Duration = Duration::from_millis(20);
const LOCK_RETRY_MAX: Duration = Duration::from_millis(200);
const WINDOWS_RENAME_RETRY_INITIAL: Duration = Duration::from_millis(20);
const WINDOWS_RENAME_RETRY_MAX: Duration = Duration::from_millis(200);
const WINDOWS_RENAME_RETRY_LIMIT: u32 = 8;

/// [`write_file_atomic`] 的权限位。Windows 上没有对应物，忽略。
#[derive(Debug, Clone, Copy)]
pub struct WriteOptions {
    /// 新文件的权限位（如 `0o600`）。
    pub mode: u32,
    /// 需要新建父目录时的权限位；已有的目录不改。
    pub dir_mode: Option<u32>,
}

/// 以一次改名替换 `path` 的内容，按需新建父目录。
///
/// 临时文件以独占新建打开：不会跟随有人预先放在临时路径上的符号链接，新文件带着 `mode` 经改名生效，
/// 替换权限更宽的旧文件时不会有先写后改权限的窗口。Windows 上改名遇到被短暂占用的错误时有限次重试。
/// 失败时删掉临时文件再报错。
///
/// 改名之前先把内容刷到磁盘，之后再刷目录：否则断电后可能只留下改过的名字，内容是空的，新旧两份都没了。
pub fn write_file_atomic(path: &Path, content: &[u8], options: WriteOptions) -> io::Result<()> {
    if let Some(parent) = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
    {
        create_dir_all(parent, options.dir_mode)?;
    }
    let temp = sibling(path, &format!(".{}.tmp", random_hex(6)?));
    let written = (|| {
        let mut file = exclusive_create(&temp, options.mode)?;
        file.write_all(content)?;
        file.sync_all()?;
        drop(file);
        rename_atomic_temp(&temp, path)?;
        sync_parent(path);
        Ok(())
    })();
    if written.is_err() {
        let _ = fs::remove_file(&temp);
    }
    written
}

/// 持有 `path` 的跨进程写锁执行一次操作；操作成功与否都释放锁。父目录必须已存在。
///
/// 锁是独占新建的兄弟文件 `<path>.lock`，内容是持有者的 pid。`AlreadyExists` 直接算竞争；`PermissionDenied`
/// 只有在锁文件确实存在时才算竞争（Windows 的独占新建会这样报），否则在 Windows 上重试一次后原样报错。
/// 锁里的 pid 已经不存在时接管并立即重试；内容不完整、进程还在（包括属于别的用户）时等待，指数退避到 `wait` 超时。
pub async fn with_file_lock<T, F, Fut>(
    path: &Path,
    wait: Duration,
    operation: F,
) -> anyhow::Result<T>
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = anyhow::Result<T>>,
{
    let lock = sibling(path, ".lock");
    let deadline = Instant::now() + wait;
    let mut delay = LOCK_RETRY_INITIAL;
    let mut retried_unconfirmed_permission_error = false;
    loop {
        match exclusive_create(&lock, 0o600)
            .and_then(|mut file| file.write_all(format!("{}\n", std::process::id()).as_bytes()))
        {
            Ok(()) => break,
            Err(error) => {
                if !is_lock_contention(&error, &lock) {
                    // Windows 上竞争者可能在独占新建与探测之间刚好释放了锁，这种未经确认的权限错误重试一次
                    if !cfg!(windows)
                        || error.kind() != io::ErrorKind::PermissionDenied
                        || retried_unconfirmed_permission_error
                    {
                        return Err(anyhow::Error::new(error)
                            .context(format!("acquire the writer lock at {}", lock.display())));
                    }
                    retried_unconfirmed_permission_error = true;
                } else if take_over_exited_lock(&lock)? {
                    continue;
                }
            }
        }
        if Instant::now() >= deadline {
            anyhow::bail!(
                "atomic-write: timed out waiting for the writer lock at {}",
                lock.display()
            );
        }
        tokio::time::sleep(delay).await;
        delay = (delay * 2).min(LOCK_RETRY_MAX);
    }
    let outcome = operation().await;
    let _ = fs::remove_file(&lock);
    outcome
}

/// `path` 后面直接接上后缀（不是替换扩展名）：`a.yaml` → `a.yaml.lock`。
fn sibling(path: &Path, suffix: &str) -> PathBuf {
    let mut name = OsString::from(path.as_os_str());
    name.push(suffix);
    PathBuf::from(name)
}

fn random_hex(bytes: usize) -> io::Result<String> {
    let mut buffer = vec![0u8; bytes];
    getrandom::fill(&mut buffer).map_err(|error| io::Error::other(error.to_string()))?;
    Ok(hex(&buffer))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

#[cfg(unix)]
fn create_dir_all(path: &Path, mode: Option<u32>) -> io::Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    if let Some(mode) = mode {
        builder.mode(mode);
    }
    builder.create(path)
}

#[cfg(not(unix))]
fn create_dir_all(path: &Path, _mode: Option<u32>) -> io::Result<()> {
    fs::create_dir_all(path)
}

#[cfg(unix)]
fn exclusive_create(path: &Path, mode: u32) -> io::Result<fs::File> {
    use std::os::unix::fs::OpenOptionsExt;
    OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(mode)
        .open(path)
}

#[cfg(not(unix))]
fn exclusive_create(path: &Path, _mode: u32) -> io::Result<fs::File> {
    OpenOptions::new().write(true).create_new(true).open(path)
}

/// 把改名这件事刷到磁盘。此时新内容已经生效，有的文件系统不支持刷目录，失败不算写入失败。
#[cfg(unix)]
fn sync_parent(path: &Path) {
    let parent = match path.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => parent,
        _ => Path::new("."),
    };
    let _ = fs::File::open(parent).and_then(|dir| dir.sync_all());
}

/// Windows 不能刷目录；NTFS 的改名记在日志里，断电后不会只剩一半。
#[cfg(not(unix))]
fn sync_parent(_path: &Path) {}

/// 改名覆盖目标；Windows 上被杀毒、索引等短暂占用时按 0.12 的节奏重试。
fn rename_atomic_temp(temp: &Path, path: &Path) -> io::Result<()> {
    let mut delay = WINDOWS_RENAME_RETRY_INITIAL;
    let mut retries = 0;
    loop {
        match fs::rename(temp, path) {
            Ok(()) => return Ok(()),
            Err(error)
                if is_transient_windows_rename_error(&error)
                    && retries < WINDOWS_RENAME_RETRY_LIMIT => {}
            Err(error) => return Err(error),
        }
        std::thread::sleep(delay);
        delay = (delay * 2).min(WINDOWS_RENAME_RETRY_MAX);
        retries += 1;
    }
}

/// Node 在 Windows 上报 EACCES、EBUSY、EPERM 的那几种错误（拒绝访问、共享冲突、锁冲突）。
fn is_transient_windows_rename_error(error: &io::Error) -> bool {
    cfg!(windows)
        && (matches!(
            error.kind(),
            io::ErrorKind::PermissionDenied | io::ErrorKind::ResourceBusy
        ) || matches!(error.raw_os_error(), Some(5 | 32 | 33)))
}

fn is_lock_contention(error: &io::Error, lock: &Path) -> bool {
    match error.kind() {
        io::ErrorKind::AlreadyExists => true,
        // 锁是否存在未经证实时，以原来的权限错误为准
        io::ErrorKind::PermissionDenied => fs::symlink_metadata(lock).is_ok(),
        _ => false,
    }
}

/// 锁文件的内容；读不出（已消失、Windows 上正在删除）时为 None，什么也证明不了。
fn read_lock_record(lock: &Path) -> Option<String> {
    fs::read_to_string(lock).ok()
}

/// 锁记录里的持有者确已退出：内容是完整的 `<pid>\n`，且按 pid 探测不到这个进程。
fn holder_exited(record: &str) -> bool {
    let Some(digits) = record.strip_suffix('\n') else {
        return false;
    };
    if digits.is_empty() || !digits.bytes().all(|byte| byte.is_ascii_digit()) {
        return false;
    }
    let Ok(pid) = digits.parse::<u64>() else {
        return false;
    };
    // pid 0 指向调用方的进程组；探测只接受正的 int32；自己的锁不能自己接管
    if pid == 0 || pid > 0x7fff_ffff || pid == u64::from(std::process::id()) {
        return false;
    }
    !process_exists(pid as u32)
}

/// 同 Node 的 `process.kill(pid, 0)`：只有确认没有这个进程（ESRCH）才算不存在，属于别的用户（EPERM）算存在。
#[cfg(unix)]
fn process_exists(pid: u32) -> bool {
    // SAFETY: 信号 0 只做存在性检查，不向目标进程发送任何信号。
    let result = unsafe { libc::kill(pid as libc::pid_t, 0) };
    result == 0 || io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
}

/// 同 libuv 在 Windows 上对信号 0 的处理：打不开进程且原因是参数无效（没有这个 pid），或进程已经有退出码，才算不存在。
#[cfg(windows)]
fn process_exists(pid: u32) -> bool {
    use windows_sys::Win32::Foundation::{
        CloseHandle, ERROR_INVALID_PARAMETER, GetLastError, STILL_ACTIVE,
    };
    use windows_sys::Win32::System::Threading::{
        GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    // SAFETY: 句柄只在本函数内使用并关闭；退出码写进本地变量。
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return GetLastError() != ERROR_INVALID_PARAMETER;
        }
        let mut code = 0u32;
        let queried = GetExitCodeProcess(handle, &mut code);
        CloseHandle(handle);
        queried == 0 || code == STILL_ACTIVE as u32
    }
}

/// 锁的持有者已退出时删掉锁。读到同一份记录的竞争者按以记录命名的认领文件串行：认领者在认领下重读锁、
/// 重新探测 pid，仍是那份记录且进程仍不存在才删。这样删掉的永远是死去的持有者的锁，不会误删别人随后取得的锁
/// （包括 pid 被复用的情况）。
fn take_over_exited_lock(lock: &Path) -> anyhow::Result<bool> {
    let Some(record) = read_lock_record(lock) else {
        return Ok(false);
    };
    if !holder_exited(&record) {
        return Ok(false);
    }
    let digest = hex(&Sha256::digest(record.as_bytes()));
    let claim = sibling(lock, &format!(".takeover-{}", &digest[..16]));
    match exclusive_create(&claim, 0o600)
        .and_then(|mut file| file.write_all(format!("{}\n", std::process::id()).as_bytes()))
    {
        Ok(()) => {}
        // 别的竞争者持有这份记录的认领，或 Windows 还在删除它刚释放的认领
        Err(error)
            if matches!(
                error.kind(),
                io::ErrorKind::AlreadyExists | io::ErrorKind::PermissionDenied
            ) =>
        {
            return Ok(false);
        }
        Err(error) => {
            return Err(anyhow::Error::new(error).context(format!(
                "claim the exited writer lock at {}",
                lock.display()
            )));
        }
    }
    let removed = read_lock_record(lock).as_deref() == Some(record.as_str())
        && holder_exited(&record)
        // Windows 上别的软件短暂占用时删不掉，下次重试
        && fs::remove_file(lock).is_ok();
    // 留下的认领文件指向一份已不是锁的记录，不会挡住以后的接管
    let _ = fs::remove_file(&claim);
    Ok(removed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exited_holder_requires_a_complete_record() {
        assert!(!holder_exited(""));
        assert!(!holder_exited("123"));
        assert!(!holder_exited("12a\n"));
        assert!(!holder_exited("0\n"));
        assert!(!holder_exited("4294967296\n"));
        assert!(!holder_exited(&format!("{}\n", std::process::id())));
    }
}
