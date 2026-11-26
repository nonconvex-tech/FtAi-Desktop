//! 不带参数或只带 `--takeover`（客户端拉起）：起一个脱离客户端的 `--serve` 进程（`--takeover` 原样带上），把它 stdout 上的
//! 第一行（`ready`、`occupied` 或 `fatal`）原样转给客户端后退出。客户端只管拉起、读一行，怎样脱离由这里负责：
//! - Unix：`--serve` 进程一开始就 setsid（[`detach_session`]），终端关掉、客户端退出都带不走它；
//! - Windows：带着没有窗口的控制台起（`CREATE_NO_WINDOW`）。宿主再起的控制台程序（MCP 服务器、shell 命令）沿用这个控制台，
//!   不会各弹一个窗口；以 Node 的 `detached` 起就没有控制台，会弹。并请求脱离拉起者所在的作业对象（`CREATE_BREAKAWAY_FROM_JOB`），
//!   作业不允许时退回不带它：Node 把它起的进程放进关闭即结束的作业，但允许其中的进程起作业之外的子进程。
//!
//! `--serve` 进程的 stdout 是本进程的管道，stderr 沿用本进程的（日志装上之前的输出照样到客户端，之后由日志接走），stdin 是空设备。
//!
//! 宿主常驻，不能攥着拉起者那一边的管道，否则等这些管道读到结尾的一方（开发时的 `pnpm dev:electron`、SSH 会话）会一直等下去。
//! Unix 上除 0、1、2 外的描述符都带 CLOEXEC，0、1、2 换掉时原来的随之关闭。Windows 起子进程时交出全部可继承的句柄，拉起者
//! 从它的父进程继承来的（桌面端、终端的 stdout/stderr）也在其中，所以：按句柄清单（`PROC_THREAD_ATTRIBUTE_HANDLE_LIST`）只交出
//! 三个标准流；`--serve` 一开始把它们改成不可继承（[`detach_session`]），它再起的子进程只拿到明确交给它的；换掉标准流时关掉
//! 原来的（daemon.rs 的 `detach_stdio`、log.rs 的 `capture_stderr`）。

use std::io::{BufRead, Read, Write};

pub fn launch(takeover: bool) -> ! {
    let relayed = (|| -> anyhow::Result<String> {
        let (stdout, mut serve) = spawn_serve(takeover)?;
        let mut line = String::new();
        std::io::BufReader::new(stdout).read_line(&mut line)?;
        if line.trim().is_empty() {
            let status = serve.wait()?;
            anyhow::bail!("the host exited before it was ready ({status})");
        }
        Ok(line)
    })();
    match relayed {
        Ok(line) => {
            // 客户端已经不在时写不进去，不要紧：宿主照样起来
            let mut stdout = std::io::stdout().lock();
            let _ = stdout
                .write_all(line.as_bytes())
                .and_then(|()| stdout.flush());
            std::process::exit(0);
        }
        Err(error) => crate::runtime::fail(&error),
    }
}

/// `--serve` 进程离开拉起者：Unix 上离开它的会话与进程组，不再有控制终端；Windows 上标准流改成不可继承（模块说明），控制台与
/// 作业由 [`launch`] 的创建标志办到。
pub fn detach_session() {
    #[cfg(unix)]
    // SAFETY: setsid 只改本进程的会话；本进程不是进程组组长（由 launch 照常拉起），调用总会成功
    unsafe {
        libc::setsid();
    }
    #[cfg(windows)]
    // SAFETY: 只改本进程标准句柄的继承标志；std 的 `Stdio::inherit` 另复制一份可继承的交给子进程，不受影响。没有的句柄调用失败，忽略
    unsafe {
        use windows_sys::Win32::Foundation::{HANDLE_FLAG_INHERIT, SetHandleInformation};
        use windows_sys::Win32::System::Console::{
            GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE,
        };
        for which in [STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE] {
            SetHandleInformation(GetStdHandle(which), HANDLE_FLAG_INHERIT, 0);
        }
    }
}

#[cfg(unix)]
fn spawn_serve(takeover: bool) -> std::io::Result<(impl Read, std::process::Child)> {
    use std::process::{Command, Stdio};
    let mut child = Command::new(std::env::current_exe()?)
        .arg("--serve")
        .args(takeover.then_some("--takeover"))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()?;
    let stdout = child.stdout.take().expect("piped stdout");
    Ok((stdout, child))
}

/// Windows 上起的 `--serve` 进程。
#[cfg(windows)]
struct Serve(std::os::windows::io::OwnedHandle);

#[cfg(windows)]
impl Serve {
    fn wait(&mut self) -> std::io::Result<std::process::ExitStatus> {
        use std::os::windows::io::AsRawHandle;
        use std::os::windows::process::ExitStatusExt;
        use windows_sys::Win32::System::Threading::{
            GetExitCodeProcess, INFINITE, WaitForSingleObject,
        };
        let mut code = 0;
        // SAFETY: 句柄是本进程持有的进程句柄
        unsafe {
            WaitForSingleObject(self.0.as_raw_handle(), INFINITE);
            if GetExitCodeProcess(self.0.as_raw_handle(), &mut code) == 0 {
                return Err(std::io::Error::last_os_error());
            }
        }
        Ok(std::process::ExitStatus::from_raw(code))
    }
}

#[cfg(windows)]
fn spawn_serve(takeover: bool) -> std::io::Result<(impl Read, Serve)> {
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::io::{AsHandle, AsRawHandle, FromRawHandle, OwnedHandle};
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::Foundation::{
        CloseHandle, ERROR_ACCESS_DENIED, HANDLE_FLAG_INHERIT, SetHandleInformation,
    };
    use windows_sys::Win32::System::Threading::{
        CREATE_BREAKAWAY_FROM_JOB, CREATE_NO_WINDOW, CreateProcessW, DeleteProcThreadAttributeList,
        EXTENDED_STARTUPINFO_PRESENT, InitializeProcThreadAttributeList,
        PROC_THREAD_ATTRIBUTE_HANDLE_LIST, PROCESS_INFORMATION, STARTF_USESTDHANDLES,
        STARTUPINFOEXW, UpdateProcThreadAttribute,
    };

    let exe = std::env::current_exe()?;
    // 交给子进程的三个句柄都是本进程另开或复制的一份，设为可继承，函数返回时关掉：stdout 的写端关掉后，子进程退出时读端才读到结尾
    let stdin: OwnedHandle = std::fs::OpenOptions::new().read(true).open("NUL")?.into();
    let (reader, writer) = std::io::pipe()?;
    let writer: OwnedHandle = writer.into();
    let stderr: OwnedHandle = match std::io::stderr().as_handle().try_clone_to_owned() {
        Ok(handle) => handle,
        // 拉起者没给 stderr（图形程序起的）
        Err(_) => std::fs::OpenOptions::new().write(true).open("NUL")?.into(),
    };
    let handles = [
        stdin.as_raw_handle(),
        writer.as_raw_handle(),
        stderr.as_raw_handle(),
    ];
    for handle in handles {
        // SAFETY: 句柄由本函数持有
        if unsafe { SetHandleInformation(handle, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT) } == 0 {
            return Err(std::io::Error::last_os_error());
        }
    }
    let application: Vec<u16> = exe.as_os_str().encode_wide().chain([0]).collect();
    let mut command_line: Vec<u16> = "\""
        .encode_utf16()
        .chain(exe.as_os_str().encode_wide())
        .chain("\" --serve".encode_utf16())
        .chain(if takeover { " --takeover" } else { "" }.encode_utf16())
        .chain([0])
        .collect();
    // SAFETY: 属性表的缓冲区、句柄数组与两个宽字符串都活到 CreateProcessW 返回之后；结构体按文档清零后填写，返回的线程句柄
    // 当即关掉、进程句柄交给 OwnedHandle
    unsafe {
        let mut size = 0;
        InitializeProcThreadAttributeList(null_mut(), 1, 0, &mut size);
        let mut buffer = vec![0u64; size.div_ceil(8)];
        let list = buffer.as_mut_ptr().cast();
        if InitializeProcThreadAttributeList(list, 1, 0, &mut size) == 0 {
            return Err(std::io::Error::last_os_error());
        }
        if UpdateProcThreadAttribute(
            list,
            0,
            PROC_THREAD_ATTRIBUTE_HANDLE_LIST as usize,
            handles.as_ptr().cast(),
            std::mem::size_of_val(&handles),
            null_mut(),
            null(),
        ) == 0
        {
            let error = std::io::Error::last_os_error();
            DeleteProcThreadAttributeList(list);
            return Err(error);
        }
        let mut startup: STARTUPINFOEXW = std::mem::zeroed();
        startup.StartupInfo.cb = std::mem::size_of::<STARTUPINFOEXW>() as u32;
        startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        startup.StartupInfo.hStdInput = handles[0];
        startup.StartupInfo.hStdOutput = handles[1];
        startup.StartupInfo.hStdError = handles[2];
        startup.lpAttributeList = list;
        let mut info: PROCESS_INFORMATION = std::mem::zeroed();
        let mut create = |flags| {
            let created = CreateProcessW(
                application.as_ptr(),
                command_line.as_mut_ptr(),
                null(),
                null(),
                1,
                EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW | flags,
                null(),
                null(),
                &startup.StartupInfo,
                &mut info,
            );
            if created == 0 {
                Err(std::io::Error::last_os_error())
            } else {
                Ok(())
            }
        };
        let created = match create(CREATE_BREAKAWAY_FROM_JOB) {
            Err(error) if error.raw_os_error() == Some(ERROR_ACCESS_DENIED as i32) => create(0),
            created => created,
        };
        DeleteProcThreadAttributeList(list);
        created?;
        CloseHandle(info.hThread);
        Ok((reader, Serve(OwnedHandle::from_raw_handle(info.hProcess))))
    }
}
