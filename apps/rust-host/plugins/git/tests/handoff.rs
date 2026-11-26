//! 工作区交接（由 0.12 的 `handoff.test.ts` 翻译，用例移植自 Tauri 版 `git_worktree.rs` 与 0.11 的 `git-utils/worktree.rs`）：
//! 在临时目录里建真实仓库，经真实的 git 执行。

mod common;

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};

use common::{Temp, commit, git, git_raw, init_repo, read, s, temp_dir, write};
use ftai_plugin_git::types::{
    WorktreeHandoffCheckout, WorktreeHandoffContext, WorktreeHandoffDirection,
    WorktreeHandoffExecuteParams, WorktreeHandoffFailure, WorktreeHandoffFailureReason,
    WorktreeHandoffIssueCode, WorktreeHandoffPreflightParams, WorktreeHandoffRecoveryStatus,
    WorktreeHandoffStage, WorktreeOperation,
};
use ftai_plugin_git::worktree::git::switch_to;
use ftai_plugin_git::worktree::handoff::{
    HandoffFailed, HandoffRunOptions, WorktreeHandoff, ignored_checkout_conflicts,
    operation_in_progress, porcelain_has_dirty_submodule,
};
use ftai_plugin_git::worktree::handoff_journal::{HandoffJournal, JOURNAL_VERSION, JournalStage};
use ftai_plugin_git::worktree::handoff_state::{
    apply_handoff_state, capture_handoff_state, clear_handoff_state, load_handoff_state,
    persist_handoff_state, verify_handoff_state,
};

fn branch_of(dir: &Path) -> String {
    git(dir, &["branch", "--show-current"])
}

/// 交接用的状态指纹：暂存与未暂存分层、未跟踪文件都在里面。
fn handoff_status(dir: &Path) -> Vec<u8> {
    git_raw(
        dir,
        &[
            "status",
            "--porcelain=v2",
            "-z",
            "--untracked-files=all",
            "--ignore-submodules=none",
            "--",
        ],
    )
}

struct Setup {
    temp: Temp,
    repo: PathBuf,
    managed_root: PathBuf,
    managed: PathBuf,
    handoff: WorktreeHandoff,
}

/// 一个 main 分支的仓库，托管目录下一个检出 `task` 的 worktree（同 Tauri 版的 setup_handoff_repo）。
fn setup() -> Setup {
    let temp = temp_dir();
    let repo = temp.join("repo");
    init_repo(&repo);
    write(&repo, "tracked.txt", "base\n");
    write(&repo, "rename-old.txt", "rename\n");
    write(&repo, ".gitignore", "ignored/\n");
    git(&repo, &["add", "."]);
    commit(&repo, "base");
    let managed_root = temp.join("worktrees");
    let managed = managed_root.join("managed-a");
    std::fs::create_dir(&managed_root).unwrap();
    git(
        &repo,
        &["worktree", "add", "-q", "-b", "task", &s(&managed), "main"],
    );
    let handoff = WorktreeHandoff::new(managed_root.clone(), temp.join("worktree-handoffs"), None);
    Setup {
        temp,
        repo,
        managed_root,
        managed,
        handoff,
    }
}

/// 源上的暂存、未暂存、改名、未跟踪与被忽略文件。返回交接前的状态指纹。
fn prepare_source(source: &Path) -> Vec<u8> {
    write(source, "tracked.txt", "staged\n");
    git(source, &["add", "tracked.txt"]);
    write(source, "tracked.txt", "staged\nworking\n");
    git(source, &["mv", "rename-old.txt", "rename-new.txt"]);
    write(source, "untracked.txt", "untracked\n");
    std::fs::create_dir_all(source.join("ignored")).unwrap();
    write(source, "ignored/source.txt", "ignored source\n");
    handoff_status(source)
}

static SEQUENCE: AtomicUsize = AtomicUsize::new(0);

fn transaction_id() -> String {
    format!(
        "handoff-test-{}",
        SEQUENCE.fetch_add(1, Ordering::Relaxed) + 1
    )
}

fn context(repo: &Path, managed: &Path, source: &Path) -> WorktreeHandoffContext {
    WorktreeHandoffContext {
        project_path: s(repo),
        managed_worktree_path: s(managed),
        source_path: s(source),
        task_branch: "task".into(),
        ..WorktreeHandoffContext::default()
    }
}

fn forward(repo: &Path, managed: &Path, target: &Path) -> WorktreeHandoffExecuteParams {
    WorktreeHandoffExecuteParams {
        preflight: WorktreeHandoffPreflightParams {
            context: context(repo, managed, managed),
            target_path: s(target),
            direction: WorktreeHandoffDirection::ManagedToLocal,
        },
        transaction_id: transaction_id(),
    }
}

fn reverse(
    repo: &Path,
    managed: &Path,
    release_branch: Option<&str>,
    release_head: Option<&str>,
) -> WorktreeHandoffExecuteParams {
    WorktreeHandoffExecuteParams {
        preflight: WorktreeHandoffPreflightParams {
            context: WorktreeHandoffContext {
                release_branch: release_branch.map(Into::into),
                release_head: release_head.map(Into::into),
                ..context(repo, managed, repo)
            },
            target_path: s(managed),
            direction: WorktreeHandoffDirection::LocalToManaged,
        },
        transaction_id: transaction_id(),
    }
}

fn execute(
    handoff: &WorktreeHandoff,
    params: &WorktreeHandoffExecuteParams,
) -> Result<ftai_plugin_git::types::WorktreeHandoffResult, HandoffFailed> {
    handoff.execute(params, HandoffRunOptions::default())
}

fn failure_of<T: std::fmt::Debug>(result: Result<T, HandoffFailed>) -> WorktreeHandoffFailure {
    result.expect_err("expected the handoff to fail").0
}

mod captured_state {
    use super::*;

    #[test]
    fn index_working_tree_and_untracked_files_are_restored_exactly_and_clearing_keeps_ignored_files()
     {
        let temp = temp_dir();
        let repo = temp.join("repo");
        init_repo(&repo);
        write(&repo, "mixed.txt", "base\n");
        write(&repo, "rename-old.txt", "rename payload\n");
        write(&repo, "binary.bin", [0u8, 1, 2, 3]);
        write(&repo, ".gitignore", "ignored/\n");
        git(&repo, &["add", "."]);
        commit(&repo, "fixtures");
        let source = temp.join("source");
        let target = temp.join("target");
        git(
            &repo,
            &["worktree", "add", "-q", "-b", "task", &s(&source), "main"],
        );
        git(
            &repo,
            &["worktree", "add", "-q", "-b", "target", &s(&target), "main"],
        );

        write(&source, "mixed.txt", "staged\n");
        git(&source, &["add", "mixed.txt"]);
        write(&source, "mixed.txt", "staged\nworking\n");
        git(&source, &["mv", "rename-old.txt", "rename-new.txt"]);
        write(&source, "binary.bin", [0u8, 9, 8, 7, 6]);
        git(&source, &["add", "binary.bin"]);
        std::fs::create_dir(source.join("nested")).unwrap();
        write(&source, "nested/untracked.txt", "untracked\n");
        std::fs::create_dir(source.join("ignored")).unwrap();
        write(&source, "ignored/keep.txt", "ignored\n");
        let source_status = handoff_status(&source);

        let captured = capture_handoff_state(&source).unwrap();
        assert!(captured.has_changes());
        let persisted = temp.join("snapshot");
        persist_handoff_state(&captured, &persisted).unwrap();
        drop(captured);
        let state = load_handoff_state(&persisted).unwrap();

        clear_handoff_state(&source, &state).unwrap();
        assert!(handoff_status(&source).is_empty());
        assert_eq!(read(&source, "ignored/keep.txt"), "ignored\n");
        assert!(!source.join("nested").exists(), "空了的父目录一并删掉");

        switch_to(
            &target,
            &WorktreeHandoffCheckout::Detached {
                head: state.base_commit.clone(),
            },
            false,
        )
        .unwrap();
        apply_handoff_state(&target, &state).unwrap();
        assert_eq!(handoff_status(&target), source_status);
        assert_eq!(read(&target, "mixed.txt"), "staged\nworking\n");
        assert_eq!(read(&target, "nested/untracked.txt"), "untracked\n");
        assert!(!target.join("ignored").join("keep.txt").exists());

        apply_handoff_state(&source, &state).unwrap();
        assert_eq!(handoff_status(&source), source_status);
    }

    #[test]
    fn clearing_the_source_refuses_content_changed_after_capture_with_the_same_status_and_keeps_it()
    {
        let Setup {
            temp: _temp,
            managed,
            ..
        } = setup();
        write(&managed, "tracked.txt", "captured tracked\n");
        write(&managed, "untracked.txt", "captured untracked\n");
        let state = capture_handoff_state(&managed).unwrap();
        write(&managed, "tracked.txt", "newer tracked\n");
        write(&managed, "untracked.txt", "newer untracked\n");

        assert!(clear_handoff_state(&managed, &state).is_err());
        assert_eq!(read(&managed, "tracked.txt"), "newer tracked\n");
        assert_eq!(read(&managed, "untracked.txt"), "newer untracked\n");
    }

    #[test]
    fn ignored_file_conflicts_cover_same_names_and_file_directory_ancestry_both_ways() {
        let Setup {
            temp: _temp,
            repo,
            managed,
            ..
        } = setup();
        std::fs::create_dir(repo.join("blocked")).unwrap();
        std::fs::create_dir(repo.join("tracked-dir")).unwrap();
        write(&repo, "blocked/fail.env", "main tracked\n");
        write(&repo, "ancestor-file", "main ancestor\n");
        write(&repo, "tracked-dir/child.txt", "main child\n");
        git(
            &repo,
            &[
                "add",
                "blocked/fail.env",
                "ancestor-file",
                "tracked-dir/child.txt",
            ],
        );
        commit(&repo, "release branch conflicts");
        git(&managed, &["merge", "-q", "--ff-only", "main"]);

        git(
            &managed,
            &[
                "rm",
                "-q",
                "blocked/fail.env",
                "ancestor-file",
                "tracked-dir/child.txt",
            ],
        );
        write(
            &managed,
            ".gitignore",
            "ignored/\nblocked/fail.env\nancestor-file/\ntracked-dir\nsafe/\n",
        );
        git(&managed, &["add", ".gitignore"]);
        commit(&managed, "ignore task-local paths");
        std::fs::create_dir(managed.join("blocked")).unwrap();
        std::fs::create_dir(managed.join("ancestor-file")).unwrap();
        std::fs::create_dir(managed.join("safe")).unwrap();
        write(&managed, "blocked/fail.env", "local ignored\n");
        write(&managed, "ancestor-file/child.local", "local child\n");
        write(&managed, "tracked-dir", "local ancestor\n");
        write(&managed, "safe/local.txt", "safe sibling\n");

        assert_eq!(
            ignored_checkout_conflicts(&managed, "refs/heads/main").unwrap(),
            vec![
                "ancestor-file/child.local",
                "blocked/fail.env",
                "tracked-dir"
            ]
        );
        assert!(
            ignored_checkout_conflicts(&managed, "refs/heads/task")
                .unwrap()
                .is_empty(),
            "任务分支不跟踪这些路径"
        );
    }

    #[test]
    fn an_operation_in_progress_is_judged_by_the_checkouts_own_git_directory() {
        let Setup {
            temp: _temp,
            repo,
            managed,
            ..
        } = setup();
        assert_eq!(operation_in_progress(&repo).unwrap(), None);
        let marker = git(&managed, &["rev-parse", "--git-path", "MERGE_HEAD"]);
        std::fs::write(managed.join(marker), "deadbeef\n").unwrap();
        assert_eq!(
            operation_in_progress(&managed).unwrap(),
            Some(WorktreeOperation::Merge)
        );
        assert_eq!(
            operation_in_progress(&repo).unwrap(),
            None,
            "主检出不受影响"
        );
    }

    #[test]
    fn submodules_only_a_moved_commit_pointer_can_move_not_changes_inside_the_nested_repository() {
        assert!(!porcelain_has_dirty_submodule(
            b"1 M. SC.. 160000 160000 160000 aaa bbb deps/lib\0"
        ));
        assert!(porcelain_has_dirty_submodule(
            b"1 .M S.M. 160000 160000 160000 aaa aaa deps/lib\0"
        ));
        assert!(porcelain_has_dirty_submodule(
            b"1 .M S..U 160000 160000 160000 aaa aaa deps/lib\0"
        ));
    }
}

mod targets_and_preflight {
    use super::*;

    #[test]
    fn from_the_main_checkout_the_source_is_the_project_and_the_hub_is_a_target() {
        let Setup {
            temp: _temp,
            repo,
            managed,
            handoff,
            ..
        } = setup();
        let result = handoff.targets(&context(&repo, &managed, &repo)).unwrap();
        assert_eq!(result.source.path, s(&repo));
        assert!(result.source.is_main && !result.source.is_managed && result.source.exists);
        assert_eq!(result.source_issue, None);
        let targets: Vec<&str> = result
            .targets
            .iter()
            .map(|target| target.workspace.path.as_str())
            .collect();
        assert_eq!(targets, vec![s(&managed)]);
    }

    #[test]
    fn under_the_managed_directory_only_the_sessions_hub_is_listed_besides_the_project_and_external_checkouts()
     {
        let Setup {
            temp,
            repo,
            managed_root,
            managed,
            handoff,
        } = setup();
        git(
            &repo,
            &[
                "worktree",
                "add",
                "-q",
                "-b",
                "other",
                &s(&managed_root.join("managed-b")),
                "main",
            ],
        );
        let external = temp.join("external");
        git(
            &repo,
            &["worktree", "add", "-q", "-b", "ext", &s(&external), "main"],
        );
        write(&external, "dirty.txt", "dirty\n");

        let result = handoff
            .targets(&context(&repo, &managed, &managed))
            .unwrap();
        let listed: Vec<(String, bool, Option<WorktreeHandoffIssueCode>)> = result
            .targets
            .iter()
            .map(|target| {
                (
                    target.workspace.path.clone(),
                    target.available,
                    target.issue.as_ref().map(|issue| issue.code),
                )
            })
            .collect();
        assert_eq!(
            listed,
            vec![
                (s(&repo), true, None),
                (
                    s(&external),
                    false,
                    Some(WorktreeHandoffIssueCode::TargetDirty)
                ),
            ]
        );
    }

    #[test]
    fn the_topology_must_pass_through_the_hub_and_a_dirty_target_or_a_rebase_in_progress_is_blocked()
     {
        let Setup {
            temp: _temp,
            repo,
            managed,
            handoff,
            ..
        } = setup();
        let preflight = |source: &Path, target: &Path, direction, release_branch: Option<&str>| {
            handoff
                .preflight(&WorktreeHandoffPreflightParams {
                    context: WorktreeHandoffContext {
                        release_branch: release_branch.map(Into::into),
                        ..context(&repo, &managed, source)
                    },
                    target_path: s(target),
                    direction,
                })
                .unwrap()
        };
        let invalid = preflight(
            &managed,
            &repo,
            WorktreeHandoffDirection::LocalToManaged,
            Some("main"),
        );
        let issue = invalid.issue.unwrap();
        assert_eq!(
            (issue.code, issue.path),
            (WorktreeHandoffIssueCode::InvalidTopology, Some(s(&managed)))
        );

        write(&repo, "dirty.txt", "dirty\n");
        let dirty = preflight(
            &managed,
            &repo,
            WorktreeHandoffDirection::ManagedToLocal,
            None,
        );
        assert!(!dirty.ready);
        let issue = dirty.issue.unwrap();
        assert_eq!(
            (issue.code, issue.path),
            (WorktreeHandoffIssueCode::TargetDirty, Some(s(&repo)))
        );
        std::fs::remove_file(repo.join("dirty.txt")).unwrap();

        let marker = git(&repo, &["rev-parse", "--git-path", "rebase-merge"]);
        std::fs::create_dir_all(repo.join(marker)).unwrap();
        let rebasing = preflight(
            &managed,
            &repo,
            WorktreeHandoffDirection::ManagedToLocal,
            None,
        );
        let issue = rebasing.issue.unwrap();
        assert_eq!(
            (issue.code, issue.operation),
            (
                WorktreeHandoffIssueCode::TargetOperationInProgress,
                Some(WorktreeOperation::Rebase)
            )
        );
    }

    #[test]
    fn a_project_that_is_itself_a_linked_worktree_belongs_by_the_shared_git_directory_and_can_hand_off()
     {
        let Setup {
            temp,
            repo,
            managed,
            handoff,
            ..
        } = setup();
        let linked = temp.join("linked");
        git(
            &repo,
            &["worktree", "add", "-q", "-b", "linked", &s(&linked), "main"],
        );
        prepare_source(&managed);

        let preflight = handoff
            .preflight(&WorktreeHandoffPreflightParams {
                context: context(&linked, &managed, &managed),
                target_path: s(&linked),
                direction: WorktreeHandoffDirection::ManagedToLocal,
            })
            .unwrap();
        assert!(preflight.ready, "{:?}", preflight.issue);
        assert!(preflight.source.is_managed && preflight.target.is_main);
        execute(&handoff, &forward(&linked, &managed, &linked)).unwrap();
        assert_eq!(branch_of(&linked), "task");
    }
}

mod execution {
    use super::*;

    #[test]
    fn both_directions_move_state_exactly_ignored_files_stay_and_new_local_untracked_files_return()
    {
        let Setup {
            temp: _temp,
            repo,
            managed,
            handoff,
            ..
        } = setup();
        let original_status = prepare_source(&managed);

        let forwarded = execute(&handoff, &forward(&repo, &managed, &repo)).unwrap();
        assert!(forwarded.moved_changes);
        assert_eq!(
            forwarded.displaced_checkout,
            WorktreeHandoffCheckout::Branch {
                branch: "main".into()
            }
        );
        assert!(matches!(
            forwarded.released_checkout,
            WorktreeHandoffCheckout::Detached { .. }
        ));
        assert_eq!(handoff_status(&repo), original_status);
        assert!(handoff_status(&managed).is_empty());
        assert!(managed.join("ignored/source.txt").exists());
        assert!(!repo.join("ignored/source.txt").exists());

        write(&repo, "local-untracked.txt", "from local\n");
        std::fs::create_dir_all(repo.join("ignored")).unwrap();
        write(&repo, "ignored/local.txt", "ignored local\n");
        let return_status = handoff_status(&repo);
        let reversed = execute(&handoff, &reverse(&repo, &managed, Some("main"), None)).unwrap();
        assert_eq!(
            reversed.released_checkout,
            WorktreeHandoffCheckout::Branch {
                branch: "main".into()
            }
        );
        assert_eq!(handoff_status(&managed), return_status);
        assert!(handoff_status(&repo).is_empty());
        assert!(managed.join("ignored/source.txt").exists());
        assert!(!managed.join("ignored/local.txt").exists());
        assert!(repo.join("ignored/local.txt").exists());
        assert!(managed.join("local-untracked.txt").exists());
        assert!(!repo.join("local-untracked.txt").exists());
        assert_eq!(git(&repo, &["stash", "list"]), "");
    }

    #[test]
    fn progress_is_reported_per_step_and_the_record_is_kept_until_acknowledged() {
        let Setup {
            temp: _temp,
            repo,
            managed,
            handoff,
            ..
        } = setup();
        prepare_source(&managed);
        let params = forward(&repo, &managed, &repo);
        let mut progress = Vec::new();
        let mut on_progress = |stage: WorktreeHandoffStage, completed: bool, _: Option<bool>| {
            progress.push((stage, completed));
        };
        handoff
            .execute(
                &params,
                HandoffRunOptions {
                    on_progress: Some(&mut on_progress),
                    fail_after: None,
                },
            )
            .unwrap();
        use WorktreeHandoffStage::*;
        let expected: Vec<(WorktreeHandoffStage, bool)> = [
            Preflight,
            CaptureSource,
            CheckoutTarget,
            ApplyTarget,
            ClearSource,
            ReleaseSource,
            VerifyResult,
        ]
        .into_iter()
        .flat_map(|stage| [(stage, false), (stage, true)])
        .collect();
        assert_eq!(progress, expected);

        let transaction_dir = handoff.transactions.dir(&params.transaction_id).unwrap();
        assert!(transaction_dir.exists());
        let recovery = handoff.recover(&params.transaction_id).unwrap();
        assert_eq!(
            recovery.status,
            WorktreeHandoffRecoveryStatus::Completed,
            "确认前重启也能拿回结果"
        );
        assert_eq!(recovery.result.unwrap().task_branch, "task");
        handoff.acknowledge(&params.transaction_id).unwrap();
        assert!(!transaction_dir.exists());
        let missing = handoff.recover(&params.transaction_id).unwrap();
        assert_eq!(
            (missing.status, missing.result),
            (WorktreeHandoffRecoveryStatus::Missing, None)
        );
    }

    /// 某一步之后失败：回滚到交接前，删除事务记录（同 Tauri 版）。
    fn failing_after(stage: WorktreeHandoffStage) {
        let Setup {
            temp: _temp,
            repo,
            managed,
            handoff,
            ..
        } = setup();
        let source_status = prepare_source(&managed);
        let params = forward(&repo, &managed, &repo);

        let failure = failure_of(handoff.execute(
            &params,
            HandoffRunOptions {
                on_progress: None,
                fail_after: Some(stage),
            },
        ));
        assert_eq!(
            (failure.reason, failure.stage),
            (WorktreeHandoffFailureReason::StepFailed, stage)
        );
        assert!(
            failure.rollback.attempted && failure.rollback.succeeded,
            "{:?}",
            failure.rollback
        );
        assert!(failure.rollback.errors.is_empty());
        assert_eq!(branch_of(&managed), "task");
        assert_eq!(branch_of(&repo), "main");
        assert_eq!(handoff_status(&managed), source_status);
        assert!(handoff_status(&repo).is_empty());
        assert!(managed.join("ignored/source.txt").exists());
        assert!(
            !handoff
                .transactions
                .dir(&params.transaction_id)
                .unwrap()
                .exists()
        );
    }

    #[test]
    fn a_failure_after_checkout_target_rolls_back() {
        failing_after(WorktreeHandoffStage::CheckoutTarget);
    }

    #[test]
    fn a_failure_after_apply_target_rolls_back() {
        failing_after(WorktreeHandoffStage::ApplyTarget);
    }

    #[test]
    fn a_failure_after_clear_source_rolls_back() {
        failing_after(WorktreeHandoffStage::ClearSource);
    }

    #[test]
    fn a_failure_after_release_source_rolls_back() {
        failing_after(WorktreeHandoffStage::ReleaseSource);
    }

    #[test]
    fn a_detached_local_checkout_returns_to_the_same_commit() {
        let Setup {
            temp: _temp,
            repo,
            managed,
            handoff,
            ..
        } = setup();
        let detached = git(&repo, &["rev-parse", "HEAD"]);
        git(&repo, &["checkout", "-q", "--detach", &detached]);

        let forwarded = execute(&handoff, &forward(&repo, &managed, &repo)).unwrap();
        assert_eq!(
            forwarded.displaced_checkout,
            WorktreeHandoffCheckout::Detached {
                head: detached.clone()
            }
        );
        execute(&handoff, &reverse(&repo, &managed, None, Some(&detached))).unwrap();
        assert_eq!(branch_of(&repo), "");
        assert_eq!(git(&repo, &["rev-parse", "HEAD"]), detached);
        assert_eq!(branch_of(&managed), "task");
    }

    #[test]
    fn a_target_already_on_the_task_branch_is_later_released_to_a_detached_head_on_the_task_commit()
    {
        let Setup {
            temp: _temp,
            repo,
            managed,
            handoff,
            ..
        } = setup();
        let task_head = git(&managed, &["rev-parse", "HEAD"]);
        git(
            &repo,
            &["checkout", "-q", "--ignore-other-worktrees", "task"],
        );

        let forwarded = execute(&handoff, &forward(&repo, &managed, &repo)).unwrap();
        assert_eq!(
            forwarded.displaced_checkout,
            WorktreeHandoffCheckout::Detached {
                head: task_head.clone()
            }
        );
        execute(&handoff, &reverse(&repo, &managed, None, Some(&task_head))).unwrap();
        assert_eq!(branch_of(&repo), "");
        assert_eq!(branch_of(&managed), "task");
    }

    #[test]
    fn handing_back_is_blocked_when_the_release_branch_tracks_a_local_ignored_file_and_the_file_survives()
     {
        let Setup {
            temp: _temp,
            repo,
            managed,
            handoff,
            ..
        } = setup();
        std::fs::create_dir(repo.join("blocked")).unwrap();
        write(&repo, "blocked/fail.env", "main tracked\n");
        git(&repo, &["add", "blocked/fail.env"]);
        commit(&repo, "track release file");
        execute(&handoff, &forward(&repo, &managed, &repo)).unwrap();
        write(&repo, ".gitignore", "ignored/\nblocked/fail.env\n");
        git(&repo, &["add", ".gitignore"]);
        commit(&repo, "ignore task local file");
        std::fs::create_dir_all(repo.join("blocked")).unwrap();
        write(&repo, "blocked/fail.env", "local ignored must survive\n");

        let failure = failure_of(execute(
            &handoff,
            &reverse(&repo, &managed, Some("main"), None),
        ));
        assert_eq!(failure.reason, WorktreeHandoffFailureReason::Rejected);
        let issue = failure.issue.unwrap();
        assert_eq!(
            (issue.code, issue.path.as_deref(), issue.paths),
            (
                WorktreeHandoffIssueCode::ReleaseIgnoredConflict,
                Some("blocked/fail.env"),
                Some(vec!["blocked/fail.env".to_owned()])
            )
        );
        assert_eq!(
            read(&repo, "blocked/fail.env"),
            "local ignored must survive\n"
        );
        assert_eq!(branch_of(&repo), "task");
    }

    #[test]
    fn patches_still_apply_when_the_user_configured_diff_noprefix() {
        let Setup {
            temp: _temp,
            repo,
            managed,
            handoff,
            ..
        } = setup();
        git(&repo, &["config", "diff.noprefix", "true"]);
        let source_status = prepare_source(&managed);
        execute(&handoff, &forward(&repo, &managed, &repo)).unwrap();
        assert_eq!(handoff_status(&repo), source_status);
    }
}

mod recovery {
    use super::*;

    const ID: &str = "handoff-recovery-test";

    /// 按阶段把一笔交接做到一半，留下事务记录（同 Tauri 版的 persist_recovery_fixture）。
    fn interrupted(
        handoff: &WorktreeHandoff,
        repo: &Path,
        managed: &Path,
        stage: JournalStage,
        id: &str,
    ) -> PathBuf {
        let state = capture_handoff_state(managed).unwrap();
        let mut journal = HandoffJournal {
            version: JOURNAL_VERSION,
            transaction_id: id.into(),
            project_path: s(repo),
            managed_worktree_path: s(managed),
            source_path: s(managed),
            target_path: s(repo),
            task_branch: "task".into(),
            direction: WorktreeHandoffDirection::ManagedToLocal,
            released_checkout: WorktreeHandoffCheckout::Detached {
                head: state.base_commit.clone(),
            },
            target_checkout_before: WorktreeHandoffCheckout::Branch {
                branch: "main".into(),
            },
            displaced_checkout: WorktreeHandoffCheckout::Branch {
                branch: "main".into(),
            },
            moved_changes: state.has_changes(),
            stage: JournalStage::Captured,
        };
        let dir = handoff.transactions.create(&journal, &state).unwrap();
        if stage >= JournalStage::TargetCheckedOut {
            switch_to(
                repo,
                &WorktreeHandoffCheckout::Branch {
                    branch: "task".into(),
                },
                true,
            )
            .unwrap();
            journal = handoff
                .transactions
                .advance(&dir, &journal, JournalStage::TargetCheckedOut)
                .unwrap();
        }
        if stage >= JournalStage::TargetApplied {
            apply_handoff_state(repo, &state).unwrap();
            journal = handoff
                .transactions
                .advance(&dir, &journal, JournalStage::TargetApplied)
                .unwrap();
        }
        if stage >= JournalStage::SourceCleared {
            clear_handoff_state(managed, &state).unwrap();
            journal = handoff
                .transactions
                .advance(&dir, &journal, JournalStage::SourceCleared)
                .unwrap();
        }
        if stage >= JournalStage::SourceReleased {
            switch_to(
                managed,
                &WorktreeHandoffCheckout::Detached {
                    head: state.base_commit.clone(),
                },
                false,
            )
            .unwrap();
            handoff
                .transactions
                .advance(&dir, &journal, JournalStage::SourceReleased)
                .unwrap();
        }
        dir
    }

    /// 停在某个阶段：回滚并删除记录（同 Tauri 版）。
    fn stopped_at(stage: JournalStage) {
        let Setup {
            temp: _temp,
            repo,
            managed,
            handoff,
            ..
        } = setup();
        let source_status = prepare_source(&managed);
        let dir = interrupted(&handoff, &repo, &managed, stage, ID);

        let recovery = handoff.recover(ID).unwrap();
        assert_eq!(
            (recovery.status, recovery.result),
            (WorktreeHandoffRecoveryStatus::RolledBack, None)
        );
        assert!(!dir.exists());
        assert_eq!(handoff_status(&managed), source_status);
        assert!(handoff_status(&repo).is_empty());
        assert_eq!(branch_of(&managed), "task");
        assert_eq!(branch_of(&repo), "main");
    }

    #[test]
    fn stopped_after_capture_rolls_back() {
        stopped_at(JournalStage::Captured);
    }

    #[test]
    fn stopped_after_target_checkout_rolls_back() {
        stopped_at(JournalStage::TargetCheckedOut);
    }

    #[test]
    fn stopped_after_target_apply_rolls_back() {
        stopped_at(JournalStage::TargetApplied);
    }

    #[test]
    fn stopped_after_source_clear_rolls_back() {
        stopped_at(JournalStage::SourceCleared);
    }

    #[test]
    fn with_every_postcondition_met_but_no_completion_record_it_reports_completed_and_keeps_the_record()
     {
        let Setup {
            temp: _temp,
            repo,
            managed,
            handoff,
            ..
        } = setup();
        let source_status = prepare_source(&managed);
        let dir = interrupted(&handoff, &repo, &managed, JournalStage::SourceReleased, ID);

        let recovery = handoff.recover(ID).unwrap();
        assert_eq!(recovery.status, WorktreeHandoffRecoveryStatus::Completed);
        let result = recovery.result.unwrap();
        assert_eq!(
            (
                result.direction,
                result.task_branch.as_str(),
                result.moved_changes
            ),
            (WorktreeHandoffDirection::ManagedToLocal, "task", true)
        );
        assert_eq!(handoff_status(&repo), source_status);
        assert!(handoff_status(&managed).is_empty());
        assert!(dir.exists(), "等界面确认");
        handoff.acknowledge(ID).unwrap();
        assert!(!dir.exists());
    }

    #[test]
    fn a_source_changed_after_the_interruption_refuses_rollback_and_keeps_the_record_and_the_verified_copy()
     {
        let Setup {
            temp: _temp,
            repo,
            managed,
            handoff,
            ..
        } = setup();
        prepare_source(&managed);
        let dir = interrupted(&handoff, &repo, &managed, JournalStage::SourceCleared, ID);
        let persisted = load_handoff_state(&dir.join("snapshot")).unwrap();
        write(&managed, "external.txt", "concurrent edit\n");

        let failure = failure_of(handoff.recover(ID));
        assert_eq!(failure.reason, WorktreeHandoffFailureReason::RollbackFailed);
        assert!(failure.rollback.attempted && !failure.rollback.succeeded);
        assert!(dir.exists());
        verify_handoff_state(&repo, &persisted).unwrap();
        assert_eq!(branch_of(&repo), "task");
    }

    #[test]
    fn exiting_before_the_snapshot_was_written_counts_as_rolled_back() {
        let Setup {
            temp: _temp,
            repo,
            managed,
            handoff,
            ..
        } = setup();
        prepare_source(&managed);
        let dir = handoff.transactions.dir("handoff-partial").unwrap();
        std::fs::create_dir_all(dir.join("snapshot")).unwrap();

        let recovery = handoff.recover("handoff-partial").unwrap();
        assert_eq!(
            (recovery.status, recovery.result),
            (WorktreeHandoffRecoveryStatus::RolledBack, None)
        );
        assert!(!dir.exists());
        assert_eq!(branch_of(&repo), "main");
    }

    #[test]
    fn a_record_for_another_transaction_or_an_invalid_id_is_rejected() {
        let Setup {
            temp: _temp,
            repo,
            managed,
            handoff,
            ..
        } = setup();
        prepare_source(&managed);
        let dir = interrupted(
            &handoff,
            &repo,
            &managed,
            JournalStage::Captured,
            "handoff-other",
        );
        let renamed = handoff.transactions.dir("handoff-renamed").unwrap();
        std::fs::rename(&dir, &renamed).unwrap();

        assert_eq!(
            failure_of(handoff.recover("handoff-renamed")).reason,
            WorktreeHandoffFailureReason::TransactionInvalid
        );
        assert!(renamed.exists());
        assert_eq!(
            failure_of(handoff.recover("../escape")).reason,
            WorktreeHandoffFailureReason::TransactionInvalid
        );
    }

    #[test]
    fn pruning_removes_only_unreferenced_transaction_directories() {
        let Setup {
            temp: _temp,
            handoff,
            ..
        } = setup();
        let root = handoff.transactions.root().to_path_buf();
        std::fs::create_dir_all(root.join("keep")).unwrap();
        std::fs::create_dir(root.join("remove")).unwrap();
        write(&root, "README.txt", "not a transaction directory\n");

        handoff.prune(&["keep".into()]).unwrap();
        assert!(root.join("keep").exists());
        assert!(!root.join("remove").exists());
        assert!(root.join("README.txt").exists());
        assert!(handoff.prune(&["../x".into()]).is_err());
    }
}
