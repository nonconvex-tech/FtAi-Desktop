//! worktree 用到的 git 查询与操作，照 0.12 的 `worktree/git.ts`（移植自 0.11 的 `git-utils/worktree.rs`）。
//!
//! 一律关掉仓库 hooks：建、删 worktree 与快照、恢复是应用内部的操作，不该触发用户的 post-checkout 等 hooks（同旧版）。
//! 由调用方传入、未经校验的引用（起点分支、快照的 HEAD、比较区间）前面都加 `--end-of-options`，
//! 以 `-` 开头的值不会被当成选项。

use std::collections::HashSet;
use std::ffi::OsStr;
use std::path::{Path, PathBuf};

use ftai_remote::RemoteError;

use crate::paths;
use crate::runner::{GitOutput, RunOptions, command_failed, run_git};
use crate::types::WorktreeHandoffCheckout;

/// 关掉 hooks 执行一条 git 命令。
pub fn git_with<I, S>(dir: &Path, args: I, options: &RunOptions) -> GitOutput
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    let options = RunOptions {
        no_hooks: true,
        ..options.clone()
    };
    run_git(dir, args, &options)
}

pub fn git<I, S>(dir: &Path, args: I) -> GitOutput
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    git_with(dir, args, &RunOptions::default())
}

/// 执行并要求成功，返回去掉首尾空白的 stdout；失败时给 git 自己的报错。
pub fn git_text_with<I, S>(dir: &Path, args: I, options: &RunOptions) -> Result<String, RemoteError>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    let output = git_with(dir, args, options);
    if !output.succeeded() {
        return Err(command_failed(&output));
    }
    Ok(output.stdout_text().trim().to_owned())
}

pub fn git_text<I, S>(dir: &Path, args: I) -> Result<String, RemoteError>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    git_text_with(dir, args, &RunOptions::default())
}

/// 执行并要求成功，返回原始 stdout（补丁、NUL 分隔的路径不能 trim，也可能不是 UTF-8）。
pub fn git_bytes<I, S>(dir: &Path, args: I) -> Result<Vec<u8>, RemoteError>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    let output = git(dir, args);
    if !output.succeeded() {
        return Err(command_failed(&output));
    }
    Ok(output.stdout)
}

/// 只在 `dir` 自身找仓库，不向上找到它的上级目录（例如被 dotfiles 仓库管着的主目录）。
pub fn within_only(dir: &Path) -> RunOptions {
    RunOptions::env(
        "GIT_CEILING_DIRECTORIES",
        dir.parent().unwrap_or(dir).as_os_str(),
    )
}

/// 当前分支；游离 HEAD 时为 None，git 失败时报错。
pub fn current_branch_with(
    dir: &Path,
    options: &RunOptions,
) -> Result<Option<String>, RemoteError> {
    let branch = git_text_with(dir, ["branch", "--show-current"], options)?;
    Ok((!branch.is_empty()).then_some(branch))
}

pub fn current_branch(dir: &Path) -> Result<Option<String>, RemoteError> {
    current_branch_with(dir, &RunOptions::default())
}

pub fn head_commit(dir: &Path) -> Result<String, RemoteError> {
    git_text(dir, ["rev-parse", "--verify", "HEAD"])
}

/// 按 git 自己的规则校验短分支名（`..`、`@{`、控制字符、开头的 `-` 等）。
pub fn branch_name_valid(repo: &Path, branch: &str) -> bool {
    git(repo, ["check-ref-format", "--branch", branch]).succeeded()
}

/// 本地分支是否存在；用完整引用名，不与同名的标签或远端分支混淆。
pub fn branch_exists(repo: &Path, branch: &str) -> bool {
    git(
        repo,
        [
            "rev-parse",
            "--verify",
            "--quiet",
            &format!("refs/heads/{branch}"),
        ],
    )
    .succeeded()
}

/// 本地分支指向的提交；分支不存在时为 None。
pub fn branch_head(repo: &Path, branch: &str) -> Result<Option<String>, RemoteError> {
    let output = git(
        repo,
        [
            "rev-parse",
            "--verify",
            "--quiet",
            &format!("refs/heads/{branch}^{{commit}}"),
        ],
    );
    if output.succeeded() {
        return Ok(Some(output.stdout_text().trim().to_owned()));
    }
    // `--quiet` 下引用不存在以 1 退出且没有输出；其他失败照常报错
    if output.exit_code == 1 && output.stderr.is_empty() {
        return Ok(None);
    }
    Err(command_failed(&output))
}

/// 工作区有没有未提交的内容（含未跟踪文件，不含被忽略的）。
pub fn has_uncommitted_changes_with(dir: &Path, options: &RunOptions) -> Result<bool, RemoteError> {
    Ok(!git_text_with(dir, ["status", "--porcelain"], options)?.is_empty())
}

pub fn has_uncommitted_changes(dir: &Path) -> Result<bool, RemoteError> {
    has_uncommitted_changes_with(dir, &RunOptions::default())
}

/// 仓库共用的 git 目录（`--git-common-dir`）的真实路径：主仓库与它的全部 linked worktree 相同，
/// 据此判断一个 worktree 属于哪个仓库。不在仓库里或主仓库已不可访问时为 None。
pub fn common_git_dir_with(dir: &Path, options: &RunOptions) -> Option<PathBuf> {
    let output = git_with(dir, ["rev-parse", "--git-common-dir"], options);
    let value = output.stdout_text().trim().to_owned();
    if !output.succeeded() || value.is_empty() {
        return None;
    }
    // 旧版本 git 可能给相对路径，相对执行目录解析
    let path = Path::new(&value);
    paths::realpath(&if path.is_absolute() {
        path.to_path_buf()
    } else {
        dir.join(path)
    })
}

pub fn common_git_dir(dir: &Path) -> Option<PathBuf> {
    common_git_dir_with(dir, &RunOptions::default())
}

/// 新建分支并检出到新目录。
pub fn add_worktree(repo: &Path, path: &Path, branch: &str, start_point: &str) -> GitOutput {
    git(
        repo,
        [
            OsStr::new("worktree"),
            OsStr::new("add"),
            OsStr::new("-b"),
            OsStr::new(branch),
            OsStr::new("--end-of-options"),
            path.as_os_str(),
            OsStr::new(start_point),
        ],
    )
}

/// 把已有分支检出到新目录，不创建、不移动分支。
pub fn add_worktree_for_branch(repo: &Path, path: &Path, branch: &str) -> GitOutput {
    git(
        repo,
        [
            OsStr::new("worktree"),
            OsStr::new("add"),
            OsStr::new("--end-of-options"),
            path.as_os_str(),
            OsStr::new(branch),
        ],
    )
}

/// 删除 worktree，随后清扫元数据（失败不影响结果）。
pub fn remove_worktree(repo: &Path, path: &Path, force: bool) -> GitOutput {
    let mut args = vec![OsStr::new("worktree"), OsStr::new("remove")];
    if force {
        args.push(OsStr::new("--force"));
    }
    args.extend([OsStr::new("--end-of-options"), path.as_os_str()]);
    let output = git(repo, args);
    if output.succeeded() {
        prune(repo);
    }
    output
}

/// 清掉 `.git/worktrees` 下指向已消失目录的元数据；只是清扫，失败忽略。
pub fn prune(repo: &Path) {
    git(repo, ["worktree", "prune"]);
}

pub fn delete_branch(repo: &Path, branch: &str, force: bool) -> GitOutput {
    git(
        repo,
        [
            "branch",
            if force { "-D" } else { "-d" },
            "--end-of-options",
            branch,
        ],
    )
}

/// `git worktree list` 里的一个工作区。
#[derive(Debug, Clone)]
pub struct RegisteredWorktree {
    /// 本机格式的路径（Windows 上 git 给的是 `C:/...`）。
    pub path: PathBuf,
    /// 游离 HEAD 时为 None。
    pub branch: Option<String>,
    /// 还没有提交时为 None。
    pub head: Option<String>,
}

/// 仓库登记的全部工作区（含主检出），包括目录已经不在的。
pub fn list_worktrees(repo: &Path) -> Result<Vec<RegisteredWorktree>, RemoteError> {
    // 不 trim：目录名可以以空格结尾
    let listed = String::from_utf8_lossy(&git_bytes(repo, ["worktree", "list", "--porcelain"])?)
        .into_owned();
    let mut worktrees = Vec::new();
    // 条目以空行分隔：`worktree <路径>` 开头，随后是 `HEAD <sha>`、`branch <引用>` 或 `detached` 等属性行
    for block in split_blocks(&listed) {
        let mut path = None;
        let mut branch = None;
        let mut head = None;
        for line in block.split('\n') {
            if let Some(value) = line.strip_prefix("worktree ") {
                path = Some(paths::native(value));
            } else if let Some(value) = line.strip_prefix("HEAD ") {
                head = Some(value.trim().to_owned());
            } else if let Some(value) = line.strip_prefix("branch ") {
                let reference = value.trim();
                branch = Some(
                    reference
                        .strip_prefix("refs/heads/")
                        .unwrap_or(reference)
                        .to_owned(),
                );
            }
        }
        if let Some(path) = path {
            worktrees.push(RegisteredWorktree { path, branch, head });
        }
    }
    Ok(worktrees)
}

/// 按「换行、若干空白、换行」切块（同 0.12 的 `/\n\s*\n/`）。
fn split_blocks(text: &str) -> Vec<&str> {
    let mut blocks = Vec::new();
    let mut start = 0;
    let bytes = text.as_bytes();
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'\n' {
            let mut next = index + 1;
            while next < bytes.len() && bytes[next] != b'\n' && bytes[next].is_ascii_whitespace() {
                next += 1;
            }
            if next < bytes.len() && bytes[next] == b'\n' {
                blocks.push(&text[start..index]);
                start = next + 1;
                index = next + 1;
                continue;
            }
        }
        index += 1;
    }
    blocks.push(&text[start..]);
    blocks
}

/// 已被某个 worktree（含主检出）检出的分支。
pub fn checked_out_branches(repo: &Path) -> Result<HashSet<String>, RemoteError> {
    Ok(list_worktrees(repo)?
        .into_iter()
        .filter_map(|worktree| worktree.branch)
        .collect())
}

/// 提交是否存在。
pub fn commit_exists(repo: &Path, commit: &str) -> bool {
    git(
        repo,
        [
            "rev-parse",
            "--verify",
            "--quiet",
            "--end-of-options",
            &format!("{commit}^{{commit}}"),
        ],
    )
    .succeeded()
}

/// 把工作区切到一个分支或游离到一个提交。用 `switch` 而不是 `checkout`：参数不会被当成路径，
/// `--no-guess` 不会按同名远端分支新建本地分支。
/// `allow_shared` 允许检出另一个工作区正检出着的分支：只在交接的「目标已核对、源还没释放」那一小段用，
/// 事务成功或回滚后都不会再有两处同时检出。
pub fn switch_to(
    dir: &Path,
    checkout: &WorktreeHandoffCheckout,
    allow_shared: bool,
) -> Result<(), RemoteError> {
    let args: Vec<&str> = match checkout {
        WorktreeHandoffCheckout::Branch { branch } => {
            let mut args = vec!["switch", "--no-guess"];
            if allow_shared {
                args.push("--ignore-other-worktrees");
            }
            args.extend(["--end-of-options", branch]);
            args
        }
        WorktreeHandoffCheckout::Detached { head } => {
            vec!["switch", "--detach", "--end-of-options", head]
        }
    };
    git_text(dir, args).map(|_| ())
}

/// `branch` 上还没合入 `base` 的提交数。
pub fn unmerged_commits(repo: &Path, branch: &str, base: &str) -> Result<u64, RemoteError> {
    let count = git_text(
        repo,
        [
            "rev-list",
            "--count",
            "--end-of-options",
            &format!("{base}..{branch}"),
        ],
    )?;
    // 成功时输出必是数字；解析不了按 0 处理，不阻断清理判断（同旧版）
    Ok(count.parse().unwrap_or(0))
}
