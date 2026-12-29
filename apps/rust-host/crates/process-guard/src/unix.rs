//! macOS 与 Linux：每组一个文件。

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

use crate::{SWEEP_EVERY, Scope};

/// 请整组退出后等多久再强行结束。
const GRACE: Duration = Duration::from_secs(2);
const POLL: Duration = Duration::from_millis(50);
/// 记着宿主最近一次确认自己还在的时刻（Unix 秒）的文件。
const SEEN: &str = "seen";

/// 登记文件的内容。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Record {
    scope: Scope,
    /// 组长的启动标识；登记时它已经退出则为 None。
    leader: Option<String>,
    /// 这次开机的标识：重启系统后编号从头分配，旧记录全部作废。
    boot: Option<String>,
}

/// 一个进程的启动时间。
struct Started {
    /// 只用来比较是否相同。
    id: String,
    /// Unix 秒。
    at: u64,
}

struct Table {
    dir: PathBuf,
    boot: Option<String>,
    /// 登记着的组。
    groups: Mutex<BTreeMap<u32, Entry>>,
}

#[derive(Clone, Copy)]
struct Entry {
    scope: Scope,
    /// 直接子进程还归调用方管，不除名。
    held: bool,
}

static TABLE: OnceLock<Table> = OnceLock::new();

pub(crate) fn identity(pid: u32) -> Option<String> {
    started(pid).map(|started| started.id)
}

pub(crate) fn install(dir: &Path) -> anyhow::Result<()> {
    std::fs::create_dir_all(dir)?;
    let table = Table {
        dir: dir.to_owned(),
        boot: boot_id(),
        groups: Mutex::default(),
    };
    TABLE
        .set(table)
        .map_err(|_| anyhow::anyhow!("the process guard is already installed"))?;
    let me = std::process::id();
    // SAFETY: 只读本进程的组号
    if unsafe { libc::getpgrp() } as u32 == me {
        track(me, Scope::Group);
    }
    sweep();
    Ok(())
}

pub(crate) fn track(pid: u32, scope: Scope) {
    let Some(table) = TABLE.get() else {
        return;
    };
    let record = Record {
        scope,
        leader: started(pid).map(|started| started.id),
        boot: table.boot.clone(),
    };
    table.groups.lock().insert(pid, Entry { scope, held: true });
    // 不刷盘：断电时这些进程也没了
    let written = serde_json::to_vec(&record)
        .map_err(std::io::Error::from)
        .and_then(|bytes| std::fs::write(file(&table.dir, pid), bytes));
    if let Err(error) = written {
        tracing::warn!(pid, "could not register a process group: {error}");
    }
}

pub(crate) fn adopt(_pid: u32) {}

pub(crate) fn release(pid: u32) {
    let Some(table) = TABLE.get() else {
        return;
    };
    let mut groups = table.groups.lock();
    let Some(entry) = groups.get_mut(&pid) else {
        return;
    };
    entry.held = false;
    if !alive(pid, entry.scope) {
        groups.remove(&pid);
        let _ = std::fs::remove_file(file(&table.dir, pid));
    }
}

pub(crate) fn kill(pid: u32) {
    // 本进程一直登记着它，编号此刻仍是我们的
    let scope = TABLE
        .get()
        .and_then(|table| table.groups.lock().get(&pid).map(|entry| entry.scope));
    if let Some(scope) = scope {
        signal(pid, scope, libc::SIGKILL);
    }
}

pub(crate) fn sweep() {
    let Some(table) = TABLE.get() else {
        return;
    };
    table.groups.lock().retain(|pid, entry| {
        let keep = entry.held || alive(*pid, entry.scope);
        if !keep {
            let _ = std::fs::remove_file(file(&table.dir, *pid));
        }
        keep
    });
    // 除名之后再记：此刻还登记着的组都不空
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_secs());
    let _ = std::fs::write(table.dir.join(SEEN), now.to_string());
}

pub(crate) fn finish() {
    let Some(table) = TABLE.get() else {
        return;
    };
    let groups = std::mem::take(&mut *table.groups.lock());
    terminate(
        groups
            .iter()
            .map(|(pid, entry)| (*pid, entry.scope))
            .collect(),
    );
    for pid in groups.keys() {
        let _ = std::fs::remove_file(file(&table.dir, *pid));
    }
}

pub(crate) fn reap(dir: &Path) -> usize {
    let boot = boot_id();
    let seen = std::fs::read_to_string(dir.join(SEEN))
        .ok()
        .and_then(|text| text.trim().parse::<u64>().ok());
    let mut left = Vec::new();
    for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let path = entry.path();
        let Some(pid) = path
            .file_stem()
            .and_then(|name| name.to_str())
            .and_then(|name| name.parse::<u32>().ok())
        else {
            continue;
        };
        let record = std::fs::read(&path)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Record>(&bytes).ok());
        if let Some(record) = record {
            let members: Vec<u64> = members(pid, record.scope)
                .into_iter()
                .filter_map(|member| Some(started(member)?.at))
                .collect();
            let leader = started(pid).map(|started| started.id);
            if ours(&record, boot.as_deref(), leader.as_deref(), &members, seen) {
                left.push((pid, record.scope));
            }
        }
        let _ = std::fs::remove_file(path);
    }
    let found = left.len();
    terminate(left);
    found
}

/// 记录里的组现在还是不是我们的。`leader` 是此刻这个 pid 的启动标识，进程不在时为 None；`members` 是组里各进程的启动时间；
/// `seen` 是上一个宿主最近一次确认自己还在的时刻。
fn ours(
    record: &Record,
    boot: Option<&str>,
    leader: Option<&str>,
    members: &[u64],
    seen: Option<u64>,
) -> bool {
    if members.is_empty() || record.boot.is_none() || record.boot.as_deref() != boot {
        return false;
    }
    match leader {
        // 登记时没读到启动时间的，没法确认这是不是同一个进程
        Some(now) => record.leader.as_deref() == Some(now),
        // 组长退出了。系统不会把正在用的组号分给新进程，所以组里只要有宿主还在时就起了的进程，这一组就没有空过、仍是我们的；
        // 全是之后起的，组号可能已经被复用
        None => seen.is_some_and(|seen| {
            let until = seen + SWEEP_EVERY.as_secs();
            members.iter().any(|at| *at <= until)
        }),
    }
}

/// 请这些组退出，[`GRACE`] 之后还在的强行结束。本进程除外。
fn terminate(mut groups: Vec<(u32, Scope)>) {
    groups.retain(|(pid, scope)| alive(*pid, *scope));
    for (pid, scope) in &groups {
        signal(*pid, *scope, libc::SIGTERM);
        if *scope == Scope::Session {
            // 交互式 shell 不理会 SIGTERM，挂断才会退出
            signal(*pid, *scope, libc::SIGHUP);
        }
    }
    let deadline = Instant::now() + GRACE;
    while !groups.is_empty() && Instant::now() < deadline {
        std::thread::sleep(POLL);
        groups.retain(|(pid, scope)| alive(*pid, *scope));
    }
    for (pid, scope) in groups {
        signal(pid, scope, libc::SIGKILL);
    }
}

fn file(dir: &Path, pid: u32) -> PathBuf {
    dir.join(format!("{pid}.json"))
}

fn alive(id: u32, scope: Scope) -> bool {
    !members(id, scope).is_empty()
}

fn signal(id: u32, scope: Scope, number: libc::c_int) {
    let me = std::process::id();
    // SAFETY: 只发信号；已经不在时返回错误，忽略
    unsafe {
        if scope == Scope::Group && id != me {
            // 一次发给整组，不漏掉正在起的进程
            libc::killpg(id as libc::pid_t, number);
            return;
        }
        for member in members(id, scope) {
            libc::kill(member as libc::pid_t, number);
        }
    }
}

/// 组或会话里此刻的进程，本进程除外。
fn members(id: u32, scope: Scope) -> Vec<u32> {
    let me = std::process::id();
    let mut pids = all_pids();
    pids.retain(|pid| {
        // SAFETY: 只查编号；进程不在时返回 -1
        let of = unsafe {
            match scope {
                Scope::Group => libc::getpgid(*pid as libc::pid_t),
                Scope::Session => libc::getsid(*pid as libc::pid_t),
            }
        };
        *pid != me && of == id as libc::pid_t
    });
    pids
}

#[cfg(target_os = "macos")]
fn all_pids() -> Vec<u32> {
    // SAFETY: 先问个数，再按给出的字节数写入；返回写入的个数。多留一些给这中间新起的进程
    unsafe {
        let count = libc::proc_listallpids(std::ptr::null_mut(), 0).max(0) as usize;
        let mut pids = vec![0 as libc::pid_t; count + 64];
        let bytes = std::mem::size_of_val(pids.as_slice()) as libc::c_int;
        let read = libc::proc_listallpids(pids.as_mut_ptr().cast(), bytes).max(0) as usize;
        pids.truncate(read);
        pids.into_iter()
            .filter(|pid| *pid > 0)
            .map(|pid| pid as u32)
            .collect()
    }
}

#[cfg(target_os = "linux")]
fn all_pids() -> Vec<u32> {
    std::fs::read_dir("/proc")
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| entry.file_name().to_str()?.parse().ok())
        .collect()
}

#[cfg(target_os = "macos")]
fn started(pid: u32) -> Option<Started> {
    // SAFETY: 缓冲区按结构体大小给出，返回的长度等于它时才读
    unsafe {
        let mut info: libc::proc_bsdinfo = std::mem::zeroed();
        let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
        let read = libc::proc_pidinfo(
            pid as libc::c_int,
            libc::PROC_PIDTBSDINFO,
            0,
            (&raw mut info).cast(),
            size,
        );
        (read == size).then(|| Started {
            id: format!("{}.{:06}", info.pbi_start_tvsec, info.pbi_start_tvusec),
            at: info.pbi_start_tvsec,
        })
    }
}

#[cfg(target_os = "linux")]
fn started(pid: u32) -> Option<Started> {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    // 第二列是进程名，里面可能有空格和括号：从最后一个右括号往后数，启动时间是第 22 列，单位是开机以来的时钟滴答
    let (_, rest) = stat.rsplit_once(") ")?;
    let ticks: u64 = rest.split(' ').nth(19)?.parse().ok()?;
    let boot = std::fs::read_to_string("/proc/stat").ok()?;
    let boot: u64 = boot
        .lines()
        .find_map(|line| line.strip_prefix("btime "))?
        .trim()
        .parse()
        .ok()?;
    // SAFETY: 只读系统参数
    let hertz = unsafe { libc::sysconf(libc::_SC_CLK_TCK) }.max(1) as u64;
    Some(Started {
        id: ticks.to_string(),
        at: boot + ticks / hertz,
    })
}

#[cfg(target_os = "macos")]
fn boot_id() -> Option<String> {
    let mut buffer = [0u8; 64];
    let mut len = buffer.len();
    // SAFETY: 名字以 0 结尾；长度传入缓冲区大小，返回实际写入的字节数
    let status = unsafe {
        libc::sysctlbyname(
            c"kern.bootsessionuuid".as_ptr(),
            buffer.as_mut_ptr().cast(),
            &mut len,
            std::ptr::null_mut(),
            0,
        )
    };
    if status != 0 {
        return None;
    }
    let text = std::ffi::CStr::from_bytes_until_nul(&buffer[..len]).ok()?;
    Some(text.to_str().ok()?.to_owned())
}

#[cfg(target_os = "linux")]
fn boot_id() -> Option<String> {
    let id = std::fs::read_to_string("/proc/sys/kernel/random/boot_id").ok()?;
    Some(id.trim().to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn record(leader: Option<&str>, boot: Option<&str>) -> Record {
        Record {
            scope: Scope::Group,
            leader: leader.map(str::to_owned),
            boot: boot.map(str::to_owned),
        }
    }

    /// 编号会被复用：只对确认是我们的组发信号。
    #[test]
    fn only_a_group_that_is_still_ours_is_signalled() {
        let mine = record(Some("100.5"), Some("b1"));
        let (boot, seen) = (Some("b1"), Some(1_000));
        assert!(ours(&mine, boot, Some("100.5"), &[100], seen));
        // 编号给了别的进程
        assert!(!ours(&mine, boot, Some("200.0"), &[200], seen));
        // 组长退出了：组里有宿主还在时起的进程，这一组没有空过
        assert!(ours(&mine, boot, None, &[990, 5_000], seen));
        // 全是宿主不在之后起的，组号可能已经给了别人
        assert!(!ours(&mine, boot, None, &[5_000], seen));
        assert!(!ours(&mine, boot, None, &[990], None));
        // 组空了
        assert!(!ours(&mine, boot, None, &[], seen));
        // 重启过系统，或当时读不到开机标识
        assert!(!ours(&mine, Some("b2"), None, &[990], seen));
        assert!(!ours(&record(Some("1"), None), None, Some("1"), &[1], seen));
        // 登记时组长已经退出，现在这个编号上有进程：不是它
        assert!(!ours(&record(None, boot), boot, Some("1"), &[1], seen));
        assert!(ours(&record(None, boot), boot, None, &[990], seen));
    }

    #[test]
    fn a_process_has_one_start_time_and_the_boot_has_an_id() {
        let me = std::process::id();
        let first = started(me).unwrap();
        assert_eq!(first.id, started(me).unwrap().id);
        let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap();
        assert!(first.at <= now.as_secs() + 1);
        assert!(boot_id().is_some_and(|id| !id.is_empty()));
        assert!(all_pids().contains(&me));
    }

    /// 读不懂的记录不发信号，只删掉。
    #[test]
    fn unreadable_records_are_dropped() {
        let dir = tempfile::tempdir().unwrap();
        let path = file(dir.path(), 1);
        std::fs::write(&path, "{").unwrap();
        assert_eq!(reap(dir.path()), 0);
        assert!(!path.exists());
    }
}
