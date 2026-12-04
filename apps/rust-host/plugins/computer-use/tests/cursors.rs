//! 真实屏幕上的光标归谁：每个会话最多一个光标，记它属于哪一轮、停在哪个窗口。

use ftai_plugin_computer_use::cursors::CursorOwners;

#[test]
fn 别的会话显示到同一窗口_替掉原来的_原来的会话轮末不再发隐藏() {
    let mut owners = CursorOwners::new();
    assert!(owners.showed("s1", 1, 1).is_empty());
    assert!(owners.showed("s3", 1, 2).is_empty(), "别的窗口不替掉谁");

    assert_eq!(owners.showed("s2", 1, 1), vec!["s1".to_string()]);
    assert!(!owners.turn_over("s1", u64::MAX));
    assert!(owners.turn_over("s2", 1));
    assert!(owners.turn_over("s3", 1));
}

#[test]
fn 轮末只收不晚于那一轮的光标_收过一次不再发隐藏() {
    let mut owners = CursorOwners::new();
    owners.showed("s1", 3, 1);
    // 同一会话的下一轮又显示了一次：第 3 轮的轮末晚到，光标已经是第 4 轮的，不收。
    owners.showed("s1", 4, 1);
    assert!(!owners.turn_over("s1", 3));
    assert!(
        owners.turn_over("s1", 5),
        "更晚一轮的轮末也收早先轮次留下的"
    );
    assert!(!owners.turn_over("s1", 5));
}

#[test]
fn 窗口关掉只收停在它上面的会话_光标跟着会话换窗口() {
    let mut owners = CursorOwners::new();
    owners.showed("s1", 1, 1);
    owners.showed("s2", 1, 2);
    assert!(owners.showed("s1", 1, 3).is_empty(), "换窗口不算替掉自己");

    assert!(
        owners.window_closed(1).is_empty(),
        "s1 的光标已经不在窗口 1 上"
    );
    assert_eq!(owners.window_closed(2), vec!["s2".to_string()]);
    assert!(owners.turn_over("s1", 1));
}

#[test]
fn 清空_有光标时为真_之后再清为假() {
    let mut owners = CursorOwners::new();
    owners.showed("s1", 1, 1);
    owners.showed("s2", 1, 2);
    assert!(owners.clear());
    assert!(!owners.clear());
    assert!(!owners.turn_over("s1", 1));
}
