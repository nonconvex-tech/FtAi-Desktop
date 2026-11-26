//! 路径的词法处理，对应 0.12 里 Node `path` 的 `resolve`、`relative` 与 `realpath` 的用法。
//!
//! 只做词法归一（不跟随符号链接），与 git 记录路径的方式一致；Windows 上比较不区分大小写（同 Node 的 `path.win32.relative`）。

use std::path::{Component, Path, PathBuf};

/// 去掉 `.`、按 `..` 回退（不越过根），不访问文件系统。相对路径先接到当前目录上（同 `path.resolve`）。
pub fn resolve(path: &Path) -> PathBuf {
    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir().unwrap_or_default().join(path)
    };
    let mut normalized = PathBuf::new();
    for component in absolute.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                // 根之上没有上级：`/..` 仍是 `/`
                if normalized.parent().is_some() {
                    normalized.pop();
                }
            }
            other => normalized.push(other.as_os_str()),
        }
    }
    normalized
}

/// git 输出的路径换成本机写法：Windows 上 git 给的是 `C:/...`。
pub fn native(path: &str) -> PathBuf {
    if cfg!(windows) {
        resolve(Path::new(&path.replace('/', "\\")))
    } else {
        resolve(Path::new(path))
    }
}

fn fold(component: &Component) -> String {
    let text = component.as_os_str().to_string_lossy();
    if cfg!(windows) {
        text.to_lowercase()
    } else {
        text.into_owned()
    }
}

/// `path` 相对 `root` 的路径；不在 `root` 下（含不同盘符）时为 None，就是 `root` 本身时为空路径。两者都先 [`resolve`]。
pub fn relative_within(root: &Path, path: &Path) -> Option<PathBuf> {
    let root = resolve(root);
    let path = resolve(path);
    let mut root_components = root.components();
    let mut path_components = path.components();
    loop {
        match (root_components.next(), path_components.next()) {
            (None, None) => return Some(PathBuf::new()),
            (None, Some(first)) => {
                let mut inside = PathBuf::from(first.as_os_str());
                inside.extend(path_components);
                return Some(inside);
            }
            (Some(_), None) => return None,
            (Some(left), Some(right)) if fold(&left) == fold(&right) => {}
            _ => return None,
        }
    }
}

/// 两个路径是否指同一目录：都存在时比较真实路径，否则按词法比较（Windows 不区分大小写）。
pub fn same_path(left: &Path, right: &Path) -> bool {
    match (realpath(left), realpath(right)) {
        (Some(a), Some(b)) => a == b,
        _ => relative_within(left, right).is_some_and(|inside| inside.as_os_str().is_empty()),
    }
}

/// 真实路径（跟随符号链接）；不存在或读不了时为 None。Windows 上不带 `\\?\` 前缀。
pub fn realpath(path: &Path) -> Option<PathBuf> {
    dunce::canonicalize(path).ok()
}

/// 路径的字符串写法（宿主协议里的路径都是字符串）。
pub fn display(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}
