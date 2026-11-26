//! 每轮改动的引擎（由 0.12 的 `compare.test.ts`、`capture.test.ts`、`numstat.test.ts`、`paths.test.ts` 与 `git.test.ts`
//! 里快照与对比的部分翻译）。

mod common;

use std::path::{Path, PathBuf};
use std::time::Duration;

use common::{default_runner, git, temp_dir, try_git};
use ftai_plugin_workspace_changes::capture::{Capture, capture_file, same_capture};
use ftai_plugin_workspace_changes::compare::{Hunk, compare_text};
use ftai_plugin_workspace_changes::git::{
    GitWorkspace, SnapshotObjects, blob_text, diff_trees, ignored_paths, locate_git_workspace,
    snapshot_tree, tree_blob,
};
use ftai_plugin_workspace_changes::numstat::{NumstatEntry, parse_name_status, parse_numstat};
use ftai_plugin_workspace_changes::paths::{
    canonical_path, display_path_of, durable_path_of, is_temporary_path, temporary_roots,
};

mod compare {
    use super::*;

    const MS: Duration = Duration::from_millis(100);

    #[test]
    fn unified_hunks_carry_context_and_only_changed_lines_are_counted() {
        let before = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"].join("\n");
        let after = ["a", "b", "c", "D", "e", "f", "g", "h", "i", "j", "k"].join("\n");
        let result = compare_text(Some(&before), Some(&after), MS);
        assert!(!result.coarse);
        assert_eq!((result.added, result.deleted), (2, 1));
        // 上下文挨在一起的改动合成一段
        assert_eq!(
            result.hunks,
            vec![Hunk {
                old_start: 1,
                old_lines: 10,
                new_start: 1,
                new_lines: 11,
                lines: [
                    " a", " b", " c", "-d", "+D", " e", " f", " g", " h", " i", " j", "+k"
                ]
                .map(str::to_owned)
                .to_vec(),
            }]
        );
        let far = compare_text(
            Some(&format!("{before}\n{}end", "z\n".repeat(10))),
            Some(&format!("{after}\n{}END", "z\n".repeat(10))),
            MS,
        );
        let ranges: Vec<[usize; 4]> = far
            .hunks
            .iter()
            .map(|hunk| {
                [
                    hunk.old_start,
                    hunk.old_lines,
                    hunk.new_start,
                    hunk.new_lines,
                ]
            })
            .collect();
        assert_eq!(ranges, vec![[1, 13, 1, 14], [18, 4, 19, 4]]);
    }

    #[test]
    fn a_missing_side_is_no_lines_and_an_unterminated_last_line_compares_by_content() {
        let created = compare_text(None, Some("x\ny\n"), MS);
        assert_eq!((created.added, created.deleted), (2, 0));
        assert_eq!(
            [
                created.hunks[0].old_start,
                created.hunks[0].old_lines,
                created.hunks[0].new_start,
                created.hunks[0].new_lines
            ],
            [1, 0, 1, 2]
        );
        let removed = compare_text(Some("x\n"), None, MS);
        assert_eq!((removed.added, removed.deleted), (0, 1));
        let appended = compare_text(Some("last"), Some("last\nadded"), MS);
        assert_eq!((appended.added, appended.deleted), (1, 0));
        for (before, after) in [(Some("same\n"), Some("same\n")), (None, None)] {
            let same = compare_text(before, after, MS);
            assert!(same.hunks.is_empty() && !same.coarse && same.added == 0 && same.deleted == 0);
        }
    }

    #[test]
    fn a_comparison_past_its_timeout_degrades_to_whole_file_replacement() {
        let before: Vec<String> = (0..4000).map(|index| format!("old {index}")).collect();
        let after: Vec<String> = (0..4000).map(|index| format!("new {index}")).collect();
        let result = compare_text(
            Some(&before.join("\n")),
            Some(&after.join("\n")),
            Duration::from_millis(1),
        );
        assert!(result.coarse);
        assert_eq!(
            (result.added, result.deleted, result.hunks.len()),
            (4000, 4000, 1)
        );
        let hunk = &result.hunks[0];
        assert_eq!(
            [
                hunk.old_start,
                hunk.old_lines,
                hunk.new_start,
                hunk.new_lines
            ],
            [1, 4000, 1, 4000]
        );
        assert_eq!(
            (hunk.lines[0].as_str(), hunk.lines.last().unwrap().as_str()),
            ("-old 0", "+new 3999")
        );
        let created = compare_text(
            None,
            Some(&format!("{}\n{}", after.join("\n"), before.join("\n"))),
            Duration::from_millis(1),
        );
        assert!(created.coarse);
        assert_eq!((created.added, created.deleted), (8000, 0));
    }
}

#[test]
fn captures_store_text_once_by_content_read_at_most_the_cap_and_classify_the_rest() {
    let (_dir, root) = temp_dir();
    let store = root.join("captures");
    std::fs::write(root.join("a.txt"), "one\ntwo\n").unwrap();
    std::fs::write(root.join("same.txt"), "one\ntwo\n").unwrap();
    std::fs::write(root.join("big.txt"), "x".repeat(17)).unwrap();
    std::fs::write(root.join("bin.dat"), [65, 0, 66]).unwrap();
    std::fs::create_dir(root.join("dir")).unwrap();
    let a = capture_file(&root.join("a.txt"), &store, 16)
        .unwrap()
        .unwrap();
    let same = capture_file(&root.join("same.txt"), &store, 16)
        .unwrap()
        .unwrap();
    assert_eq!(same, a);
    let Capture::File {
        file,
        binary: false,
    } = &a
    else {
        panic!("{a:?}")
    };
    assert_eq!(std::fs::read_to_string(file).unwrap(), "one\ntwo\n");
    assert_eq!(std::fs::read_dir(&store).unwrap().count(), 1);
    assert_eq!(
        capture_file(&root.join("big.txt"), &store, 16).unwrap(),
        Some(Capture::Oversized)
    );
    assert_eq!(
        capture_file(&root.join("missing.txt"), &store, 16).unwrap(),
        Some(Capture::Absent)
    );
    assert!(matches!(
        capture_file(&root.join("bin.dat"), &store, 16).unwrap(),
        Some(Capture::File { binary: true, .. })
    ));
    assert_eq!(capture_file(&root.join("dir"), &store, 16).unwrap(), None);
    // 上限含等号：正好 `max_bytes` 的存，多一个字节的不存
    std::fs::write(root.join("edge.txt"), "y".repeat(16)).unwrap();
    assert!(matches!(
        capture_file(&root.join("edge.txt"), &store, 16).unwrap(),
        Some(Capture::File { .. })
    ));
    assert!(same_capture(&Capture::Absent, &Capture::Absent));
    assert!(!same_capture(&Capture::Absent, &Capture::Oversized));
    assert!(same_capture(&a, &same));
    assert!(!same_capture(
        &a,
        &Capture::File {
            file: "elsewhere".into(),
            binary: false
        }
    ));
    // 没读内容的两侧不知道是否相同
    assert!(!same_capture(&Capture::Oversized, &Capture::Oversized));
}

mod numstat {
    use super::*;

    fn entry(
        path: &str,
        old_path: Option<&str>,
        added: u64,
        deleted: u64,
        binary: bool,
    ) -> NumstatEntry {
        NumstatEntry {
            path: path.into(),
            old_path: old_path.map(Into::into),
            added,
            deleted,
            binary,
        }
    }

    #[test]
    fn plain_binary_and_rename_records_are_read_and_empty_output_is_nothing() {
        let output = [
            "3\t1\tsrc/a.ts",
            "-\t-\timg.png",
            "2\t0\t",
            "old.txt",
            "new.txt",
            "",
        ]
        .join("\0");
        assert_eq!(
            parse_numstat(&output).unwrap(),
            vec![
                entry("src/a.ts", None, 3, 1, false),
                entry("img.png", None, 0, 0, true),
                entry("new.txt", Some("old.txt"), 2, 0, false),
            ]
        );
        assert!(parse_numstat("").unwrap().is_empty());
    }

    #[test]
    fn unterminated_or_malformed_output_is_rejected_and_tabs_in_names_are_kept() {
        assert!(
            parse_numstat("1\t1\ta.txt")
                .unwrap_err()
                .contains("NUL-terminated")
        );
        assert!(
            parse_numstat("garbage\0")
                .unwrap_err()
                .contains("malformed numstat record")
        );
        assert!(
            parse_numstat("1\t0\t\0old.txt\0")
                .unwrap_err()
                .contains("rename")
        );
        assert!(
            parse_numstat("1\ta.txt\0")
                .unwrap_err()
                .contains("malformed numstat record")
        );
        let output = ["1\t0\ta\tb.txt", "2\t0\t", "old\tx", "new\ty", ""].join("\0");
        assert_eq!(
            parse_numstat(&output).unwrap(),
            vec![
                entry("a\tb.txt", None, 1, 0, false),
                entry("new\ty", Some("old\tx"), 2, 0, false)
            ]
        );
    }

    #[test]
    fn name_status_maps_each_changed_path_to_its_letter_and_rejects_truncated_output() {
        let output = [
            "A",
            "new.txt",
            "D",
            "gone.txt",
            "M",
            "a\tb.txt",
            "R087",
            "old.txt",
            "moved.txt",
            "T",
            "link",
            "",
        ]
        .join("\0");
        let statuses = parse_name_status(&output).unwrap();
        let mut pairs: Vec<(&str, &str)> = statuses
            .iter()
            .map(|(path, status)| (path.as_str(), status.as_str()))
            .collect();
        pairs.sort();
        assert_eq!(
            pairs,
            vec![
                ("a\tb.txt", "M"),
                ("gone.txt", "D"),
                ("link", "T"),
                ("moved.txt", "R"),
                ("new.txt", "A")
            ]
        );
        assert!(parse_name_status("").unwrap().is_empty());
        assert!(
            parse_name_status("M\0a.txt")
                .unwrap_err()
                .contains("NUL-terminated")
        );
        assert!(
            parse_name_status("R100\0old.txt\0")
                .unwrap_err()
                .contains("malformed name-status record")
        );
    }
}

#[cfg(unix)]
mod paths {
    use super::*;

    const CWD: &str = "/home/u/proj/pkg";
    const ROOT: &str = "/home/u/proj";
    const HOME: &str = "/home/u";

    #[test]
    fn display_paths_prefer_the_working_directory_then_the_repository_then_home_then_absolute() {
        let display = |path: &str, home: Option<&str>| {
            display_path_of(
                Path::new(path),
                Path::new(CWD),
                Path::new(ROOT),
                home.map(Path::new),
            )
        };
        assert_eq!(display("/home/u/proj/pkg/src/a.ts", Some(HOME)), "src/a.ts");
        assert_eq!(
            display("/home/u/proj/other/b.ts", Some(HOME)),
            "../other/b.ts"
        );
        assert_eq!(display("/home/u/.zshrc", Some(HOME)), "~/.zshrc");
        assert_eq!(display("/etc/hosts", Some(HOME)), "/etc/hosts");
        assert_eq!(display("/home/u/.zshrc", None), "/home/u/.zshrc");
    }

    #[test]
    fn durable_paths_are_relative_inside_the_working_directory_and_absolute_elsewhere() {
        assert_eq!(
            durable_path_of(Path::new("/home/u/proj/pkg/a.ts"), Path::new(CWD)),
            "a.ts"
        );
        assert_eq!(
            durable_path_of(Path::new("/home/u/proj/b.ts"), Path::new(CWD)),
            "/home/u/proj/b.ts"
        );
    }

    #[test]
    fn temporary_roots_match_raw_and_canonical_forms_and_keep_missing_candidates_lexical() {
        let roots = temporary_roots(&[PathBuf::from("/tmp"), std::env::temp_dir()]);
        assert!(roots.contains(&PathBuf::from("/tmp")));
        assert!(is_temporary_path(
            &std::env::temp_dir().join("scratch.txt"),
            &roots
        ));
        assert!(is_temporary_path(Path::new("/tmp/x"), &roots));
        assert!(!is_temporary_path(Path::new("/tmpfoo/x"), &roots));
        assert!(!is_temporary_path(Path::new("/home/u/x"), &roots));
        assert_eq!(
            temporary_roots(&[PathBuf::from("/definitely/missing/root")]),
            vec![PathBuf::from("/definitely/missing/root")]
        );
    }

    #[test]
    fn a_missing_file_resolves_through_its_nearest_existing_ancestor() {
        let (_dir, root) = temp_dir();
        let real = root.join("real");
        std::fs::create_dir_all(real.join("nested")).unwrap();
        std::os::unix::fs::symlink(&real, root.join("link")).unwrap();
        let link = root.join("link");
        assert_eq!(canonical_path(&link.join("nested")), real.join("nested"));
        assert_eq!(
            canonical_path(&link.join("nested").join("new.txt")),
            real.join("nested").join("new.txt")
        );
        assert_eq!(
            canonical_path(&link.join("missing").join("deeper").join("new.txt")),
            real.join("missing").join("deeper").join("new.txt")
        );
        // 根以外都不存在时原样保留
        assert_eq!(
            canonical_path(Path::new("/definitely/missing/root/file")),
            PathBuf::from("/definitely/missing/root/file")
        );
    }
}

mod snapshots {
    use super::*;

    fn init(dir: &Path) {
        git(dir, &["init", "-q", "-b", "main"]);
    }

    async fn locate(dir: &Path, store: &Path) -> GitWorkspace {
        locate_git_workspace(&default_runner(), dir, store)
            .await
            .unwrap()
            .expect("repository not located")
    }

    #[tokio::test]
    async fn a_repository_with_unmerged_index_entries_is_snapshotted_without_touching_that_index() {
        let (_dir, cwd) = temp_dir();
        let (_store, store) = temp_dir();
        init(&cwd);
        std::fs::write(cwd.join("f.txt"), "base\n").unwrap();
        git(&cwd, &["add", "-A"]);
        git(&cwd, &["commit", "-q", "-m", "base"]);
        git(&cwd, &["checkout", "-q", "-b", "side"]);
        std::fs::write(cwd.join("f.txt"), "side\n").unwrap();
        git(&cwd, &["commit", "-q", "-am", "side"]);
        git(&cwd, &["checkout", "-q", "main"]);
        std::fs::write(cwd.join("f.txt"), "main\n").unwrap();
        git(&cwd, &["commit", "-q", "-am", "main"]);
        assert!(!try_git(&cwd, &["merge", "side"]));
        assert!(git(&cwd, &["status", "--porcelain"]).contains("UU f.txt"));
        let workspace = locate(&cwd, &store).await;
        assert_eq!(workspace.root, cwd);
        let tree = snapshot_tree(&default_runner(), &workspace).await.unwrap();
        assert!(tree.len() >= 40 && tree.chars().all(|c| c.is_ascii_hexdigit()));
        assert!(git(&cwd, &["status", "--porcelain"]).contains("UU f.txt"));
    }

    #[tokio::test]
    async fn an_unwritable_or_undiffable_repository_fails_loudly() {
        let (_dir, cwd) = temp_dir();
        let (_store, store) = temp_dir();
        let runner = default_runner();
        assert!(
            locate_git_workspace(&runner, &cwd, &store)
                .await
                .unwrap()
                .is_none()
        );
        let broken = GitWorkspace {
            root: cwd.clone(),
            git_dir: cwd.join("missing"),
            scratch: cwd.clone(),
            snapshots: SnapshotObjects {
                git_dir: cwd.join("missing"),
                objects: cwd.to_string_lossy().into_owned(),
            },
            env: Vec::new(),
            excludes: Vec::new(),
        };
        assert!(
            snapshot_tree(&runner, &broken)
                .await
                .unwrap_err()
                .contains("git add in")
        );
        assert!(
            ignored_paths(&runner, &broken, &["x".into()])
                .await
                .unwrap_err()
                .contains("git check-ignore failed")
        );
        assert!(
            ignored_paths(&runner, &broken, &[])
                .await
                .unwrap()
                .is_empty()
        );
        git(&cwd, &["init", "-q"]);
        let workspace = locate(&cwd, &store).await;
        let missing = diff_trees(
            &runner,
            &workspace.snapshots,
            &"a".repeat(40),
            &"b".repeat(40),
        )
        .await;
        assert!(missing.unwrap_err().contains("git diff-tree failed"));
        let many: Vec<String> = (0..50).map(|index| format!("line {index}")).collect();
        std::fs::write(cwd.join("many.txt"), many.join("\n")).unwrap();
        let before = snapshot_tree(&runner, &workspace).await.unwrap();
        std::fs::write(cwd.join("many.txt"), "gone").unwrap();
        for index in 0..20 {
            std::fs::write(cwd.join(format!("file-{index}.txt")), "x\n").unwrap();
        }
        let after = snapshot_tree(&runner, &workspace).await.unwrap();
        let tiny = common::runner(Duration::from_secs(30), 16);
        assert!(
            diff_trees(&tiny, &workspace.snapshots, &before, &after)
                .await
                .unwrap_err()
                .contains("exceeded")
        );
        let entries = diff_trees(&runner, &workspace.snapshots, &before, &after)
            .await
            .unwrap();
        assert_eq!(entries.len(), 21);
        let status = |path: &str| {
            entries
                .iter()
                .find(|(entry, _)| entry.path == path)
                .map(|(_, status)| status.clone())
        };
        assert_eq!(status("many.txt").as_deref(), Some("M"));
        assert_eq!(status("file-0.txt").as_deref(), Some("A"));
    }

    #[tokio::test]
    async fn snapshots_stay_readable_from_session_storage_after_a_linked_worktree_is_removed() {
        let (_project_dir, project) = temp_dir();
        let (_worktrees, worktrees) = temp_dir();
        let (_store, store) = temp_dir();
        init(&project);
        std::fs::write(project.join("committed.txt"), "committed\n").unwrap();
        git(&project, &["add", "-A"]);
        git(&project, &["commit", "-q", "-m", "init"]);
        let worktree = worktrees.join("wt");
        git(
            &project,
            &[
                "worktree",
                "add",
                "-q",
                "-b",
                "task",
                &worktree.to_string_lossy(),
            ],
        );
        std::fs::write(worktree.join("new.txt"), "new\n").unwrap();
        let runner = default_runner();
        let workspace = locate(&worktree, &store).await;
        // linked worktree 的对象库是项目的共用对象库
        assert_eq!(
            dunce::canonicalize(&workspace.snapshots.objects).unwrap(),
            dunce::canonicalize(project.join(".git").join("objects")).unwrap()
        );
        let tree = snapshot_tree(&runner, &workspace).await.unwrap();
        git(
            &project,
            &["worktree", "remove", "--force", &worktree.to_string_lossy()],
        );
        let snapshots = workspace.snapshots.clone();
        for (path, text) in [("committed.txt", "committed\n"), ("new.txt", "new\n")] {
            let blob = tree_blob(&runner, &snapshots, &tree, path)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(
                blob_text(&runner, &snapshots, &blob.oid, 64).await.unwrap(),
                text
            );
        }
        // 仓库本身也删掉后，已提交的内容读不出来；快照新写的对象仍在存储里
        std::fs::remove_dir_all(&project).unwrap();
        assert!(
            tree_blob(&runner, &snapshots, &tree, "committed.txt")
                .await
                .unwrap_err()
                .contains("cannot read blob")
        );
        let created = tree_blob(&runner, &snapshots, &tree, "new.txt")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            blob_text(&runner, &snapshots, &created.oid, 64)
                .await
                .unwrap(),
            "new\n"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn an_unreadable_file_is_skipped_by_the_snapshot() {
        use std::os::unix::fs::PermissionsExt;
        let (_dir, cwd) = temp_dir();
        let (_store, store) = temp_dir();
        init(&cwd);
        std::fs::write(cwd.join("ok.txt"), "ok\n").unwrap();
        std::fs::write(cwd.join("locked.txt"), "locked\n").unwrap();
        std::fs::set_permissions(
            cwd.join("locked.txt"),
            std::fs::Permissions::from_mode(0o000),
        )
        .unwrap();
        let workspace = locate(&cwd, &store).await;
        let tree = snapshot_tree(&default_runner(), &workspace).await;
        std::fs::set_permissions(
            cwd.join("locked.txt"),
            std::fs::Permissions::from_mode(0o644),
        )
        .unwrap();
        assert!(tree.unwrap().len() >= 40);
    }

    #[tokio::test]
    async fn an_index_that_exists_but_cannot_be_copied_is_refused_and_an_unreadable_repository_is_reported()
     {
        let (_dir, cwd) = temp_dir();
        let (_store, store) = temp_dir();
        init(&cwd);
        std::fs::create_dir(cwd.join(".git").join("index")).unwrap();
        let workspace = locate(&cwd, &store).await;
        assert!(snapshot_tree(&default_runner(), &workspace).await.is_err());

        let (_other, other) = temp_dir();
        git(&other, &["init", "-q"]);
        let config = other.join(".git").join("config");
        let original = std::fs::read_to_string(&config).unwrap();
        std::fs::write(
            &config,
            original.replace(
                "repositoryformatversion = 0",
                "repositoryformatversion = 99",
            ),
        )
        .unwrap();
        let error = locate_git_workspace(&default_runner(), &other, &store)
            .await
            .unwrap_err();
        assert!(error.contains("git rev-parse failed"), "{error}");
        std::fs::write(&config, original).unwrap();
        let blocked = other.join("store-file");
        std::fs::write(&blocked, "not a directory").unwrap();
        assert!(
            locate_git_workspace(&default_runner(), &other, &blocked)
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn blobs_are_found_by_literal_path_sized_and_read_and_trees_or_missing_paths_are_none() {
        let (_dir, cwd) = temp_dir();
        let (_store, store) = temp_dir();
        init(&cwd);
        std::fs::create_dir(cwd.join("dir")).unwrap();
        std::fs::write(cwd.join("dir").join("inner.txt"), "inner\n").unwrap();
        std::fs::write(cwd.join("a[1].txt"), "bracket\n").unwrap();
        std::fs::write(cwd.join("a1.txt"), "plain\n").unwrap();
        let runner = default_runner();
        let workspace = locate(&cwd, &store).await;
        let tree = snapshot_tree(&runner, &workspace).await.unwrap();
        let bracket = tree_blob(&runner, &workspace.snapshots, &tree, "a[1].txt")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(bracket.oid, git(&cwd, &["hash-object", "a[1].txt"]).trim());
        assert_eq!(bracket.size, 8);
        assert_eq!(
            blob_text(&runner, &workspace.snapshots, &bracket.oid, 64)
                .await
                .unwrap(),
            "bracket\n"
        );
        assert_eq!(
            tree_blob(&runner, &workspace.snapshots, &tree, "dir")
                .await
                .unwrap(),
            None
        );
        assert_eq!(
            tree_blob(&runner, &workspace.snapshots, &tree, "missing.txt")
                .await
                .unwrap(),
            None
        );
        assert_eq!(
            tree_blob(&runner, &workspace.snapshots, &tree, "dir/inner.txt")
                .await
                .unwrap()
                .unwrap()
                .size,
            6
        );
    }
}
