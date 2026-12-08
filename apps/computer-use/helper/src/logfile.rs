//! 文件日志：macOS 在 `$HOME/Library/Logs/FtAi Desktop/<日期>-computer-use.log`，
//! Windows 在 `%APPDATA%\FtAi Desktop\logs\<日期>-computer-use.log`，按本地日期每天一个文件。
//!
//! 只由小程序的 `main` 安装（`init`）。`Server` / `Service` 会在测试进程里直接构造，
//! 测试进程的环境变量是全进程共享的、测试又并行，没法按测试改；在那里安装就会往开发者
//! 自己的日志目录写文件。没安装时 `log` 宏什么都不做。
//!
//! 与 FtAi 桌面端的日志放在同一个目录，文件名带 `computer-use` 区分。
//! 记什么由调用处决定：只记方法名、耗时、错误码、包名，不记界面里的文字。

use log::{LevelFilter, Log, Metadata, Record};
use std::fs::{File, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use std::sync::Mutex;

/// 安装文件日志。日志目录取不到或建不出来时退到标准错误输出，不让日志问题影响服务。
pub fn init() {
    let directory =
        default_log_dir().filter(|directory| std::fs::create_dir_all(directory).is_ok());
    let logger = FileLogger {
        directory,
        current: Mutex::new(None),
    };
    if log::set_boxed_logger(Box::new(logger)).is_ok() {
        log::set_max_level(LevelFilter::Info);
    }
}

#[cfg(target_os = "macos")]
fn default_log_dir() -> Option<PathBuf> {
    std::env::var_os("HOME").map(|home| PathBuf::from(home).join("Library/Logs/FtAi Desktop"))
}

#[cfg(target_os = "windows")]
fn default_log_dir() -> Option<PathBuf> {
    std::env::var_os("APPDATA")
        .filter(|v| !v.is_empty())
        .map(|app_data| PathBuf::from(app_data).join("FtAi Desktop").join("logs"))
}

struct FileLogger {
    /// `None` 表示写标准错误输出。
    directory: Option<PathBuf>,
    /// 当前打开的文件及其日期；跨过零点时换文件。
    current: Mutex<Option<(String, File)>>,
}

impl Log for FileLogger {
    fn enabled(&self, metadata: &Metadata<'_>) -> bool {
        metadata.level() <= LevelFilter::Info
    }

    fn log(&self, record: &Record<'_>) {
        if !self.enabled(record.metadata()) {
            return;
        }
        let now = LocalTime::now();
        let line = format!(
            "{} {:<5} [{}] {}\n",
            now.timestamp(),
            record.level(),
            std::process::id(),
            record.args()
        );
        let Some(directory) = &self.directory else {
            let _ = std::io::stderr().write_all(line.as_bytes());
            return;
        };

        let mut current = self.current.lock().unwrap_or_else(|e| e.into_inner());
        let date = now.date();
        if current
            .as_ref()
            .is_none_or(|(open_date, _)| *open_date != date)
        {
            let path = directory.join(format!("{date}-computer-use.log"));
            *current = OpenOptions::new()
                .create(true)
                .append(true)
                .open(path)
                .ok()
                .map(|file| (date, file));
        }
        if let Some((_, file)) = current.as_mut() {
            let _ = file.write_all(line.as_bytes());
        }
    }

    fn flush(&self) {
        let mut current = self.current.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((_, file)) = current.as_mut() {
            let _ = file.flush();
        }
    }
}

/// 本地时间（按系统时区），只用于日志的时间戳与文件名。
struct LocalTime {
    year: i32,
    month: u32,
    day: u32,
    hour: u32,
    minute: u32,
    second: u32,
    millis: u32,
}

impl LocalTime {
    #[cfg(target_os = "macos")]
    fn now() -> LocalTime {
        use std::time::{SystemTime, UNIX_EPOCH};

        let since_epoch = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default();
        let seconds = since_epoch.as_secs() as libc::time_t;
        // SAFETY: tm 是纯数据结构，全零是合法的初始值。
        let mut tm: libc::tm = unsafe { std::mem::zeroed() };
        // SAFETY: localtime_r 是线程安全版本，两个指针都指向本地变量。
        unsafe { libc::localtime_r(&seconds, &mut tm) };
        LocalTime {
            year: tm.tm_year + 1900,
            month: (tm.tm_mon + 1) as u32,
            day: tm.tm_mday as u32,
            hour: tm.tm_hour as u32,
            minute: tm.tm_min as u32,
            second: tm.tm_sec as u32,
            millis: since_epoch.subsec_millis(),
        }
    }

    #[cfg(target_os = "windows")]
    fn now() -> LocalTime {
        // SAFETY: GetLocalTime 无前置条件，返回纯值结构体 SYSTEMTIME。
        let st = unsafe { windows::Win32::System::SystemInformation::GetLocalTime() };
        LocalTime {
            year: i32::from(st.wYear),
            month: u32::from(st.wMonth),
            day: u32::from(st.wDay),
            hour: u32::from(st.wHour),
            minute: u32::from(st.wMinute),
            second: u32::from(st.wSecond),
            millis: u32::from(st.wMilliseconds),
        }
    }

    /// `2026-10-26`
    fn date(&self) -> String {
        format!("{:04}-{:02}-{:02}", self.year, self.month, self.day)
    }

    /// `2026-10-26 14:03:05.123`
    fn timestamp(&self) -> String {
        format!(
            "{} {:02}:{:02}:{:02}.{:03}",
            self.date(),
            self.hour,
            self.minute,
            self.second,
            self.millis
        )
    }
}
