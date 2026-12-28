//! worker 进程自己上的锁：禁文件、网络与起进程。
//!
//! 第一层是引擎：QuickJS 里没有任何文件、网络与进程接口，模型代码只能经标准输入输出请宿主调工具。这里是第二层，
//! 引擎自身有内存安全漏洞、代码跑出引擎时由操作系统挡住。**锁不上就退出，绝不在没有第二层时运行模型代码。**
//!
//! | 平台 | 办法 | 边界 |
//! |---|---|---|
//! | macOS | Seatbelt 的 `(deny default)`，进程自己调 `sandbox_init` | 文件、网络、起进程与系统服务全禁，已打开的管道照用 |
//! | Linux | seccomp 白名单，其余系统调用一律返回 `EPERM` | 同上。不用 bwrap：它不禁起进程，而且没装或在容器里时用不了 |
//! | Windows | 不带任何能力的 AppContainer，外加最多一个进程的作业 | 用户的文件、网络、起进程都禁；系统目录等对所有应用包开放的位置仍可读 |
//!
//! 限制都不能撤销。macOS 与 Linux 由进程自己锁（[`lock`]），等引擎、线程与时区都备好，之后只剩计算与读写管道。Windows 的
//! AppContainer 只能在创建进程时指定，所以先由 [`enter`] 把自己在里面重起一份。

use anyhow::Result;

/// 进程一起来就调用。Windows 上在 AppContainer 里重起自己（同样的参数与标准输入输出），等它结束后以同样的退出码退出，
/// 不返回；已经在里面时直接返回。其他平台什么也不做。
pub fn enter() -> Result<()> {
    #[cfg(windows)]
    if !windows::confined()? {
        let code = windows::relaunch()?;
        // 0xC 开头的是系统给的异常码：没起来或崩了，里面的进程来不及自己说
        if code >= 0xC000_0000 {
            eprintln!("the confined process failed with status {code:#010x}");
        }
        std::process::exit(code as i32);
    }
    Ok(())
}

/// 读到模型代码之前调用，锁住整个进程（全部线程）。
pub fn lock() -> Result<()> {
    #[cfg(target_os = "macos")]
    return macos::lock();
    #[cfg(target_os = "linux")]
    return linux::lock();
    #[cfg(windows)]
    return match windows::confined()? {
        true => Ok(()),
        false => anyhow::bail!("the process is not in an AppContainer"),
    };
    #[allow(unreachable_code)]
    {
        anyhow::bail!("no way to confine a process on this platform")
    }
}

#[cfg(target_os = "macos")]
mod macos {
    use std::ffi::{CStr, c_char, c_int};

    // libSystem 自带。头文件标了弃用，但没有替代它的公开接口，命令沙箱用的 sandbox-exec 也是它
    unsafe extern "C" {
        fn sandbox_init(profile: *const c_char, flags: u64, error: *mut *mut c_char) -> c_int;
        fn sandbox_free_error(error: *mut c_char);
    }

    const PROFILE: &CStr = c"(version 1)(deny default)";

    pub fn lock() -> anyhow::Result<()> {
        let mut error = std::ptr::null_mut();
        // SAFETY：两个指针都有效；失败时 error 指向要用 sandbox_free_error 释放的字符串
        unsafe {
            if sandbox_init(PROFILE.as_ptr(), 0, &mut error) == 0 {
                return Ok(());
            }
            let detail = if error.is_null() {
                std::io::Error::last_os_error().to_string()
            } else {
                let text = CStr::from_ptr(error).to_string_lossy().into_owned();
                sandbox_free_error(error);
                text
            };
            anyhow::bail!("sandbox_init failed: {detail}")
        }
    }
}

#[cfg(target_os = "linux")]
mod linux {
    use anyhow::Context as _;
    use seccompiler::{BpfProgram, SeccompAction, SeccompFilter, apply_filter_all_threads};

    /// 锁住之后还要用的：读写已打开的管道、内存、线程间的等待、时钟、信号与退出。
    /// 没列的（打开文件、套接字、起进程或线程、`ioctl`、`io_uring` 等）一律 `EPERM`。
    const ALLOWED: &[libc::c_long] = &[
        libc::SYS_read,
        libc::SYS_write,
        libc::SYS_writev,
        libc::SYS_close,
        libc::SYS_brk,
        libc::SYS_mmap,
        libc::SYS_mremap,
        libc::SYS_munmap,
        libc::SYS_mprotect,
        libc::SYS_madvise,
        libc::SYS_futex,
        libc::SYS_sched_yield,
        libc::SYS_clock_gettime,
        libc::SYS_clock_nanosleep,
        libc::SYS_nanosleep,
        libc::SYS_gettimeofday,
        libc::SYS_getrandom,
        libc::SYS_restart_syscall,
        libc::SYS_rt_sigaction,
        libc::SYS_rt_sigprocmask,
        libc::SYS_rt_sigreturn,
        libc::SYS_sigaltstack,
        libc::SYS_getpid,
        libc::SYS_gettid,
        libc::SYS_tgkill,
        libc::SYS_exit,
        libc::SYS_exit_group,
        // 线程刚起来、还没跑到我们的代码时 libc 要登记的
        libc::SYS_set_robust_list,
        libc::SYS_rseq,
        libc::SYS_prctl,
    ];

    pub fn lock() -> anyhow::Result<()> {
        let filter = SeccompFilter::new(
            ALLOWED.iter().map(|call| (*call, Vec::new())).collect(),
            SeccompAction::Errno(libc::EPERM as u32),
            SeccompAction::Allow,
            std::env::consts::ARCH.try_into()?,
        )?;
        let program: BpfProgram = filter.try_into()?;
        apply_filter_all_threads(&program).context("cannot install the seccomp filter")
    }
}

#[cfg(windows)]
mod windows {
    use std::ffi::OsStr;
    use std::io::{Error, Result};
    use std::mem::{size_of, zeroed};
    use std::os::windows::ffi::OsStrExt;
    use std::ptr::{null, null_mut};

    use windows_sys::Win32::Foundation::{
        CloseHandle, HANDLE, HANDLE_FLAG_INHERIT, SetHandleInformation, WAIT_OBJECT_0,
    };
    use windows_sys::Win32::Security::Isolation::{
        CreateAppContainerProfile, DeriveAppContainerSidFromAppContainerName,
    };
    use windows_sys::Win32::Security::{
        FreeSid, GetTokenInformation, PSID, SECURITY_CAPABILITIES, TOKEN_QUERY, TokenIsAppContainer,
    };
    use windows_sys::Win32::System::Console::{
        GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE,
    };
    use windows_sys::Win32::System::JobObjects::{
        CreateJobObjectW, JOB_OBJECT_LIMIT_ACTIVE_PROCESS,
        JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
        SetInformationJobObject,
    };
    use windows_sys::Win32::System::Threading::{
        CreateProcessW, DETACHED_PROCESS, DeleteProcThreadAttributeList,
        EXTENDED_STARTUPINFO_PRESENT, GetCurrentProcess, GetExitCodeProcess, INFINITE,
        InitializeProcThreadAttributeList, LPPROC_THREAD_ATTRIBUTE_LIST, OpenProcessToken,
        PROC_THREAD_ATTRIBUTE_HANDLE_LIST, PROC_THREAD_ATTRIBUTE_JOB_LIST,
        PROC_THREAD_ATTRIBUTE_MITIGATION_POLICY, PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES,
        PROCESS_INFORMATION, STARTF_USESTDHANDLES, STARTUPINFOEXW, UpdateProcThreadAttribute,
        WaitForSingleObject,
    };

    /// AppContainer 的名字。系统要求先为当前用户登记一次（注册表里一项，加 `%LOCALAPPDATA%\Packages` 下一个目录），没登记过
    /// 就建不了进程；目录里没有我们写的东西。
    const CONTAINER: &str = "FtAi.CodeWorker";

    /// PROCESS_CREATION_MITIGATION_POLICY_WIN32K_SYSTEM_CALL_DISABLE_ALWAYS_ON（winbase.h，windows-sys 里没有）：
    /// 禁掉图形子系统的系统调用，少一大块内核攻击面。可执行文件因此不能一启动就加载 user32.dll，见 `ftai-host` 的 build.rs。
    const MITIGATIONS: u64 = 1 << 28;

    /// 用完即关的句柄。
    struct Owned(HANDLE);
    impl Drop for Owned {
        fn drop(&mut self) {
            // SAFETY：句柄由本模块打开，只关这一次
            unsafe { CloseHandle(self.0) };
        }
    }

    struct Sid(PSID);
    impl Sid {
        /// 容器的 SID；没登记过就登记。
        fn of_container() -> Result<Sid> {
            // HRESULT_FROM_WIN32(ERROR_ALREADY_EXISTS)
            const ALREADY_EXISTS: i32 = 0x8007_00B7_u32 as i32;
            let name = wide(OsStr::new(CONTAINER));
            let mut sid = null_mut();
            // SAFETY：名字以 0 结尾，sid 是有效的输出位置；不要任何能力
            let status = unsafe {
                match CreateAppContainerProfile(
                    name.as_ptr(),
                    name.as_ptr(),
                    name.as_ptr(),
                    null(),
                    0,
                    &mut sid,
                ) {
                    ALREADY_EXISTS => {
                        DeriveAppContainerSidFromAppContainerName(name.as_ptr(), &mut sid)
                    }
                    status => status,
                }
            };
            if status < 0 {
                return Err(Error::from_raw_os_error(status));
            }
            Ok(Sid(sid))
        }
    }
    impl Drop for Sid {
        fn drop(&mut self) {
            // SAFETY：由上面两个函数之一分配，文档要求用 FreeSid 释放
            unsafe { FreeSid(self.0) };
        }
    }

    /// 进程属性表。缓冲区按指针对齐，析构时释放表里的内部状态。
    struct Attributes(Vec<usize>);
    impl Attributes {
        fn new(count: u32) -> Result<Self> {
            let mut size = 0;
            // SAFETY：第一次只问大小，第二次的缓冲区至少有这么大
            unsafe {
                InitializeProcThreadAttributeList(null_mut(), count, 0, &mut size);
                let mut list = Attributes(vec![0; size.div_ceil(size_of::<usize>())]);
                check(InitializeProcThreadAttributeList(
                    list.as_ptr(),
                    count,
                    0,
                    &mut size,
                ))?;
                Ok(list)
            }
        }

        fn as_ptr(&mut self) -> LPPROC_THREAD_ATTRIBUTE_LIST {
            self.0.as_mut_ptr().cast()
        }

        /// 表里只存指针：`value` 要活到进程建好之后。
        fn set<T>(&mut self, attribute: u32, value: &[T]) -> Result<()> {
            // SAFETY：大小就是切片的字节数，存活由调用方保证
            check(unsafe {
                UpdateProcThreadAttribute(
                    self.as_ptr(),
                    0,
                    attribute as usize,
                    value.as_ptr().cast(),
                    size_of_val(value),
                    null_mut(),
                    null(),
                )
            })
        }
    }
    impl Drop for Attributes {
        fn drop(&mut self) {
            // SAFETY：new 成功后才有值
            unsafe { DeleteProcThreadAttributeList(self.as_ptr()) };
        }
    }

    fn check(ok: i32) -> Result<()> {
        if ok == 0 {
            Err(Error::last_os_error())
        } else {
            Ok(())
        }
    }

    fn wide(text: &OsStr) -> Vec<u16> {
        text.encode_wide().chain([0]).collect()
    }

    /// 本进程是否在 AppContainer 里。
    pub fn confined() -> Result<bool> {
        // SAFETY：输出缓冲区是一个 u32，与 TokenIsAppContainer 要求的一致
        unsafe {
            let mut token = null_mut();
            check(OpenProcessToken(
                GetCurrentProcess(),
                TOKEN_QUERY,
                &mut token,
            ))?;
            let token = Owned(token);
            let (mut value, mut length) = (0u32, 0u32);
            check(GetTokenInformation(
                token.0,
                TokenIsAppContainer,
                (&raw mut value).cast(),
                size_of::<u32>() as u32,
                &mut length,
            ))?;
            Ok(value != 0)
        }
    }

    /// 在 AppContainer 里重起自己，接上同一组标准输入输出，等它结束，返回它的退出码。
    ///
    /// 里面的进程放进一个作业：最多一个进程（起不了子进程）；本进程被宿主结束时作业句柄随之关闭，它也立即结束。
    pub fn relaunch() -> Result<u32> {
        // SAFETY：传给系统的指针都指向活到调用结束的局部变量，句柄由 Owned 关闭
        unsafe {
            let job = CreateJobObjectW(null(), null());
            check(i32::from(!job.is_null()))?;
            let job = Owned(job);
            let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = zeroed();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
                | JOB_OBJECT_LIMIT_ACTIVE_PROCESS
                | JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION;
            limits.BasicLimitInformation.ActiveProcessLimit = 1;
            check(SetInformationJobObject(
                job.0,
                JobObjectExtendedLimitInformation,
                (&raw const limits).cast(),
                size_of_val(&limits) as u32,
            ))?;

            let sid = Sid::of_container()?;
            let capabilities = [SECURITY_CAPABILITIES {
                AppContainerSid: sid.0,
                Capabilities: null_mut(),
                CapabilityCount: 0,
                Reserved: 0,
            }];

            // 只继承这三个句柄，本进程别的句柄不带进去
            let handles =
                [STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE].map(|id| GetStdHandle(id));
            for handle in handles {
                check(SetHandleInformation(
                    handle,
                    HANDLE_FLAG_INHERIT,
                    HANDLE_FLAG_INHERIT,
                ))?;
            }
            let jobs = [job.0];
            let mitigations = [MITIGATIONS];
            let mut attributes = Attributes::new(4)?;
            attributes.set(PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, &capabilities)?;
            attributes.set(PROC_THREAD_ATTRIBUTE_HANDLE_LIST, &handles)?;
            attributes.set(PROC_THREAD_ATTRIBUTE_JOB_LIST, &jobs)?;
            attributes.set(PROC_THREAD_ATTRIBUTE_MITIGATION_POLICY, &mitigations)?;

            let mut startup: STARTUPINFOEXW = zeroed();
            startup.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
            startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
            [
                startup.StartupInfo.hStdInput,
                startup.StartupInfo.hStdOutput,
                startup.StartupInfo.hStdError,
            ] = handles;
            startup.lpAttributeList = attributes.as_ptr();

            // 参数原样照抄：命令行整串传下去，不重新拼引号
            let program = wide(std::env::current_exe()?.as_os_str());
            let mut command = command_line();
            let mut process: PROCESS_INFORMATION = zeroed();
            check(CreateProcessW(
                program.as_ptr(),
                command.as_mut_ptr(),
                null(),
                null(),
                1,
                EXTENDED_STARTUPINFO_PRESENT | DETACHED_PROCESS,
                null(),
                null(),
                &startup.StartupInfo,
                &mut process,
            ))?;
            let (process, _thread) = (Owned(process.hProcess), Owned(process.hThread));
            // 自己不再读写这两个：里面的进程结束时管道就到头，宿主不必等本进程。标准错误留着报告它的下场
            CloseHandle(handles[0]);
            CloseHandle(handles[1]);
            if WaitForSingleObject(process.0, INFINITE) != WAIT_OBJECT_0 {
                return Err(Error::last_os_error());
            }
            let mut code = 0;
            check(GetExitCodeProcess(process.0, &mut code))?;
            Ok(code)
        }
    }

    /// 本进程的命令行原文，以 0 结尾。CreateProcessW 要求缓冲区可写，所以复制一份。
    fn command_line() -> Vec<u16> {
        use windows_sys::Win32::System::Environment::GetCommandLineW;
        // SAFETY：GetCommandLineW 返回以 0 结尾、进程存续期间一直有效的字符串
        unsafe {
            let line = GetCommandLineW();
            let length = (0..).take_while(|at| *line.add(*at) != 0).count();
            std::slice::from_raw_parts(line, length + 1).to_vec()
        }
    }
}
