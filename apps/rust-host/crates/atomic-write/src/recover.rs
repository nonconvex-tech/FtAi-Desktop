//! 读一份会被改写的小文件，把「读不出来」分清楚：坏了、暂时读不了、由更新的版本写下，三种情形各有各的处理。
//!
//! 都当成空文件的话，下一次改写就会把用户原来的内容盖掉。这里的规则是：
//!
//! - **坏了**（内容不合格式）：先把原文件改名为 `<文件>.corrupt.<毫秒时间戳>.bak` 留底，再从空的开始，功能照常可用。每个文件留
//!   最近 [`KEPT_BACKUPS`] 份；
//! - **读不了**（权限、被占用、磁盘错误）：文件可能是好的，不改名，也不许改写；
//! - **更新的版本写下的**：同样不许改写，装回新版还能用。
//!
//! 主进程的 `apps/electron/main/resilient-file.ts` 是同一套规则。

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::sibling;

/// 每个文件留几份坏掉的原件。
pub const KEPT_BACKUPS: usize = 3;

/// 解析函数为什么不接受文件内容。
#[derive(Debug)]
pub enum Rejected {
    /// 不合格式，附原因（只进日志，不带文件内容）。
    Corrupt(String),
    /// 格式版本比本程序认得的新。
    Newer(u64),
}

/// 读到的结果。
#[derive(Debug)]
pub enum Loaded<T> {
    /// 文件不在，从空的开始。
    Missing,
    Ok(T),
    /// 内容坏了，原件已改名到 `backup`，从空的开始。
    Recovered {
        backup: PathBuf,
    },
    /// 现在不能用，也不能改写。
    ReadOnly(ReadOnly),
}

/// 文件不能改写：现有内容读不出来，盖掉就找不回了。
#[derive(Debug)]
pub struct ReadOnly {
    path: PathBuf,
    reason: Reason,
}

#[derive(Debug)]
enum Reason {
    Unreadable(io::Error),
    Newer(u64),
}

impl ReadOnly {
    /// 稳定错误码。
    pub const CODE: &str = "storage/read_only";
}

impl std::fmt::Display for ReadOnly {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let path = self.path.display();
        match &self.reason {
            Reason::Unreadable(error) => {
                write!(f, "{path} cannot be read, so it is left untouched: {error}")
            }
            Reason::Newer(version) => write!(
                f,
                "{path} was written by a newer version (format {version}), so it is left untouched"
            ),
        }
    }
}

impl std::error::Error for ReadOnly {}

impl<T> Loaded<T> {
    /// 要在现有内容上改写时用：没有可用的旧内容是 None，不能改写时报错。
    pub fn for_update(self) -> Result<Option<T>, ReadOnly> {
        match self {
            Loaded::Ok(value) => Ok(Some(value)),
            Loaded::Missing | Loaded::Recovered { .. } => Ok(None),
            Loaded::ReadOnly(error) => Err(error),
        }
    }
}

/// 读 `path` 并交给 `parse`。坏掉的文件在返回之前已经留底；留不了底（目录不可写）时按读不了处理，不去盖它。
///
/// 会改写的调用方要在自己的锁里读，再接着写。
pub fn load<T>(path: &Path, parse: impl FnOnce(&[u8]) -> Result<T, Rejected>) -> Loaded<T> {
    let read_only = |reason| {
        let error = ReadOnly {
            path: path.to_owned(),
            reason,
        };
        tracing::error!("{error}");
        Loaded::ReadOnly(error)
    };
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Loaded::Missing,
        Err(error) => return read_only(Reason::Unreadable(error)),
    };
    match parse(&bytes) {
        Ok(value) => Loaded::Ok(value),
        Err(Rejected::Newer(version)) => read_only(Reason::Newer(version)),
        Err(Rejected::Corrupt(why)) => match set_aside(path) {
            Ok(backup) => {
                tracing::error!(
                    "{} is damaged ({why}); it was kept as {} and starts over empty",
                    path.display(),
                    backup.display()
                );
                Loaded::Recovered { backup }
            }
            // 别的进程刚把它改名留底了
            Err(error) if error.kind() == io::ErrorKind::NotFound => Loaded::Missing,
            Err(error) => read_only(Reason::Unreadable(error)),
        },
    }
}

/// 改名留底，再清掉更早的。
fn set_aside(path: &Path) -> io::Result<PathBuf> {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    let backup = sibling(path, &format!(".corrupt.{now}.bak"));
    fs::rename(path, &backup)?;
    // 清理只是省地方，失败不影响留底
    let _ = drop_old_backups(path);
    Ok(backup)
}

fn drop_old_backups(path: &Path) -> io::Result<()> {
    let (Some(dir), Some(name)) = (path.parent(), path.file_name()) else {
        return Ok(());
    };
    let prefix = format!("{}.corrupt.", name.to_string_lossy());
    let mut backups: Vec<(u128, PathBuf)> = fs::read_dir(dir)?
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().into_owned();
            let time = name.strip_prefix(&prefix)?.strip_suffix(".bak")?;
            Some((time.parse().ok()?, entry.path()))
        })
        .collect();
    backups.sort();
    for (_, old) in backups.iter().rev().skip(KEPT_BACKUPS) {
        fs::remove_file(old)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 一行一个数字；`v<数字>` 表示更新的格式。
    fn number(bytes: &[u8]) -> Result<u32, Rejected> {
        let text = String::from_utf8_lossy(bytes);
        if let Some(version) = text.strip_prefix('v') {
            return Err(Rejected::Newer(version.parse().unwrap()));
        }
        text.parse()
            .map_err(|_| Rejected::Corrupt("not a number".into()))
    }

    fn names(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(dir)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }

    #[test]
    fn a_damaged_file_is_kept_aside_and_starts_over() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.json");
        assert!(matches!(load(&path, number), Loaded::Missing));
        fs::write(&path, "7").unwrap();
        assert!(matches!(load(&path, number), Loaded::Ok(7)));

        fs::write(&path, "damaged").unwrap();
        let Loaded::Recovered { backup } = load(&path, number) else {
            panic!("the damaged file is recovered");
        };
        assert_eq!(fs::read_to_string(backup).unwrap(), "damaged");
        assert!(!path.exists());
    }

    /// 只留最近几份，别的文件的留底不碰。
    #[test]
    fn only_the_latest_backups_are_kept() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.json");
        for time in 1..=4 {
            fs::write(sibling(&path, &format!(".corrupt.{time}.bak")), "").unwrap();
        }
        fs::write(dir.path().join("b.json.corrupt.1.bak"), "").unwrap();
        fs::write(&path, "damaged").unwrap();
        load(&path, number).for_update().unwrap();
        let names = names(dir.path());
        assert_eq!(names.len(), KEPT_BACKUPS + 1);
        assert!(names.contains(&"a.json.corrupt.4.bak".to_owned()));
        assert!(!names.contains(&"a.json.corrupt.2.bak".to_owned()));
        assert!(names.contains(&"b.json.corrupt.1.bak".to_owned()));
    }

    /// 读不了的（这里是一个目录）与更新版本写下的都不动、不许改写。
    #[test]
    fn unreadable_and_newer_files_are_left_untouched() {
        let dir = tempfile::tempdir().unwrap();
        let unreadable = dir.path().join("dir");
        fs::create_dir(&unreadable).unwrap();
        assert!(load(&unreadable, number).for_update().is_err());

        let newer = dir.path().join("newer.json");
        fs::write(&newer, "v9").unwrap();
        assert!(load(&newer, number).for_update().is_err());
        assert_eq!(fs::read_to_string(&newer).unwrap(), "v9");
        assert_eq!(names(dir.path()), ["dir", "newer.json"]);
    }
}
