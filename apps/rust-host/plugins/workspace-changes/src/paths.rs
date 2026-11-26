//! 改动文件的路径分类与显示写法，同 0.12 的 `paths.ts`。

use std::path::{Path, PathBuf};

/// 本机路径的斜杠写法。
pub fn to_posix(path: &Path) -> String {
    path.to_string_lossy()
        .replace(std::path::MAIN_SEPARATOR, "/")
}

/// `path` 就是 `root` 或在它之下。
pub fn is_inside(root: &Path, path: &Path) -> bool {
    path.starts_with(root)
}

/// `path` 相对 `root` 的路径（可以带 `..`）；不同盘符时为 None。
fn relative(root: &Path, path: &Path) -> Option<PathBuf> {
    let root: Vec<_> = root.components().collect();
    let path: Vec<_> = path.components().collect();
    let common = root.iter().zip(&path).take_while(|(a, b)| a == b).count();
    if common == 0 && !root.is_empty() && !path.is_empty() {
        return None;
    }
    let mut relative = PathBuf::new();
    for _ in common..root.len() {
        relative.push("..");
    }
    for component in &path[common..] {
        relative.push(component.as_os_str());
    }
    Some(relative)
}

/// 工作区写权限的沙箱放行的临时目录：宿主的 `/tmp` 与平台的临时目录，各带上解析符号链接后的写法
/// （`/tmp` 与 `/private/tmp` 都认）。
pub fn temporary_roots(candidates: &[PathBuf]) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    for root in candidates {
        for candidate in [root.clone(), canonical_path(root)] {
            if !roots.contains(&candidate) {
                roots.push(candidate);
            }
        }
    }
    roots
}

/// 缺省的候选：`/tmp` 与平台的临时目录。
pub fn default_temporary_candidates() -> Vec<PathBuf> {
    vec![PathBuf::from("/tmp"), std::env::temp_dir()]
}

/// 解析符号链接后的路径。还不存在的路径按最近的已有上级解析，经目录链接新建的文件在建出前后写法一致。
pub fn canonical_path(path: &Path) -> PathBuf {
    let mut missing = Vec::new();
    let mut head = path.to_path_buf();
    loop {
        if let Ok(real) = dunce::canonicalize(&head) {
            let mut resolved = real;
            for part in missing.iter().rev() {
                resolved.push(part);
            }
            return resolved;
        }
        // 读不了的一级按词法留在最近能解析的上级之下；只有根能解析时整个保持原样
        let Some(parent) = head.parent().map(Path::to_path_buf) else {
            return path.to_path_buf();
        };
        if parent.parent().is_none() {
            return path.to_path_buf();
        }
        if let Some(name) = head.file_name() {
            missing.push(name.to_owned());
        }
        head = parent;
    }
}

/// 文件在临时目录下（模型的草稿，不进改动摘要）。
pub fn is_temporary_path(path: &Path, roots: &[PathBuf]) -> bool {
    roots.iter().any(|root| is_inside(root, path))
}

/// 改动文件的排序键与标签：工作目录或仓库内为相对工作目录的路径，家目录下为 `~/…`，其余为绝对路径。斜杠分隔。
pub fn display_path_of(absolute: &Path, cwd: &Path, root: &Path, home: Option<&Path>) -> String {
    if (is_inside(cwd, absolute) || is_inside(root, absolute))
        && let Some(relative) = relative(cwd, absolute)
    {
        return to_posix(&relative);
    }
    if let Some(home) = home
        && is_inside(home, absolute)
        && let Some(relative) = relative(home, absolute)
    {
        return format!("~/{}", to_posix(&relative));
    }
    to_posix(absolute)
}

/// 记录里的 `path`：工作目录内为相对路径，其余为绝对路径。
pub fn durable_path_of(absolute: &Path, cwd: &Path) -> String {
    match relative(cwd, absolute) {
        Some(relative) if is_inside(cwd, absolute) => to_posix(&relative),
        _ => absolute.to_string_lossy().into_owned(),
    }
}
