//! 变更面板的工作区 git：可用性探测、状态与分页、单文件 diff、文件新旧版本、提交 / 分支比对、补丁导出，
//! 以及暂存、丢弃、提交、切换与新建分支。照 0.12 的 `workspace.ts`（移植自 0.11 的 `git-utils/workspace/mod.rs`），命令与参数不变。

use std::path::{Path, PathBuf};

use ftai_remote::RemoteError;
use serde_json::json;

use crate::parse::{parse_checkout_blocked_files, parse_name_status, truncate_diff};
use crate::repo::{
    DIFF_PREFIXES, EMPTY_TREE_SHA, MAX_DIFF_BYTES, blocked_file_stats, commit_label,
    comparison_branches, current_branch, cwd_missing, default_branch, first_parent_of, git,
    has_head, is_protected_path, is_untracked, local_branches_sorted, merge_base_with_head,
    missing_file, read_git_file, read_worktree_file, repository_root, resolve_commit, run_checked,
    untracked_binary_diff, untracked_file_diff, worktree_changes,
};
use crate::runner::diff_failed;
use crate::types::{
    GitBranchCreateParams, GitCheckoutParams, GitCommitOption, GitCommitParams,
    GitComparisonDiffParams, GitComparisonEmptyReason, GitComparisonEntry, GitComparisonOptions,
    GitComparisonScope, GitComparisonStatusPage, GitComparisonStatusPageParams, GitDiff,
    GitDiffParams, GitDiffScope, GitDiscardParams, GitFileVersions, GitFileVersionsParams,
    GitPatchParams, GitPathParams, GitProbe, GitStatus, GitStatusPage, GitStatusPageParams,
    GitStatusScope, GitUnavailableReason,
};

/// 一次状态读取最多回传的变更条目；超出部分只标记 `truncated`。
const MAX_STATUS_ENTRIES: usize = 1_000;
/// 分页接口单页上限。
const MAX_STATUS_PAGE_SIZE: i64 = 200;
/// 比对下拉里列出的最近提交数。
const RECENT_COMMIT_OPTIONS: &str = "50";

/// 比对的另一端：提交模式比较该提交与首个父提交，分支模式按 merge-base 比较工作树，未提交模式比较 HEAD 与工作树。
enum ComparisonRange {
    Commit {
        target: String,
        parent: Option<String>,
        label: String,
    },
    Branch {
        target: String,
        reference: String,
    },
    Uncommitted {
        target: String,
    },
}

struct Page<T> {
    items: Vec<T>,
    total: usize,
    next_offset: Option<usize>,
}

fn paginate<T>(mut items: Vec<T>, offset: i64, limit: i64) -> Page<T> {
    let total = items.len();
    let start = (offset.max(0) as usize).min(total);
    let end = (start + limit.clamp(1, MAX_STATUS_PAGE_SIZE) as usize).min(total);
    let page = items.drain(start..end).collect();
    Page {
        items: page,
        total,
        next_offset: (end < total).then_some(end),
    }
}

/// `oldPath` 只在重命名时与新路径一起交给 git，确保 diff / 暂存覆盖改名两端。
fn with_paths<'a>(
    mut args: Vec<&'a str>,
    path: &'a str,
    old_path: Option<&'a str>,
) -> Vec<&'a str> {
    if let Some(old_path) = old_path.filter(|old| !old.is_empty() && *old != path) {
        args.push(old_path);
    }
    args.push(path);
    args
}

fn non_empty(value: Option<&str>) -> Option<&str> {
    value.filter(|value| !value.is_empty())
}

/// git 的 diff 文本按上限截断。
fn text_diff(text: &str) -> GitDiff {
    let (text, truncated) = truncate_diff(text, MAX_DIFF_BYTES);
    GitDiff::Text { text, truncated }
}

fn unavailable(reason: GitUnavailableReason, can_initialize: bool) -> GitProbe {
    GitProbe {
        available: false,
        can_initialize,
        reason: Some(reason),
        repo_root: None,
        watch_paths: Vec::new(),
    }
}

fn diff_args(hide_whitespace: bool) -> Vec<&'static str> {
    let mut args = vec!["diff", "-M", "--no-ext-diff", "--no-color"];
    args.extend(DIFF_PREFIXES);
    if hide_whitespace {
        args.push("--ignore-all-space");
    }
    args
}

/// 工作区 git 操作入口。
///
/// `protected_root` 是不允许当作仓库探测、初始化或操作的公共目录（桌面端传入用户主目录，即默认会话目录）：
/// 在那里 `git init` 或提交会把整个主目录纳入版本控制。
#[derive(Debug, Clone, Default)]
pub struct GitWorkspace {
    protected_root: Option<PathBuf>,
}

impl GitWorkspace {
    pub fn new(protected_root: Option<PathBuf>) -> GitWorkspace {
        GitWorkspace { protected_root }
    }

    fn is_protected(&self, target: &Path) -> bool {
        is_protected_path(target, self.protected_root.as_deref())
    }

    fn repository_root(&self, cwd: &str) -> Result<PathBuf, RemoteError> {
        repository_root(cwd, self.protected_root.as_deref()).map(PathBuf::from)
    }

    /// 目录能否展示 git 面板。不可用以原因表达而不是报错，界面据此决定是否提供「初始化」。
    pub fn probe(&self, cwd: &str) -> GitProbe {
        if cwd.is_empty() || !Path::new(cwd).exists() {
            return unavailable(GitUnavailableReason::CwdMissing, false);
        }
        if self.is_protected(Path::new(cwd)) {
            return unavailable(GitUnavailableReason::ProtectedCwd, false);
        }
        let toplevel = git(Path::new(cwd), &["rev-parse", "--show-toplevel"]);
        let repo_root = toplevel.stdout_text().trim().to_owned();
        // 仓库根恰好是受保护目录时，只提示把当前目录初始化成独立仓库
        if !toplevel.succeeded() || repo_root.is_empty() || self.is_protected(Path::new(&repo_root))
        {
            return unavailable(GitUnavailableReason::NotInitialized, true);
        }
        let mut watch_paths = vec![repo_root.clone()];
        let git_dir_output = git(Path::new(cwd), &["rev-parse", "--absolute-git-dir"]);
        let git_dir = git_dir_output.stdout_text().trim().to_owned();
        // linked worktree 的 git 目录在主仓库里，不在仓库根下，要另外监听（两者都是 git 给的 `/` 写法）
        if git_dir_output.succeeded()
            && !git_dir.is_empty()
            && git_dir != repo_root
            && !git_dir.starts_with(&format!("{repo_root}/"))
        {
            watch_paths.push(git_dir);
        }
        GitProbe {
            available: true,
            can_initialize: false,
            reason: None,
            repo_root: Some(repo_root),
            watch_paths,
        }
    }

    pub fn initialize(&self, cwd: &str) -> Result<(), RemoteError> {
        if cwd.is_empty() || !Path::new(cwd).exists() {
            return Err(cwd_missing(cwd));
        }
        if self.is_protected(Path::new(cwd)) {
            return Err(RemoteError::new(
                "ftai-git/protected-cwd",
                format!("refusing to initialize \"{cwd}\""),
            )
            .with_details(json!({})));
        }
        run_checked(Path::new(cwd), &["init"]).map(|_| ())
    }

    pub fn status(&self, cwd: &str) -> Result<GitStatus, RemoteError> {
        let root = self.repository_root(cwd)?;
        let branch = current_branch(&root);
        let mut changes = worktree_changes(&root);
        let truncated = changes.len() > MAX_STATUS_ENTRIES;
        changes.truncate(MAX_STATUS_ENTRIES);
        Ok(GitStatus {
            repo_root: crate::paths::display(&root),
            branch,
            changes,
            truncated,
        })
    }

    pub fn status_page(&self, params: &GitStatusPageParams) -> Result<GitStatusPage, RemoteError> {
        let root = self.repository_root(&params.cwd)?;
        let branch = current_branch(&root);
        let changes = worktree_changes(&root)
            .into_iter()
            .filter(|entry| match params.scope {
                GitStatusScope::Staged => entry.staged,
                GitStatusScope::Unstaged => entry.unstaged,
            })
            .collect();
        let page = paginate(changes, params.offset, params.limit);
        Ok(GitStatusPage {
            repo_root: crate::paths::display(&root),
            branch,
            changes: page.items,
            total: page.total,
            next_offset: page.next_offset,
        })
    }

    /// 单文件 unified diff；未跟踪文件拼一份新增伪 diff。
    pub fn diff(&self, params: &GitDiffParams) -> Result<GitDiff, RemoteError> {
        let root = self.repository_root(&params.cwd)?;
        let staged = params.staged.unwrap_or(false);
        let mut args = diff_args(params.hide_whitespace.unwrap_or(false));
        if staged {
            args.push("--cached");
        }
        args.push("--");
        let output = git(
            &root,
            &with_paths(args, &params.path, params.old_path.as_deref()),
        );
        if !output.succeeded() {
            return Err(diff_failed(&output));
        }
        let text = output.stdout_text();
        if text.is_empty() && !staged && is_untracked(&root, &params.path) {
            return untracked_file_diff(&root, &params.path);
        }
        Ok(text_diff(&text))
    }

    /// 变更前后两个版本的完整内容，供富预览（Markdown、图片、PDF）并排对比。
    pub fn file_versions(
        &self,
        params: &GitFileVersionsParams,
    ) -> Result<GitFileVersions, RemoteError> {
        let root = self.repository_root(&params.cwd)?;
        let path = params.path.as_str();
        let source = non_empty(params.old_path.as_deref()).unwrap_or(path);
        let none = || GitFileVersions {
            old: missing_file(source),
            new: missing_file(path),
        };
        Ok(match params.scope {
            GitDiffScope::Staged => GitFileVersions {
                old: if has_head(&root) {
                    read_git_file(&root, "HEAD", source)
                } else {
                    missing_file(source)
                },
                new: read_git_file(&root, "", path),
            },
            GitDiffScope::Unstaged => GitFileVersions {
                old: read_git_file(&root, "", source),
                new: read_worktree_file(&root, path)?,
            },
            GitDiffScope::Uncommitted => GitFileVersions {
                old: if has_head(&root) {
                    read_git_file(&root, "HEAD", source)
                } else {
                    missing_file(source)
                },
                new: read_worktree_file(&root, path)?,
            },
            GitDiffScope::Commit => {
                match comparison_range(
                    &root,
                    GitComparisonScope::Commit,
                    params.reference.as_deref(),
                )? {
                    Some(ComparisonRange::Commit { target, parent, .. }) => GitFileVersions {
                        old: parent.map_or_else(
                            || missing_file(source),
                            |parent| read_git_file(&root, &parent, source),
                        ),
                        new: read_git_file(&root, &target, path),
                    },
                    _ => none(),
                }
            }
            GitDiffScope::Branch => {
                match comparison_range(
                    &root,
                    GitComparisonScope::Branch,
                    params.reference.as_deref(),
                )? {
                    Some(ComparisonRange::Branch { target, .. }) => GitFileVersions {
                        old: read_git_file(&root, &target, source),
                        new: read_worktree_file(&root, path)?,
                    },
                    _ => none(),
                }
            }
        })
    }

    pub fn comparison_options(&self, cwd: &str) -> Result<GitComparisonOptions, RemoteError> {
        let root = self.repository_root(cwd)?;
        let branch = current_branch(&root);
        let branches = comparison_branches(&root);
        let default_branch_name = default_branch(&root);
        let local_branches = local_branches_sorted(&root, default_branch_name.as_deref());
        let commits = if has_head(&root) {
            recent_commit_options(&root)
        } else {
            Vec::new()
        };
        Ok(GitComparisonOptions {
            current_branch: branch,
            commits,
            branches,
            local_branches,
            default_branch: default_branch_name,
        })
    }

    /// 提交或分支比对下的变更清单分页；没有可比对象时以 `emptyReason` 返回空清单。
    pub fn comparison_status_page(
        &self,
        params: &GitComparisonStatusPageParams,
    ) -> Result<GitComparisonStatusPage, RemoteError> {
        let root = self.repository_root(&params.cwd)?;
        let branch = current_branch(&root);
        let repo_root = crate::paths::display(&root);
        let Some(range) = comparison_range(&root, params.scope, params.reference.as_deref())?
        else {
            return Ok(GitComparisonStatusPage {
                repo_root,
                branch,
                reference: non_empty(params.reference.as_deref()).map(str::to_owned),
                empty_reason: Some(match params.scope {
                    GitComparisonScope::Commit | GitComparisonScope::Uncommitted => {
                        GitComparisonEmptyReason::NoCommits
                    }
                    GitComparisonScope::Branch => GitComparisonEmptyReason::NoBaseBranch,
                }),
                changes: Vec::new(),
                total: 0,
                next_offset: None,
            });
        };
        let (label, changes) = match range {
            ComparisonRange::Commit {
                target,
                parent,
                label,
            } => {
                let output = match parent {
                    None => git(
                        &root,
                        &[
                            "diff-tree",
                            "--root",
                            "--no-commit-id",
                            "--name-status",
                            "-r",
                            "-z",
                            "-M",
                            &target,
                        ],
                    ),
                    Some(parent) => git(
                        &root,
                        &["diff", "--name-status", "-z", "-M", &parent, &target],
                    ),
                };
                (label, parse_name_status(&output.stdout))
            }
            ComparisonRange::Branch { target, reference } => {
                let changes = worktree_diff_entries(&root, &target);
                (reference, changes)
            }
            ComparisonRange::Uncommitted { target } => {
                let changes = worktree_diff_entries(&root, &target);
                ("HEAD".to_owned(), changes)
            }
        };
        let page = paginate(changes, params.offset, params.limit);
        Ok(GitComparisonStatusPage {
            repo_root,
            branch,
            reference: Some(label),
            empty_reason: None,
            changes: page.items,
            total: page.total,
            next_offset: page.next_offset,
        })
    }

    pub fn comparison_diff(
        &self,
        params: &GitComparisonDiffParams,
    ) -> Result<GitDiff, RemoteError> {
        let root = self.repository_root(&params.cwd)?;
        let Some(range) = comparison_range(&root, params.scope, params.reference.as_deref())?
        else {
            return Ok(text_diff(""));
        };
        let hide_whitespace = params.hide_whitespace.unwrap_or(false);
        let path = params.path.as_str();
        let old_path = params.old_path.as_deref();
        let output = match &range {
            // 根提交没有父提交可比，用 show 列出它引入的内容
            ComparisonRange::Commit {
                target,
                parent: None,
                ..
            } => {
                let mut args = vec!["show", "--format=", "-M", "--no-ext-diff", "--no-color"];
                args.extend(DIFF_PREFIXES);
                if hide_whitespace {
                    args.push("--ignore-all-space");
                }
                args.extend([target.as_str(), "--"]);
                git(&root, &with_paths(args, path, old_path))
            }
            ComparisonRange::Commit {
                target,
                parent: Some(parent),
                ..
            } => {
                let mut args = diff_args(hide_whitespace);
                args.extend([parent.as_str(), target.as_str(), "--"]);
                git(&root, &with_paths(args, path, old_path))
            }
            ComparisonRange::Branch { target, .. } | ComparisonRange::Uncommitted { target } => {
                let mut args = diff_args(hide_whitespace);
                args.extend([target.as_str(), "--"]);
                git(&root, &with_paths(args, path, old_path))
            }
        };
        if !output.succeeded() {
            return Err(diff_failed(&output));
        }
        let text = output.stdout_text();
        if matches!(
            params.scope,
            GitComparisonScope::Branch | GitComparisonScope::Uncommitted
        ) && text.is_empty()
            && is_untracked(&root, path)
        {
            return untracked_file_diff(&root, path);
        }
        Ok(text_diff(&text))
    }

    /// 导出可 `git apply` 的完整补丁（含二进制）；工作区与分支范围连同未跟踪文件一起导出。
    pub fn patch(&self, params: &GitPatchParams) -> Result<String, RemoteError> {
        let root = self.repository_root(&params.cwd)?;
        let mut diff = vec![
            "diff",
            "--binary",
            "-M",
            "--no-ext-diff",
            "--no-textconv",
            "--no-color",
        ];
        diff.extend(DIFF_PREFIXES);
        match params.scope {
            GitDiffScope::Staged => {
                diff.push("--cached");
                checked_patch(&root, &diff)
            }
            GitDiffScope::Unstaged => Ok(checked_patch(&root, &diff)? + &untracked_patches(&root)?),
            GitDiffScope::Uncommitted => {
                diff.push(if has_head(&root) {
                    "HEAD"
                } else {
                    EMPTY_TREE_SHA
                });
                Ok(checked_patch(&root, &diff)? + &untracked_patches(&root)?)
            }
            GitDiffScope::Commit => {
                match comparison_range(
                    &root,
                    GitComparisonScope::Commit,
                    params.reference.as_deref(),
                )? {
                    Some(ComparisonRange::Commit {
                        target,
                        parent: None,
                        ..
                    }) => {
                        let mut args = vec![
                            "show",
                            "--format=",
                            "--binary",
                            "--root",
                            "-M",
                            "--no-ext-diff",
                            "--no-textconv",
                            "--no-color",
                        ];
                        args.extend(DIFF_PREFIXES);
                        args.push(&target);
                        checked_patch(&root, &args)
                    }
                    Some(ComparisonRange::Commit {
                        target,
                        parent: Some(parent),
                        ..
                    }) => {
                        diff.extend([parent.as_str(), target.as_str()]);
                        checked_patch(&root, &diff)
                    }
                    _ => Ok(String::new()),
                }
            }
            GitDiffScope::Branch => {
                match comparison_range(
                    &root,
                    GitComparisonScope::Branch,
                    params.reference.as_deref(),
                )? {
                    Some(ComparisonRange::Branch { target, .. }) => {
                        diff.push(&target);
                        Ok(checked_patch(&root, &diff)? + &untracked_patches(&root)?)
                    }
                    _ => Ok(String::new()),
                }
            }
        }
    }

    pub fn stage(&self, params: &GitPathParams) -> Result<(), RemoteError> {
        let root = self.repository_root(&params.cwd)?;
        run_checked(
            &root,
            &with_paths(vec!["add", "--"], &params.path, params.old_path.as_deref()),
        )
        .map(|_| ())
    }

    pub fn unstage(&self, params: &GitPathParams) -> Result<(), RemoteError> {
        let root = self.repository_root(&params.cwd)?;
        run_checked(
            &root,
            &with_paths(
                vec!["restore", "--staged", "--"],
                &params.path,
                params.old_path.as_deref(),
            ),
        )
        .map(|_| ())
    }

    /// 丢弃单个文件的改动；未跟踪文件没有可恢复的版本，丢弃等于删除，必须拒绝。
    pub fn discard(&self, params: &GitDiscardParams) -> Result<(), RemoteError> {
        let root = self.repository_root(&params.cwd)?;
        let path = params.path.as_str();
        if is_untracked(&root, path) {
            return Err(RemoteError::new(
                "ftai-git/untracked-discard",
                format!("refusing to discard untracked \"{path}\""),
            )
            .with_details(json!({})));
        }
        let args = if params.staged.unwrap_or(false) {
            vec!["restore", "--staged", "--worktree", "--", path]
        } else {
            vec!["restore", "--", path]
        };
        run_checked(&root, &args).map(|_| ())
    }

    pub fn stage_all(&self, cwd: &str) -> Result<(), RemoteError> {
        run_checked(&self.repository_root(cwd)?, &["add", "-A"]).map(|_| ())
    }

    pub fn unstage_all(&self, cwd: &str) -> Result<(), RemoteError> {
        run_checked(&self.repository_root(cwd)?, &["restore", "--staged", "."]).map(|_| ())
    }

    /// 提交保留仓库自己的 hooks（pre-commit、commit-msg 等）。
    pub fn commit(
        &self,
        params: &GitCommitParams,
        trailer: Option<&str>,
    ) -> Result<(), RemoteError> {
        let root = self.repository_root(&params.cwd)?;
        let message = params.message.trim();
        if message.is_empty() {
            return Err(RemoteError::new(
                "ftai-git/commit-message-required",
                "commit message is empty",
            )
            .with_details(json!({})));
        }
        // 交给 Git 处理正文与已有尾注间的空行；署名作为独立参数，不经 shell 展开。
        let mut args = vec!["commit", "-m", message];
        if let Some(trailer) = trailer {
            args.extend(["--trailer", trailer]);
        }
        run_checked(&root, &args).map(|_| ())
    }

    /// 切换分支。被本地改动阻止时以 `checkout-blocked` 失败，details 带受影响文件与增删行数，
    /// 界面据此弹窗让用户决定如何处理；其他失败带上 git 原始报错。
    pub fn checkout(&self, params: &GitCheckoutParams) -> Result<(), RemoteError> {
        let root = self.repository_root(&params.cwd)?;
        let branch = params.branch.as_str();
        let output = git(&root, &["checkout", branch]);
        if output.succeeded() {
            return Ok(());
        }
        let stderr = output.stderr_text();
        let blocked = parse_checkout_blocked_files(&stderr);
        if !blocked.is_empty() {
            return Err(RemoteError::new(
                "ftai-git/checkout-blocked",
                format!("checkout of \"{branch}\" would overwrite local changes"),
            )
            .with_details(json!({ "files": blocked_file_stats(&root, &blocked) })));
        }
        let detail = stderr.trim();
        let message = if detail.is_empty() {
            format!("checkout of \"{branch}\" failed")
        } else {
            detail.to_owned()
        };
        Err(RemoteError::new("ftai-git/checkout-failed", message)
            .with_details(json!({ "detail": detail })))
    }

    /// 创建并检出新分支（`git checkout -b`）。
    pub fn create_branch(&self, params: &GitBranchCreateParams) -> Result<(), RemoteError> {
        let root = self.repository_root(&params.cwd)?;
        let name = params.name.trim();
        if name.is_empty() {
            return Err(
                RemoteError::new("ftai-git/branch-name-required", "branch name is empty")
                    .with_details(json!({})),
            );
        }
        run_checked(&root, &["checkout", "-b", name]).map(|_| ())
    }
}

/// 解析比对的另一端：提交模式缺省为 HEAD；未提交模式为 HEAD（无提交时退回空树）；
/// 分支模式优先取 `merge-base(branch, HEAD)`，避免基准分支前进后把他人提交误算进当前分支差异。
fn comparison_range(
    root: &Path,
    scope: GitComparisonScope,
    reference: Option<&str>,
) -> Result<Option<ComparisonRange>, RemoteError> {
    if scope == GitComparisonScope::Uncommitted {
        let target = if has_head(root) {
            resolve_commit(root, "HEAD")?
        } else {
            EMPTY_TREE_SHA.to_owned()
        };
        return Ok(Some(ComparisonRange::Uncommitted { target }));
    }
    if scope == GitComparisonScope::Commit {
        let explicit = non_empty(reference);
        if explicit.is_none() && !has_head(root) {
            return Ok(None);
        }
        let target = resolve_commit(root, explicit.unwrap_or("HEAD"))?;
        return Ok(Some(ComparisonRange::Commit {
            parent: first_parent_of(root, &target),
            label: commit_label(root, &target),
            target,
        }));
    }
    if !has_head(root) {
        return Ok(None);
    }
    let Some(branch) = non_empty(reference.map(str::trim))
        .map(str::to_owned)
        .or_else(|| default_branch(root))
    else {
        return Ok(None);
    };
    let branch_commit = resolve_commit(root, &branch)?;
    // 优先使用 merge-base：与分支分叉点比较工作树，无共同祖先时退回直接比较目标分支
    let target = merge_base_with_head(root, &branch_commit).unwrap_or(branch_commit);
    Ok(Some(ComparisonRange::Branch {
        target,
        reference: branch,
    }))
}

/// 列出目标树/提交到当前工作树的全部变更，并把未跟踪文件补为新增项。
fn worktree_diff_entries(root: &Path, target: &str) -> Vec<GitComparisonEntry> {
    let output = git(root, &["diff", "--name-status", "-z", "-M", target]);
    let mut changes = parse_name_status(&output.stdout);
    let mut seen: std::collections::HashSet<String> =
        changes.iter().map(|change| change.path.clone()).collect();
    for entry in worktree_changes(root) {
        if !entry.untracked || !seen.insert(entry.path.clone()) {
            continue;
        }
        changes.push(GitComparisonEntry {
            path: entry.path,
            old_path: None,
            status: "A".to_owned(),
        });
    }
    changes
}

fn recent_commit_options(root: &Path) -> Vec<GitCommitOption> {
    let output = git(
        root,
        &[
            "log",
            "-n",
            RECENT_COMMIT_OPTIONS,
            "--format=%H%x00%h%x00%s%x00%at%x00%P%x00%an%x00",
        ],
    );
    // 每个提交 6 个 NUL 结尾的字段；记录之间的换行落在下一条的 id 前，trim 掉
    let text = output.stdout_text();
    let fields: Vec<&str> = text.split('\0').collect();
    let mut commits = Vec::new();
    let mut index = 0;
    while index + 5 < fields.len() {
        let id = fields[index].trim();
        if !id.is_empty() {
            let short_id = fields[index + 1].trim();
            commits.push(GitCommitOption {
                id: id.to_owned(),
                short_id: if short_id.is_empty() {
                    id.chars().take(7).collect()
                } else {
                    short_id.to_owned()
                },
                subject: fields[index + 2].trim().to_owned(),
                authored_at: fields[index + 3].trim().parse().unwrap_or(0),
                has_parent: !fields[index + 4].trim().is_empty(),
                author: fields[index + 5].trim().to_owned(),
            });
        }
        index += 6;
    }
    commits
}

fn checked_patch(root: &Path, args: &[&str]) -> Result<String, RemoteError> {
    let output = git(root, args);
    if !output.succeeded() {
        return Err(diff_failed(&output));
    }
    Ok(output.stdout_text())
}

fn untracked_patches(root: &Path) -> Result<String, RemoteError> {
    let mut patch = String::new();
    for entry in worktree_changes(root) {
        if entry.untracked {
            patch += &untracked_binary_diff(root, &entry.path)?;
        }
    }
    Ok(patch)
}
