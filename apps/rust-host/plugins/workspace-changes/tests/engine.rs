//! 每轮改动的引擎（由 0.12 的 `compare.test.ts`、`capture.test.ts`、`numstat.test.ts`、`paths.test.ts` 翻译）。

mod common;

use std::time::Duration;

use common::temp_dir;
use ftai_plugin_workspace_changes::capture::{Capture, capture_file, same_capture};
use ftai_plugin_workspace_changes::compare::{Hunk, compare_text};
use ftai_plugin_workspace_changes::numstat::{NumstatEntry, parse_numstat};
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
}

#[cfg(unix)]
mod paths {
    use std::path::{Path, PathBuf};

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
