//! 文件日志：`$HOME/Library/Logs/FtAi Desktop/<日期>-computer-use.log`，按本地日期每天一个文件。
//! 只在 macOS 编译。
//!
//! 只由小程序的 `main` 安装（`init`）。`Server` / `Service` 会在测试进程里直接构造，
//! 测试进程的 `HOME` 是全进程共享的、测试又并行，没法按测试改；在那里安装就会往开发者
//! 自己的 `~/Library/Logs` 写文件。没安装时 `log` 宏什么都不做。
//!
//! 与 FtAi 桌面端的日志放在同一个目录，文件名带 `computer-use` 区分。
//! 记什么由调用处决定：只记方法名、耗时、错误码、包名，不记界面里的文字。

use log::{LevelFilter, Log, Metadata, Record};
use std::fs::{File, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

/// 安装文件日志。`HOME` 取不到或目录建不出来时退到标准错误输出，不让日志问题影响服务。
pub fn init() {
    let directory = std::env::var_os("HOME")
        .map(|home| PathBuf::from(home).join("Library/Logs/FtAi Desktop"))
        .filter(|directory| std::fs::create_dir_all(directory).is_ok());
    let logger = FileLogger {
        directory,
        current: Mutex::new(None),
    };
    if log::set_boxed_logger(Box::new(logger)).is_ok() {
        log::set_max_level(LevelFilter::Info);
    }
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
    tm: libc::tm,
    millis: u32,
}

impl LocalTime {
    fn now() -> LocalTime {
        let since_epoch = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default();
        let seconds = since_epoch.as_secs() as libc::time_t;
        // SAFETY: tm 是纯数据结构，全零是合法的初始值。
        let mut tm: libc::tm = unsafe { std::mem::zeroed() };
        // SAFETY: localtime_r 是线程安全版本，两个指针都指向本地变量。
        unsafe { libc::localtime_r(&seconds, &mut tm) };
        LocalTime {
            tm,
            millis: since_epoch.subsec_millis(),
        }
    }

    /// `2026-10-26`
    fn date(&self) -> String {
        format!(
            "{:04}-{:02}-{:02}",
            self.tm.tm_year + 1900,
            self.tm.tm_mon + 1,
            self.tm.tm_mday
        )
    }

    /// `2026-10-26 14:03:05.123`
    fn timestamp(&self) -> String {
        format!(
            "{} {:02}:{:02}:{:02}.{:03}",
            self.date(),
            self.tm.tm_hour,
            self.tm.tm_min,
            self.tm.tm_sec,
            self.millis
        )
    }
}
