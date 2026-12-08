//! 小程序回 `window_unavailable` 之后，宿主再问一次这个应用的窗口，据此判断窗口怎么了
//! （`window_fate`）、放不放本对话对它的占用（`releases_lock`）、给模型指哪条路（`next_step`）。
//!
//! 原来只分「不在了」与「还在」，最小化的窗口也被说成「已关或窗口号错了」，模型被误导去列窗口。
//! 列窗口失败用 `None` 传入，判「不知道」而不是 panic。

use cu_protocol::{Rect, WindowInfo};
use ftai_plugin_computer_use::window_fate::{WindowFate, WindowNextStep, window_fate};

/// 回 `window_unavailable` 的那个窗口。
const WINDOW: u32 = 4711;
/// 同一应用的另一个窗口。
const OTHER: u32 = 4712;

fn info(window_id: u32, minimized: bool, on_screen: bool) -> WindowInfo {
    WindowInfo {
        window_id,
        title: Some(format!("窗口 {window_id}")),
        main: true,
        focused: false,
        minimized,
        on_screen,
        frame: Rect {
            x: 100.0,
            y: 200.0,
            width: 800.0,
            height: 600.0,
        },
    }
}

// ---------- 判定 ----------

#[test]
fn 有这个窗口且最小化了_不论在不在屏上_判最小化() {
    for on_screen in [false, true] {
        let windows = [info(WINDOW, true, on_screen)];
        assert_eq!(
            window_fate(Some(&windows), WINDOW),
            WindowFate::Minimized,
            "on_screen={on_screen}"
        );
    }
}

#[test]
fn 列表里没有这个窗口号_判不在了() {
    let windows = [info(OTHER, false, true)];
    assert_eq!(window_fate(Some(&windows), WINDOW), WindowFate::Gone);
}

#[test]
fn 空列表_应用退出了_判不在了() {
    assert_eq!(window_fate(Some(&[]), WINDOW), WindowFate::Gone);
}

#[test]
fn 有这个窗口_没最小化_不在屏上_判不在屏上() {
    let windows = [info(WINDOW, false, false)];
    assert_eq!(window_fate(Some(&windows), WINDOW), WindowFate::OffScreen);
}

#[test]
fn 有这个窗口_没最小化_在屏上_判还在() {
    let windows = [info(WINDOW, false, true)];
    assert_eq!(window_fate(Some(&windows), WINDOW), WindowFate::Present);
}

#[test]
fn 没问到窗口列表_判不知道() {
    assert_eq!(window_fate(None, WINDOW), WindowFate::Unknown);
}

#[test]
fn 多个窗口时只看窗口号对得上的那个() {
    // 另一个窗口最小化、不在屏上，这个窗口好好的。
    let windows = [info(OTHER, true, false), info(WINDOW, false, true)];
    assert_eq!(
        window_fate(Some(&windows), WINDOW),
        WindowFate::Present,
        "别的窗口最小化不算"
    );
    // 反过来：另一个窗口好好的，这个窗口最小化了。
    let windows = [info(OTHER, false, true), info(WINDOW, true, true)];
    assert_eq!(
        window_fate(Some(&windows), WINDOW),
        WindowFate::Minimized,
        "别的窗口还在不算"
    );
}

// ---------- 放锁与下一步 ----------

#[test]
fn 放锁_只有不在了才放() {
    for (fate, releases) in [
        (WindowFate::Gone, true),
        (WindowFate::Minimized, false),
        (WindowFate::OffScreen, false),
        (WindowFate::Present, false),
        (WindowFate::Unknown, false),
    ] {
        assert_eq!(fate.releases_lock(), releases, "{fate:?}");
    }
}

#[test]
fn 下一步_最小化指去恢复窗口_其余指去列窗口() {
    for (fate, next) in [
        (WindowFate::Minimized, WindowNextStep::RestoreWindow),
        (WindowFate::Gone, WindowNextStep::ListWindows),
        (WindowFate::OffScreen, WindowNextStep::ListWindows),
        (WindowFate::Present, WindowNextStep::ListWindows),
        (WindowFate::Unknown, WindowNextStep::ListWindows),
    ] {
        assert_eq!(fate.next_step(), next, "{fate:?}");
    }
}
