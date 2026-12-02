//! 托管 worktree 的命名与路径判定（由 0.12 的 `worktree.test.ts` 翻译）。

mod common;

use std::path::{Path, PathBuf};

use common::{s, temp_dir};
use ftai_plugin_git::worktree::fs::relative_inside;
use ftai_plugin_git::worktree::manager::{is_managed_worktree_name, sanitize_ref_name};
use ftai_plugin_git::worktree::snapshot::snapshot_reference;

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
