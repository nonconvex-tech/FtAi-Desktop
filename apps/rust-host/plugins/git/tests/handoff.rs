//! 工作区交接：子模块状态的 porcelain 判定（由 0.12 的 `handoff.test.ts` 翻译）。

use ftai_plugin_git::worktree::handoff::porcelain_has_dirty_submodule;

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
