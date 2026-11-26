//! 托管 worktree 的创建、清理、快照与恢复（由 0.12 的 `worktree.test.ts` 翻译，用例移植自 0.11 的 `git-utils/worktree.rs`
//! 与更早的 Tauri `git_worktree.rs`，另有编排层的用例）：在临时目录里建真实仓库，经真实的 git 执行。
//! 建符号链接与改权限的用例只在 Unix 上跑（同 0.12）。

mod common;

use std::path::{Path, PathBuf};

use common::{Temp, commit, failure, git, init_repo, read, s, status, temp_dir, write};
use ftai_plugin_git::types::{
    WorktreeAvailability, WorktreeConversationCwdAvailability, WorktreeConversationCwdStateParams,
    WorktreeCreateParams, WorktreeCreateResult, WorktreeCreateStatus,
    WorktreeEnsureConversationCwdParams, WorktreeIssueCode, WorktreeRef, WorktreeRemoveParams,
    WorktreeRestoreParams, WorktreeSnapshotParams, WorktreeSnapshotReason,
    WorktreeSnapshotStateParams, WorktreeStateParams,
};
use ftai_plugin_git::worktree::fs::relative_inside;
use ftai_plugin_git::worktree::include::copy_include_files;
use ftai_plugin_git::worktree::manager::{
    WorktreeManager, is_managed_worktree_name, sanitize_ref_name,
};
use ftai_plugin_git::worktree::snapshot::snapshot_reference;
use serde_json::json;

struct Setup {
    temp: Temp,
    repo: PathBuf,
    root: PathBuf,
    manager: WorktreeManager,
}

/// 临时目录下一个 main 分支、已提交 `base.txt` 的仓库，以及空的托管目录。
fn setup() -> Setup {
    let temp = temp_dir();
    let repo = temp.join("repo");
    init_repo(&repo);
    write(&repo, "base.txt", "base\n");
    git(&repo, &["add", "base.txt"]);
    commit(&repo, "init");
    let root = temp.join("worktrees");
    let manager = WorktreeManager::new(root.clone(), None);
    Setup {
        temp,
        repo,
        root,
        manager,
    }
}

fn create(manager: &WorktreeManager, repo: &Path) -> WorktreeCreateResult {
    manager
        .create(&WorktreeCreateParams {
            project_path: s(repo),
            base_branch: "main".into(),
            ..WorktreeCreateParams::default()
        })
        .unwrap()
}

fn params(repo: &Path) -> WorktreeCreateParams {
    WorktreeCreateParams {
        project_path: s(repo),
        base_branch: "main".into(),
        ..WorktreeCreateParams::default()
    }
}

fn reference(repo: &Path, created: &WorktreeCreateResult) -> WorktreeRef {
    WorktreeRef {
        project_path: s(repo),
        worktree_path: created.worktree_path.clone(),
        branch: created.branch.clone(),
    }
}

fn remove(
    manager: &WorktreeManager,
    worktree: &WorktreeRef,
    force: bool,
) -> Result<(), ftai_remote::RemoteError> {
    manager.remove(&WorktreeRemoveParams {
        worktree: worktree.clone(),
        force: Some(force),
    })
}

fn branch_listed(repo: &Path, branch: &str) -> bool {
    !git(repo, &["branch", "--list", branch]).is_empty()
}

fn is_hash_name(name: &str) -> bool {
    name.strip_prefix("repo-")
        .is_some_and(|hash| hash.len() == 8 && hash.chars().all(|c| c.is_ascii_hexdigit()))
}

mod naming_and_paths {
    use super::*;

    #[test]
    fn project_names_keep_ascii_alphanumerics_dash_and_underscore() {
        assert_eq!(sanitize_ref_name("ft-ai-desktop"), "ft-ai-desktop");
        assert_eq!(sanitize_ref_name("a~b^c:d"), "a-b-c-d");
        assert_eq!(sanitize_ref_name(".hidden."), "hidden");
        assert_eq!(sanitize_ref_name("我的 项目/x"), "x");
        assert_eq!(sanitize_ref_name("项目"), "project");
        assert_eq!(sanitize_ref_name(""), "project");
    }

    #[test]
    fn a_reused_directory_name_must_be_the_project_name_and_eight_hex_digits() {
        assert!(is_managed_worktree_name("repo", "repo-a0c7beef"));
        assert!(is_managed_worktree_name("repo", "repo-A0C7BEEF"));
        assert!(!is_managed_worktree_name("repo", "other-a0c7beef"));
        assert!(!is_managed_worktree_name("repo", "repo-a0c7"));
        assert!(!is_managed_worktree_name("repo", "repo-../../bad"));
    }

    #[test]
    fn snapshot_references_cannot_leave_the_private_namespace() {
        for invalid in [
            "",
            ".hidden",
            "../heads/main",
            "nested/id",
            "bad.lock",
            "a b",
            "x@{1}",
            "a:b",
        ] {
            assert_eq!(snapshot_reference(invalid), None, "{invalid}");
        }
        assert_eq!(
            snapshot_reference("项目-a0c7beef").as_deref(),
            Some("refs/ftai/snapshots/项目-a0c7beef")
        );
    }

    #[test]
    fn a_conversation_directory_must_lie_inside_the_worktree_and_dot_dot_segments_are_rejected() {
        let temp = temp_dir();
        let root = temp.join("wt");
        let root_text = s(&root);
        assert_eq!(
            relative_inside(&root_text, &root_text),
            Some(PathBuf::new())
        );
        assert_eq!(
            relative_inside(&root_text, &s(&root.join("packages").join("app"))),
            Some(Path::new("packages").join("app"))
        );
        assert_eq!(relative_inside(&root_text, &s(&temp.join("outside"))), None);
        assert_eq!(
            relative_inside(&root_text, &format!("{root_text}/packages/../app")),
            None
        );
        assert_eq!(relative_inside(&root_text, "relative/path"), None);
    }
}

mod creation {
    use super::*;

    #[test]
    fn creates_a_worktree_and_a_branch_named_project_hash_under_the_managed_directory() {
        let Setup {
            temp: _temp,
            repo,
            root,
            manager,
            ..
        } = setup();
        let created = create(&manager, &repo);
        assert_eq!(created.status, WorktreeCreateStatus::Created);
        assert_eq!(
            (
                created.base_branch.as_str(),
                created.project_path.as_str(),
                created.copied_files
            ),
            ("main", s(&repo).as_str(), 0)
        );
        assert!(created.copy_failures.is_empty());
        assert!(
            is_hash_name(&created.worktree_id),
            "{}",
            created.worktree_id
        );
        assert_eq!(created.worktree_path, s(&root.join(&created.worktree_id)));
        assert_eq!(created.branch, created.worktree_id);
        assert_eq!(created.head_commit, git(&repo, &["rev-parse", "HEAD"]));
        let worktree = Path::new(&created.worktree_path);
        assert_eq!(git(worktree, &["branch", "--show-current"]), created.branch);
        assert_eq!(read(worktree, "base.txt"), "base\n");
    }

    #[test]
    fn a_requested_task_branch_that_exists_or_is_invalid_fails_with_the_chosen_directory_name() {
        let Setup {
            temp: _temp,
            repo,
            manager,
            ..
        } = setup();
        let named = manager
            .create(&WorktreeCreateParams {
                branch_name: Some("  feature/x  ".into()),
                ..params(&repo)
            })
            .unwrap();
        assert_eq!(named.branch, "feature/x");
        let exists = failure(
            manager.create(&WorktreeCreateParams {
                branch_name: Some("feature/x".into()),
                ..params(&repo)
            }),
            "ftai-worktree/branch-exists",
        );
        assert!(
            is_hash_name(exists["worktreeName"].as_str().unwrap()),
            "{exists}"
        );
        for invalid in ["bad..name", ""] {
            failure(
                manager.create(&WorktreeCreateParams {
                    branch_name: Some(invalid.into()),
                    ..params(&repo)
                }),
                "ftai-worktree/branch-invalid",
            );
        }
    }

    #[test]
    fn a_reused_directory_name_is_rejected_when_misshapen_or_taken() {
        let Setup {
            temp: _temp,
            repo,
            manager,
            ..
        } = setup();
        let named = |name: &str| {
            manager.create(&WorktreeCreateParams {
                worktree_name: Some(name.into()),
                ..params(&repo)
            })
        };
        assert_eq!(
            failure(named("other-a0c7beef"), "ftai-worktree/name-invalid"),
            json!({ "worktreeName": "other-a0c7beef" })
        );
        assert_eq!(named("repo-a0c7beef").unwrap().worktree_id, "repo-a0c7beef");
        failure(named("repo-a0c7beef"), "ftai-worktree/name-unavailable");
        // 目录不在、分支还在也算占用
        git(&repo, &["branch", "repo-0000beef"]);
        failure(named("repo-0000beef"), "ftai-worktree/name-unavailable");
    }

    #[test]
    fn a_start_point_beginning_with_a_dash_fails_as_a_reference_and_leaves_nothing_behind() {
        let Setup {
            temp: _temp,
            repo,
            root,
            manager,
            ..
        } = setup();
        let details = failure(
            manager.create(&WorktreeCreateParams {
                base_branch: "--orphan".into(),
                ..params(&repo)
            }),
            "ftai-worktree/create-failed",
        );
        assert_eq!(details["stage"], json!("createWorktree"));
        assert!(
            details["detail"]
                .as_str()
                .unwrap()
                .contains("invalid reference")
        );
        let name = details["worktreeName"].as_str().unwrap();
        assert!(!root.join(name).exists());
        assert!(!branch_listed(&repo, name));
    }

    #[test]
    fn outside_a_repository_a_missing_directory_or_a_protected_root_report_ftai_git_codes() {
        let Setup {
            temp, repo, root, ..
        } = setup();
        let outside = temp.join("plain");
        std::fs::create_dir(&outside).unwrap();
        let manager = WorktreeManager::new(root, Some(repo.clone()));
        let create_in = |project: &Path| {
            manager.create(&WorktreeCreateParams {
                project_path: s(project),
                ..params(&repo)
            })
        };
        failure(create_in(&outside), "ftai-git/not-repository");
        failure(create_in(&temp.join("missing")), "ftai-git/cwd-missing");
        failure(create_in(&repo), "ftai-git/protected-cwd");
    }

    #[cfg(unix)]
    #[test]
    fn creating_a_worktree_does_not_run_repository_hooks() {
        let Setup {
            temp,
            repo,
            manager,
            ..
        } = setup();
        let marker = temp.join("hook-ran");
        let hook = repo.join(".git").join("hooks").join("post-checkout");
        std::fs::write(&hook, format!("#!/bin/sh\ntouch \"{}\"\n", s(&marker))).unwrap();
        common::chmod(&hook, 0o755);
        create(&manager, &repo);
        assert!(!marker.exists());
    }

    #[test]
    fn a_project_that_is_itself_a_linked_worktree_belongs_by_the_shared_git_directory() {
        let Setup {
            temp,
            repo,
            manager,
            ..
        } = setup();
        let checkout = temp.join("checkout");
        git(
            &repo,
            &["worktree", "add", "-q", "-b", "side", &s(&checkout), "main"],
        );
        let created = manager
            .create(&WorktreeCreateParams {
                project_path: s(&checkout),
                base_branch: "side".into(),
                ..WorktreeCreateParams::default()
            })
            .unwrap();
        assert_eq!(created.project_path, s(&checkout));
        let worktree = reference(&checkout, &created);
        manager
            .snapshot(&WorktreeSnapshotParams {
                worktree: worktree.clone(),
                worktree_id: created.worktree_id.clone(),
                reason: WorktreeSnapshotReason::QuotaCleanup,
            })
            .unwrap();
        remove(&manager, &worktree, true).unwrap();
        assert!(!Path::new(&created.worktree_path).exists());
    }
}

mod local_changes {
    use super::*;

    #[test]
    fn the_final_file_state_is_carried_over_without_ignored_files_and_the_project_is_untouched() {
        let Setup {
            temp: _temp,
            repo,
            manager,
            ..
        } = setup();
        // 用户的 diff 配置不影响补丁：不带 a/、b/ 前缀时 git apply 会按错位的路径失败
        git(&repo, &["config", "diff.noprefix", "true"]);
        write(&repo, "removed.txt", "remove me\n");
        write(&repo, "binary.bin", [0u8, 1, 2, 3]);
        write(&repo, ".gitignore", ".env\n");
        git(&repo, &["add", "removed.txt", "binary.bin", ".gitignore"]);
        commit(&repo, "fixtures");

        write(&repo, "base.txt", "staged version\n");
        git(&repo, &["add", "base.txt"]);
        write(&repo, "base.txt", "final working version\n");
        std::fs::remove_file(repo.join("removed.txt")).unwrap();
        write(&repo, "binary.bin", [0u8, 255, 4, 5]);
        std::fs::create_dir(repo.join("nested")).unwrap();
        write(&repo, "nested/untracked.txt", "local only\n");
        #[cfg(unix)]
        std::os::unix::fs::symlink("../base.txt", repo.join("nested").join("base-link")).unwrap();
        write(&repo, ".env", "IGNORED=1\n");
        let before = status(&repo);

        let created = manager
            .create(&WorktreeCreateParams {
                include_local_changes: Some(true),
                ..params(&repo)
            })
            .unwrap();
        let wt = Path::new(&created.worktree_path);
        assert_eq!(read(wt, "base.txt"), "final working version\n");
        assert!(!wt.join("removed.txt").exists());
        assert_eq!(
            std::fs::read(wt.join("binary.bin")).unwrap(),
            vec![0, 255, 4, 5]
        );
        assert_eq!(read(wt, "nested/untracked.txt"), "local only\n");
        #[cfg(unix)]
        assert_eq!(
            std::fs::read_link(wt.join("nested").join("base-link")).unwrap(),
            Path::new("../base.txt")
        );
        assert!(!wt.join(".env").exists());
        assert_eq!(git(wt, &["diff", "--cached", "--name-only"]), "");
        assert_eq!(status(&repo), before);
    }

    #[test]
    fn a_project_no_longer_on_the_start_branch_is_rejected() {
        let Setup {
            temp: _temp,
            repo,
            manager,
            ..
        } = setup();
        git(&repo, &["switch", "-q", "-c", "other"]);
        let details = failure(
            manager.create(&WorktreeCreateParams {
                include_local_changes: Some(true),
                ..params(&repo)
            }),
            "ftai-worktree/local-state-branch-changed",
        );
        assert!(is_hash_name(details["worktreeName"].as_str().unwrap()));
    }

    #[cfg(unix)]
    #[test]
    fn an_unreadable_untracked_file_fails_with_its_path_and_leaves_no_worktree_or_branch() {
        if !common::permissions_enforced() {
            return;
        }
        let Setup {
            temp: _temp,
            repo,
            root,
            manager,
            ..
        } = setup();
        write(&repo, "blocked.txt", "blocked\n");
        common::chmod(&repo.join("blocked.txt"), 0o000);
        let result = manager.create(&WorktreeCreateParams {
            include_local_changes: Some(true),
            ..params(&repo)
        });
        common::chmod(&repo.join("blocked.txt"), 0o644);
        let details = failure(result, "ftai-worktree/local-state-file-failed");
        assert_eq!(details["stage"], json!("captureLocalState"));
        assert_eq!(details["path"], json!("blocked.txt"));
        assert_eq!(details["detail"], json!("EACCES: permission denied"));
        let name = details["worktreeName"].as_str().unwrap();
        assert!(!root.join(name).exists());
        assert!(!branch_listed(&repo, name));
    }
}

mod worktree_include {
    use super::*;

    fn add_worktree(repo: &Path, root: &Path, name: &str) -> PathBuf {
        std::fs::create_dir_all(root).unwrap();
        let wt = root.join(name);
        git(
            repo,
            &["worktree", "add", "-q", "-b", name, &s(&wt), "main"],
        );
        wt
    }

    #[test]
    fn only_ignored_candidates_are_copied_plus_ignored_override_files_at_any_depth() {
        let Setup {
            temp: _temp,
            repo,
            root,
            ..
        } = setup();
        write(
            &repo,
            ".gitignore",
            ".env\nlocal/\n/AGENTS.override.md\n/FtAi.override.md\n/nested/\n",
        );
        git(&repo, &["add", ".gitignore"]);
        commit(&repo, "ignore");
        write(&repo, ".env", "SECRET=1\n");
        std::fs::create_dir(repo.join("local")).unwrap();
        write(&repo, "local/dev.toml", "debug = true\n");
        write(&repo, "ordinary.txt", "ordinary\n");
        write(&repo, "AGENTS.override.md", "root agents\n");
        write(&repo, "FtAi.override.md", "root ftai\n");
        std::fs::create_dir(repo.join("nested")).unwrap();
        write(&repo, "nested/AGENTS.override.md", "nested agents\n");
        write(&repo, "nested/FtAi.override.md", "nested ftai\n");
        std::fs::create_dir(repo.join("public")).unwrap();
        write(&repo, "public/AGENTS.override.md", "not ignored\n");
        write(
            &repo,
            ".worktreeinclude",
            ".env\nlocal/\nordinary.txt\nbase.txt\n",
        );

        let wt = add_worktree(&repo, &root, "include");
        let report = copy_include_files(&repo, &wt);
        assert!(report.failures.is_empty(), "{:?}", report.failures);
        assert_eq!(report.copied_paths.len(), 6);
        assert_eq!(read(&wt, ".env"), "SECRET=1\n");
        assert_eq!(read(&wt, "local/dev.toml"), "debug = true\n");
        assert_eq!(read(&wt, "AGENTS.override.md"), "root agents\n");
        assert_eq!(read(&wt, "FtAi.override.md"), "root ftai\n");
        assert_eq!(read(&wt, "nested/AGENTS.override.md"), "nested agents\n");
        assert_eq!(read(&wt, "nested/FtAi.override.md"), "nested ftai\n");
        // 命中 include 却没被忽略的普通文件归「带上本地改动」，这里不复制
        assert!(!wt.join("ordinary.txt").exists());
        assert!(!wt.join("public").join("AGENTS.override.md").exists());
        assert_eq!(read(&wt, "base.txt"), "base\n");
    }

    #[test]
    fn nested_repositories_listed_as_directories_are_skipped() {
        let Setup {
            temp: _temp,
            repo,
            root,
            ..
        } = setup();
        write(&repo, ".gitignore", ".claude/worktrees/\n");
        git(&repo, &["add", ".gitignore"]);
        commit(&repo, "ignore nested worktrees");
        // 项目目录里的另一个 worktree：被忽略的嵌套仓库，git 把它列成以 `/` 结尾的一项
        let nested = add_worktree(&repo, &repo.join(".claude").join("worktrees"), "nested");
        write(&nested, "AGENTS.override.md", "nested repo\n");
        write(&repo, ".worktreeinclude", ".claude/\n");

        let wt = add_worktree(&repo, &root, "outer");
        let report = copy_include_files(&repo, &wt);
        assert!(
            report.copied_paths.is_empty() && report.failures.is_empty(),
            "{report:?}"
        );
        assert!(!wt.join(".claude").exists());
    }

    #[test]
    fn without_worktreeinclude_nothing_happens_and_override_files_do_not_need_it() {
        let Setup {
            temp: _temp,
            repo,
            root,
            ..
        } = setup();
        let report = copy_include_files(&repo, &add_worktree(&repo, &root, "empty"));
        assert!(report.copied_paths.is_empty() && report.failures.is_empty());

        write(
            &repo,
            ".gitignore",
            "AGENTS.override.md\nFtAi.override.md\n",
        );
        git(&repo, &["add", ".gitignore"]);
        commit(&repo, "ignore overrides");
        write(&repo, "AGENTS.override.md", "agents\n");
        write(&repo, "FtAi.override.md", "ftai\n");
        let wt = add_worktree(&repo, &root, "overrides");
        assert_eq!(
            copy_include_files(&repo, &wt).copied_paths,
            vec!["AGENTS.override.md", "FtAi.override.md"]
        );
    }

    #[cfg(unix)]
    #[test]
    fn symlinked_sources_existing_targets_and_symlinked_target_parents_are_skipped() {
        let Setup {
            temp, repo, root, ..
        } = setup();
        write(&repo, ".gitignore", "linked.env\nexisting.env\nthrough/\n");
        git(&repo, &["add", ".gitignore"]);
        commit(&repo, "ignore");
        std::os::unix::fs::symlink("base.txt", repo.join("linked.env")).unwrap();
        write(&repo, "existing.env", "source\n");
        std::fs::create_dir(repo.join("through")).unwrap();
        write(&repo, "through/escaped.env", "must stay inside\n");
        write(
            &repo,
            ".worktreeinclude",
            "linked.env\nexisting.env\nthrough/\n",
        );

        let wt = add_worktree(&repo, &root, "safe");
        write(&wt, "existing.env", "destination\n");
        let outside = temp.join("outside");
        std::fs::create_dir(&outside).unwrap();
        std::os::unix::fs::symlink(&outside, wt.join("through")).unwrap();
        let report = copy_include_files(&repo, &wt);
        assert!(
            report.copied_paths.is_empty() && report.failures.is_empty(),
            "{report:?}"
        );
        assert!(!wt.join("linked.env").exists());
        assert!(!outside.join("escaped.env").exists());
        assert_eq!(read(&wt, "existing.env"), "destination\n");
    }

    #[test]
    fn leading_and_trailing_spaces_in_file_names_are_kept() {
        let Setup {
            temp: _temp,
            repo,
            root,
            ..
        } = setup();
        write(&repo, ".gitignore", "ignored/\n");
        git(&repo, &["add", ".gitignore"]);
        commit(&repo, "ignore");
        std::fs::create_dir(repo.join("ignored")).unwrap();
        // Windows 不允许文件名以空格结尾
        let name = if cfg!(windows) { " edge" } else { " edge " };
        std::fs::write(repo.join("ignored").join(name), "exact path\n").unwrap();
        write(&repo, ".worktreeinclude", "ignored/\n");
        let wt = add_worktree(&repo, &root, "edge");
        assert_eq!(
            copy_include_files(&repo, &wt).copied_paths,
            vec![format!("ignored/{name}")]
        );
        assert_eq!(
            std::fs::read_to_string(wt.join("ignored").join(name)).unwrap(),
            "exact path\n"
        );
    }

    #[cfg(unix)]
    #[test]
    fn one_failing_file_does_not_stop_the_rest_and_a_retry_fills_in_only_what_is_missing() {
        if !common::permissions_enforced() {
            return;
        }
        let Setup {
            temp: _temp,
            repo,
            manager,
            ..
        } = setup();
        write(&repo, ".gitignore", "blocked/\ngood.env\n");
        git(&repo, &["add", ".gitignore"]);
        commit(&repo, "ignore");
        std::fs::create_dir(repo.join("blocked")).unwrap();
        write(&repo, "blocked/fail.env", "fail\n");
        write(&repo, "good.env", "good\n");
        write(&repo, ".worktreeinclude", "blocked/\ngood.env\n");

        // 先建出 worktree，再把目标目录设成只读，重新走一遍复制
        let created = manager
            .create(&WorktreeCreateParams {
                worktree_name: Some("repo-0badbeef".into()),
                ..params(&repo)
            })
            .unwrap();
        let wt = Path::new(&created.worktree_path);
        std::fs::remove_dir_all(wt.join("blocked")).unwrap();
        std::fs::remove_file(wt.join("good.env")).unwrap();
        std::fs::create_dir(wt.join("blocked")).unwrap();
        common::chmod(&wt.join("blocked"), 0o555);
        let retry = ftai_plugin_git::types::WorktreeRetryCopyParams {
            worktree: reference(&repo, &created),
            base_branch: "main".into(),
        };
        let failed = manager.retry_copy(&retry).unwrap();
        common::chmod(&wt.join("blocked"), 0o755);
        assert_eq!(failed.status, WorktreeCreateStatus::CopyFailed);
        assert_eq!(failed.copied_paths, vec!["good.env"]);
        // 原因只留错误码与说明，不带临时文件的路径
        assert_eq!(
            serde_json::to_value(&failed.copy_failures).unwrap(),
            json!([{ "kind": "file", "path": "blocked/fail.env", "detail": "EACCES: permission denied" }])
        );

        let retried = manager.retry_copy(&retry).unwrap();
        assert_eq!(retried.status, WorktreeCreateStatus::Created);
        assert_eq!(retried.copied_paths, vec!["blocked/fail.env"]);
        assert_eq!(
            (retried.worktree_id.as_str(), retried.worktree_path.as_str()),
            ("repo-0badbeef", created.worktree_path.as_str())
        );
        assert_eq!(read(wt, "blocked/fail.env"), "fail\n");
    }
}

mod state_removal_and_listing {
    use super::*;

    #[test]
    fn state_does_not_touch_git_for_a_missing_directory_and_reports_changes_and_unmerged_commits() {
        let Setup {
            temp: _temp,
            repo,
            root,
            manager,
            ..
        } = setup();
        let state = |worktree_path: String, branch: &str| {
            manager
                .state(&WorktreeStateParams {
                    worktree: WorktreeRef {
                        project_path: s(&repo),
                        worktree_path,
                        branch: branch.into(),
                    },
                    base_branch: "main".into(),
                })
                .unwrap()
        };
        let missing = state(s(&root.join("missing")), "x");
        assert_eq!(
            (missing.exists, missing.dirty, missing.unmerged_commits),
            (false, false, 0)
        );
        let created = create(&manager, &repo);
        let clean = state(created.worktree_path.clone(), &created.branch);
        assert_eq!(
            (clean.exists, clean.dirty, clean.unmerged_commits),
            (true, false, 0)
        );
        let wt = Path::new(&created.worktree_path);
        write(wt, "f.txt", "f\n");
        git(wt, &["add", "f.txt"]);
        commit(wt, "work");
        write(wt, "dirty.txt", "dirty\n");
        let dirty = state(created.worktree_path.clone(), &created.branch);
        assert_eq!(
            (dirty.exists, dirty.dirty, dirty.unmerged_commits),
            (true, true, 1)
        );
    }

    #[test]
    fn remove_needs_force_for_changes_and_force_removes_the_directory_and_the_branch() {
        let Setup {
            temp: _temp,
            repo,
            manager,
            ..
        } = setup();
        let created = create(&manager, &repo);
        let worktree = reference(&repo, &created);
        write(Path::new(&created.worktree_path), "dirty.txt", "dirty\n");
        failure(remove(&manager, &worktree, false), "ftai-worktree/dirty");
        assert!(Path::new(&created.worktree_path).exists());
        remove(&manager, &worktree, true).unwrap();
        assert!(!Path::new(&created.worktree_path).exists());
        assert!(!branch_listed(&repo, &created.branch));
        failure(remove(&manager, &worktree, true), "ftai-worktree/missing");
    }

    /// 删到一半：git 删掉了内容与登记，目录本身删不掉（Windows 上是开在里面的终端占着；这里让托管目录只读来模拟）。
    /// 这一次照样清掉登记与分支、报 `remove-failed`；重试时目录里已没有 `.git`，状态与删除按残留目录处理。
    #[cfg(unix)]
    #[test]
    fn a_half_removed_worktree_is_cleaned_up_by_the_next_remove() {
        use std::os::unix::fs::PermissionsExt;
        let Setup {
            temp: _temp,
            repo,
            root,
            manager,
        } = setup();
        let created = create(&manager, &repo);
        let worktree = reference(&repo, &created);
        let wt = Path::new(&created.worktree_path);
        let set_mode =
            |mode| std::fs::set_permissions(&root, std::fs::Permissions::from_mode(mode)).unwrap();
        set_mode(0o555);
        let first = remove(&manager, &worktree, false);
        set_mode(0o755);
        failure(first, "ftai-worktree/remove-failed");
        assert!(wt.is_dir() && !wt.join(".git").exists());
        assert!(!branch_listed(&repo, &created.branch));
        assert!(!git(&repo, &["worktree", "list", "--porcelain"]).contains(&created.worktree_path));

        let state = manager
            .state(&WorktreeStateParams {
                worktree: worktree.clone(),
                base_branch: "main".into(),
            })
            .unwrap();
        assert_eq!(
            (state.exists, state.dirty, state.unmerged_commits),
            (true, false, 0)
        );
        remove(&manager, &worktree, false).unwrap();
        assert!(!wt.exists());
    }

    /// 旧版本留下的半删状态：目录里没有 `.git`、还剩文件，分支也还在。不强制时同未提交改动；
    /// 别的 worktree 检出着的分支 git 拒绝删除、目录也不动；给对分支后强制删除，目录与分支都清掉。
    #[test]
    fn a_residual_directory_with_leftovers_needs_force_and_a_branch_in_use_is_kept() {
        let Setup {
            temp: _temp,
            repo,
            manager,
            ..
        } = setup();
        let created = create(&manager, &repo);
        let worktree = reference(&repo, &created);
        let wt = Path::new(&created.worktree_path);
        std::fs::remove_file(wt.join(".git")).unwrap();
        git(&repo, &["worktree", "prune"]);
        failure(remove(&manager, &worktree, false), "ftai-worktree/dirty");
        let main = WorktreeRef {
            branch: "main".into(),
            ..worktree.clone()
        };
        failure(
            remove(&manager, &main, true),
            "ftai-worktree/branch-delete-failed",
        );
        assert!(wt.exists());
        assert!(branch_listed(&repo, "main"));
        remove(&manager, &worktree, true).unwrap();
        assert!(!wt.exists());
        assert!(!branch_listed(&repo, &created.branch));
    }

    #[test]
    fn remove_without_force_keeps_a_branch_with_unmerged_commits_after_removing_the_worktree() {
        let Setup {
            temp: _temp,
            repo,
            manager,
            ..
        } = setup();
        let created = create(&manager, &repo);
        let wt = Path::new(&created.worktree_path);
        write(wt, "f.txt", "f\n");
        git(wt, &["add", "f.txt"]);
        commit(wt, "unmerged");
        failure(
            remove(&manager, &reference(&repo, &created), false),
            "ftai-worktree/branch-delete-failed",
        );
        assert!(!wt.exists());
        assert!(branch_listed(&repo, &created.branch));
    }

    #[test]
    fn remove_does_not_treat_a_mismatched_branch_repository_or_location_as_managed() {
        let Setup {
            temp,
            repo,
            manager,
            ..
        } = setup();
        let created = create(&manager, &repo);
        let mut wrong_branch = reference(&repo, &created);
        wrong_branch.branch = "main".into();
        failure(
            remove(&manager, &wrong_branch, true),
            "ftai-worktree/not-managed",
        );
        let outside = temp.join("outside");
        git(
            &repo,
            &[
                "worktree",
                "add",
                "-q",
                "-b",
                "outside",
                &s(&outside),
                "main",
            ],
        );
        let external = WorktreeRef {
            project_path: s(&repo),
            worktree_path: s(&outside),
            branch: "outside".into(),
        };
        failure(
            remove(&manager, &external, true),
            "ftai-worktree/not-managed",
        );
        let other = setup();
        let mut other_repo = reference(&repo, &created);
        other_repo.project_path = s(&other.repo);
        failure(
            remove(&manager, &other_repo, true),
            "ftai-worktree/not-managed",
        );
        assert!(Path::new(&created.worktree_path).exists());
    }

    #[test]
    fn list_managed_lists_direct_children_with_git_and_a_missing_repository_has_no_project_path() {
        let Setup {
            temp: _temp,
            repo,
            root,
            manager,
            ..
        } = setup();
        assert!(manager.list_managed().unwrap().is_empty());
        let created = create(&manager, &repo);
        write(Path::new(&created.worktree_path), "dirty.txt", "dirty\n");
        std::fs::create_dir(root.join("leftover")).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&created.worktree_path, root.join("alias")).unwrap();
        let listed = manager.list_managed().unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(
            (
                listed[0].path.as_str(),
                listed[0].branch.as_str(),
                listed[0].project_path.as_deref(),
                listed[0].is_dirty
            ),
            (
                created.worktree_path.as_str(),
                created.branch.as_str(),
                Some(s(&repo).as_str()),
                true
            )
        );

        std::fs::remove_dir_all(repo.join(".git")).unwrap();
        let orphaned = manager.list_managed().unwrap();
        assert_eq!(orphaned.len(), 1);
        assert_eq!(
            (
                orphaned[0].path.as_str(),
                orphaned[0].project_path.as_deref()
            ),
            (created.worktree_path.as_str(), None)
        );
    }

    #[test]
    fn force_remove_dir_refuses_while_the_repository_is_reachable_and_never_follows_links() {
        let Setup {
            temp,
            repo,
            root,
            manager,
        } = setup();
        let created = create(&manager, &repo);
        failure(
            manager.force_remove_dir(&created.worktree_path),
            "ftai-worktree/repository-reachable",
        );
        failure(
            manager.force_remove_dir(&s(&temp.join("repo"))),
            "ftai-worktree/not-managed",
        );
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&created.worktree_path, root.join("alias")).unwrap();
            failure(
                manager.force_remove_dir(&s(&root.join("alias"))),
                "ftai-worktree/not-managed",
            );
        }
        let _ = &root;
        std::fs::remove_dir_all(repo.join(".git")).unwrap();
        manager.force_remove_dir(&created.worktree_path).unwrap();
        assert!(!Path::new(&created.worktree_path).exists());
        manager.force_remove_dir(&created.worktree_path).unwrap();
    }

    #[test]
    fn eligibility_tells_non_repositories_empty_repositories_and_detached_heads_apart() {
        let Setup {
            temp,
            repo,
            manager,
            ..
        } = setup();
        let plain = temp.join("plain");
        std::fs::create_dir(&plain).unwrap();
        let eligibility = |path: &Path| {
            let result = manager.eligibility(&s(path)).unwrap();
            (
                result.is_repository,
                result.has_commits,
                result.current_branch,
            )
        };
        assert_eq!(eligibility(&plain), (false, false, None));
        assert_eq!(eligibility(&repo), (true, true, Some("main".into())));
        let empty = temp.join("empty");
        std::fs::create_dir(&empty).unwrap();
        git(&empty, &["init", "-q", "--initial-branch=trunk"]);
        assert_eq!(eligibility(&empty), (true, false, Some("trunk".into())));
        git(&repo, &["switch", "-q", "--detach"]);
        assert_eq!(eligibility(&repo).2.as_deref(), Some("HEAD"));
    }
}

mod snapshots_and_restore {
    use super::*;

    /// 有暂存、未暂存、删除、未跟踪与被忽略文件的 worktree。
    fn dirty_worktree(context: &Setup) -> (WorktreeCreateResult, WorktreeRef) {
        let Setup { repo, manager, .. } = context;
        write(repo, "removed.txt", "remove me\n");
        write(repo, ".gitignore", ".env\n");
        write(repo, ".worktreeinclude", ".env\n");
        git(
            repo,
            &["add", "removed.txt", ".gitignore", ".worktreeinclude"],
        );
        commit(repo, "fixtures");
        write(repo, ".env", "SECRET=1\n");
        let created = create(manager, repo);
        let wt = Path::new(&created.worktree_path);
        assert_eq!(read(wt, ".env"), "SECRET=1\n");
        write(wt, "base.txt", "staged version\n");
        git(wt, &["add", "base.txt"]);
        write(wt, "base.txt", "final version\n");
        std::fs::remove_file(wt.join("removed.txt")).unwrap();
        write(wt, "untracked.txt", "local only\n");
        let worktree = reference(repo, &created);
        (created, worktree)
    }

    fn snapshot(
        manager: &WorktreeManager,
        worktree: &WorktreeRef,
        created: &WorktreeCreateResult,
        reason: WorktreeSnapshotReason,
    ) -> ftai_plugin_git::types::WorktreeSnapshot {
        manager
            .snapshot(&WorktreeSnapshotParams {
                worktree: worktree.clone(),
                worktree_id: created.worktree_id.clone(),
                reason,
            })
            .unwrap()
    }

    fn restore_params(
        worktree: &WorktreeRef,
        created: &WorktreeCreateResult,
        head: &str,
        cwd: &str,
    ) -> WorktreeRestoreParams {
        WorktreeRestoreParams {
            worktree: worktree.clone(),
            worktree_id: created.worktree_id.clone(),
            snapshot_head_commit: head.into(),
            conversation_cwd: cwd.into(),
        }
    }

    #[test]
    fn a_clean_worktree_snapshots_to_head() {
        let context = setup();
        let created = create(&context.manager, &context.repo);
        let taken = snapshot(
            &context.manager,
            &reference(&context.repo, &created),
            &created,
            WorktreeSnapshotReason::ArchiveCleanup,
        );
        assert_eq!(
            taken.snapshot_ref,
            format!("refs/ftai/snapshots/{}", created.worktree_id)
        );
        assert_eq!(
            (
                taken.snapshot_commit.as_str(),
                taken.head_commit.as_str(),
                taken.has_changes
            ),
            (
                created.head_commit.as_str(),
                created.head_commit.as_str(),
                false
            )
        );
    }

    #[test]
    fn a_snapshot_holds_the_final_state_and_untracked_files_not_ignored_ones_and_survives_removal()
    {
        let context = setup();
        let (created, worktree) = dirty_worktree(&context);
        let Setup { repo, manager, .. } = &context;
        let wt = Path::new(&created.worktree_path);
        let before = status(wt);
        let taken = snapshot(
            manager,
            &worktree,
            &created,
            WorktreeSnapshotReason::ArchiveCleanup,
        );
        assert!(taken.has_changes);
        assert_eq!(
            git(repo, &["rev-parse", &format!("{}^", taken.snapshot_commit)]),
            created.head_commit
        );
        assert_eq!(
            git(
                repo,
                &["log", "-1", "--format=%an <%ae> %s", &taken.snapshot_commit]
            ),
            "FtAi <snapshot@ftai.local> FtAi worktree snapshot: archiveCleanup"
        );
        assert_eq!(
            git(repo, &["show", &format!("{}:base.txt", taken.snapshot_ref)]),
            "final version"
        );
        assert_eq!(
            git(
                repo,
                &["show", &format!("{}:untracked.txt", taken.snapshot_ref)]
            ),
            "local only"
        );
        let tree = git(repo, &["ls-tree", "-r", "--name-only", &taken.snapshot_ref]);
        let tree: Vec<&str> = tree.split('\n').collect();
        assert!(!tree.contains(&"removed.txt"));
        assert!(!tree.contains(&".env"));
        assert_eq!(status(wt), before);

        remove(manager, &worktree, true).unwrap();
        assert_eq!(
            git(repo, &["rev-parse", &taken.snapshot_ref]),
            taken.snapshot_commit
        );
    }

    #[test]
    fn snapshot_state_is_available_restorable_gone_or_unavailable() {
        let context = setup();
        let (created, worktree) = dirty_worktree(&context);
        let Setup {
            temp,
            repo,
            root,
            manager,
        } = &context;
        let query = |project: &Path, worktree_id: &str| {
            manager.snapshot_state(&WorktreeSnapshotStateParams {
                project_path: s(project),
                worktree_path: created.worktree_path.clone(),
                worktree_id: worktree_id.into(),
            })
        };
        let available = query(repo, &created.worktree_id);
        assert_eq!(available.status, WorktreeAvailability::Available);
        assert_eq!(
            available.snapshot_ref,
            Some(format!("refs/ftai/snapshots/{}", created.worktree_id))
        );
        assert_eq!((available.snapshot_commit, available.issue), (None, None));

        let taken = snapshot(
            manager,
            &worktree,
            &created,
            WorktreeSnapshotReason::QuotaCleanup,
        );
        remove(manager, &worktree, true).unwrap();
        let restorable = query(repo, &created.worktree_id);
        assert_eq!(restorable.status, WorktreeAvailability::Restorable);
        assert_eq!(
            (
                restorable.snapshot_ref.as_deref(),
                restorable.snapshot_commit.as_deref()
            ),
            (
                Some(taken.snapshot_ref.as_str()),
                Some(taken.snapshot_commit.as_str())
            )
        );
        // 整个托管目录被删掉也仍可恢复
        std::fs::remove_dir_all(root).unwrap();
        assert_eq!(
            query(repo, &created.worktree_id).status,
            WorktreeAvailability::Restorable
        );
        let gone = query(repo, "repo-00000000");
        assert_eq!(
            (
                gone.status,
                gone.snapshot_ref,
                gone.snapshot_commit,
                gone.issue
            ),
            (WorktreeAvailability::Gone, None, None, None)
        );
        let invalid = query(repo, "../bad");
        assert_eq!(invalid.status, WorktreeAvailability::Unavailable);
        assert_eq!(
            invalid.issue.unwrap().code,
            WorktreeIssueCode::SnapshotReadFailed
        );
        let missing = query(&temp.join("gone"), &created.worktree_id);
        assert_eq!(missing.status, WorktreeAvailability::Unavailable);
        let issue = missing.issue.unwrap();
        assert_eq!(
            (issue.code, issue.path),
            (WorktreeIssueCode::CwdMissing, Some(s(&temp.join("gone"))))
        );
    }

    #[test]
    fn restore_rebuilds_in_place_with_unstaged_changes_recopied_config_and_the_conversation_directory()
     {
        let context = setup();
        let (created, worktree) = dirty_worktree(&context);
        let Setup { repo, manager, .. } = &context;
        let taken = snapshot(
            manager,
            &worktree,
            &created,
            WorktreeSnapshotReason::ArchiveCleanup,
        );
        remove(manager, &worktree, true).unwrap();

        let wt = Path::new(&created.worktree_path);
        let conversation_cwd = s(&wt.join("packages").join("app"));
        let restored = manager
            .restore(&restore_params(
                &worktree,
                &created,
                &taken.head_commit,
                &conversation_cwd,
            ))
            .unwrap();
        assert_eq!(
            serde_json::to_value(&restored).unwrap(),
            json!({
                "worktreeId": created.worktree_id,
                "worktreePath": created.worktree_path,
                "branch": created.branch,
                "snapshotRef": taken.snapshot_ref,
                "snapshotCommit": taken.snapshot_commit,
                "headCommit": taken.head_commit,
                "copiedFiles": 1,
                "conversationCwd": conversation_cwd,
            })
        );
        assert_eq!(git(wt, &["rev-parse", "HEAD"]), taken.head_commit);
        assert_eq!(read(wt, "base.txt"), "final version\n");
        assert_eq!(read(wt, "untracked.txt"), "local only\n");
        assert_eq!(read(wt, ".env"), "SECRET=1\n");
        assert!(Path::new(&conversation_cwd).exists());
        assert_eq!(git(wt, &["diff", "--cached", "--name-only"]), "");
        let lines = status(wt);
        for expected in [" M base.txt", " D removed.txt", "?? untracked.txt"] {
            assert!(lines.contains(&expected.to_owned()), "{lines:?}");
        }
        let state = manager.snapshot_state(&WorktreeSnapshotStateParams {
            project_path: s(repo),
            worktree_path: created.worktree_path.clone(),
            worktree_id: created.worktree_id.clone(),
        });
        assert_eq!(state.status, WorktreeAvailability::Available);
    }

    #[test]
    fn restore_creates_a_restore_branch_when_the_original_moved_or_is_checked_out_elsewhere() {
        let context = setup();
        let (created, worktree) = dirty_worktree(&context);
        let Setup {
            temp,
            repo,
            manager,
            ..
        } = &context;
        let taken = snapshot(
            manager,
            &worktree,
            &created,
            WorktreeSnapshotReason::ArchiveCleanup,
        );
        // 只删目录、留下分支，再让分支前进
        git(
            repo,
            &["worktree", "remove", "--force", &created.worktree_path],
        );
        let elsewhere = temp.join("elsewhere");
        git(
            repo,
            &["worktree", "add", "-q", &s(&elsewhere), &created.branch],
        );
        write(&elsewhere, "later.txt", "later\n");
        git(&elsewhere, &["add", "later.txt"]);
        commit(&elsewhere, "later");
        let moved = git(repo, &["rev-parse", &created.branch]);

        let restored = manager
            .restore(&restore_params(
                &worktree,
                &created,
                &taken.head_commit,
                &created.worktree_path,
            ))
            .unwrap();
        let suffix = restored
            .branch
            .strip_prefix(&format!("{}-restore-", created.worktree_id))
            .unwrap();
        assert!(suffix.len() == 8 && suffix.chars().all(|c| c.is_ascii_hexdigit()));
        let wt = Path::new(&created.worktree_path);
        assert_eq!(git(wt, &["branch", "--show-current"]), restored.branch);
        assert_eq!(git(repo, &["rev-parse", &created.branch]), moved);
        assert_eq!(read(wt, "base.txt"), "final version\n");
    }

    #[test]
    fn restore_rejects_a_snapshot_whose_parent_does_not_match_and_undoes_what_it_created() {
        let context = setup();
        let (created, worktree) = dirty_worktree(&context);
        let Setup { repo, manager, .. } = &context;
        let taken = snapshot(
            manager,
            &worktree,
            &created,
            WorktreeSnapshotReason::ArchiveCleanup,
        );
        remove(manager, &worktree, true).unwrap();
        write(repo, "later.txt", "later\n");
        git(repo, &["add", "later.txt"]);
        commit(repo, "unrelated");
        let unrelated = git(repo, &["rev-parse", "HEAD"]);

        failure(
            manager.restore(&restore_params(
                &worktree,
                &created,
                &unrelated,
                &created.worktree_path,
            )),
            "ftai-worktree/snapshot-invalid",
        );
        assert!(!Path::new(&created.worktree_path).exists());
        assert!(!branch_listed(repo, &created.branch));

        manager
            .restore(&restore_params(
                &worktree,
                &created,
                &taken.head_commit,
                &created.worktree_path,
            ))
            .unwrap();
        assert_eq!(
            read(Path::new(&created.worktree_path), "base.txt"),
            "final version\n"
        );
    }

    #[test]
    fn restore_checks_the_conversation_directory_the_target_its_identity_and_the_snapshot() {
        let context = setup();
        let (created, worktree) = dirty_worktree(&context);
        let Setup {
            temp,
            root,
            manager,
            ..
        } = &context;
        let base = restore_params(
            &worktree,
            &created,
            &created.head_commit,
            &created.worktree_path,
        );
        let elsewhere = s(&temp.join("elsewhere"));
        assert_eq!(
            failure(
                manager.restore(&WorktreeRestoreParams {
                    conversation_cwd: elsewhere.clone(),
                    ..base.clone()
                }),
                "ftai-worktree/cwd-invalid",
            ),
            json!({ "path": elsewhere })
        );
        failure(
            manager.restore(&base),
            "ftai-worktree/restore-target-exists",
        );
        let other = s(&root.join("other"));
        let mut mismatched = base.clone();
        mismatched.worktree.worktree_path = other.clone();
        mismatched.conversation_cwd = other;
        failure(
            manager.restore(&mismatched),
            "ftai-worktree/restore-target-mismatch",
        );
        remove(manager, &worktree, true).unwrap();
        failure(manager.restore(&base), "ftai-worktree/snapshot-missing");
    }
}

mod conversation_directory {
    use super::*;

    #[test]
    fn conversation_cwd_state_tells_available_missing_and_unusable_apart() {
        let Setup { temp, manager, .. } = setup();
        let root = temp.join("wt");
        let nested = root.join("packages").join("app");
        std::fs::create_dir_all(&nested).unwrap();
        write(&root, "occupied", "file");
        let state = |cwd: String| {
            manager.conversation_cwd_state(&WorktreeConversationCwdStateParams {
                worktree_path: s(&root),
                conversation_cwd: cwd,
            })
        };
        let available = state(s(&nested));
        assert_eq!(
            (available.status, available.issue),
            (WorktreeConversationCwdAvailability::Available, None)
        );
        let missing = state(s(&root.join("packages").join("missing")));
        assert_eq!(
            (missing.status, missing.issue),
            (WorktreeConversationCwdAvailability::Missing, None)
        );
        let occupied = state(s(&root.join("occupied")));
        assert_eq!(
            occupied.status,
            WorktreeConversationCwdAvailability::Unavailable
        );
        let issue = occupied.issue.unwrap();
        assert_eq!(
            (issue.code, issue.path),
            (
                WorktreeIssueCode::CwdNotDirectory,
                Some(s(&root.join("occupied")))
            )
        );
        let invalid = state(format!("{}/packages/../app", s(&root)));
        assert_eq!(
            invalid.status,
            WorktreeConversationCwdAvailability::Unavailable
        );
        assert_eq!(invalid.issue.unwrap().code, WorktreeIssueCode::CwdInvalid);
    }

    #[test]
    fn ensure_conversation_cwd_creates_missing_subdirectories_and_refuses_symlinks_and_files() {
        let Setup {
            temp,
            repo,
            manager,
            ..
        } = setup();
        let created = create(&manager, &repo);
        let ensure = |cwd: String| {
            manager.ensure_conversation_cwd(&WorktreeEnsureConversationCwdParams {
                worktree: reference(&repo, &created),
                conversation_cwd: cwd,
            })
        };
        let wt = Path::new(&created.worktree_path);
        let nested = s(&wt.join("packages").join("app"));
        assert_eq!(ensure(nested.clone()).unwrap(), nested);
        assert!(Path::new(&nested).exists());
        assert_eq!(
            ensure(created.worktree_path.clone()).unwrap(),
            created.worktree_path
        );
        #[cfg(unix)]
        {
            let outside = temp.join("outside");
            std::fs::create_dir(&outside).unwrap();
            std::os::unix::fs::symlink(&outside, wt.join("link")).unwrap();
            failure(
                ensure(s(&wt.join("link").join("nested"))),
                "ftai-worktree/cwd-invalid",
            );
            assert!(!outside.join("nested").exists());
        }
        let _ = &temp;
        write(wt, "occupied", "file");
        failure(
            ensure(s(&wt.join("occupied").join("x"))),
            "ftai-worktree/cwd-not-directory",
        );
    }
}
