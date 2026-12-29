//! Windows：登记的进程放进本进程持有的作业对象，本进程结束时系统关掉句柄、结束作业里的全部进程。

use std::collections::HashSet;
use std::path::Path;
use std::ptr::null;
use std::sync::OnceLock;

use windows_sys::Win32::Foundation::{CloseHandle, FILETIME, HANDLE, HWND, LPARAM, WAIT_TIMEOUT};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, IsProcessInJob, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    JOBOBJECT_BASIC_PROCESS_ID_LIST, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JobObjectBasicProcessIdList, JobObjectExtendedLimitInformation, QueryInformationJobObject,
    SetInformationJobObject,
};
use windows_sys::Win32::System::Threading::{
    GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SET_QUOTA,
    PROCESS_SYNCHRONIZE, PROCESS_TERMINATE, TerminateProcess, WaitForSingleObject,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetWindowThreadProcessId, IsWindowVisible,
};
use windows_sys::core::BOOL;

use crate::Scope;

/// 作业里最多列出这么多个进程。
const MAX_LISTED: usize = 4096;

/// 作业的句柄，留到进程结束。
struct Job(HANDLE);
// SAFETY: 句柄是进程内通用的编号，作业对象的调用本身线程安全
unsafe impl Send for Job {}
unsafe impl Sync for Job {}

static JOB: OnceLock<Job> = OnceLock::new();

/// 退出了、还有人拿着句柄的进程照样打得开，要另外看它是不是还在跑。
pub(crate) fn identity(pid: u32) -> Option<String> {
    const EMPTY: FILETIME = FILETIME {
        dwLowDateTime: 0,
        dwHighDateTime: 0,
    };
    // SAFETY: 句柄在本函数内打开、关闭；四个时间都是本函数里的变量
    unsafe {
        let access = PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE;
        let process = OpenProcess(access, 0, pid);
        if process.is_null() {
            return None;
        }
        let (mut created, mut exited, mut kernel, mut user) = (EMPTY, EMPTY, EMPTY, EMPTY);
        let known = WaitForSingleObject(process, 0) == WAIT_TIMEOUT
            && GetProcessTimes(process, &mut created, &mut exited, &mut kernel, &mut user) != 0;
        CloseHandle(process);
        known.then(|| format!("{}.{}", created.dwHighDateTime, created.dwLowDateTime))
    }
}

pub(crate) fn install(_dir: &Path) -> anyhow::Result<()> {
    // SAFETY: 句柄不设继承，子进程拿不到，本进程结束时它是最后一个
    let job = unsafe { CreateJobObjectW(null(), null()) };
    if job.is_null() {
        return Err(std::io::Error::last_os_error().into());
    }
    set_kill_on_close(job, true)?;
    JOB.set(Job(job))
        .map_err(|_| anyhow::anyhow!("the process guard is already installed"))
}

fn set_kill_on_close(job: HANDLE, kill: bool) -> std::io::Result<()> {
    // SAFETY: 结构体清零后按文档填写，大小与信息类一致
    let set = unsafe {
        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        if kill {
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        }
        SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            (&raw const limits).cast(),
            std::mem::size_of_val(&limits) as u32,
        )
    };
    if set == 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

/// 终端也要登记：宿主没了，伪终端里的 shell 不会随之退出，还会接着执行已经输入的命令。
pub(crate) fn track(pid: u32, _scope: Scope) {
    adopt(pid);
}

pub(crate) fn adopt(pid: u32) {
    let Some(job) = JOB.get() else {
        return;
    };
    // SAFETY: 进程句柄在这里打开、用完关掉
    let assigned = unsafe {
        let process = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid);
        if process.is_null() {
            // 已经退出了
            return;
        }
        let assigned = match AssignProcessToJobObject(job.0, process) {
            0 => Err(std::io::Error::last_os_error()),
            _ => Ok(()),
        };
        CloseHandle(process);
        assigned
    };
    if let Err(error) = assigned {
        tracing::warn!(pid, "could not put a process in the host's job: {error}");
    }
}

pub(crate) fn release(_pid: u32) {}

/// 同结束命令时的做法：按进程树结束。
pub(crate) fn kill(pid: u32) {
    let _ = std::process::Command::new("taskkill")
        .args(["/PID", &pid.to_string(), "/T", "/F"])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status();
}

pub(crate) fn sweep() {}

/// 正常退出时逐个结束，开着窗口的留下：模型替用户打开的文档、网页可能正在用，关掉会丢没保存的内容（macOS 上它们由系统代为
/// 启动，本来就不在我们的组里）。之后撤掉「句柄关闭即结束」，留下的不随本进程结束。
pub(crate) fn finish() {
    let Some(job) = JOB.get() else {
        return;
    };
    let windowed = windowed_processes();
    for pid in listed(job.0) {
        if windowed.contains(&pid) || pid == std::process::id() {
            continue;
        }
        // SAFETY: 列出之后编号可能已经换了主人，确认还在作业里才结束；句柄用完关掉
        unsafe {
            let process = OpenProcess(
                PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION,
                0,
                pid,
            );
            if process.is_null() {
                continue;
            }
            let mut inside: BOOL = 0;
            if IsProcessInJob(process, job.0, &mut inside) != 0 && inside != 0 {
                TerminateProcess(process, 1);
            }
            CloseHandle(process);
        }
    }
    if let Err(error) = set_kill_on_close(job.0, false) {
        tracing::warn!("could not release the host's job: {error}");
    }
}

/// 作业里此刻的进程。
fn listed(job: HANDLE) -> Vec<u32> {
    // 结构体末尾是变长的编号数组：按最多 MAX_LISTED 个分配，usize 的数组满足对齐
    let header = std::mem::size_of::<JOBOBJECT_BASIC_PROCESS_ID_LIST>();
    let words = header.div_ceil(std::mem::size_of::<usize>()) + MAX_LISTED;
    let mut buffer = vec![0usize; words];
    // SAFETY: 大小按缓冲区给出；个数以系统写入的为准，不超过分配的
    unsafe {
        let list = buffer
            .as_mut_ptr()
            .cast::<JOBOBJECT_BASIC_PROCESS_ID_LIST>();
        let bytes = std::mem::size_of_val(buffer.as_slice()) as u32;
        // 超过上限时调用报错，但已经填好放得下的那些
        QueryInformationJobObject(
            job,
            JobObjectBasicProcessIdList,
            list.cast(),
            bytes,
            std::ptr::null_mut(),
        );
        let count = ((*list).NumberOfProcessIdsInList as usize).min(MAX_LISTED);
        let first = (&raw const (*list).ProcessIdList).cast::<usize>();
        (0..count).map(|index| *first.add(index) as u32).collect()
    }
}

/// 开着可见窗口的进程。
fn windowed_processes() -> HashSet<u32> {
    unsafe extern "system" fn visit(window: HWND, found: LPARAM) -> BOOL {
        // SAFETY: `found` 是下面传入的集合，枚举期间一直有效
        unsafe {
            if IsWindowVisible(window) != 0 {
                let mut pid = 0;
                GetWindowThreadProcessId(window, &mut pid);
                (*(found as *mut HashSet<u32>)).insert(pid);
            }
        }
        1
    }
    let mut found = HashSet::new();
    // SAFETY: 回调只在这次调用期间使用传入的指针
    unsafe {
        EnumWindows(Some(visit), (&raw mut found) as LPARAM);
    }
    found
}

pub(crate) fn reap(_dir: &Path) -> usize {
    0
}
