//! 在 0.12 宿主的文件策略之外补的两条路径规则（0.12 FtAi sandbox 插件的 scope.ts）。文件工具的执行前围栏与命令沙箱共用这里的
//! 计算，两边看到的范围不会不一致。
//!
//! - 只读（「请求批准」）：主目录里工作区以外的内容不可读；主目录里仍可读本应用的数据目录（Skill、插件、附件在里面）与 git
//!   配置。只挡主目录而不只放行系统路径与工作区，是因为 git、Homebrew 工具、node 都要读主目录里的配置。
//!   工作区就是主目录或在它上层时主目录整体可读。
//! - 工作区可写：工作区里的 `.git`、`.agents`、`.ftai` 只读；`.git` 是指向别处的文件时（worktree、子模块），指向的目录一并
//!   保护。
//!
//! 路径一律规范化（解析符号链接）后比：Seatbelt 与文件服务都按解析后的路径判断。

use std::path::{Component, Path, PathBuf};

use super::canonical_path;

/// 工作区可写模式下保持只读的工作区元数据目录。
const PROTECTED_NAMES: [&str; 3] = [".git", ".agents", ".ftai"];

/// 主目录与其中仍可读的目录，宿主启动时取定（环境变量同 0.12 的插件读的那几个）。
#[derive(Debug, Clone, Default)]
pub struct Homes {
    /// 用户主目录（同 Node 的 `os.homedir()`）；取不到时没有读取范围。
    home: Option<PathBuf>,
    /// 主目录里仍可读的根，未规范化（目录可能稍后才建）。
    readable: Vec<PathBuf>,
}

impl Homes {
    /// `data_home` 是宿主数据目录（`FTAI_HOST_HOME`）：插件带的 Skill、文件附件的副本在里面。
    pub fn from_env(data_home: &Path) -> Homes {
        Self::from_env_with(data_home, &std::env::temp_dir(), &|name| {
            std::env::var_os(name).filter(|value| !value.is_empty())
        })
    }

    /// 供 [`Homes::from_env`] 与单测共用：传入临时目录与环境变量读取器，避免单测改动全局环境变量产生竞态。
    fn from_env_with(
        data_home: &Path,
        temp_dir: &Path,
        var: &dyn Fn(&str) -> Option<std::ffi::OsString>,
    ) -> Homes {
        let home = var(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(PathBuf::from);
        let Some(home) = home else {
            return Homes::default();
        };
        let readable = vec![
            // 本应用的数据目录：Skill、配置、命令规则都在里面（主进程给出 FTAI_HOME，没有时同旧版 ~/.ftai）
            var("FTAI_HOME").map_or_else(|| home.join(".ftai"), PathBuf::from),
            data_home.to_path_buf(),
            // 溢出存储（`SpillStore`）与子进程流溢出（`shell/process`）都落在系统临时目录下；Windows 或自定义
            // TMPDIR 时它位于用户主目录内，必须列入可读根才能在只读模式下继续用 read/grep 查阅。
            temp_dir.to_path_buf(),
            home.join(".gitconfig"),
            var("XDG_CONFIG_HOME")
                .map_or_else(|| home.join(".config"), PathBuf::from)
                .join("git"),
        ];
        Homes {
            home: Some(home),
            readable,
        }
    }

    #[cfg(test)]
    pub(crate) fn new(home: PathBuf, readable: Vec<PathBuf>) -> Homes {
        Homes {
            home: Some(home),
            readable,
        }
    }
}

/// 只读模式下主目录的读取范围（homeReadScope）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReadScope {
    /// 主目录（规范路径）：其下除 `allowed` 外都不可读。
    pub home: PathBuf,
    /// 主目录里仍可读的根（规范路径）。
    pub allowed: Vec<PathBuf>,
}

/// 只读模式下的读取范围；工作区就是主目录或在它上层时主目录整体可读，为 None。会做文件系统调用。
pub fn read_scope(workspace_root: &Path, homes: &Homes) -> Option<ReadScope> {
    let home = canonical_path(homes.home.as_ref()?);
    let workspace = canonical_path(workspace_root);
    if is_under(&home, &workspace) {
        return None;
    }
    let mut allowed: Vec<PathBuf> = Vec::new();
    for root in std::iter::once(&workspace_root.to_path_buf()).chain(&homes.readable) {
        let root = canonical_path(root);
        // 避免误配（例如把 TMPDIR 或 FTAI_HOME 设成主目录本身）把整个主目录放进可读根
        if root != home && is_under(&root, &home) && !allowed.contains(&root) {
            allowed.push(root);
        }
    }
    Some(ReadScope { home, allowed })
}

/// 只读模式下能否读规范化后的 `path`（canRead）。主目录的上层（如 `/Users`、`/`）同样不行：搜索工具会从那里递归进主目录。
pub fn can_read(path: &Path, scope: &ReadScope) -> bool {
    if scope.allowed.iter().any(|root| is_under(path, root)) {
        return true;
    }
    !is_under(path, &scope.home) && !is_under(&scope.home, path)
}

/// 工作区可写模式下保持只读的路径（protectedPaths）。不存在的也列出，防止首次创建；原样路径与解析后的路径都列出：前者挡住
/// 替换链接本身，后者挡住经链接的写入。会做文件系统调用。
pub fn protected_paths(workspace_root: &Path) -> Vec<PathBuf> {
    let workspace = canonical_path(workspace_root);
    let mut paths: Vec<PathBuf> = Vec::new();
    let mut push = |path: PathBuf| {
        if !paths.contains(&path) {
            paths.push(path);
        }
    };
    for name in PROTECTED_NAMES {
        let path = workspace.join(name);
        let resolved = canonical_path(&path);
        push(path);
        push(resolved);
    }
    if let Some(gitdir) = gitdir_target(&workspace.join(".git")) {
        push(canonical_path(&gitdir));
    }
    paths
}

/// `path` 是否就是 `root` 或在它下面，按字面比（isUnder，同 Node 的 `path.relative`：Windows 不分大小写）。两者都应是规范路径。
pub fn is_under(path: &Path, root: &Path) -> bool {
    let parts = |path: &Path| -> Vec<String> {
        normalize(path)
            .components()
            .filter(|component| *component != Component::CurDir)
            .map(|component| {
                let text = component.as_os_str().to_string_lossy();
                if cfg!(windows) {
                    text.to_lowercase()
                } else {
                    text.into_owned()
                }
            })
            .collect()
    };
    let (path, root) = (parts(path), parts(root));
    path.len() >= root.len() && path[..root.len()] == root[..]
}

/// `.git` 是 `gitdir: <路径>` 指向文件时（worktree、子模块），返回指向的目录；不存在、读不了或不是这种文件时为 None。
fn gitdir_target(git: &Path) -> Option<PathBuf> {
    if !std::fs::metadata(git).ok()?.is_file() {
        return None;
    }
    let text = std::fs::read_to_string(git).ok()?;
    // 同 /^gitdir:\s*(.+)$/mu：某一行以 `gitdir:` 开头，取后面的内容
    const LINE_BREAKS: [char; 4] = ['\n', '\r', '\u{2028}', '\u{2029}'];
    let start = std::iter::once(0)
        .chain(text.match_indices(LINE_BREAKS).map(|(at, s)| at + s.len()))
        .find(|&at| text[at..].starts_with("gitdir:"))?;
    let target = text[start + "gitdir:".len()..]
        .trim_start()
        .split(LINE_BREAKS)
        .next()?
        .trim();
    if target.is_empty() {
        return None;
    }
    Some(normalize(&git.parent()?.join(target)))
}

/// 按字面消去 `.` 与 `..`（同 Node 的 `path.resolve` 对绝对路径的处理）。
fn normalize(path: &Path) -> PathBuf {
    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                normalized.pop();
            }
            other => normalized.push(other.as_os_str()),
        }
    }
    normalized
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn under_is_component_wise() {
        assert!(is_under(Path::new("/a/b"), Path::new("/a/b")));
        assert!(is_under(Path::new("/a/b/c"), Path::new("/a/b")));
        assert!(!is_under(Path::new("/a/bc"), Path::new("/a/b")));
        assert!(!is_under(Path::new("/a"), Path::new("/a/b")));
        assert!(is_under(Path::new("/a/b/../b/c"), Path::new("/a/b")));
        assert!(is_under(Path::new("/anything"), Path::new("/")));
    }

    #[test]
    fn read_only_hides_the_home_outside_the_workspace() {
        let home = tempfile::tempdir().unwrap();
        let home_path = canonical_path(home.path());
        let workspace = home_path.join("work");
        let data = home_path.join(".ftai");
        std::fs::create_dir_all(&workspace).unwrap();
        let outside = tempfile::tempdir().unwrap();
        let homes = Homes::new(
            home_path.clone(),
            vec![data.clone(), outside.path().join("host")],
        );
        let scope = read_scope(&workspace, &homes).unwrap();
        // 主目录外的数据目录不进范围（本来就可读）
        assert_eq!(scope.allowed, [workspace.clone(), data.clone()]);
        assert!(can_read(&workspace.join("src/main.rs"), &scope));
        assert!(can_read(&data.join("skills/a.md"), &scope));
        assert!(!can_read(&home_path.join(".ssh/id_rsa"), &scope));
        assert!(!can_read(&home_path, &scope));
        assert!(!can_read(home_path.parent().unwrap(), &scope));
        assert!(can_read(&canonical_path(outside.path()).join("x"), &scope));
        // 工作区就是主目录或在它上层时没有范围
        assert_eq!(read_scope(&home_path, &homes), None);
        assert_eq!(read_scope(home_path.parent().unwrap(), &homes), None);
    }

    #[test]
    fn protected_paths_cover_metadata_and_the_worktree_gitdir() {
        let workspace = tempfile::tempdir().unwrap();
        let root = canonical_path(workspace.path());
        let gitdir = tempfile::tempdir().unwrap();
        let target = canonical_path(gitdir.path()).join("worktrees/w1");
        std::fs::create_dir_all(&target).unwrap();
        std::fs::write(root.join(".git"), format!("gitdir: {}\n", target.display())).unwrap();
        let paths = protected_paths(&root);
        assert_eq!(
            paths,
            [
                root.join(".git"),
                root.join(".agents"),
                root.join(".ftai"),
                target.clone()
            ]
        );
        // 相对的指向按 `.git` 所在目录解析
        std::fs::write(root.join(".git"), "gitdir: ../elsewhere/.git\n").unwrap();
        assert_eq!(
            gitdir_target(&root.join(".git")),
            Some(root.parent().unwrap().join("elsewhere/.git"))
        );
        // 不是文件时没有指向
        std::fs::remove_file(root.join(".git")).unwrap();
        std::fs::create_dir(root.join(".git")).unwrap();
        assert_eq!(gitdir_target(&root.join(".git")), None);
    }

    #[test]
    fn temp_dir_inside_home_stays_readable_for_spills_without_widening_home() {
        let home = tempfile::tempdir().unwrap();
        let home_path = canonical_path(home.path());
        let workspace = home_path.join("work");
        let data_home = home_path.join(".ftai/host");
        let temp_in_home = home_path.join("AppData/Local/Temp");
        std::fs::create_dir_all(&workspace).unwrap();
        std::fs::create_dir_all(&data_home).unwrap();
        std::fs::create_dir_all(&temp_in_home).unwrap();

        let home_key = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
        let homes = Homes::from_env_with(&data_home, &temp_in_home, &|name| {
            (name == home_key).then(|| home_path.as_os_str().to_os_string())
        });
        let scope = read_scope(&workspace, &homes).unwrap();
        assert!(can_read(
            &temp_in_home.join("ftai-spill-abc123/session-1/grep-results.txt"),
            &scope
        ));
        assert!(!can_read(&home_path.join(".ssh/id_rsa"), &scope));

        // 临时目录恰好指向主目录本身时不能放开整个主目录
        let unsafe_homes = Homes::from_env_with(&data_home, &home_path, &|name| {
            (name == home_key).then(|| home_path.as_os_str().to_os_string())
        });
        let unsafe_scope = read_scope(&workspace, &unsafe_homes).unwrap();
        assert!(!can_read(&home_path.join(".ssh/id_rsa"), &unsafe_scope));
        assert!(
            Homes::from_env(&data_home)
                .readable
                .contains(&std::env::temp_dir())
                || Homes::from_env(&data_home).home.is_none()
        );
    }
}
