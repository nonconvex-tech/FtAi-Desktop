//! 全程只操作「天气」，跑完却打开了 Chrome。
//!
//! 11-13 的现场：模型对天气首页的警报横幅做了 AXPress，天气 App 把和风天气的预警网页
//! （`…?from=AppleWeatherService`）交给默认浏览器 Chrome 打开，Chrome 跳到了前台。
//! 善后原来只盯「目标自己跳上来」，别的应用抢了前台既不还，也不回报，模型不知道自己打开了浏览器。
//!
//! 改后的善后：动作之后，前台换成「既不是目标、也不是动作前用户的前台」的第三个应用，而用户没有
//! 自己切过去（判据同目标跳上来时的「用户自己切」），就把前台还给动作前的前台，并回报是哪个应用、标明是别的应用。
//! 动作之后有新应用启动（冷启动的浏览器几秒后才出窗口）时，善后延长到 `focus_watch_after_launch`。
//! 不限应用地还前台，参考的是 Codex、Claude 桌面端的做法。

mod common;

use common::*;
use cu_helper::config::Limits;
use cu_helper::focus_guard::{
    FocusGuard, FocusGuardPolicy, FocusObservation, FocusVerdict, FrontApp, GuardEnd, PointerOwner,
    SwitchSignals,
};
use cu_protocol::{ActionReport, FocusStolen};
use serde_json::json;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const TARGET: &str = "com.example.target";
const TARGET_PID: i32 = 100;
const EDITOR_PID: i32 = 200;
const BROWSER: &str = "com.google.Chrome";
const BROWSER_PID: i32 = 300;

fn ms(millis: u64) -> Duration {
    Duration::from_millis(millis)
}

/// 一个离开机时刻足够远的「现在」。
fn now() -> Instant {
    Instant::now() + Duration::from_secs(10)
}

fn target() -> FrontApp {
    FrontApp {
        pid: TARGET_PID,
        bundle_id: Some(TARGET.to_string()),
    }
}

fn editor() -> FrontApp {
    FrontApp {
        pid: EDITOR_PID,
        bundle_id: Some("com.example.editor".to_string()),
    }
}

fn browser() -> FrontApp {
    FrontApp {
        pid: BROWSER_PID,
        bundle_id: Some(BROWSER.to_string()),
    }
}

fn guard(max_restores: u32, until: Instant) -> FocusGuard {
    FocusGuard::new(TARGET, FocusGuardPolicy { max_restores }, until)
}

fn look(guard: &mut FocusGuard, at: Instant, front: &FrontApp, switched: bool) -> FocusVerdict {
    guard.observe_with_user(
        FocusObservation {
            now: at,
            front: Some(front),
            target_running: true,
        },
        switched,
    )
}

fn by_browser(restored: bool) -> Option<FocusStolen> {
    Some(FocusStolen {
        by: BROWSER.to_string(),
        restored,
        other_app: true,
    })
}

// ---------- 纯判断 ----------

#[test]
fn 善后时第三个应用跳上来_用户没切_还给动作前的前台并标明是别的应用() {
    let at = now();
    let mut guard = guard(5, at + Duration::from_secs(3));
    guard.remember_front(&editor());

    let verdict = look(&mut guard, at + ms(500), &browser(), false);

    assert_eq!(verdict.restore_to, Some(EDITOR_PID), "还给动作前的前台");
    assert_eq!(verdict.stolen, by_browser(true));
    assert_eq!(verdict.ended, None, "接着盯：浏览器可能还会再跳");
}

#[test]
fn 善后时用户自己切到第三个应用_不还不回报_之后不再管() {
    let at = now();
    let mut guard = guard(5, at + Duration::from_secs(3));
    guard.remember_front(&editor());

    let verdict = look(&mut guard, at + ms(500), &browser(), true);

    assert_eq!(verdict.restore_to, None, "不跟用户抢");
    assert_eq!(verdict.stolen, None);
    assert_eq!(verdict.ended, Some(GuardEnd::UserSwitched));
}

#[test]
fn 动作前前台就是目标_第三个应用跳上来_还给目标() {
    let at = now();
    let mut guard = guard(5, at + Duration::from_secs(3));
    guard.remember_front(&target());

    assert_eq!(
        look(&mut guard, at + ms(100), &target(), false),
        FocusVerdict::default(),
        "目标本来就在前台，不算被抢"
    );
    let verdict = look(&mut guard, at + ms(500), &browser(), false);

    assert_eq!(verdict.restore_to, Some(TARGET_PID));
    assert_eq!(verdict.stolen, by_browser(true));
}

#[test]
fn 前台一直是动作前的那个应用_什么都不做() {
    let at = now();
    let mut guard = guard(5, at + Duration::from_secs(3));
    guard.remember_front(&editor());

    assert_eq!(
        look(&mut guard, at + ms(500), &editor(), false),
        FocusVerdict::default()
    );
}

#[test]
fn 启动盯守没有记动作前的前台_别的应用在前台照旧不算被抢() {
    // 自动启动时的盯守（`launch_watch`）不调 `remember_front`：用户在启动期间切到别的应用是常事，
    // 那里只管目标自己跳上来，这条规则不变。
    let at = now();
    let mut guard = guard(5, at + Duration::from_secs(3));

    let verdict = guard.observe(FocusObservation {
        now: at + ms(500),
        front: Some(&browser()),
        target_running: true,
    });

    assert_eq!(verdict, FocusVerdict::default());
}

#[test]
fn 第三个应用反复跳_次数用完后回报没还回去并结束() {
    let at = now();
    let mut guard = guard(2, at + Duration::from_secs(3));
    guard.remember_front(&editor());

    for (i, offset) in [100, 300].into_iter().enumerate() {
        let verdict = look(&mut guard, at + ms(offset), &browser(), false);
        assert_eq!(verdict.restore_to, Some(EDITOR_PID), "第 {} 次照还", i + 1);
        // 还回去之后前台回到编辑器，浏览器下一次再跳。
        assert_eq!(
            look(&mut guard, at + ms(offset + 50), &editor(), false),
            FocusVerdict::default()
        );
    }
    let verdict = look(&mut guard, at + ms(500), &browser(), false);

    assert_eq!(verdict.restore_to, None);
    assert_eq!(verdict.stolen, by_browser(false));
    assert_eq!(verdict.ended, Some(GuardEnd::GaveUp));
}

#[test]
fn 目标自己跳上来时照旧回报_不标成别的应用() {
    let at = now();
    let mut guard = guard(5, at + Duration::from_secs(3));
    guard.remember_front(&editor());

    let verdict = look(&mut guard, at + ms(500), &target(), false);

    assert_eq!(verdict.restore_to, Some(EDITOR_PID));
    assert_eq!(
        verdict.stolen,
        Some(FocusStolen {
            by: TARGET.to_string(),
            restored: true,
            other_app: false,
        })
    );
}

#[test]
fn 延长之后_原时限过了的第三个应用跳上来也还() {
    let at = now();
    let mut guard = guard(5, at + Duration::from_secs(3));
    guard.remember_front(&editor());

    guard.extend_to(at + Duration::from_secs(10));
    let verdict = look(&mut guard, at + Duration::from_secs(6), &browser(), false);

    assert_eq!(verdict.restore_to, Some(EDITOR_PID));
}

#[test]
fn 延长只能往后_不会把时限提前() {
    let at = now();
    let mut guard = guard(5, at + Duration::from_secs(3));
    guard.remember_front(&editor());

    guard.extend_to(at + Duration::from_secs(1));
    let verdict = look(&mut guard, at + Duration::from_secs(2), &browser(), false);

    assert_eq!(verdict.restore_to, Some(EDITOR_PID), "3 秒的原时限还在");
}

// ---------- 接上平台之后（假系统） ----------

fn canvas() -> NodeBuilder {
    n("AXGroup")
        .description("画布")
        .frame(150.0, 260.0, 400.0, 300.0)
}

/// 文本编辑在备忘录后面，另有一个浏览器：`running` 为真时一开始就在运行，否则要等有人启动它。
fn with_browser(running: bool) -> FakeSystem {
    let system = textedit_behind_notes(window_node().child(canvas()).build());
    if running {
        system.with_app(app(BROWSER, "Google Chrome", BROWSER_PID, Vec::new()))
    } else {
        system.with_app(launchable_app(
            BROWSER,
            "Google Chrome",
            BROWSER_PID,
            Vec::new(),
            Some(Duration::ZERO),
        ))
    }
}

/// 短时限，测试不用真等 3 秒、10 秒。
fn limits() -> Limits {
    Limits {
        focus_watch_after_action: ms(300),
        focus_watch_after_launch: ms(1500),
        ..test_limits()
    }
}

fn click_canvas(service: &cu_helper::service::Service<FakeSystem>) -> ActionReport {
    let _ = read_state(service);
    result_of(&act(
        service,
        "app.click",
        json!({ "point": { "x": 100.0, "y": 100.0 } }),
    ))
}

fn browser_jumps(front: &Arc<Mutex<Option<String>>>) {
    *front.lock().unwrap() = Some(BROWSER.to_string());
}

fn restored_to_notes(activated: &Arc<Mutex<Vec<i32>>>) -> bool {
    activated.lock().unwrap().contains(&NOTES_PID)
}

#[test]
fn 动作后已在运行的浏览器跳到前台_还给备忘录_下一次回报标明是别的应用() {
    let system = with_browser(true);
    let front = system.frontmost.clone();
    let activated = system.activated_pids.clone();
    let service = service_with_limits(system, limits());

    let _ = click_canvas(&service);
    browser_jumps(&front);

    assert!(
        wait_for(Duration::from_secs(1), || restored_to_notes(&activated)),
        "要把前台还给备忘录：{:?}",
        activated.lock().unwrap()
    );
    assert_eq!(read_state(&service).focus_stolen, by_browser(true));
    assert_eq!(read_state(&service).focus_stolen, None, "只报一次");
}

#[test]
fn 动作后新启动的浏览器过了原时限才跳上来_也还回去() {
    let system = with_browser(false);
    let front = system.frontmost.clone();
    let activated = system.activated_pids.clone();
    let launched = system.launched.clone();
    let service = service_with_limits(system, limits());

    let _ = click_canvas(&service);
    // 天气 App 把网页交给浏览器：浏览器进程在动作之后才出现，窗口过一阵才跳到前台。
    std::thread::sleep(ms(100));
    launched.lock().unwrap().insert(BROWSER_PID, Instant::now());
    std::thread::sleep(ms(600));
    browser_jumps(&front);

    assert!(
        wait_for(Duration::from_secs(1), || restored_to_notes(&activated)),
        "原时限 300 毫秒已过，但有新应用启动，善后应当延长：{:?}",
        activated.lock().unwrap()
    );
    assert_eq!(read_state(&service).focus_stolen, by_browser(true));
}

#[test]
fn 没有新应用启动_过了原时限才跳上来的浏览器不管() {
    let system = with_browser(true);
    let front = system.frontmost.clone();
    let activated = system.activated_pids.clone();
    let service = service_with_limits(system, limits());

    let _ = click_canvas(&service);
    std::thread::sleep(ms(700));
    browser_jumps(&front);
    std::thread::sleep(ms(400));

    assert!(
        !restored_to_notes(&activated),
        "没有新应用启动就不延长：{:?}",
        activated.lock().unwrap()
    );
    assert_eq!(read_state(&service).focus_stolen, None);
}

#[test]
fn 用户点了浏览器的窗口切过去_不还不回报() {
    let system = with_browser(true);
    let front = system.frontmost.clone();
    let activated = system.activated_pids.clone();
    let signals = system.switch_signals.clone();
    let service = service_with_limits(system, limits());

    let _ = click_canvas(&service);
    *signals.lock().unwrap() = SwitchSignals {
        left_down: Some((Instant::now(), PointerOwner::App(BROWSER_PID))),
        cmd_up: None,
    };
    browser_jumps(&front);
    std::thread::sleep(ms(400));

    assert!(
        !restored_to_notes(&activated),
        "用户自己切的，不跟用户抢：{:?}",
        activated.lock().unwrap()
    );
    assert_eq!(read_state(&service).focus_stolen, None);
}

#[test]
fn 目标本来就在前台_动作后浏览器跳上来_还给目标() {
    let system = textedit_in_front(window_node().child(canvas()).build()).with_app(app(
        BROWSER,
        "Google Chrome",
        BROWSER_PID,
        Vec::new(),
    ));
    let front = system.frontmost.clone();
    let activated = system.activated_pids.clone();
    // 这里验的是还给谁，不验时限：用 3 秒的默认时限。300 毫秒的短时限只比轮询多两拍，
    // 下面先等 150 毫秒，CI 上调度一慢，浏览器跳上来时善后已经结束。
    let service = service(system);

    let _ = click_canvas(&service);
    std::thread::sleep(ms(150));
    assert!(
        activated.lock().unwrap().is_empty(),
        "目标留在前台是用户自己的状态，不算被抢：{:?}",
        activated.lock().unwrap()
    );
    browser_jumps(&front);

    assert!(
        wait_for(Duration::from_secs(1), || activated
            .lock()
            .unwrap()
            .contains(&TEXTEDIT_PID)),
        "要把前台还给本来就在前台的文本编辑：{:?}",
        activated.lock().unwrap()
    );
    assert_eq!(read_state(&service).focus_stolen, by_browser(true));
}

#[test]
fn 浏览器在动作执行期间启动_过了原时限才跳上来_也还回去() {
    // 实机（11-16）：文本编辑点链接时 AXPress 卡了 1.5 秒，等被打开的应用启动完才返回。
    // 「动作前有哪些应用在运行」要在动作开始前记，动作结束时才记的话，执行期间启动的应用已经在里面了。
    let link = n("AXLink")
        .title("Open Maps")
        .actions(&["AXPress"])
        .frame(150.0, 260.0, 80.0, 30.0)
        .delay(ms(200))
        .build();
    let system = textedit_behind_notes(window_node().node(link).build()).with_app(launchable_app(
        BROWSER,
        "Google Chrome",
        BROWSER_PID,
        Vec::new(),
        Some(Duration::ZERO),
    ));
    let front = system.frontmost.clone();
    let activated = system.activated_pids.clone();
    let launched = system.launched.clone();
    let service = service_with_limits(system, limits());
    let index = read_state(&service)
        .elements
        .iter()
        .find(|element| element.role == "AXLink")
        .expect("读得到链接")
        .index;

    let launcher = std::thread::spawn(move || {
        std::thread::sleep(ms(100));
        launched.lock().unwrap().insert(BROWSER_PID, Instant::now());
    });
    let reply = call(
        &service,
        "app.performAction",
        Some(json!({
            "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW,
            "element": index, "action": "AXPress"
        })),
    );
    launcher.join().unwrap();
    assert!(reply.get("result").is_some(), "{reply}");
    std::thread::sleep(ms(600));
    browser_jumps(&front);

    assert!(
        wait_for(Duration::from_secs(1), || restored_to_notes(&activated)),
        "浏览器是这次动作执行期间启动的，善后应当延长：{:?}",
        activated.lock().unwrap()
    );
    assert_eq!(read_state(&service).focus_stolen, by_browser(true));
}
