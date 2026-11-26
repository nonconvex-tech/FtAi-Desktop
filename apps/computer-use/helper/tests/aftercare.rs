//! 动作之后的善后。目标在动作结束后 3 秒内自己跳到前台，就还给最近在用的非目标应用，
//! 结果放进这个应用下一次 `app.state` 或动作回报（`focus_stolen`），只报一次。
//!
//! 「目标跳上来」用直接改假系统的前台来模拟。用户自己切的信号（左键按在目标窗口或程序坞上、
//! 松开 Cmd）由平台的输入监视给，这里直接写进假系统的 `switch_signals`。

mod common;

use common::*;
use cu_helper::config::Limits;
use cu_helper::focus_guard::{PointerOwner, SwitchSignals};
use cu_helper::service::Service;
use cu_protocol::{ActionReport, FocusStolen};
use serde_json::json;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

fn canvas() -> NodeBuilder {
    n("AXGroup")
        .description("画布")
        .frame(150.0, 260.0, 400.0, 300.0)
}

/// 在后台点一下画布（后台带 Cmd 的原始点击）。
fn click_canvas(service: &Service<FakeSystem>) -> ActionReport {
    let _ = read_state(service);
    result_of(&act(
        service,
        "app.click",
        json!({ "point": { "x": 100.0, "y": 100.0 } }),
    ))
}

/// 点一下画布，不先取状态：调用方自己保证编号表已经读过。
///
/// 被抢的结果是单槽、谁先到谁拿：要验「放进下一次动作回报」时，点之前不能夹一次 `app.state`，
/// 否则回报先被它拿走。
fn click_canvas_without_state(service: &Service<FakeSystem>) -> ActionReport {
    result_of(&act(
        service,
        "app.click",
        json!({ "point": { "x": 100.0, "y": 100.0 } }),
    ))
}

/// 目标自己跳到前台。
fn jump(front: &Arc<Mutex<Option<String>>>) {
    *front.lock().unwrap() = Some(TEXTEDIT.to_string());
}

fn restored_to_notes(activated: &Arc<Mutex<Vec<i32>>>) -> usize {
    activated
        .lock()
        .unwrap()
        .iter()
        .filter(|pid| **pid == NOTES_PID)
        .count()
}

fn stolen(restored: bool) -> Option<FocusStolen> {
    Some(FocusStolen {
        by: TEXTEDIT.to_string(),
        restored,
        other_app: false,
    })
}

#[test]
fn 动作后目标自己跳到前台_约_0_1_秒内还回去_下一次_app_state_回报一次() {
    let system = textedit_behind_notes(window_node().child(canvas()).build());
    let front = system.frontmost.clone();
    let activated = system.activated_pids.clone();
    let service = common::service(system);

    let _ = click_canvas(&service);
    let jumped = Instant::now();
    jump(&front);
    assert!(
        wait_for(Duration::from_secs(1), || restored_to_notes(&activated)
            == 1),
        "要把前台还给备忘录：{:?}",
        activated.lock().unwrap()
    );
    assert!(
        jumped.elapsed() < Duration::from_millis(500),
        "每 0.1 秒看一次，应当很快还回去：{:?}",
        jumped.elapsed()
    );

    assert_eq!(
        read_state(&service).focus_stolen,
        stolen(true),
        "下一次回报"
    );
    assert_eq!(read_state(&service).focus_stolen, None, "只报一次");
}

#[test]
fn 被抢的结果也放进下一次动作回报_只报一次() {
    let system = textedit_behind_notes(window_node().child(canvas()).build());
    let front = system.frontmost.clone();
    let activated = system.activated_pids.clone();
    let service = common::service(system);

    let _ = click_canvas(&service);
    // 先把下一次点击要用的编号表读好：还前台之后直接发点击，中间不夹 `app.state`，
    // 被抢的结果才会落进这次点击的回报。
    let _ = read_state(&service);
    jump(&front);
    assert!(wait_for(Duration::from_secs(1), || restored_to_notes(
        &activated
    ) == 1));

    let next = click_canvas_without_state(&service);
    assert_eq!(next.focus_stolen, stolen(true), "{next:?}");
    assert_eq!(read_state(&service).focus_stolen, None, "已经报过了");
}

#[test]
fn 盯守结束之后才跳_不管() {
    let system = textedit_behind_notes(window_node().child(canvas()).build());
    let front = system.frontmost.clone();
    let activated = system.activated_pids.clone();
    let service = service_with_limits(
        system,
        Limits {
            focus_watch_after_action: Duration::from_millis(300),
            ..test_limits()
        },
    );

    let _ = click_canvas(&service);
    std::thread::sleep(Duration::from_millis(700));
    jump(&front);
    std::thread::sleep(Duration::from_millis(400));

    assert_eq!(
        restored_to_notes(&activated),
        0,
        "{:?}",
        activated.lock().unwrap()
    );
    assert_eq!(read_state(&service).focus_stolen, None);
}

#[test]
fn 跳上来时用户正在打字移动鼠标或滚动_照样还() {
    // 用户刚操作过（最近 1 秒有输入），但没有「切应用」的信号。
    let system = textedit_behind_notes(window_node().child(canvas()).build()).with_idle(0.1);
    let front = system.frontmost.clone();
    let activated = system.activated_pids.clone();
    let service = common::service(system);

    let _ = click_canvas(&service);
    jump(&front);

    assert!(
        wait_for(Duration::from_secs(1), || restored_to_notes(&activated)
            == 1),
        "{:?}",
        activated.lock().unwrap()
    );
    assert_eq!(read_state(&service).focus_stolen, stolen(true));
}

#[test]
fn 用户点了目标窗口或程序坞或松开过_cmd_算自己切的_不还() {
    let cases = [
        (
            "左键按在目标窗口上",
            Some(PointerOwner::App(TEXTEDIT_PID)),
            false,
        ),
        ("左键按在程序坞上", Some(PointerOwner::Dock), false),
        ("松开过 Cmd", None, true),
    ];
    for (name, pointer, cmd) in cases {
        let system = textedit_behind_notes(window_node().child(canvas()).build());
        let front = system.frontmost.clone();
        let activated = system.activated_pids.clone();
        let signals = system.switch_signals.clone();
        let service = common::service(system);

        let _ = click_canvas(&service);
        let now = Instant::now();
        *signals.lock().unwrap() = SwitchSignals {
            left_down: pointer.map(|owner| (now, owner)),
            cmd_up: cmd.then_some(now),
        };
        jump(&front);
        std::thread::sleep(Duration::from_millis(500));

        assert_eq!(
            restored_to_notes(&activated),
            0,
            "{name}：用户自己切的，不还：{:?}",
            activated.lock().unwrap()
        );
        assert_eq!(
            read_state(&service).focus_stolen,
            None,
            "{name}：也不回报被抢"
        );
    }
}

#[test]
fn 左键按在别的应用上再被切到目标_照样还() {
    let system = textedit_behind_notes(window_node().child(canvas()).build());
    let front = system.frontmost.clone();
    let activated = system.activated_pids.clone();
    let signals = system.switch_signals.clone();
    let service = common::service(system);

    let _ = click_canvas(&service);
    *signals.lock().unwrap() = SwitchSignals {
        left_down: Some((Instant::now(), PointerOwner::App(NOTES_PID))),
        cmd_up: None,
    };
    jump(&front);

    assert!(
        wait_for(Duration::from_secs(1), || restored_to_notes(&activated)
            == 1),
        "{:?}",
        activated.lock().unwrap()
    );
}

#[test]
fn 同一个动作后反复跳_最多还_5_次_之后回报没还回去() {
    let system = textedit_behind_notes(window_node().child(canvas()).build());
    let front = system.frontmost.clone();
    let activated = system.activated_pids.clone();
    // 盯守时限只作兜底，放宽到等待上限：用例等的是「放弃」这个结果，不卡它落在哪个时刻。
    let service = service_with_limits(
        system,
        Limits {
            focus_watch_after_action: Duration::from_secs(20),
            ..test_limits()
        },
    );

    let _ = click_canvas(&service);
    // 目标一被还走就再跳上来，一直跳到盯守放弃。不按固定时长跳：假系统的「还」在下一次读前台时
    // 才生效，每还一次要盯守看两眼，还 5 次再放弃要看十来眼；CI 的 runner 是后台进程，sleep 会被
    // 系统拉长，固定时长里看不够眼数。
    let stop = Arc::new(AtomicBool::new(false));
    let jumper = {
        let (front, stop) = (Arc::clone(&front), Arc::clone(&stop));
        std::thread::spawn(move || {
            while !stop.load(Ordering::SeqCst) {
                jump(&front);
                std::thread::sleep(Duration::from_millis(20));
            }
        })
    };
    // 放弃时记下「没还回去」。之前每次还成的回报会被这里的轮询先取走，只认放弃的那一份。
    // 隔 50 毫秒取一次，不用 `wait_for`：`app.state` 每次建整份快照，取得太勤会和盯守线程抢 CPU。
    let deadline = Instant::now() + Duration::from_secs(20);
    let gave_up = loop {
        if read_state(&service).focus_stolen == stolen(false) {
            break true;
        }
        if Instant::now() >= deadline {
            break false;
        }
        std::thread::sleep(Duration::from_millis(50));
    };
    stop.store(true, Ordering::SeqCst);
    jumper.join().unwrap();

    assert!(gave_up, "没等到放弃：{:?}", activated.lock().unwrap());
    assert_eq!(
        restored_to_notes(&activated),
        5,
        "{:?}",
        activated.lock().unwrap()
    );
}

#[test]
fn 短抢前台时目标在前台_不算目标跳上来() {
    let system = textedit_behind_notes(window_node().build());
    let activated = system.activated_pids.clone();
    let service = common::service(system);

    let reply = act(
        &service,
        "app.pressKey",
        json!({ "key": "a", "modifiers": ["cmd"], "foreground": "auto" }),
    );
    let _ = wire(&reply);
    std::thread::sleep(Duration::from_millis(500));

    assert_eq!(
        *activated.lock().unwrap(),
        vec![TEXTEDIT_PID, NOTES_PID],
        "只有短抢自己的激活与还前台，善后不再多还一次"
    );
    assert_eq!(read_state(&service).focus_stolen, None);
}

#[test]
fn 目标本来就在前台_动作后不回报被抢() {
    let system = textedit_in_front(window_node().child(canvas()).build());
    let activated = system.activated_pids.clone();
    let service = common::service(system);

    let _ = click_canvas(&service);
    std::thread::sleep(Duration::from_millis(400));

    assert!(
        activated.lock().unwrap().is_empty(),
        "{:?}",
        activated.lock().unwrap()
    );
    assert_eq!(read_state(&service).focus_stolen, None);
}
