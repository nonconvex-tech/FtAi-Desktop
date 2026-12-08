//! 仓库根的解析，以及针对已解析仓库根的查询与读取，照 0.12 的 `repo.ts`（移植自 0.11 的 `git-utils/workspace/repo.rs`）。
//! 仓库根的解析（含受保护目录）、默认分支与本地分支排序由工作区面板与 worktree 共用。

use std::path::{Path, PathBuf};

use ftai_remote::RemoteError;
use serde_json::json;

use crate::parse::{
    file_content, parse_leading_int, parse_porcelain_status, split_lines, truncate_diff,
};
use crate::paths;
use crate::runner::{GitOutput, RunOptions, command_failed, run_git};
use crate::types::{BlockedFileStat, GitChangeEntry, GitDiff, GitFileContent};

/// 单个 diff 文本上限，超出截断。
pub const MAX_DIFF_BYTES: usize = 512 * 1024;
/// 文件版本预览的单文件上限。
pub const MAX_FILE_VERSION_BYTES: usize = 2 * 1024 * 1024;

/// diff 一律显式给出路径前缀：用户配置 `diff.noprefix=true` 时输出不带 `a/`、`b/`，导出的补丁 `git apply` 会按错位的路径应用失败，
/// 界面也解析不出文件名；`diff.mnemonicPrefix` 的 `c/`、`w/` 同样统一回去。
pub const DIFF_PREFIXES: [&str; 2] = ["--src-prefix=a/", "--dst-prefix=b/"];
/// Git 空树对象的固定哈希，用于尚未产生首个提交时对比未提交工作树。
pub const EMPTY_TREE_SHA: &str = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

pub fn git(dir: &Path, args: &[&str]) -> GitOutput {
    run_git(dir, args, &RunOptions::default())
}

pub fn cwd_missing(dir: &str) -> RemoteError {
    RemoteError::new(
        "ftai-git/cwd-missing",
        format!("directory not found: \"{dir}\""),
    )
    .with_details(json!({}))
}

/// 执行并要求成功，返回 stdout。失败时沿用 git 自己的报错。
pub fn run_checked(dir: &Path, args: &[&str]) -> Result<String, RemoteError> {
    // 目录在两次请求之间被删掉时给稳定错误码，而不是 git 起不来的空报错
    if !dir.exists() {
        return Err(cwd_missing(&paths::display(dir)));
    }
    let output = git(dir, args);
    if !output.succeeded() {
        return Err(command_failed(&output));
    }
    Ok(output.stdout_text())
}

pub fn is_directory(path: &Path) -> bool {
    std::fs::metadata(path).is_ok_and(|info| info.is_dir())
}

/// `target` 是否就是受保护目录（桌面端传入用户主目录，即默认会话目录）：在那里 `git init`、提交或建 worktree
/// 会把整个主目录纳入版本控制。两边都存在时按真实路径比较，符号链接别名也视为同一目录。
pub fn is_protected_path(target: &Path, protected_root: Option<&Path>) -> bool {
    let Some(protected_root) = protected_root else {
        return false;
    };
    match (paths::realpath(target), paths::realpath(protected_root)) {
        (Some(a), Some(b)) => a == b,
        _ => false,
    }
}

/// 解析 git 视角的仓库根（`--show-toplevel`），并拒绝受保护目录。
pub fn repository_root(cwd: &str, protected_root: Option<&Path>) -> Result<String, RemoteError> {
    if cwd.is_empty() || !is_directory(Path::new(cwd)) {
        return Err(cwd_missing(cwd));
    }
    let output = git(Path::new(cwd), &["rev-parse", "--show-toplevel"]);
    let root = output.stdout_text().trim().to_owned();
    if !output.succeeded() || root.is_empty() {
        return Err(RemoteError::new(
            "ftai-git/not-repository",
            format!("not a git repository: \"{cwd}\""),
        )
        .with_details(json!({})));
    }
    if is_protected_path(Path::new(&root), protected_root) {
        return Err(RemoteError::new(
            "ftai-git/protected-cwd",
            format!("refusing to operate on \"{root}\""),
        )
        .with_details(json!({})));
    }
    Ok(root)
}

pub fn has_head(repo: &Path) -> bool {
    git(repo, &["rev-parse", "--verify", "HEAD"]).succeeded()
}

/// 当前分支名；游离 HEAD 或读取失败时为 `HEAD`。
pub fn current_branch(repo: &Path) -> String {
    let branch = run_checked(repo, &["branch", "--show-current"]).unwrap_or_default();
    match branch.trim() {
        "" => "HEAD".to_owned(),
        branch => branch.to_owned(),
    }
}

/// 工作区全部变更（含逐个列出的未跟踪文件）。
pub fn worktree_changes(repo: &Path) -> Vec<GitChangeEntry> {
    let output = git(
        repo,
        &["status", "--porcelain=v1", "-z", "--untracked-files=all"],
    );
    parse_porcelain_status(&output.stdout)
}

pub fn is_untracked(repo: &Path, path: &str) -> bool {
    !git(repo, &["ls-files", "--error-unmatch", "--", path]).succeeded()
}

/// 把引用解析成提交 SHA；`--end-of-options` 防止以 `-` 开头的引用被当成选项。
pub fn resolve_commit(repo: &Path, reference: &str) -> Result<String, RemoteError> {
    let target = format!("{reference}^{{commit}}");
    let output = git(
        repo,
        &[
            "rev-parse",
            "--verify",
            "--quiet",
            "--end-of-options",
            &target,
        ],
    );
    let commit = output.stdout_text().trim().to_owned();
    if !output.succeeded() || commit.is_empty() {
        return Err(RemoteError::new(
            "ftai-git/reference-not-found",
            format!("reference not found: \"{reference}\""),
        )
        .with_details(json!({ "reference": reference })));
    }
    Ok(commit)
}

/// 预览行用的 `%h %s`；读不到时退回前 12 位 SHA。
pub fn commit_label(repo: &Path, commit: &str) -> String {
    let label = run_checked(repo, &["log", "-1", "--format=%h %s", commit]).unwrap_or_default();
    match label.trim() {
        "" => commit.chars().take(12).collect(),
        label => label.to_owned(),
    }
}

pub fn first_parent_of(repo: &Path, commit: &str) -> Option<String> {
    let output = git(repo, &["rev-parse", "--verify", &format!("{commit}^1")]);
    let parent = output.stdout_text().trim().to_owned();
    (output.succeeded() && !parent.is_empty()).then_some(parent)
}

/// 计算已解析提交与 HEAD 的共同祖先（merge-base）；无共同祖先时返回 None。
pub fn merge_base_with_head(repo: &Path, commit_sha: &str) -> Option<String> {
    let output = git(repo, &["merge-base", commit_sha, "HEAD"]);
    let base = output.stdout_text().trim().to_owned();
    (output.succeeded() && !base.is_empty()).then_some(base)
}

/// 仓库的默认分支，是「基线分支」的唯一判定。
///
/// 先取 `origin/HEAD` 指向的远端分支，再按 origin/main、origin/master、main、master、trunk 的顺序
/// 找第一个存在的本地或远端引用。返回值可能带 `origin/` 前缀；需要裸分支名时用 [`without_origin_prefix`]。
/// 只看本地已有引用，不访问网络。
pub fn default_branch(repo: &Path) -> Option<String> {
    let remote_head = git(
        repo,
        &[
            "symbolic-ref",
            "--quiet",
            "--short",
            "refs/remotes/origin/HEAD",
        ],
    );
    let branch = remote_head.stdout_text().trim().to_owned();
    if remote_head.succeeded() && !branch.is_empty() {
        return Some(branch);
    }
    for candidate in ["origin/main", "origin/master", "main", "master", "trunk"] {
        for namespace in ["refs/heads", "refs/remotes"] {
            let reference = format!("{namespace}/{candidate}");
            if git(repo, &["show-ref", "--verify", "--quiet", &reference]).succeeded() {
                return Some(candidate.to_owned());
            }
        }
    }
    None
}

/// 默认分支的裸分支名：`origin/main` → `main`。
pub fn without_origin_prefix(branch: &str) -> &str {
    branch.strip_prefix("origin/").unwrap_or(branch)
}

/// 本地分支按最近提交时间倒序，默认分支置顶（新对话的分支选择与比对下拉共用）。
pub fn local_branches_sorted(repo: &Path, default_branch: Option<&str>) -> Vec<String> {
    let listed = run_checked(
        repo,
        &[
            "for-each-ref",
            "--sort=-committerdate",
            "--format=%(refname:short)",
            "refs/heads",
        ],
    )
    .unwrap_or_default();
    let mut branches: Vec<String> = split_lines(&listed)
        .into_iter()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(str::to_owned)
        .collect();
    let pinned = match default_branch {
        Some(branch) => Some(without_origin_prefix(branch).to_owned()),
        None => ["main", "master"]
            .into_iter()
            .find(|candidate| branches.iter().any(|branch| branch == candidate))
            .map(str::to_owned),
    };
    if let Some(position) =
        pinned.and_then(|pinned| branches.iter().position(|branch| *branch == pinned))
        && position > 0
    {
        let branch = branches.remove(position);
        branches.insert(0, branch);
    }
    branches
}

/// 比对下拉可选的本地与远端分支（去掉 `origin/HEAD` 这类符号引用），按名称排序去重。
pub fn comparison_branches(repo: &Path) -> Vec<String> {
    let output = git(
        repo,
        &[
            "for-each-ref",
            "--format=%(refname:short)%00%(symref)%00",
            "refs/heads",
            "refs/remotes",
        ],
    );
    // 每行是「名字 NUL 符号引用目标 NUL」，按 NUL 切开后两两成对（换行落在下一个名字前，trim 掉）
    let text = output.stdout_text();
    let fields: Vec<&str> = text.split('\0').collect();
    let mut branches = std::collections::BTreeSet::new();
    for pair in fields.chunks(2) {
        let name = pair[0].trim();
        let symref = pair.get(1).map_or("", |symref| symref.trim());
        if !name.is_empty() && symref.is_empty() {
            branches.insert(name.to_owned());
        }
    }
    branches.into_iter().collect()
}

/// 被 checkout 阻止的文件各自的增删行数：已跟踪的取相对 HEAD 的 numstat，
/// 未跟踪的按整文件行数计为新增，供界面弹窗展示「切换会覆盖哪些改动」。
pub fn blocked_file_stats(repo: &Path, files: &[String]) -> Vec<BlockedFileStat> {
    let output = git(repo, &["diff", "HEAD", "--numstat"]);
    let mut numstat = std::collections::HashMap::new();
    if output.succeeded() {
        let text = output.stdout_text();
        for line in split_lines(&text) {
            let columns: Vec<&str> = line.split('\t').collect();
            if columns.len() < 3 {
                continue;
            }
            numstat.insert(
                columns[2].trim().to_owned(),
                (
                    parse_leading_int(columns[0]).unwrap_or(0),
                    parse_leading_int(columns[1]).unwrap_or(0),
                ),
            );
        }
    }
    files
        .iter()
        .map(|file| {
            let (additions, deletions) = numstat
                .get(file)
                .copied()
                .unwrap_or_else(|| (worktree_line_count(repo, file), 0));
            BlockedFileStat {
                path: file.clone(),
                additions,
                deletions,
            }
        })
        .collect()
}

fn worktree_line_count(repo: &Path, file: &str) -> u64 {
    resolve_inside_repo_root(repo, file)
        .ok()
        .and_then(|path| std::fs::read(path).ok())
        .map_or(0, |bytes| {
            split_lines(&String::from_utf8_lossy(&bytes)).len() as u64
        })
}

/// 把仓库内相对路径解析成绝对路径，并拒绝 `../` 或绝对路径逃出仓库。
/// 只做词法归一（不跟随符号链接），与 git 记录路径的方式一致。
pub fn resolve_inside_repo_root(repo: &Path, file: &str) -> Result<PathBuf, RemoteError> {
    let root = paths::resolve(repo);
    let absolute = paths::resolve(&root.join(file));
    match paths::relative_within(&root, &absolute) {
        Some(inside) if !inside.as_os_str().is_empty() => Ok(absolute),
        _ => Err(RemoteError::new(
            "ftai-git/path-outside-repository",
            format!("path is outside the repository: \"{file}\""),
        )
        .with_details(json!({ "path": file }))),
    }
}

/// 工作区里的文件字节；符号链接取链接目标文本，与 git 存储方式一致。
fn read_worktree_bytes(absolute: &Path) -> std::io::Result<Vec<u8>> {
    if std::fs::symlink_metadata(absolute)?
        .file_type()
        .is_symlink()
    {
        Ok(paths::display(&std::fs::read_link(absolute)?).into_bytes())
    } else {
        std::fs::read(absolute)
    }
}

/// 未跟踪文件没有 git diff，按「新增文件」拼一份可读的伪 diff；含 NUL 的按二进制处理。
pub fn untracked_file_diff(repo: &Path, file: &str) -> Result<GitDiff, RemoteError> {
    let full_path = resolve_inside_repo_root(repo, file)?;
    let read = std::fs::symlink_metadata(&full_path).and_then(|info| {
        let mode = if info.file_type().is_symlink() {
            "120000"
        } else {
            "100644"
        };
        Ok((mode, read_worktree_bytes(&full_path)?))
    });
    let (mode, bytes) = read.map_err(|error| {
        let detail = error.to_string();
        RemoteError::new(
            "ftai-git/untracked-unreadable",
            format!("cannot read untracked file \"{file}\": {detail}"),
        )
        .with_details(json!({ "path": file, "detail": detail }))
    })?;
    if bytes.contains(&0) {
        return Ok(GitDiff::Binary);
    }
    let mut diff = format!(
        "diff --git a/{file} b/{file}\nnew file mode {mode}\n--- /dev/null\n+++ b/{file}\n"
    );
    for line in split_lines(&String::from_utf8_lossy(&bytes)) {
        diff.push('+');
        diff.push_str(line);
        diff.push('\n');
        // 超出上限后不再拼接，随后统一截断
        if diff.len() >= MAX_DIFF_BYTES {
            break;
        }
    }
    let (text, truncated) = truncate_diff(&diff, MAX_DIFF_BYTES);
    Ok(GitDiff::Text { text, truncated })
}

/// 未跟踪文件的完整二进制补丁，用于导出可 `git apply` 的 patch。
pub fn untracked_binary_diff(repo: &Path, file: &str) -> Result<String, RemoteError> {
    let mut args = vec![
        "diff",
        "--binary",
        "--no-index",
        "--no-ext-diff",
        "--no-textconv",
        "--no-color",
    ];
    args.extend(DIFF_PREFIXES);
    args.extend(["--", "/dev/null", file]);
    let output = git(repo, &args);
    // `--no-index` 发现差异时以 1 退出，这是正常结果
    if output.exit_code != 0 && output.exit_code != 1 {
        return Err(command_failed(&output));
    }
    Ok(output.stdout_text())
}

/// 读取 `<revision>:<path>` 或暂存区（revision 为空串）里的文件；不存在时标记 `exists: false`。
pub fn read_git_file(repo: &Path, revision: &str, path: &str) -> GitFileContent {
    let output = git(repo, &["cat-file", "blob", &format!("{revision}:{path}")]);
    if !output.succeeded() {
        return missing_file(path);
    }
    file_content(path, Some(&output.stdout), MAX_FILE_VERSION_BYTES)
}

/// 读取工作区里的当前文件；读不到时标记 `exists: false`。
pub fn read_worktree_file(repo: &Path, path: &str) -> Result<GitFileContent, RemoteError> {
    let absolute = resolve_inside_repo_root(repo, path)?;
    Ok(match read_worktree_bytes(&absolute) {
        Ok(bytes) => file_content(path, Some(&bytes), MAX_FILE_VERSION_BYTES),
        Err(_) => missing_file(path),
    })
}

pub fn missing_file(path: &str) -> GitFileContent {
    file_content(path, None, MAX_FILE_VERSION_BYTES)
}
