//! 路径里的 `~` 与目录列举：控制端在这台机器上添加项目时，用户既不在这台机器前，也不一定记得完整路径。
//!
//! 只列目录的名字，不列文件、不给内容与大小：这里对控制端放开（`workspace.listDirs`），能看到的不超过选一个项目目录要用的。

use std::path::{Path, PathBuf};

use ftai_remote::RemoteError;
use serde::Serialize;
use serde_json::json;

use crate::registry::realpath_normalize;

/// 一次最多给出的目录数；更多的用户直接输入路径。
pub const MAX_ENTRIES: usize = 200;
/// 一个目录里最多看这么多项：几十万个文件的目录全部看完、排好序要很久。
const MAX_SCANNED: usize = 20_000;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DirEntry {
    pub name: String,
    pub path: String,
}

/// 一个目录里的子目录。路径都是真实路径，与登记的项目同一种写法。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DirListing {
    pub path: String,
    /// 上一级；根目录没有。
    pub parent: Option<String>,
    /// 主目录，界面据此把路径缩写成 `~`；读不到时没有。
    pub home: Option<String>,
    /// 按名字排序，不分大小写。
    pub entries: Vec<DirEntry>,
    /// 还有没给出的。
    pub truncated: bool,
}

/// 主目录的真实路径。
pub fn home_dir() -> Option<PathBuf> {
    let home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .filter(|home| !home.is_empty())?;
    dunce::canonicalize(home).ok()
}

/// 把开头的 `~`（单独一个，或后面跟着分隔符）换成主目录；别的写法（含 `~user`）与读不到主目录时原样返回。
pub fn expand_home(path: &str, home: Option<&Path>) -> PathBuf {
    let rest = path.strip_prefix('~').filter(|rest| {
        rest.is_empty() || rest.starts_with(|c| c == '/' || (cfg!(windows) && c == '\\'))
    });
    match (rest, home) {
        // 去掉分隔符再接：带着它时 `join` 会当成绝对路径，把主目录整个换掉
        (Some(rest), Some(home)) => home.join(rest.trim_start_matches(['/', '\\'])),
        _ => PathBuf::from(path),
    }
}

/// 列出 `path` 下的子目录，不给时是主目录。会读磁盘，在阻塞线程上调用。
pub fn list(
    path: Option<&str>,
    show_hidden: bool,
    home: Option<&Path>,
) -> Result<DirListing, RemoteError> {
    let requested = path.unwrap_or("~");
    let invalid = |detail: String| {
        RemoteError::new(
            "workspace/invalid-path",
            format!("cannot list \"{requested}\": {detail}"),
        )
        .with_details(json!({ "path": requested }))
    };
    let canonical = realpath_normalize(&expand_home(requested, home).to_string_lossy())
        .map_err(|error| invalid(error.to_string()))?;
    let dir = Path::new(&canonical);
    let mut scanned = std::fs::read_dir(dir).map_err(|error| invalid(error.to_string()))?;
    let mut names: Vec<String> = scanned
        .by_ref()
        .take(MAX_SCANNED)
        .filter_map(Result::ok)
        .filter(|entry| is_dir(entry) && (show_hidden || !is_hidden(entry)))
        // 不是 UTF-8 的名字传过去就变了样，点了也打不开
        .filter_map(|entry| entry.file_name().into_string().ok())
        .collect();
    let unseen = scanned.next().is_some();
    names.sort_by_cached_key(|name| (name.to_lowercase(), name.clone()));
    let mut entries: Vec<DirEntry> = names
        .into_iter()
        .map(|name| (dir.join(&name), name))
        // 排好序再查权限：只查要给出的这些
        .filter(|(path, _)| can_open(path))
        .take(MAX_ENTRIES + 1)
        .map(|(path, name)| DirEntry {
            path: path.to_string_lossy().into_owned(),
            name,
        })
        .collect();
    let truncated = unseen || entries.len() > MAX_ENTRIES;
    entries.truncate(MAX_ENTRIES);
    Ok(DirListing {
        parent: dir
            .parent()
            .map(|parent| parent.to_string_lossy().into_owned()),
        home: home.map(|home| home.to_string_lossy().into_owned()),
        entries,
        truncated,
        path: canonical,
    })
}

/// 是不是目录；指向目录的符号链接也算，指向的地方不在了的不算。
fn is_dir(entry: &std::fs::DirEntry) -> bool {
    match entry.file_type() {
        Ok(kind) if kind.is_symlink() => entry.path().is_dir(),
        Ok(kind) => kind.is_dir(),
        Err(_) => false,
    }
}

fn is_hidden(entry: &std::fs::DirEntry) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_HIDDEN: u32 = 0x2;
        if entry
            .metadata()
            .is_ok_and(|metadata| metadata.file_attributes() & FILE_ATTRIBUTE_HIDDEN != 0)
        {
            return true;
        }
    }
    entry.file_name().to_string_lossy().starts_with('.')
}

/// 当前用户能不能打开这个目录。Unix 上只问权限位、不真的打开：macOS 上打开「文稿」「下载」这类目录会在那台电脑上弹授权框，
/// 列一次主目录就弹好几个，没人点时还一直卡着。
#[cfg(unix)]
fn can_open(path: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    std::ffi::CString::new(path.as_os_str().as_bytes()).is_ok_and(|path| {
        // SAFETY: 传入的是以 NUL 结尾的字符串，access 只读它
        unsafe { libc::access(path.as_ptr(), libc::R_OK | libc::X_OK) == 0 }
    })
}

#[cfg(not(unix))]
fn can_open(path: &Path) -> bool {
    std::fs::read_dir(path).is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_leading_tilde_segment_is_the_home() {
        let home = Path::new("/home/me");
        let expand = |path: &str| expand_home(path, Some(home));
        assert_eq!(expand("~"), home);
        assert_eq!(expand("~/"), home);
        assert_eq!(expand("~/code/app"), home.join("code/app"));
        assert_eq!(expand("~//code"), home.join("code"));
        for same in ["/srv/~/app", "~me/app", "~app", "code", ""] {
            assert_eq!(expand(same), Path::new(same));
        }
        assert_eq!(expand_home("~/code", None), Path::new("~/code"));
    }

    fn names(listing: &DirListing) -> Vec<&str> {
        listing
            .entries
            .iter()
            .map(|entry| entry.name.as_str())
            .collect()
    }

    #[test]
    fn lists_only_directories_by_name_and_hides_dotted_ones_unless_asked() {
        let dir = tempfile::tempdir().unwrap();
        let home = dunce::canonicalize(dir.path()).unwrap();
        for name in ["beta", "Alpha", ".cache", "beta/inner"] {
            std::fs::create_dir(home.join(name)).unwrap();
        }
        std::fs::write(home.join("notes.txt"), "").unwrap();

        // 不给路径时是主目录
        let listing = list(None, false, Some(&home)).unwrap();
        assert_eq!(names(&listing), ["Alpha", "beta"]);
        assert_eq!(listing.path, home.to_string_lossy());
        assert_eq!(listing.home.as_deref(), home.to_str());
        assert_eq!(
            listing.parent.as_deref(),
            home.parent().and_then(Path::to_str)
        );
        assert!(!listing.truncated);

        assert_eq!(
            names(&list(Some("~"), true, Some(&home)).unwrap()),
            [".cache", "Alpha", "beta"]
        );
        // 给出的路径能原样再列下去
        let inner = list(Some(&listing.entries[1].path), false, Some(&home)).unwrap();
        assert_eq!(names(&inner), ["inner"]);
        assert_eq!(inner.parent.as_deref(), home.to_str());
    }

    #[test]
    fn a_crowded_directory_is_cut_off_and_says_so() {
        let dir = tempfile::tempdir().unwrap();
        for index in 0..=MAX_ENTRIES {
            std::fs::create_dir(dir.path().join(format!("d{index:04}"))).unwrap();
        }
        let listing = list(dir.path().to_str(), false, None).unwrap();
        assert_eq!(listing.entries.len(), MAX_ENTRIES);
        assert!(listing.truncated);
        assert_eq!(listing.entries[0].name, "d0000");
        assert_eq!(listing.home, None);
    }

    #[test]
    fn paths_that_cannot_be_listed_are_invalid() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("file");
        std::fs::write(&file, "").unwrap();
        let missing = dir.path().join("missing");
        for path in [
            file.to_str().unwrap(),
            missing.to_str().unwrap(),
            "relative/path",
            // 读不到主目录
            "~",
        ] {
            let error = list(Some(path), false, None).unwrap_err();
            assert_eq!(error.code, "workspace/invalid-path", "{path}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn links_to_directories_are_listed_and_dangling_ones_are_not() {
        use std::os::unix::fs::symlink;
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("real")).unwrap();
        symlink(dir.path().join("real"), dir.path().join("link")).unwrap();
        symlink(dir.path().join("gone"), dir.path().join("dangling")).unwrap();
        let listing = list(dir.path().to_str(), false, None).unwrap();
        assert_eq!(names(&listing), ["link", "real"]);
    }
}
