//! 真实屏幕上的光标按对话记账：一个对话最多一个光标、一个编号；一个窗口上只留一个光标。
//!
//! 编号的具体数值不锁，只看相同与不同；返回的编号列表不规定顺序，比较前排序。

use cu_helper::conversation::Conversation;
use cu_helper::cursor::{CursorSlot, Cursors};

fn alpha() -> Conversation {
    Conversation::named("conversation-alpha")
}

fn beta() -> Conversation {
    Conversation::named("conversation-beta")
}

fn sorted(mut slots: Vec<CursorSlot>) -> Vec<CursorSlot> {
    slots.sort();
    slots
}

#[test]
fn 同一个对话换到别的窗口_编号不变_旧窗口上不再记着它() {
    let mut cursors = Cursors::new();
    let (first, _) = cursors.show(&alpha(), 1);
    let (again, replaced) = cursors.show(&alpha(), 3);
    assert_eq!(again, first);
    assert!(replaced.is_empty(), "挪自己的光标不算替掉谁");
    assert!(cursors.window_closed(1).is_empty());
    assert_eq!(cursors.window_closed(3), vec![first]);
}

#[test]
fn 别的对话显示到同一窗口_替掉原来停在上面的光标() {
    let mut cursors = Cursors::new();
    let (a, _) = cursors.show(&alpha(), 1);
    let (b, replaced) = cursors.show(&beta(), 1);
    // 调用方按返回的列表收掉被替的光标，beta 的编号若与之相同，收掉的就是刚显示的那个。
    assert_ne!(b, a);
    assert_eq!(replaced, vec![a]);
    assert_eq!(cursors.hide(&alpha()), None);
    assert_eq!(cursors.hide(&beta()), Some(b));
}

#[test]
fn 收一个对话的_收关掉的窗口上的_全部收_别的对话的光标不受影响() {
    let mut cursors = Cursors::new();
    let (a, _) = cursors.show(&alpha(), 1);
    let (b, _) = cursors.show(&beta(), 2);
    let (anon, _) = cursors.show(&Conversation::anonymous(), 3);

    assert_eq!(cursors.hide(&alpha()), Some(a));
    assert_eq!(cursors.window_closed(2), vec![b]);
    assert_eq!(
        cursors.hide(&Conversation::anonymous()),
        Some(anon),
        "匿名对话也只收它自己的"
    );

    let (a, _) = cursors.show(&alpha(), 1);
    let (b, _) = cursors.show(&beta(), 2);
    assert_eq!(sorted(cursors.hide_all()), sorted(vec![a, b]));
    assert!(cursors.is_empty());
}

#[test]
fn 收掉之后再显示_编号与此刻别的对话不同() {
    let mut cursors = Cursors::new();
    cursors.show(&alpha(), 1);
    let (b, _) = cursors.show(&beta(), 2);
    cursors.hide(&alpha());
    let (again, _) = cursors.show(&alpha(), 3);
    assert_ne!(again, b);
}
