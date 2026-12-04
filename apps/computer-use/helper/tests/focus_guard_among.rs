//! 几个对话的善后同时在盯（`FocusGuard::observe_among`）：放过不归这一路管的第三个应用期间，「用户自己切的」
//! 只在放过开始后的头 1 秒内认。之后用户在那个应用里松一下 Cmd（比如 Cmd+C）、点一下，都不结束这一路：
//! 结束了的话，它自己的目标再跳上来就没人还。
//!
//! 用捏造的时刻驱动，不睡觉、不碰系统；「用户切没切」由调用方算好传进来（算法见 `focus_guard_user.rs`）。

use cu_helper::focus_guard::{
    FocusGuard, FocusGuardPolicy, FocusObservation, FocusVerdict, FrontApp, GuardEnd,
};
use cu_protocol::FocusStolen;
use std::time::{Duration, Instant};

const TARGET: &str = "com.example.target";
const TARGET_PID: i32 = 100;
/// 动作前用户的前台。
const USER_PID: i32 = 300;
/// 不归这一路管的第三个应用。
const OTHER_PID: i32 = 400;

fn ms(millis: u64) -> Duration {
    Duration::from_millis(millis)
}

fn app(bundle_id: &str, pid: i32) -> FrontApp {
    FrontApp {
        pid,
        bundle_id: Some(bundle_id.to_string()),
    }
}

fn target() -> FrontApp {
    app(TARGET, TARGET_PID)
}

fn user() -> FrontApp {
    app("com.example.notes", USER_PID)
}

fn other() -> FrontApp {
    app("com.example.browser", OTHER_PID)
}

/// 一路善后：记下了动作前的前台；还的次数只给 1 次，第三个应用占了次数的话目标跳上来就还不了。
fn aftercare() -> (FocusGuard, Instant) {
    // 离开机时刻足够远，往后加几秒也不会超过时限。
    let start = Instant::now() + Duration::from_secs(10);
    let mut guard = FocusGuard::new(
        TARGET,
        FocusGuardPolicy { max_restores: 1 },
        start + Duration::from_secs(30),
    );
    guard.remember_front(&user());
    (guard, start)
}

fn look(
    guard: &mut FocusGuard,
    at: Instant,
    front: &FrontApp,
    user_switched: bool,
    not_ours: bool,
) -> FocusVerdict {
    guard.observe_among(
        FocusObservation {
            now: at,
            front: Some(front),
            target_running: true,
        },
        user_switched,
        not_ours,
    )
}

#[track_caller]
fn assert_passed(verdict: FocusVerdict, situation: &str) {
    assert_eq!(
        verdict,
        FocusVerdict::default(),
        "{situation}：放过它：不还、没有回报、不结束"
    );
}

#[track_caller]
fn assert_switched(verdict: FocusVerdict, situation: &str) {
    assert_eq!(
        verdict,
        FocusVerdict {
            ended: Some(GuardEnd::UserSwitched),
            ..FocusVerdict::default()
        },
        "{situation}：认作用户自己切的，结束这一路，不还"
    );
}

/// 目标此刻跳上来、用户没切：照常还给动作前的前台，回报被抢。
#[track_caller]
fn assert_target_restored(guard: &mut FocusGuard, at: Instant, situation: &str) {
    assert_eq!(
        look(guard, at, &target(), false, false),
        FocusVerdict {
            restore_to: Some(USER_PID),
            stolen: Some(FocusStolen {
                by: TARGET.to_string(),
                restored: true,
                other_app: false,
            }),
            ended: None,
        },
        "{situation}：之后目标跳上来照常还，放过期间没占还的次数"
    );
}

#[test]
fn 放过第三个应用的头一秒里用户切过去_结束这一路() {
    let (mut guard, start) = aftercare();
    assert_passed(look(&mut guard, start, &other(), false, true), "第一眼");
    assert_switched(
        look(&mut guard, start + ms(500), &other(), true, true),
        "放过开始后 0.5 秒",
    );
    assert_eq!(
        look(&mut guard, start + ms(700), &target(), false, false),
        FocusVerdict {
            ended: Some(GuardEnd::UserSwitched),
            ..FocusVerdict::default()
        },
        "结束了就不再管"
    );
}

#[test]
fn 放过第三个应用超过一秒之后用户有切换的信号_仍然放过_之后目标跳上来照常还() {
    let (mut guard, start) = aftercare();
    assert_passed(look(&mut guard, start, &other(), false, true), "第一眼");
    // 中间又看过一眼：起算的仍是第一次放过的那一眼。
    assert_passed(
        look(&mut guard, start + ms(800), &other(), false, true),
        "放过开始后 0.8 秒",
    );
    assert_passed(
        look(&mut guard, start + ms(1_500), &other(), true, true),
        "放过开始后 1.5 秒，用户在它里面松了一下 Cmd",
    );
    assert_target_restored(&mut guard, start + ms(1_700), "放过开始后 1.7 秒");
}

#[test]
fn 管它的那一路结束之后_超过一秒的切换信号也不结束_不还它_之后目标跳上来照常还() {
    let (mut guard, start) = aftercare();
    assert_passed(look(&mut guard, start, &other(), false, true), "第一眼");
    assert_passed(
        look(&mut guard, start + ms(1_500), &other(), true, false),
        "放过开始后 1.5 秒，管它的那一路已经结束",
    );
    assert_passed(
        look(&mut guard, start + ms(1_600), &other(), false, false),
        "它还在前台",
    );
    assert_target_restored(&mut guard, start + ms(1_800), "放过开始后 1.8 秒");
}

#[test]
fn 第三个应用离开前台又跳上来_重新起算_头一秒里用户切过去就结束() {
    let (mut guard, start) = aftercare();
    assert_passed(look(&mut guard, start, &other(), false, true), "第一眼");
    assert_passed(
        look(&mut guard, start + ms(1_200), &other(), false, true),
        "放过开始后 1.2 秒",
    );
    assert_passed(
        look(&mut guard, start + ms(1_400), &user(), false, false),
        "前台回到动作前的应用",
    );
    let again = start + ms(2_000);
    assert_passed(look(&mut guard, again, &other(), false, true), "又跳上来");
    assert_switched(
        look(&mut guard, again + ms(500), &other(), true, true),
        "又跳上来后 0.5 秒",
    );
}
