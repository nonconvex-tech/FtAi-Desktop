//! 自动短抢前台的前置条件、等待、顺序与安全上限。
//!
//! 「必须抢」的那一步用组合键（`cmd+a`，只能全局投递）和拖拽（真实光标）来触发：
//! 两者都不用先读编号表。用户的前台是备忘录，文本编辑在后台。
//!
//! 测不到的：真实激活与回读、暂扣与重放不丢键、SIGKILL 后键鼠恢复，都是实机项。

mod common;

use common::*;
use cu_helper::config::Limits;
use cu_helper::service::Service;
use cu_protocol::PermissionKind;
use serde_json::{Value, json};
use std::sync::Arc;
use std::time::{Duration, Instant};

fn select_all(service: &Service<FakeSystem>, extra: Value) -> Value {
    let mut params = json!({ "key": "a", "modifiers": ["cmd"] });
    if let (Some(params), Value::Object(extra)) = (params.as_object_mut(), extra) {
        params.extend(extra);
    }
    act(service, "app.pressKey", params)
}

fn drag(service: &Service<FakeSystem>, extra: Value) -> Value {
    let mut params = json!({
        "from": { "x": 10.0, "y": 20.0 },
        "to": { "x": 300.0, "y": 400.0 }
    });
    if let (Some(params), Value::Object(extra)) = (params.as_object_mut(), extra) {
        params.extend(extra);
    }
    act(service, "app.drag", params)
}

fn background() -> FakeSystem {
    textedit_behind_notes(window_node().build())
}

// ---------- 前置条件 ----------

#[test]
fn 必须抢但_foreground_没给或为_never_报_foreground_not_allowed_前台不动() {
    for extra in [json!({}), json!({ "foreground": "never" })] {
        let system = background();
        let events = system.events.clone();
        let globals = system.posted_global_keys.clone();
        let activated = system.activated_pids.clone();
        let service = common::service(system);

        let reply = select_all(&service, extra.clone());

        assert_eq!(
            business_code(&reply),
            "foreground_not_allowed",
            "{extra}：{reply}"
        );
        assert!(activated.lock().unwrap().is_empty(), "{extra}：前台不动");
        assert!(globals.lock().unwrap().is_empty(), "{extra}");
        assert!(
            grab_flow(&events).is_empty(),
            "{extra}：不暂扣：{:?}",
            grab_flow(&events)
        );
    }
}

#[test]
fn 系统在安全输入状态_报_secure_input_不抢() {
    let system = background().with_secure_input();
    let activated = system.activated_pids.clone();
    let holds = system.hold_log.clone();
    let dragged = system.dragged_mouse.clone();
    let service = common::service(system);

    let reply = drag(&service, json!({ "foreground": "auto" }));

    assert_eq!(business_code(&reply), "secure_input", "{reply}");
    assert!(activated.lock().unwrap().is_empty());
    assert!(holds.lock().unwrap().is_empty());
    assert!(dragged.lock().unwrap().is_empty());
}

#[test]
fn 目标窗口不在当前桌面_报_window_unavailable_不抢不切桌面() {
    let mut system = background();
    system.apps[0].windows[0].info.on_screen = false;
    let activated = system.activated_pids.clone();
    let holds = system.hold_log.clone();
    let globals = system.posted_global_keys.clone();
    let service = common::service(system);

    let reply = select_all(&service, json!({ "foreground": "auto" }));

    assert_eq!(business_code(&reply), "window_unavailable", "{reply}");
    assert!(
        activated.lock().unwrap().is_empty(),
        "激活会把用户带到别的桌面"
    );
    assert!(holds.lock().unwrap().is_empty());
    assert!(globals.lock().unwrap().is_empty());
}

#[test]
fn 缺输入监控权限_报_permission_missing_不抢() {
    // 没有输入监控就暂扣不了用户的键鼠：不能在用户手上抢前台。
    let system = background().without(PermissionKind::InputMonitoring);
    let activated = system.activated_pids.clone();
    let globals = system.posted_global_keys.clone();
    let service = common::service(system);

    let reply = select_all(&service, json!({ "foreground": "auto" }));

    assert_eq!(business_code(&reply), "permission_missing", "{reply}");
    assert_eq!(
        reply["error"]["data"]["permission"], "input_monitoring",
        "{reply}"
    );
    assert!(activated.lock().unwrap().is_empty());
    assert!(globals.lock().unwrap().is_empty());
}

#[test]
fn 缺输入监控权限时不等用户_立刻报_permission_missing() {
    // 前置条件 4（输入监控）排在第 5 条（等用户停下）之前：缺权限就不抢，也不该先让调用方
    // 陪着用户等上好几秒才报。用户一直在操作、等用户的上限放长到 2 秒，报错仍要立刻回来。
    let system = background()
        .without(PermissionKind::InputMonitoring)
        .with_idle(0.2);
    let activated = system.activated_pids.clone();
    let service = service_with_limits(
        system,
        Limits {
            user_wait: Duration::from_secs(2),
            ..test_limits()
        },
    );

    let started = Instant::now();
    let reply = select_all(&service, json!({ "foreground": "auto" }));
    let elapsed = started.elapsed();

    assert_eq!(business_code(&reply), "permission_missing", "{reply}");
    assert_eq!(
        reply["error"]["data"]["permission"], "input_monitoring",
        "{reply}"
    );
    assert!(
        elapsed < Duration::from_millis(500),
        "缺权限不用等用户：{elapsed:?}"
    );
    assert!(activated.lock().unwrap().is_empty());
}

// ---------- 等用户 ----------

fn waiting_limits(user_wait: Duration) -> Limits {
    Limits {
        user_wait,
        ..test_limits()
    }
}

#[test]
fn 用户一直在操作_等到上限报_user_active_不抢() {
    let system = background().with_idle(0.2);
    let activated = system.activated_pids.clone();
    let holds = system.hold_log.clone();
    let service = service_with_limits(system, waiting_limits(Duration::from_millis(500)));

    let started = Instant::now();
    let reply = select_all(&service, json!({ "foreground": "auto" }));
    let elapsed = started.elapsed();

    assert_eq!(business_code(&reply), "user_active", "{reply}");
    assert!(
        elapsed >= Duration::from_millis(450),
        "要等到上限：{elapsed:?}"
    );
    assert!(activated.lock().unwrap().is_empty());
    assert!(holds.lock().unwrap().is_empty());
}

#[test]
fn 用户停手了就做_回报等了多久() {
    let system = background().with_idle(0.2);
    let idle = system.idle.clone();
    let globals = system.posted_global_keys.clone();
    let service = service_with_limits(system, waiting_limits(Duration::from_secs(3)));

    let stopper = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(300));
        *idle.lock().unwrap() = f64::INFINITY;
    });
    let reply = select_all(&service, json!({ "foreground": "auto" }));
    stopper.join().unwrap();

    let result = wire(&reply);
    assert!(
        result["waited_ms"].as_u64().is_some_and(|ms| ms >= 200),
        "{reply}"
    );
    assert!(result["foreground_held_ms"].is_u64(), "{reply}");
    assert_eq!(globals.lock().unwrap().len(), 1);
}

#[test]
fn 前台应用开着菜单弹出框或在组字_等它结束再做() {
    let system = background();
    let busy = system.front_busy.clone();
    *busy.lock().unwrap() = true;
    let globals = system.posted_global_keys.clone();
    let service = service_with_limits(system, waiting_limits(Duration::from_secs(3)));

    let clearer = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(300));
        *busy.lock().unwrap() = false;
    });
    let reply = select_all(&service, json!({ "foreground": "auto" }));
    clearer.join().unwrap();

    assert!(
        wire(&reply)["waited_ms"]
            .as_u64()
            .is_some_and(|ms| ms >= 200),
        "{reply}"
    );
    assert_eq!(globals.lock().unwrap().len(), 1);
}

#[test]
fn 前台应用一直开着菜单_等到上限报_user_active() {
    let system = background();
    *system.front_busy.lock().unwrap() = true;
    let activated = system.activated_pids.clone();
    let service = service_with_limits(system, waiting_limits(Duration::from_millis(400)));

    let reply = select_all(&service, json!({ "foreground": "auto" }));

    assert_eq!(business_code(&reply), "user_active", "{reply}");
    assert!(activated.lock().unwrap().is_empty(), "不打断用户的菜单");
}

// ---------- 抢的过程 ----------

#[test]
fn 正常抢一次_顺序是暂扣_激活_投递_还前台_放回() {
    let system = background();
    let events = system.events.clone();
    let holding = system.holding.clone();
    let cursor = system.cursor.clone();
    let service = common::service(system);

    let reply = select_all(&service, json!({ "foreground": "auto" }));

    assert!(wire(&reply)["foreground_held_ms"].is_u64(), "{reply}");
    assert_eq!(
        grab_flow(&events),
        [
            "hold",
            "activate:501",
            "post_key_global:a+cmd",
            "activate:777",
            "release"
        ]
    );
    assert!(!*holding.lock().unwrap());
    assert_eq!(*cursor.lock().unwrap(), CURSOR_HOME, "光标在原位");
}

#[test]
fn 激活要回读几次才生效时照样算成功() {
    let system = background().activating_after_reads(3);
    let globals = system.posted_global_keys.clone();
    let service = common::service(system);

    let reply = select_all(&service, json!({ "foreground": "auto" }));

    assert!(wire(&reply)["foreground_held_ms"].is_u64(), "{reply}");
    assert_eq!(globals.lock().unwrap().len(), 1);
}

#[test]
fn 激活目标失败_报_activation_denied_暂扣已放开() {
    let system = background().rejecting_activation();
    let globals = system.posted_global_keys.clone();
    let holding = system.holding.clone();
    let holds = system.hold_log.clone();
    let front = system.frontmost.clone();
    let service = common::service(system);

    let started = Instant::now();
    let reply = select_all(&service, json!({ "foreground": "auto" }));
    let elapsed = started.elapsed();

    assert_eq!(business_code(&reply), "activation_denied", "{reply}");
    assert!(globals.lock().unwrap().is_empty(), "没激活成就不投");
    assert!(!*holding.lock().unwrap(), "暂扣要放开");
    assert!(
        holds
            .lock()
            .unwrap()
            .iter()
            .any(|(what, _)| *what == "release"),
        "{:?}",
        holds.lock().unwrap()
    );
    assert_eq!(
        FakeSystem::front_now(&front).as_deref(),
        Some(NOTES),
        "前台没动"
    );
    assert!(
        elapsed < Duration::from_secs(3),
        "等激活不能超过暂扣上限太多：{elapsed:?}"
    );
}

#[test]
fn 暂扣超过上限_强制放行还前台_报_foreground_timeout() {
    // 拖拽本身要 1.2 秒，暂扣上限设成 0.5 秒：到点就要放开，不等拖拽做完。
    let mut system = background();
    system.drag_delay = Duration::from_millis(1200);
    let holding = system.holding.clone();
    let holds = system.hold_log.clone();
    let activated = system.activated_pids.clone();
    let service = service_with_limits(
        system,
        Limits {
            foreground_hold: Duration::from_millis(500),
            ..test_limits()
        },
    );

    let reply = drag(&service, json!({ "foreground": "auto" }));

    assert_eq!(business_code(&reply), "foreground_timeout", "{reply}");
    assert!(!*holding.lock().unwrap());
    let log = holds.lock().unwrap().clone();
    let held = log
        .iter()
        .find(|(what, _)| *what == "hold")
        .map(|(_, at)| *at);
    let released = log
        .iter()
        .find(|(what, _)| *what == "release")
        .map(|(_, at)| *at);
    let (Some(held), Some(released)) = (held, released) else {
        panic!("要有暂扣与放开：{log:?}");
    };
    assert!(
        released.duration_since(held) <= Duration::from_millis(800),
        "到上限就放开，不等拖拽做完：{:?}",
        released.duration_since(held)
    );
    assert_eq!(
        activated.lock().unwrap().last().copied(),
        Some(NOTES_PID),
        "前台要还给用户"
    );
}

#[test]
fn 退出路径会立刻解除暂扣() {
    // SIGKILL 的情况是实机项；这里验正常退出（收尾）时不等串行锁就先放开暂扣。
    let mut system = background();
    system.drag_delay = Duration::from_millis(1500);
    let holding = system.holding.clone();
    let holds = system.hold_log.clone();
    let service = Arc::new(service_with_limits(
        system,
        Limits {
            foreground_hold: Duration::from_secs(5),
            ..test_limits()
        },
    ));

    let worker = {
        let service = Arc::clone(&service);
        std::thread::spawn(move || drag(&service, json!({ "foreground": "auto" })))
    };
    assert!(
        wait_for(Duration::from_secs(1), || *holding.lock().unwrap()),
        "拖拽开始后应当在暂扣"
    );
    let exiting = Instant::now();
    service.cleanup();
    let _ = worker.join();

    let released = holds
        .lock()
        .unwrap()
        .iter()
        .find(|(what, _)| *what == "release")
        .map(|(_, at)| *at)
        .expect("要放开暂扣");
    assert!(
        released.duration_since(exiting) <= Duration::from_millis(300),
        "收尾要立刻放开，不等正在做的拖拽：{:?}",
        released.duration_since(exiting)
    );
}

#[test]
fn app_activate_已删除_按未知方法处理() {
    let service = service(background());
    let reply = call(
        &service,
        "app.activate",
        Some(json!({ "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW })),
    );
    assert_eq!(rpc_code(&reply), -32601, "{reply}");
}
