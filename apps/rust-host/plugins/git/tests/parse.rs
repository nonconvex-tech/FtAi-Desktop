//! git 输出的解析（由 0.12 的 `parse.test.ts` 翻译，用例移植自 0.11 的 `git-utils/workspace`）。

use ftai_plugin_git::parse::{
    file_content, parse_checkout_blocked_files, parse_name_status, parse_porcelain_status,
    truncate_diff,
};
use ftai_plugin_git::paths::resolve;
use ftai_plugin_git::repo::resolve_inside_repo_root;
use ftai_plugin_git::types::{GitChangeEntry, GitComparisonEntry};

#[test]
fn porcelain_status_renames_carry_the_old_path_and_untracked_and_conflicts_are_flagged() {
    let entries = parse_porcelain_status(
        b"M  src/index.ts\0 R new.ts\0old.ts\0?? untracked.txt\0UU both.txt\0",
    );
    let entry = |path: &str, old_path: Option<&str>, index: &str, worktree: &str| GitChangeEntry {
        path: path.into(),
        old_path: old_path.map(Into::into),
        index_status: index.into(),
        worktree_status: worktree.into(),
        staged: index != " " && index != "?",
        unstaged: worktree != " " || index == "?",
        untracked: index == "?",
        conflicted: index == "U",
    };
    assert_eq!(
        entries,
        vec![
            entry("src/index.ts", None, "M", " "),
            entry("new.ts", Some("old.ts"), " ", "R"),
            entry("untracked.txt", None, "?", "?"),
            entry("both.txt", None, "U", "U"),
        ]
    );
}

#[test]
fn name_status_renames_have_the_old_and_new_paths() {
    let entry = |path: &str, old_path: Option<&str>, status: &str| GitComparisonEntry {
        path: path.into(),
        old_path: old_path.map(Into::into),
        status: status.into(),
    };
    assert_eq!(
        parse_name_status(b"M\0file1.txt\0R100\0old.txt\0new.txt\0D\0deleted.txt\0"),
        vec![
            entry("file1.txt", None, "M"),
            entry("new.txt", Some("old.txt"), "R"),
            entry("deleted.txt", None, "D"),
        ]
    );
}

#[test]
fn diff_truncation_lands_on_a_character_boundary() {
    assert_eq!(
        truncate_diff("hello world", 50),
        ("hello world".into(), false)
    );
    assert_eq!(truncate_diff(&"a".repeat(100), 50), ("a".repeat(50), true));
    // 「中」占 3 字节，上限落在字符中间时退到前一个边界
    assert_eq!(truncate_diff("中中", 4), ("中".into(), true));
}

#[test]
fn a_blocked_checkout_lists_the_indented_files_and_other_errors_list_none() {
    let stderr = "error: Your local changes to the following files would be overwritten by checkout:\n\tfile1.txt\n\tsrc/file2.ts\nPlease commit your changes or stash them before you switch branches.";
    assert_eq!(
        parse_checkout_blocked_files(stderr),
        vec!["file1.txt", "src/file2.ts"]
    );
    assert!(parse_checkout_blocked_files("error: pathspec 'x' did not match").is_empty());
}

#[test]
fn previewable_binaries_get_base64_other_binaries_only_exist_and_oversized_only_too_large() {
    let png = file_content("Logo.PNG", Some(&[0x89, 0x50, 0x4e, 0x47, 0]), 1024);
    assert_eq!(
        (png.mime_type.as_deref(), png.base64.as_deref(), png.text),
        (Some("image/png"), Some("iVBORwA="), None)
    );

    let binary = file_content("data.bin", Some(&[1, 0, 2]), 1024);
    assert_eq!(
        (binary.exists, binary.text, binary.base64),
        (true, None, None)
    );

    let large = file_content("notes.md", Some(b"12345"), 4);
    assert_eq!(
        (large.too_large, large.mime_type.as_deref()),
        (true, Some("text/markdown"))
    );

    // 只有前导点的文件名没有扩展名
    let missing = file_content(".md", None, 4);
    assert_eq!((missing.exists, missing.mime_type), (false, None));
}

#[test]
fn paths_inside_the_repository_cannot_escape_its_root() {
    let root = resolve(std::path::Path::new("/repo"));
    assert_eq!(
        resolve_inside_repo_root(&root, "src/../a.txt").unwrap(),
        root.join("a.txt")
    );
    // 以 `..` 开头的文件名不是上级目录
    assert_eq!(
        resolve_inside_repo_root(&root, "..notes").unwrap(),
        root.join("..notes")
    );
    let outside = resolve(std::path::Path::new("/etc/passwd"));
    for escape in ["../secret", &outside.to_string_lossy(), "src/../../x", "."] {
        let error = resolve_inside_repo_root(&root, escape).expect_err(escape);
        assert_eq!(error.code, "ftai-git/path-outside-repository", "{escape}");
    }
}
