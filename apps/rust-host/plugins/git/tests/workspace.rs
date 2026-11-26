//! 工作区 git（由 0.12 的 `workspace.test.ts` 翻译，用例移植自 0.11 的 `git-utils/workspace` 与 `git_processor`）：
//! 在临时目录里建真实仓库，经真实的 git 执行。

mod common;

use common::{commit_all, failure, git, init_repo, read, s, temp_dir, write};
use ftai_plugin_git::repo::{
    MAX_DIFF_BYTES, default_branch, local_branches_sorted, without_origin_prefix,
};
use ftai_plugin_git::types::{
    GitBranchCreateParams, GitCheckoutParams, GitCommitParams, GitComparisonDiffParams,
    GitComparisonScope, GitComparisonStatusPageParams, GitDiff, GitDiffParams, GitDiffScope,
    GitDiscardParams, GitFileVersionsParams, GitPatchParams, GitPathParams, GitStatusPageParams,
    GitStatusScope, GitUnavailableReason,
};
use ftai_plugin_git::workspace::GitWorkspace;
use serde_json::json;

fn workspace() -> GitWorkspace {
    GitWorkspace::new(None)
}

fn diff_params(cwd: &str, path: &str) -> GitDiffParams {
    GitDiffParams {
        cwd: cwd.into(),
        path: path.into(),
        ..GitDiffParams::default()
    }
}

fn text(diff: GitDiff) -> (String, bool) {
    match diff {
        GitDiff::Text { text, truncated } => (text, truncated),
        GitDiff::Binary => panic!("expected a text diff"),
    }
}

fn path_params(cwd: &str, path: &str) -> GitPathParams {
    GitPathParams {
        cwd: cwd.into(),
        path: path.into(),
        old_path: None,
    }
}

#[test]
fn probe_tells_a_missing_directory_an_uninitialized_one_and_a_usable_one_apart() {
    let temp = temp_dir();
    let missing = workspace().probe(&s(&temp.join("missing")));
    assert_eq!(
        (missing.available, missing.can_initialize, missing.reason),
        (false, false, Some(GitUnavailableReason::CwdMissing))
    );
    let plain = workspace().probe(&s(&temp.path));
    assert_eq!(
        (plain.available, plain.can_initialize, plain.reason),
        (false, true, Some(GitUnavailableReason::NotInitialized))
    );

    workspace().initialize(&s(&temp.path)).unwrap();
    let probe = workspace().probe(&s(&temp.path));
    let root = git(&temp.path, &["rev-parse", "--show-toplevel"]);
    assert!(probe.available && !probe.can_initialize && probe.reason.is_none());
    assert_eq!(probe.repo_root.as_deref(), Some(root.as_str()));
    assert_eq!(probe.watch_paths, vec![root]);
}

#[test]
fn a_linked_worktree_also_watches_the_git_directory_in_the_main_repository() {
    let temp = temp_dir();
    let repo = temp.join("repo");
    init_repo(&repo);
    write(&repo, "file.txt", "init\n");
    commit_all(&repo, "init");
    let linked = temp.join("linked");
    git(&repo, &["worktree", "add", "-q", "-b", "side", &s(&linked)]);
    let probe = workspace().probe(&s(&linked));
    assert_eq!(
        probe.watch_paths,
        vec![
            git(&linked, &["rev-parse", "--show-toplevel"]),
            git(&linked, &["rev-parse", "--absolute-git-dir"]),
        ]
    );
}

#[test]
fn a_protected_directory_cannot_be_probed_initialized_or_operated_on() {
    let temp = temp_dir();
    let repo = temp.join("repo");
    init_repo(&repo);
    let guarded = GitWorkspace::new(Some(repo.clone()));
    assert_eq!(
        guarded.probe(&s(&repo)).reason,
        Some(GitUnavailableReason::ProtectedCwd)
    );
    failure(guarded.initialize(&s(&repo)), "ftai-git/protected-cwd");
    std::fs::create_dir(repo.join("nested")).unwrap();
    failure(
        guarded.status(&s(&repo.join("nested"))),
        "ftai-git/protected-cwd",
    );
    // 子目录本身不受保护，但它所在仓库的根是受保护目录：只提示独立初始化
    let nested = guarded.probe(&s(&repo.join("nested")));
    assert_eq!(
        (nested.can_initialize, nested.reason),
        (true, Some(GitUnavailableReason::NotInitialized))
    );
    failure(
        workspace().status(&s(&temp.join("missing"))),
        "ftai-git/cwd-missing",
    );
    failure(
        workspace().status(&s(&temp.path)),
        "ftai-git/not-repository",
    );
}

#[test]
fn diff_covers_untracked_staged_modified_binary_and_oversized_files() {
    let temp = temp_dir();
    let repo = temp.join("repo");
    init_repo(&repo);
    let cwd = s(&repo);
    write(&repo, "hello.txt", "line1\nline2\n");
    let (untracked, truncated) = text(workspace().diff(&diff_params(&cwd, "hello.txt")).unwrap());
    assert!(!truncated);
    assert!(
        untracked.contains("+++ b/hello.txt\n+line1\n"),
        "{untracked}"
    );

    workspace().stage(&path_params(&cwd, "hello.txt")).unwrap();
    let staged = workspace()
        .diff(&GitDiffParams {
            staged: Some(true),
            ..diff_params(&cwd, "hello.txt")
        })
        .unwrap();
    assert!(text(staged).0.contains("+++ b/hello.txt"));

    workspace()
        .commit(&GitCommitParams {
            cwd: cwd.clone(),
            message: "  initial commit  ".into(),
        })
        .unwrap();
    assert_eq!(git(&repo, &["log", "-1", "--format=%s"]), "initial commit");

    write(&repo, "hello.txt", "line1\nline2\nline3\n");
    assert!(
        text(workspace().diff(&diff_params(&cwd, "hello.txt")).unwrap())
            .0
            .contains("+line3")
    );

    write(&repo, "blob.bin", "a\0b");
    assert_eq!(
        workspace().diff(&diff_params(&cwd, "blob.bin")).unwrap(),
        GitDiff::Binary
    );

    write(
        &repo,
        "large.txt",
        format!("{}\n", "中".repeat(100)).repeat(2000),
    );
    let (large, truncated) = text(workspace().diff(&diff_params(&cwd, "large.txt")).unwrap());
    assert!(truncated);
    assert!(large.len() <= MAX_DIFF_BYTES);
}

#[test]
fn file_versions_read_head_the_index_and_the_working_tree() {
    let temp = temp_dir();
    let repo = temp.join("repo");
    init_repo(&repo);
    let cwd = s(&repo);
    write(&repo, "readme.md", "# Initial\n");
    commit_all(&repo, "init");

    let versions = |scope| {
        workspace().file_versions(&GitFileVersionsParams {
            cwd: cwd.clone(),
            path: "readme.md".into(),
            old_path: None,
            scope,
            reference: None,
        })
    };
    write(&repo, "readme.md", "# Updated\n");
    let unstaged = versions(GitDiffScope::Unstaged).unwrap();
    assert_eq!(
        (
            unstaged.old.text.as_deref(),
            unstaged.new.text.as_deref(),
            unstaged.old.mime_type.as_deref()
        ),
        (
            Some("# Initial\n"),
            Some("# Updated\n"),
            Some("text/markdown")
        )
    );

    workspace().stage(&path_params(&cwd, "readme.md")).unwrap();
    let staged = versions(GitDiffScope::Staged).unwrap();
    assert_eq!(
        (staged.old.text.as_deref(), staged.new.text.as_deref()),
        (Some("# Initial\n"), Some("# Updated\n"))
    );

    let commit = versions(GitDiffScope::Commit).unwrap();
    // 根提交没有父版本
    assert_eq!(
        (commit.old.exists, commit.new.text.as_deref()),
        (false, Some("# Initial\n"))
    );

    let details = failure(
        workspace().file_versions(&GitFileVersionsParams {
            cwd: cwd.clone(),
            path: "../outside.md".into(),
            old_path: None,
            scope: GitDiffScope::Unstaged,
            reference: None,
        }),
        "ftai-git/path-outside-repository",
    );
    assert_eq!(details, json!({ "path": "../outside.md" }));
}

#[test]
fn comparison_options_list_recent_commits_with_the_default_branch_first_among_local_branches() {
    let temp = temp_dir();
    let repo = temp.join("repo");
    init_repo(&repo);
    write(&repo, "file.txt", "hello\n");
    commit_all(&repo, "feat: first commit");
    git(&repo, &["checkout", "-q", "-b", "feature-a"]);
    write(&repo, "file.txt", "hello 2\n");
    commit_all(&repo, "feat: second commit");

    let options = workspace().comparison_options(&s(&repo)).unwrap();
    assert_eq!(options.current_branch, "feature-a");
    let commits: Vec<(&str, bool)> = options
        .commits
        .iter()
        .map(|commit| (commit.subject.as_str(), commit.has_parent))
        .collect();
    assert_eq!(
        commits,
        vec![("feat: second commit", true), ("feat: first commit", false)]
    );
    assert_eq!(options.local_branches, vec!["main", "feature-a"]);
    assert_eq!(options.branches, vec!["feature-a", "main"]);
    assert_eq!(options.default_branch.as_deref(), Some("main"));
}

#[test]
fn branch_comparison_adds_untracked_files_and_pages_and_explains_when_there_are_no_commits() {
    let temp = temp_dir();
    let repo = temp.join("repo");
    init_repo(&repo);
    let cwd = s(&repo);
    write(&repo, "f1.txt", "1\n");
    write(&repo, "f2.txt", "2\n");
    commit_all(&repo, "init");
    write(&repo, "f1.txt", "1 modified\n");
    write(&repo, "f3_untracked.txt", "3 untracked\n");

    let page = |reference: Option<&str>, limit| {
        workspace()
            .comparison_status_page(&GitComparisonStatusPageParams {
                cwd: cwd.clone(),
                scope: GitComparisonScope::Branch,
                reference: reference.map(Into::into),
                offset: 0,
                limit,
            })
            .unwrap()
    };
    let all = page(Some("main"), 50);
    let changes: Vec<(&str, &str)> = all
        .changes
        .iter()
        .map(|change| (change.path.as_str(), change.status.as_str()))
        .collect();
    assert_eq!(changes, vec![("f1.txt", "M"), ("f3_untracked.txt", "A")]);
    assert_eq!(
        (all.reference.as_deref(), all.empty_reason),
        (Some("main"), None)
    );

    let first = page(None, 1);
    assert_eq!(
        (first.changes.len(), first.total, first.next_offset),
        (1, 2, Some(1))
    );

    let empty = temp_dir();
    git(&empty.path, &["init", "-q", "--initial-branch=main"]);
    let no_commits = workspace()
        .comparison_status_page(&GitComparisonStatusPageParams {
            cwd: s(&empty.path),
            scope: GitComparisonScope::Commit,
            reference: None,
            offset: 0,
            limit: 50,
        })
        .unwrap();
    assert_eq!(
        serde_json::to_value(&no_commits).unwrap()["emptyReason"],
        json!("no-commits")
    );
    assert!(no_commits.changes.is_empty());
}

#[test]
fn status_pages_filter_by_scope_and_clamp_the_page_size() {
    let temp = temp_dir();
    let repo = temp.join("repo");
    init_repo(&repo);
    let cwd = s(&repo);
    write(&repo, "base.txt", "base\n");
    commit_all(&repo, "init");
    for index in 0..3 {
        write(&repo, &format!("new-{index}.txt"), "x\n");
    }
    git(&repo, &["add", "new-0.txt"]);

    let page = |scope, offset, limit| {
        workspace()
            .status_page(&GitStatusPageParams {
                cwd: cwd.clone(),
                scope,
                offset,
                limit,
            })
            .unwrap()
    };
    let staged = page(GitStatusScope::Staged, 0, 50);
    assert_eq!(
        (staged.total, staged.changes[0].path.as_str()),
        (1, "new-0.txt")
    );

    // limit 为 0 时至少返回一条；offset 超出总数时回空页
    let unstaged = page(GitStatusScope::Unstaged, 0, 0);
    assert_eq!(
        (unstaged.changes.len(), unstaged.total, unstaged.next_offset),
        (1, 2, Some(1))
    );
    let beyond = page(GitStatusScope::Unstaged, 10, 50);
    assert_eq!((beyond.changes.len(), beyond.next_offset), (0, None));
}

#[test]
fn comparison_diffs_and_patches_include_untracked_files_and_a_root_commit_uses_show() {
    let temp = temp_dir();
    let repo = temp.join("repo");
    init_repo(&repo);
    let cwd = s(&repo);
    // 用户配置了 diff.noprefix 时导出的补丁也带标准的 a/、b/ 前缀，才能 git apply
    git(&repo, &["config", "diff.noprefix", "true"]);
    write(&repo, "main.txt", "hello\n");
    commit_all(&repo, "init");
    write(&repo, "main.txt", "hello world\n");
    write(&repo, "new.txt", "new file\n");

    let comparison = |path: &str, scope, reference: Option<&str>| {
        text(
            workspace()
                .comparison_diff(&GitComparisonDiffParams {
                    cwd: cwd.clone(),
                    path: path.into(),
                    old_path: None,
                    scope,
                    reference: reference.map(Into::into),
                    hide_whitespace: None,
                })
                .unwrap(),
        )
        .0
    };
    assert!(
        comparison("main.txt", GitComparisonScope::Branch, Some("main")).contains("+hello world")
    );
    assert!(comparison("new.txt", GitComparisonScope::Branch, None).contains("+new file"));
    assert!(comparison("main.txt", GitComparisonScope::Commit, None).contains("+hello\n"));

    let patch = |scope| {
        workspace()
            .patch(&GitPatchParams {
                cwd: cwd.clone(),
                scope,
                reference: None,
            })
            .unwrap()
    };
    let unstaged = patch(GitDiffScope::Unstaged);
    assert!(
        unstaged.contains("diff --git a/main.txt b/main.txt"),
        "{unstaged}"
    );
    assert!(
        unstaged.contains("diff --git a/new.txt b/new.txt"),
        "{unstaged}"
    );
    // 导出的补丁能在原提交上重放
    let replay = temp_dir();
    git(&replay.path, &["clone", "--quiet", &s(&repo), "."]);
    write(&replay.path, "changes.patch", &unstaged);
    git(&replay.path, &["apply", "changes.patch"]);
    assert_eq!(read(&replay.path, "new.txt"), "new file\n");

    assert!(patch(GitDiffScope::Commit).contains("+hello\n"));
}

#[test]
fn stage_commit_discard_and_switch_branches_and_a_blocked_switch_carries_line_counts() {
    let temp = temp_dir();
    let repo = temp.join("repo");
    init_repo(&repo);
    let cwd = s(&repo);
    write(&repo, "tracked.txt", "main content\n");
    commit_all(&repo, "init");

    let create_branch = |name: &str| {
        workspace().create_branch(&GitBranchCreateParams {
            cwd: cwd.clone(),
            name: name.into(),
        })
    };
    let checkout = |branch: &str| {
        workspace().checkout(&GitCheckoutParams {
            cwd: cwd.clone(),
            branch: branch.into(),
        })
    };
    let commit = |message: &str| {
        workspace().commit(&GitCommitParams {
            cwd: cwd.clone(),
            message: message.into(),
        })
    };

    create_branch("feature").unwrap();
    write(&repo, "tracked.txt", "feature content\n");
    workspace().stage_all(&cwd).unwrap();
    workspace().unstage_all(&cwd).unwrap();
    let change = &workspace().status(&cwd).unwrap().changes[0];
    assert_eq!((change.staged, change.unstaged), (false, true));
    workspace().stage_all(&cwd).unwrap();
    commit("feat").unwrap();
    checkout("main").unwrap();
    assert_eq!(workspace().status(&cwd).unwrap().branch, "main");

    write(&repo, "tracked.txt", "conflict content\nsecond line\n");
    let blocked = failure(checkout("feature"), "ftai-git/checkout-blocked");
    assert_eq!(
        blocked,
        json!({ "files": [{ "path": "tracked.txt", "additions": 2, "deletions": 1 }] })
    );
    let missing = failure(checkout("no-such-branch"), "ftai-git/checkout-failed");
    assert!(
        missing["detail"]
            .as_str()
            .unwrap()
            .starts_with("error: pathspec"),
        "{missing}"
    );

    workspace()
        .discard(&GitDiscardParams {
            cwd: cwd.clone(),
            path: "tracked.txt".into(),
            staged: None,
        })
        .unwrap();
    assert_eq!(read(&repo, "tracked.txt"), "main content\n");
    write(&repo, "untracked.txt", "keep me\n");
    failure(
        workspace().discard(&GitDiscardParams {
            cwd: cwd.clone(),
            path: "untracked.txt".into(),
            staged: None,
        }),
        "ftai-git/untracked-discard",
    );
    failure(commit("   "), "ftai-git/commit-message-required");
    failure(create_branch(" "), "ftai-git/branch-name-required");
    // git 自己的报错原样带回
    let exists = failure(create_branch("main"), "ftai-git/command-failed");
    assert!(
        exists["detail"]
            .as_str()
            .unwrap()
            .contains("'main' already exists"),
        "{exists}"
    );
}

/// hook 脚本靠可执行位与 shebang 运行，Windows 上由 Git for Windows 的 sh 执行，留给打包产物走查。
#[cfg(unix)]
#[test]
fn repository_hooks_run_as_they_do_on_the_command_line() {
    let temp = temp_dir();
    let repo = temp.join("repo");
    init_repo(&repo);
    let cwd = s(&repo);
    write(&repo, "file.txt", "init\n");
    commit_all(&repo, "init");
    let hooks = temp.join("hooks");
    std::fs::create_dir(&hooks).unwrap();
    for hook in ["pre-commit", "post-checkout"] {
        let script = hooks.join(hook);
        std::fs::write(
            &script,
            format!(
                "#!/bin/sh\ntouch '{}'\n",
                s(&temp.join(&format!("{hook}.ran")))
            ),
        )
        .unwrap();
        common::chmod(&script, 0o755);
    }
    git(&repo, &["config", "core.hooksPath", &s(&hooks)]);

    workspace()
        .create_branch(&GitBranchCreateParams {
            cwd: cwd.clone(),
            name: "feature".into(),
        })
        .unwrap();
    write(&repo, "file.txt", "changed\n");
    workspace().stage_all(&cwd).unwrap();
    workspace()
        .commit(&GitCommitParams {
            cwd: cwd.clone(),
            message: "with hooks".into(),
        })
        .unwrap();
    workspace()
        .checkout(&GitCheckoutParams {
            cwd: cwd.clone(),
            branch: "main".into(),
        })
        .unwrap();

    assert!(temp.join("pre-commit.ran").exists());
    assert!(temp.join("post-checkout.ran").exists());
}

#[test]
fn the_default_branch_prefers_origin_head_then_common_names_and_is_pinned_first_among_local_branches()
 {
    let temp = temp_dir();
    let repo = temp.join("repo");
    init_repo(&repo);
    write(&repo, "file.txt", "init\n");
    commit_all(&repo, "init");
    git(&repo, &["branch", "-m", "main", "develop"]);
    assert_eq!(default_branch(&repo), None);

    git(&repo, &["branch", "trunk"]);
    assert_eq!(default_branch(&repo).as_deref(), Some("trunk"));

    let head = git(&repo, &["rev-parse", "HEAD"]);
    git(&repo, &["update-ref", "refs/remotes/origin/master", &head]);
    assert_eq!(default_branch(&repo).as_deref(), Some("origin/master"));

    git(&repo, &["update-ref", "refs/remotes/origin/develop", &head]);
    git(
        &repo,
        &[
            "symbolic-ref",
            "refs/remotes/origin/HEAD",
            "refs/remotes/origin/develop",
        ],
    );
    assert_eq!(default_branch(&repo).as_deref(), Some("origin/develop"));
    assert_eq!(without_origin_prefix("origin/develop"), "develop");

    git(&repo, &["checkout", "-q", "-b", "feature"]);
    write(&repo, "file.txt", "newer\n");
    commit_all(&repo, "newer");
    assert_eq!(
        local_branches_sorted(&repo, Some("origin/develop")),
        vec!["develop", "feature", "trunk"]
    );
}
