//! 善后的两块纯判断：目标跳上来算不算用户自己切的，以及善后时认这个信号的盯前台。
//!
//! 用捏造的时刻驱动，不睡觉、不碰系统。「左键按下时光标下是谁」「Cmd 什么时候松开」由平台的
//! 输入监视给，这里只测拿到信号之后怎么判。输入监视能不能真的看到这两种信号是实机项。

use cu_helper::focus_guard::{
    FocusGuard, FocusGuardPolicy, FocusObservation, FocusVerdict, FrontApp, GuardEnd, PointerOwner,
    SwitchSignals, user_switched,
};
use cu_protocol::FocusStolen;
use std::time::{Duration, Instant};

const TARGET: &str = "com.example.target";
const TARGET_PID: i32 = 100;
const EDITOR_PID: i32 = 200;

fn ms(millis: u64) -> Duration {
    Duration::from_millis(millis)
}

/// 一个离开机时刻足够远的「现在」，往前减几秒不会下溢。
fn now() -> Instant {
    Instant::now() + Duration::from_secs(10)
}

fn left_down(at: Instant, owner: PointerOwner) -> SwitchSignals {
    SwitchSignals {
        left_down: Some((at, owner)),
        cmd_up: None,
    }
}

fn cmd_up(at: Instant) -> SwitchSignals {
    SwitchSignals {
        left_down: None,
        cmd_up: Some(at),
    }
}

// ---------- 算不算用户自己切的 ----------

#[test]
fn 一秒内左键按在目标窗口上_算用户自己切的() {
    let now = now();
    let signals = left_down(now - ms(300), PointerOwner::App(TARGET_PID));
    assert!(user_switched(&signals, TARGET_PID, now));
}

#[test]
fn 一秒内左键按在程序坞上_算用户自己切的() {
    // 点程序坞图标切过去：光标下是程序坞，不是目标的窗口。
    let now = now();
    let signals = left_down(now - ms(500), PointerOwner::Dock);
    assert!(user_switched(&signals, TARGET_PID, now));
}

#[test]
fn 一秒内松开过_cmd_算用户自己切的() {
    // Cmd-Tab 以松开 Cmd 收尾。
    let now = now();
    assert!(user_switched(&cmd_up(now - ms(200)), TARGET_PID, now));
}

#[test]
fn 左键按在别的应用或判断不了的地方_不算() {
    let now = now();
    let other = left_down(now - ms(300), PointerOwner::App(EDITOR_PID));
    assert!(
        !user_switched(&other, TARGET_PID, now),
        "按在别的应用的窗口上，不是切到目标"
    );
    let unknown = left_down(now - ms(300), PointerOwner::Unknown);
    assert!(
        !user_switched(&unknown, TARGET_PID, now),
        "判断不了光标下是谁就不算：宁可还回去"
    );
}

#[test]
fn 一秒以前的信号不算() {
    let now = now();
    let old_click = left_down(now - ms(1200), PointerOwner::App(TARGET_PID));
    assert!(!user_switched(&old_click, TARGET_PID, now));
    assert!(!user_switched(&cmd_up(now - ms(1500)), TARGET_PID, now));
}

#[test]
fn 没有信号不算_打字移动鼠标滚动都不记成信号() {
    // 输入监视只记左键按下与 Cmd 松开两种：打字、移动鼠标、滚动不会进 SwitchSignals。
    assert!(!user_switched(&SwitchSignals::default(), TARGET_PID, now()));
}

// ---------- 善后时的盯前台 ----------

fn target() -> FrontApp {
    FrontApp {
        pid: TARGET_PID,
        bundle_id: Some(TARGET.to_string()),
    }
}

fn editor() -> FrontApp {
    FrontApp {
        pid: EDITOR_PID,
        bundle_id: Some("com.apple.TextEdit".to_string()),
    }
}

struct Scene {
    start: Instant,
    guard: FocusGuard,
}

impl Scene {
    fn new(max_restores: u32) -> Scene {
        let start = Instant::now();
        Scene {
            start,
            guard: FocusGuard::new(
                TARGET,
                FocusGuardPolicy { max_restores },
                start + Duration::from_secs(3),
            ),
        }
    }

    fn at(&mut self, millis: u64, front: &FrontApp, user_switched: bool) -> FocusVerdict {
        self.guard.observe_with_user(
            FocusObservation {
                now: self.start + ms(millis),
                front: Some(front),
                target_running: true,
            },
            user_switched,
        )
    }
}

#[test]
fn 善后时用户自己切到目标_不还不回报_之后也不再管() {
    let mut scene = Scene::new(5);
    assert_eq!(scene.at(0, &editor(), false), FocusVerdict::default());

    let verdict = scene.at(100, &target(), true);
    assert_eq!(
        verdict,
        FocusVerdict {
            restore_to: None,
            stolen: None,
            ended: Some(GuardEnd::UserSwitched),
        },
        "用户自己切的：不还、不回报被抢、不再盯"
    );

    // 结束之后目标一直在前台也不再还。
    let later = scene.at(200, &target(), false);
    assert_eq!(later.restore_to, None, "{later:?}");
    assert_eq!(later.ended, Some(GuardEnd::UserSwitched), "{later:?}");
}

#[test]
fn 善后时没有用户信号_还给最近在用的非目标应用() {
    let mut scene = Scene::new(5);
    let _ = scene.at(0, &editor(), false);

    let verdict = scene.at(100, &target(), false);
    assert_eq!(
        verdict,
        FocusVerdict {
            restore_to: Some(EDITOR_PID),
            stolen: Some(FocusStolen {
                by: TARGET.to_string(),
                restored: true,
                other_app: false
            }),
            ended: None,
        }
    );
}

#[test]
fn 善后时还够次数之后_回报没还回去并结束() {
    let mut scene = Scene::new(2);
    let mut at = 0;
    for _ in 0..2 {
        let _ = scene.at(at, &editor(), false);
        let verdict = scene.at(at + 50, &target(), false);
        assert_eq!(verdict.restore_to, Some(EDITOR_PID), "{verdict:?}");
        at += 100;
    }
    let _ = scene.at(at, &editor(), false);
    let verdict = scene.at(at + 50, &target(), false);
    assert_eq!(verdict.restore_to, None, "用完次数就不还了：{verdict:?}");
    assert_eq!(
        verdict.stolen,
        Some(FocusStolen {
            by: TARGET.to_string(),
            restored: false,
            other_app: false
        })
    );
    assert_eq!(verdict.ended, Some(GuardEnd::GaveUp));
}
