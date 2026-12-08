//! 动作之后的善后认得 FtAi。
//!
//! 现场：善后在盯前台时，用户从菜单栏托盘切到 FtAi，FtAi 被当成「跳上来的第三个应用」又被切走。
//! 改后：FtAi 到了前台不还、不回报、不结束盯守，也不占还的次数；FtAi 在前台期间目标或第三个应用跳上来，
//! 前台还给 FtAi。
//!
//! 善后的用例用正式包名 `tech.ft.ftai-desktop`：带不带 `--all-features`（开发版小程序）结果都一样。
//! 开发版 FtAi 的 Electron 包名 `com.github.Electron` 除了纯函数 `is_own_app`，另有按构建分开的两条善后用例：
//! 带 `dev-peer` 时当作 FtAi，不带时只是普通的第三个应用。
//!
//! 「没有 FtAi 时第三个应用照旧还回动作前的前台」由 `foreign_focus.rs` 已有用例覆盖，这里不重复。
//!
//! 用捏造的时刻驱动 `FocusGuard::observe_among`（启动盯守走 `observe`），不睡觉、不碰系统。托盘切过去的那一下不是
//! 「用户自己切」的信号（不是点在目标窗口或程序坞上，也没有松开 Cmd），所以默认 `user_switched` 为假；
//! 也没有别的对话在盯，`not_ours` 为假。「几个对话同时在盯」「用户带切换信号切到 FtAi」两组用例单独给真。

use cu_helper::focus_guard::{
    FocusGuard, FocusGuardPolicy, FocusObservation, FocusVerdict, FrontApp, is_own_app,
};
use cu_protocol::FocusStolen;
use std::time::{Duration, Instant};

const TARGET: &str = "com.example.target";
const TARGET_PID: i32 = 100;
/// 动作前用户的前台。
const USER_PID: i32 = 300;
/// 第三个应用：既不是目标，也不是 FtAi。
const BROWSER_PID: i32 = 400;
/// FtAi 正式版。
const FTAI: &str = "tech.ft.ftai-desktop";
const FTAI_PID: i32 = 900;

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

fn browser() -> FrontApp {
    app("com.google.Chrome", BROWSER_PID)
}

fn ftai() -> FrontApp {
    app(FTAI, FTAI_PID)
}

/// 一路善后：记下动作前的前台 `before`，最多还 `max_restores` 次。
fn aftercare(max_restores: u32, before: &FrontApp) -> (FocusGuard, Instant) {
    // 离开机时刻足够远，往后加几秒也不会超过时限。
    let start = Instant::now() + Duration::from_secs(10);
    let mut guard = FocusGuard::new(
        TARGET,
        FocusGuardPolicy { max_restores },
        start + Duration::from_secs(30),
    );
    guard.remember_front(before);
    (guard, start)
}

/// 看一眼前台：用户没有切换的信号，也没有别的对话在盯。
fn look(guard: &mut FocusGuard, at: Instant, front: &FrontApp) -> FocusVerdict {
    guard.observe_among(
        FocusObservation {
            now: at,
            front: Some(front),
            target_running: true,
        },
        false,
        false,
    )
}

// ---------- 善后：FtAi 到了前台 ----------

#[test]
fn 善后在盯时ftai到了前台_不还不回报不结束_一直在前台的每一眼都如此() {
    let (mut guard, start) = aftercare(5, &user());

    // 跨过 1 秒（`USER_ACTIVE_SECONDS`）多看几眼：FtAi 一直在前台。
    for offset in [100, 400, 1_200, 2_500] {
        assert_eq!(
            look(&mut guard, start + ms(offset), &ftai()),
            FocusVerdict::default(),
            "FtAi 在前台，开始后 {offset} 毫秒：不还、不回报、不结束"
        );
    }
}

#[test]
fn 动作前前台就是目标_之后ftai到了前台_不还不回报() {
    let (mut guard, start) = aftercare(5, &target());
    // 目标本来就在前台（已有用例锁过：不算被抢）。
    let _ = look(&mut guard, start + ms(100), &target());

    for offset in [500, 900, 2_000] {
        assert_eq!(
            look(&mut guard, start + ms(offset), &ftai()),
            FocusVerdict::default(),
            "FtAi 在前台，开始后 {offset} 毫秒：不还给目标、不回报、不结束"
        );
    }
}

// ---------- 善后：FtAi 在前台之后别的应用跳上来 ----------

#[test]
fn ftai在前台之后目标自己跳上来_还给ftai_回报目标被还回去() {
    let (mut guard, start) = aftercare(5, &user());
    let _ = look(&mut guard, start + ms(100), &ftai());
    let _ = look(&mut guard, start + ms(400), &ftai());

    let verdict = look(&mut guard, start + ms(700), &target());

    assert_eq!(
        verdict.restore_to,
        Some(FTAI_PID),
        "还给 FtAi，不还给动作前的前台"
    );
    assert_eq!(
        verdict.stolen,
        Some(FocusStolen {
            by: TARGET.to_string(),
            restored: true,
            other_app: false,
        }),
        "回报目标跳上来、已还回去"
    );
}

#[test]
fn ftai在前台期间第三个应用跳上来_还给ftai_不还给动作前的前台() {
    let (mut guard, start) = aftercare(5, &user());
    let _ = look(&mut guard, start + ms(100), &ftai());

    let verdict = look(&mut guard, start + ms(600), &browser());

    assert_eq!(verdict.restore_to, Some(FTAI_PID));
}

#[test]
fn ftai在前台不占还的次数_上限为一时看了几眼之后目标跳上来仍能还一次() {
    let (mut guard, start) = aftercare(1, &user());
    for offset in [100, 300, 600, 1_500] {
        let _ = look(&mut guard, start + ms(offset), &ftai());
    }

    let verdict = look(&mut guard, start + ms(1_800), &target());

    assert!(
        verdict.restore_to.is_some(),
        "唯一的一次还没被 FtAi 在前台占掉：{verdict:?}"
    );
    assert_eq!(
        verdict.stolen.as_ref().map(|stolen| stolen.restored),
        Some(true),
        "回报已还回去：{verdict:?}"
    );
}

// ---------- 善后：几个对话同时在盯、用户带切换信号切到 FtAi ----------

/// 看一眼前台，「用户自己切」的信号与「这一眼前台的应用归不归这一路管」由用例给。
fn look_among(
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

#[test]
fn 几个对话同时在盯_ftai到前台的那几眼不归这一路管_不还不回报不结束_之后目标跳上来还给ftai() {
    // 目标跳上来那一眼归不归这一路管都要还给 FtAi：最近动手的是别的对话时，这一路每一眼都不归它管。
    for not_ours_at_target in [true, false] {
        let (mut guard, start) = aftercare(5, &user());
        for offset in [100, 400, 1_500] {
            assert_eq!(
                look_among(&mut guard, start + ms(offset), &ftai(), false, true),
                FocusVerdict::default(),
                "FtAi 在前台、不归这一路管，开始后 {offset} 毫秒：不还、不回报、不结束"
            );
        }

        let verdict = look_among(
            &mut guard,
            start + ms(1_800),
            &target(),
            false,
            not_ours_at_target,
        );

        assert_eq!(
            verdict.restore_to,
            Some(FTAI_PID),
            "目标跳上来那一眼 not_ours={not_ours_at_target}：还给 FtAi，不还给动作前的前台"
        );
    }
}

#[test]
fn 用户带切换信号切到ftai_那一眼不还不回报也不结束盯守_之后目标跳上来还给ftai() {
    let (mut guard, start) = aftercare(5, &user());

    // 比如 Cmd-Tab 切过来：这一眼带着「用户自己切」的信号。
    assert_eq!(
        look_among(&mut guard, start + ms(300), &ftai(), true, false),
        FocusVerdict::default(),
        "FtAi 到前台的那一眼：不还、不回报、不结束盯守"
    );

    let verdict = look(&mut guard, start + ms(2_000), &target());

    assert_eq!(
        verdict.restore_to,
        Some(FTAI_PID),
        "盯守没结束，目标跳上来照样还，而且还给 FtAi"
    );
}

// ---------- 启动盯守：没记过动作前的前台 ----------

/// 一路启动盯守：不调 `remember_front`，最多还 5 次。
fn launch_watch() -> (FocusGuard, Instant) {
    // 离开机时刻足够远，往后加几秒也不会超过时限。
    let start = Instant::now() + Duration::from_secs(10);
    let guard = FocusGuard::new(
        TARGET,
        FocusGuardPolicy { max_restores: 5 },
        start + Duration::from_secs(30),
    );
    (guard, start)
}

/// 启动盯守看一眼前台：启动那一路用 `observe`，不看切换信号。
fn glance(guard: &mut FocusGuard, at: Instant, front: &FrontApp) -> FocusVerdict {
    guard.observe(FocusObservation {
        now: at,
        front: Some(front),
        target_running: true,
    })
}

#[test]
fn 启动盯守_ftai到过前台之后第三个应用跳上来_不还不回报() {
    let (mut guard, start) = launch_watch();
    let _ = glance(&mut guard, start + ms(100), &ftai());
    let _ = glance(&mut guard, start + ms(400), &ftai());

    // 启动盯守本来就不管第三个应用，FtAi 到过前台也不让它开始管。
    assert_eq!(
        glance(&mut guard, start + ms(800), &browser()),
        FocusVerdict::default(),
        "第三个应用跳上来：不还、不回报、不结束"
    );
}

#[test]
fn 启动盯守_ftai在前台之后目标跳上来_还给ftai() {
    let (mut guard, start) = launch_watch();
    let _ = glance(&mut guard, start + ms(100), &ftai());

    let verdict = glance(&mut guard, start + ms(600), &target());

    assert_eq!(verdict.restore_to, Some(FTAI_PID));
}

// ---------- 开发版 FtAi 的 Electron 包名：按小程序是不是开发版（dev-peer）分开 ----------

/// 开发版 FtAi（`pnpm dev:electron` 起的）用的 Electron 默认包名。
const ELECTRON: &str = "com.github.Electron";
const ELECTRON_PID: i32 = 950;

fn electron() -> FrontApp {
    app(ELECTRON, ELECTRON_PID)
}

#[cfg(feature = "dev-peer")]
#[test]
fn 开发版小程序_善后在盯时electron到了前台_当作ftai_不还不回报() {
    let (mut guard, start) = aftercare(5, &user());

    for offset in [100, 400, 1_200] {
        assert_eq!(
            look(&mut guard, start + ms(offset), &electron()),
            FocusVerdict::default(),
            "开发版 FtAi 在前台，开始后 {offset} 毫秒：不还、不回报、不结束"
        );
    }
}

#[cfg(not(feature = "dev-peer"))]
#[test]
fn 正式版小程序_善后在盯时electron跳上来_当作普通第三个应用还给动作前的前台() {
    let (mut guard, start) = aftercare(5, &user());

    let verdict = look(&mut guard, start + ms(300), &electron());

    assert_eq!(
        verdict.restore_to,
        Some(USER_PID),
        "正式版不认 Electron 是 FtAi：照常还回动作前的前台"
    );
}

// ---------- 纯函数：认 FtAi（is_own_app） ----------

#[test]
fn 认自己_正式版ftai的包名不分大小写_不论是不是开发版() {
    for bundle_id in [
        "tech.ft.ftai-desktop",
        "TECH.FT.FTAI-DESKTOP",
        "Tech.Ft.FtAi-Desktop",
    ] {
        for dev in [false, true] {
            assert!(is_own_app(bundle_id, dev), "{bundle_id} dev={dev}");
        }
    }
}

#[test]
fn 认自己_小程序自己的包名_不论是不是开发版() {
    for bundle_id in [
        "tech.ft.ftai-desktop.computer-use",
        "tech.ft.ftai-desktop.computer-use.dev",
    ] {
        for dev in [false, true] {
            assert!(is_own_app(bundle_id, dev), "{bundle_id} dev={dev}");
        }
    }
}

#[test]
fn 认自己_开发版ftai的electron包名_只在开发版时认() {
    assert!(is_own_app("com.github.Electron", true), "开发版认");
    assert!(!is_own_app("com.github.Electron", false), "正式版不认");
}

#[test]
fn 认自己_别的应用_一律不认() {
    for bundle_id in ["com.apple.TextEdit", "com.microsoft.VSCode"] {
        for dev in [false, true] {
            assert!(!is_own_app(bundle_id, dev), "{bundle_id} dev={dev}");
        }
    }
}
