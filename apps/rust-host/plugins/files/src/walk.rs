//! 列出搜索根下参与模糊搜索的全部条目。
//!
//! 规则与 files 插件原先调用的 `rg --files --hidden --follow --no-config --glob '!.git'` 逐项对应，
//! 遍历本身就是 ripgrep 的内核（`ignore` crate），所以列出的文件与 rg 一致：
//! - `--hidden`：包含隐藏文件；`--follow`：跟随符号链接（链接成环时跳过）；
//! - `.gitignore` 只在 git 仓库里生效，`.ignore` 与 rg 专用的 `.rgignore` 处处生效，另有 git 的全局排除与 `info/exclude`；
//! - `--glob '!.git'`：名为 `.git` 的目录与文件（子模块的 `.git` 文件）都排除；
//! - 读不了的目录与坏掉的链接跳过，同 rg 的 `--no-messages`。
//!
//! 目录不单独列出，而是由文件路径推出，所以空目录不出现（同旧版）。

use std::cmp::Reverse;
use std::collections::HashSet;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::path::{MAIN_SEPARATOR, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Mutex, PoisonError};

use ignore::{WalkBuilder, WalkState};

/// 最多收进多少个文件。用户把主目录这类巨大的目录当项目时，索引的内存不至于失控；超出时结果标记截断。
pub const MAX_FILES: usize = 1_000_000;

/// 一个条目。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Entry {
    /// 所属搜索根在调用方给出的 `roots` 里的下标：包含它的最深的根。
    pub root: usize,
    /// 相对所属根的路径，`/` 分隔。
    pub path: String,
    pub is_dir: bool,
}

/// 一次遍历的结果。
#[derive(Debug)]
pub struct Listing {
    /// 文件与由它们推出的目录，顺序不固定（并行遍历）。
    pub entries: Vec<Entry>,
    /// 遍历进过的目录（含搜索根与空目录，不含被忽略的），存的是 [`directory_key`]。
    /// 监听据此判断一处变化会不会改变列出的条目；只存哈希省内存，撞上了也只是多重建一次。
    pub directories: HashSet<u64>,
    /// 文件数达到上限、没有遍历完。
    pub truncated: bool,
}

/// 目录在 [`Listing::directories`] 里的键：调用方给出的根下的完整路径的哈希。
/// 种子固定，同一路径在进程内总得到同一个值；`Path` 按路径分量计算哈希，Windows 上 `\` 与 `/` 等价。
pub fn directory_key(path: &Path) -> u64 {
    let mut hasher = DefaultHasher::new();
    path.hash(&mut hasher);
    hasher.finish()
}

/// 遍历搜索根，最多收 `max_files` 个文件。多个根合并成一次遍历，根相互嵌套时同一文件只列一次。
/// `cancel` 置位后遍历尽快停下，返回已收集的部分，由调用方丢弃。
pub fn list(roots: &[PathBuf], max_files: usize, cancel: &AtomicBool) -> Listing {
    let Walked {
        mut files,
        directories,
        truncated,
    } = walk(roots, max_files, cancel);
    if roots.len() > 1 {
        // 嵌套的根会把同一文件遍历两遍，归属同一个最深的根之后完全相同
        files.sort_unstable();
        files.dedup();
    }

    let mut entries = Vec::with_capacity(files.len() + files.len() / 8);
    let mut derived = HashSet::new();
    for (root, path) in files {
        // 由深到浅补上各级目录，遇到已经补过的就停：它的上级也都补过了
        let mut end = path.len();
        while let Some(slash) = path[..end].rfind('/') {
            if slash == 0 || !derived.insert((root, path[..slash].to_string())) {
                break;
            }
            entries.push(Entry {
                root,
                path: path[..slash].to_string(),
                is_dir: true,
            });
            end = slash;
        }
        entries.push(Entry {
            root,
            path,
            is_dir: false,
        });
    }
    Listing {
        entries,
        directories,
        truncated,
    }
}

/// 遍历收集到的内容。
#[derive(Default)]
struct Walked {
    /// 文件：所属根的下标与相对路径。遍历时就换成相对路径，不留完整路径，峰值内存小一半。
    files: Vec<(usize, String)>,
    directories: HashSet<u64>,
    truncated: bool,
}

/// 并行遍历，收集文件与进过的目录。
fn walk(roots: &[PathBuf], max_files: usize, cancel: &AtomicBool) -> Walked {
    let Some((first, rest)) = roots.split_first() else {
        return Walked::default();
    };
    let mut builder = WalkBuilder::new(first);
    for root in rest {
        builder.add(root);
    }
    // 其余开关取默认值，与 rg 相同：读 .gitignore（仅限 git 仓库）、.ignore、git 全局排除与 info/exclude，也读上级目录里的
    builder
        .hidden(false)
        .follow_links(true)
        .add_custom_ignore_filename(".rgignore")
        // 等同 rg 的 `--glob '!.git'`：不带斜杠的 glob 只比文件名，目录与文件都排除
        .filter_entry(|entry| entry.file_name() != ".git");

    // 最深的根优先：文件归属包含它的最深的根，相对路径按它计算
    let mut owners: Vec<usize> = (0..roots.len()).collect();
    owners.sort_by_key(|&index| Reverse(roots[index].components().count()));
    let owned = |path: &Path| {
        owners.iter().find_map(|&index| {
            let relative = path.strip_prefix(&roots[index]).ok()?;
            Some((index, slash_path(relative)))
        })
    };

    let collected = Mutex::new(Walked::default());
    let count = AtomicUsize::new(0);
    let truncated = AtomicBool::new(false);
    builder.build_parallel().run(|| {
        Box::new(|entry| {
            if cancel.load(Ordering::Relaxed) {
                return WalkState::Quit;
            }
            let Ok(entry) = entry else {
                return WalkState::Continue;
            };
            // 跟随符号链接时这里是链接目标的类型：指向文件、目录的链接也算文件、目录，同 rg
            let Some(kind) = entry.file_type() else {
                return WalkState::Continue;
            };
            if kind.is_dir() {
                let key = directory_key(entry.path());
                collected
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner)
                    .directories
                    .insert(key);
                return WalkState::Continue;
            }
            if !kind.is_file() {
                return WalkState::Continue;
            }
            if count.fetch_add(1, Ordering::Relaxed) >= max_files {
                truncated.store(true, Ordering::Relaxed);
                return WalkState::Quit;
            }
            if let Some(file) = owned(entry.path()) {
                collected
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner)
                    .files
                    .push(file);
            }
            WalkState::Continue
        })
    });
    let mut collected = collected
        .into_inner()
        .unwrap_or_else(PoisonError::into_inner);
    collected.truncated = truncated.into_inner();
    collected
}

/// 相对路径统一用 `/` 分隔（Windows 上换掉 `\`）。
fn slash_path(relative: &Path) -> String {
    let text = relative.to_string_lossy();
    if MAIN_SEPARATOR == '/' {
        text.into_owned()
    } else {
        text.replace(MAIN_SEPARATOR, "/")
    }
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;

    /// 在临时目录里按 `相对路径 => 内容` 建出一棵树；以 `/` 结尾的是空目录。
    fn tree(files: &[(&str, &str)]) -> tempfile::TempDir {
        let dir = tempfile::tempdir().expect("temp dir");
        for (path, content) in files {
            let target = dir.path().join(path);
            if path.ends_with('/') {
                fs::create_dir_all(&target).expect("create dir");
            } else {
                fs::create_dir_all(target.parent().expect("parent dir")).expect("create dir");
                fs::write(&target, content).expect("write file");
            }
        }
        dir
    }

    /// 结果按 `根下标:路径`（目录加 `/`）排序，便于比对。
    fn paths(listing: &Listing) -> Vec<String> {
        let mut paths: Vec<String> = listing
            .entries
            .iter()
            .map(|entry| {
                format!(
                    "{}:{}{}",
                    entry.root,
                    entry.path,
                    if entry.is_dir { "/" } else { "" }
                )
            })
            .collect();
        paths.sort();
        paths
    }

    fn list_all(roots: &[PathBuf], max_files: usize) -> Listing {
        list(roots, max_files, &AtomicBool::new(false))
    }

    fn list_one(root: &Path) -> Vec<String> {
        paths(&list_all(&[root.to_path_buf()], MAX_FILES))
    }

    #[test]
    fn includes_hidden_files_and_skips_everything_named_dot_git() {
        let dir = tree(&[
            (".hidden-note", ""),
            (".config/settings.json", ""),
            (".git/HEAD", ""),
            ("vendor/lib/.git", "gitdir: ../../.git/modules/lib"),
            ("vendor/lib/code.rs", ""),
        ]);
        assert_eq!(
            list_one(dir.path()),
            [
                "0:.config/",
                "0:.config/settings.json",
                "0:.hidden-note",
                "0:vendor/",
                "0:vendor/lib/",
                "0:vendor/lib/code.rs"
            ]
        );
    }

    #[test]
    fn gitignore_applies_inside_a_git_repository() {
        let dir = tree(&[
            (".git/", ""),
            (".gitignore", "build/\n*.out\n!keep.out\n"),
            ("build/artifact.bin", ""),
            ("main.out", ""),
            ("keep.out", ""),
            ("src/lib.rs", ""),
            ("src/.gitignore", "generated.rs\n"),
            ("src/generated.rs", ""),
        ]);
        assert_eq!(
            list_one(dir.path()),
            [
                "0:.gitignore",
                "0:keep.out",
                "0:src/",
                "0:src/.gitignore",
                "0:src/lib.rs"
            ]
        );
    }

    #[test]
    fn outside_a_repository_only_ignore_and_rgignore_apply() {
        let dir = tree(&[
            (".gitignore", "by-gitignore.txt\n"),
            (".ignore", "by-ignore.txt\n"),
            (".rgignore", "by-rgignore.txt\n"),
            ("by-gitignore.txt", ""),
            ("by-ignore.txt", ""),
            ("by-rgignore.txt", ""),
        ]);
        assert_eq!(
            list_one(dir.path()),
            [
                "0:.gitignore",
                "0:.ignore",
                "0:.rgignore",
                "0:by-gitignore.txt"
            ]
        );
    }

    #[test]
    fn directories_come_from_file_paths_and_empty_ones_are_absent() {
        let dir = tree(&[
            ("a/b/c.txt", ""),
            ("a/d.txt", ""),
            ("empty/", ""),
            ("x/y/", ""),
        ]);
        assert_eq!(
            list_one(dir.path()),
            ["0:a/", "0:a/b/", "0:a/b/c.txt", "0:a/d.txt"]
        );
    }

    #[test]
    fn visited_directories_include_empty_ones_but_not_ignored_ones() {
        let dir = tree(&[
            (".ignore", "build/\n"),
            ("src/main.rs", ""),
            ("empty/", ""),
            ("build/out/obj.o", ""),
            (".git/HEAD", ""),
        ]);
        let root = dir.path().to_path_buf();
        let listing = list_all(std::slice::from_ref(&root), MAX_FILES);
        let expected: HashSet<u64> = [root.clone(), root.join("empty"), root.join("src")]
            .iter()
            .map(|path| directory_key(path))
            .collect();
        assert_eq!(listing.directories, expected);
    }

    #[test]
    fn nested_roots_list_each_file_once_under_the_deepest_root() {
        let dir = tree(&[
            ("top.txt", ""),
            ("inner/deep.txt", ""),
            ("inner/more/leaf.txt", ""),
        ]);
        let outer = dir.path().to_path_buf();
        let inner = dir.path().join("inner");
        let listing = list_all(&[outer, inner], MAX_FILES);
        assert_eq!(
            paths(&listing),
            ["0:top.txt", "1:deep.txt", "1:more/", "1:more/leaf.txt"]
        );
    }

    #[test]
    fn stops_and_marks_truncated_at_the_file_limit() {
        let files: Vec<(String, &str)> = (0..20)
            .map(|index| (format!("f{index:02}.txt"), ""))
            .collect();
        let files: Vec<(&str, &str)> = files
            .iter()
            .map(|(path, content)| (path.as_str(), *content))
            .collect();
        let dir = tree(&files);
        let listing = list_all(&[dir.path().to_path_buf()], 5);
        assert!(listing.truncated);
        assert_eq!(listing.entries.len(), 5);
        let complete = list_all(&[dir.path().to_path_buf()], 20);
        assert!(!complete.truncated);
        assert_eq!(complete.entries.len(), 20);
    }

    #[test]
    fn a_cancelled_walk_collects_nothing() {
        let dir = tree(&[("a.txt", ""), ("b/c.txt", "")]);
        let listing = list(
            &[dir.path().to_path_buf()],
            MAX_FILES,
            &AtomicBool::new(true),
        );
        assert!(listing.entries.is_empty());
    }

    #[test]
    fn no_roots_list_nothing() {
        let listing = list_all(&[], MAX_FILES);
        assert!(listing.entries.is_empty());
        assert!(!listing.truncated);
    }

    #[cfg(unix)]
    #[test]
    fn follows_directory_symlinks_and_survives_loops() {
        use std::os::unix::fs::symlink;
        let dir = tree(&[("real/inside.txt", "")]);
        symlink(dir.path().join("real"), dir.path().join("linked")).expect("symlink");
        symlink(dir.path(), dir.path().join("real/loop")).expect("symlink loop");
        assert_eq!(
            list_one(dir.path()),
            [
                "0:linked/",
                "0:linked/inside.txt",
                "0:real/",
                "0:real/inside.txt"
            ]
        );
    }
}
