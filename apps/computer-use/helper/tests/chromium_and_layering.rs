//! 实机验收后查清根因的两处：
//!
//! - A：Chromium 内核的应用在后台时，应用级焦点读不到、写 AX 假成功、定向发键不插字、点击不更新
//!   选区。打字和无修饰键的按键直接短抢；焦点改认元素自报的 `AXFocused`；点完不再按「插入点没动」
//!   去重点。
//! - B：短抢时目标窗口升到最上层比前台切换晚、还前台后还要压一会儿。真实光标动作等落点上最上层
//!   是目标窗口再投；还前台后等它退下去再放回暂扣的输入。都以暂扣上限为界。
//!
//! 假系统里「Chromium 应用」就是标了 `with_chromium` 的文本编辑（包名不影响判断），网页元素用
//! `chromium_page` 标出后台时的那几种表现。用户的前台是备忘录，文本编辑在后台，除非用例另说。

mod common;

use common::*;
use cu_helper::config::Limits;
use cu_helper::service::Service;
use cu_helper::system::KeyName;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

type Front = Arc<Mutex<Option<String>>>;

/// Chromium 应用在后台：窗口 → `AXWebArea` → `build` 给出的网页元素。
fn chromium_behind_notes(build: impl FnOnce(&Front) -> FakeNode) -> FakeSystem {
    let system = FakeSystem::new();
    let front = system.frontmost.clone();
    let page = build(&front);
    system
        .with_app(app(
            TEXTEDIT,
            "网页应用",
            TEXTEDIT_PID,
            vec![window(
                DOC_WINDOW,
                true,
                window_node()
                    .child(n("AXWebArea").frame(100.0, 200.0, 800.0, 600.0).node(page))
                    .build(),
            )],
        ))
        .with_app(notes())
        .with_frontmost(NOTES)
        .with_chromium(TEXTEDIT_PID)
}

/// 网页里的输入框：DOM 焦点在它上面（自报 `AXFocused`），没有应用级焦点；值读得到（空串）。
fn web_input(front: &Front) -> NodeBuilder {
    n("AXTextArea")
        .value("")
        .self_focused()
        .settable()
        .frame(150.0, 260.0, 400.0, 120.0)
        .chromium_page(Arc::clone(front), TEXTEDIT)
}

fn type_text(service: &Service<FakeSystem>, extra: Value) -> Value {
    let mut params = json!({ "text": "你好" });
    if let (Some(params), Value::Object(extra)) = (params.as_object_mut(), extra) {
        params.extend(extra);
    }
    act(service, "app.typeText", params)
}

// ---------- A：Chromium 应用在后台 ----------

#[test]
fn a1_不给元素打字_认出自报焦点的输入框_直接短抢发键_不先写_ax_也不定向() {
    let mut input = None;
    let system = chromium_behind_notes(|front| {
        let node = web_input(front).build();
        input = Some(node.clone());
        node
    });
    let input = input.unwrap();
    let attempts = system.text_attempts.clone();
    let globals = system.global_texts.clone();
    let service = common::service(system);

    let _ = read_state(&service);
    let reply = type_text(&service, json!({ "foreground": "auto" }));

    let result = wire(&reply);
    assert_eq!(result["method"], "keyboard", "{reply}");
    assert!(result["foreground_held_ms"].is_u64(), "{reply}");
    assert!(input.written_selected_texts().is_empty(), "不先写 AX");
    assert!(input.written_values().is_empty(), "不先写 AX");
    assert!(
        {
            let tried = attempts.lock().unwrap().clone();
            tried
        }
        .is_empty(),
        "不定向发键"
    );
    assert_eq!(
        {
            let sent = globals.lock().unwrap().clone();
            sent
        },
        ["你好"]
    );
    assert_eq!(input.value_now().as_deref(), Some("你好"), "字进了输入框");
}

#[test]
fn a1_不给元素打字但这一轮不许抢_报_foreground_not_allowed() {
    let mut input = None;
    let system = chromium_behind_notes(|front| {
        let node = web_input(front).build();
        input = Some(node.clone());
        node
    });
    let input = input.unwrap();
    let globals = system.global_texts.clone();
    let service = common::service(system);

    let _ = read_state(&service);
    let reply = type_text(&service, json!({}));

    assert_eq!(business_code(&reply), "foreground_not_allowed", "{reply}");
    assert!(globals.lock().unwrap().is_empty());
    assert!(input.written_selected_texts().is_empty(), "不先写 AX");
}

#[test]
fn a2_给了元素打字_同样直接短抢_不报_element_not_actionable() {
    let mut input = None;
    let system = chromium_behind_notes(|front| {
        let node = web_input(front).build();
        input = Some(node.clone());
        node
    });
    let input = input.unwrap();
    let attempts = system.text_attempts.clone();
    let globals = system.global_texts.clone();
    let service = common::service(system);

    let index = index_by_role(&read_state(&service), "AXTextArea");
    let reply = type_text(&service, json!({ "element": index, "foreground": "auto" }));

    assert_eq!(wire(&reply)["method"], "keyboard", "{reply}");
    assert!(input.written_selected_texts().is_empty(), "不先写 AX");
    assert!(
        {
            let tried = attempts.lock().unwrap().clone();
            tried
        }
        .is_empty(),
        "不定向发键"
    );
    assert_eq!(
        {
            let sent = globals.lock().unwrap().clone();
            sent
        },
        ["你好"]
    );
}

#[test]
fn a3_无修饰键的按键_直接短抢全局投递_不定向() {
    let system = chromium_behind_notes(|front| web_input(front).build());
    let events = system.events.clone();
    let keys = system.posted_keys.clone();
    let service = common::service(system);

    let reply = act(
        &service,
        "app.pressKey",
        json!({ "key": "a", "foreground": "auto" }),
    );

    let _ = wire(&reply);
    assert!(
        {
            let directed = keys.lock().unwrap().clone();
            directed
        }
        .is_empty(),
        "不定向投递"
    );
    assert_eq!(
        grab_flow(&events),
        [
            "hold",
            "activate:501",
            "post_key_global:a",
            "activate:777",
            "release"
        ]
    );

    // 不许抢时如实报，不退成定向投递。
    let system = chromium_behind_notes(|front| web_input(front).build());
    let keys = system.posted_keys.clone();
    let service = common::service(system);
    let reply = act(&service, "app.pressKey", json!({ "key": "a" }));
    assert_eq!(business_code(&reply), "foreground_not_allowed", "{reply}");
    assert!(keys.lock().unwrap().is_empty());
}

#[test]
fn a4_短抢打字后值是空串且不随输入变化_回报未确认() {
    // VS Code 的隐藏输入框：值读得到（空串），打进去的字不留在它上面。
    let mut input = None;
    let system = chromium_behind_notes(|front| {
        let node = web_input(front).ignores_keyboard().build();
        input = Some(node.clone());
        node
    });
    let input = input.unwrap();
    let globals = system.global_texts.clone();
    let service = common::service(system);

    let index = index_by_role(&read_state(&service), "AXTextArea");
    let reply = type_text(&service, json!({ "element": index, "foreground": "auto" }));

    let result = wire(&reply);
    assert_eq!(result["method"], "keyboard", "{reply}");
    assert_eq!(
        result["confirmed"], false,
        "读不到变化就不能报已确认：{reply}"
    );
    assert_eq!(
        {
            let sent = globals.lock().unwrap().clone();
            sent
        },
        ["你好"]
    );
    assert_eq!(input.value_now().as_deref(), Some(""));
}

/// 网页里的单行输入框，窗口内 (50, 60) 起 200 × 30（屏幕 (150, 260)）。
fn web_field(front: &Front) -> FakeNode {
    n("AXTextField")
        .value("abc")
        .settable()
        .frame(150.0, 260.0, 200.0, 30.0)
        .caret(0)
        .caret_on_click(2)
        .chromium_page(Arc::clone(front), TEXTEDIT)
        .build()
}

#[test]
fn a5_带_cmd_点网页输入框后选区没变_不去短抢重点_不许抢时点击照常成功() {
    // Chromium 在后台不更新选区：「插入点没动」说明不了点没点中，不能拿它当重点的理由。
    for foreground in ["never", "auto"] {
        let system = chromium_behind_notes(web_field);
        let clicks = system.raw_clicks.clone();
        let activated = system.activated_pids.clone();
        let service = common::service(system);

        let _ = read_state(&service);
        let reply = act(
            &service,
            "app.click",
            json!({ "point": { "x": 100.0, "y": 70.0 }, "foreground": foreground }),
        );

        let result = wire(&reply);
        assert_eq!(result["method"], "raw_event", "{foreground}：{reply}");
        assert_eq!(
            result["press_carried_command"], true,
            "{foreground}：{reply}"
        );
        assert!(
            result.get("foreground_held_ms").is_none(),
            "{foreground}：不抢：{reply}"
        );
        assert_eq!(
            {
                let n = clicks.lock().unwrap().len();
                n
            },
            1,
            "{foreground}：只点后台那一下"
        );
        assert!(
            {
                let pids = activated.lock().unwrap().clone();
                pids
            }
            .is_empty(),
            "{foreground}：前台不动"
        );
    }
}

#[test]
fn a6_应用级焦点读不到时_编号表采信元素自报的焦点() {
    let system = chromium_behind_notes(|front| web_input(front).build());
    let service = common::service(system);

    let state = read_state(&service);

    let focused = state
        .focused
        .unwrap_or_else(|| panic!("要认出自报焦点的输入框：{:?}", state.elements));
    assert_eq!(focused.role, "AXTextArea");
}

#[test]
fn a6_守卫_应用级焦点读得到时以它为准_不采信每个格子的自报() {
    // 守现状：访达侧栏的每个格子都报自己有焦点，应用级焦点在文本框上，编号表以应用级为准。
    let root = window_node()
        .children(
            ["下载", "文稿", "桌面"]
                .map(|title| n("AXCell").title(title).actions(&["AXOpen"]).self_focused()),
        )
        .child(
            n("AXTextField")
                .title("搜索")
                .value("")
                .settable()
                .focused()
                .frame(600.0, 210.0, 200.0, 24.0),
        )
        .build();
    let service = common::service(textedit_behind_notes(root));

    let state = read_state(&service);

    let focused = state
        .focused
        .unwrap_or_else(|| panic!("要有焦点元素：{:?}", state.elements));
    assert_eq!(focused.role, "AXTextField", "{focused:?}");
}

#[test]
fn a7_守卫_chromium_应用就在前台时_打字照原路线先写_ax() {
    // 守现状：在前台时 Chromium 应用的 AX 写入是真的，照常 AX → 定向 → 短抢。
    let system = FakeSystem::new();
    let front = system.frontmost.clone();
    let input = n("AXTextArea")
        .value("abc")
        .focused()
        .self_focused()
        .settable()
        .appends_selected_text()
        .frame(150.0, 260.0, 400.0, 120.0)
        .chromium_page(front, TEXTEDIT)
        .build();
    let system = system
        .with_app(app(
            TEXTEDIT,
            "网页应用",
            TEXTEDIT_PID,
            vec![window(
                DOC_WINDOW,
                true,
                window_node().node(input.clone()).build(),
            )],
        ))
        .with_app(notes())
        .with_frontmost(TEXTEDIT)
        .with_chromium(TEXTEDIT_PID);
    let globals = system.global_texts.clone();
    let service = common::service(system);

    let index = index_by_role(&read_state(&service), "AXTextArea");
    let reply = type_text(&service, json!({ "element": index }));

    assert_eq!(wire(&reply)["method"], "ax_selected_text", "{reply}");
    assert_eq!(input.value_now().as_deref(), Some("abc你好"));
    assert!(globals.lock().unwrap().is_empty(), "不短抢");
}

// ---------- B：短抢时窗口层级 ----------

fn lagging(up: u64, down: u64) -> FakeSystem {
    textedit_behind_notes(window_node().build())
        .with_layer_lag(Duration::from_millis(up), Duration::from_millis(down))
}

fn drag(service: &Service<FakeSystem>) -> Value {
    act(
        service,
        "app.drag",
        json!({
            "from": { "x": 10.0, "y": 20.0 },
            "to": { "x": 300.0, "y": 400.0 },
            "foreground": "auto"
        }),
    )
}

#[test]
fn b1_拖拽_等落点上最上层变成目标窗口再投() {
    // 激活之后 150 毫秒目标窗口才升到最上层，之前落点上是用户的窗口。
    let system = lagging(150, 0);
    let tops = system.top_at_delivery.clone();
    let service = common::service(system);

    let reply = drag(&service);

    assert_eq!(wire(&reply)["method"], "mouse", "{reply}");
    assert_eq!(
        {
            let first = tops.lock().unwrap().first().copied();
            first
        },
        Some(Some(DOC_WINDOW)),
        "投递那一刻落点上最上层要是目标窗口"
    );
}

#[test]
fn b1_悬停_等落点上最上层变成目标窗口再投() {
    let system = lagging(150, 0);
    let tops = system.top_at_delivery.clone();
    let service = common::service(system);

    let reply = act(
        &service,
        "app.hover",
        json!({ "point": { "x": 100.0, "y": 100.0 }, "dwell_ms": 50, "foreground": "auto" }),
    );

    assert!(wire(&reply)["screenshot"].is_object(), "{reply}");
    assert_eq!(
        {
            let first = tops.lock().unwrap().first().copied();
            first
        },
        Some(Some(DOC_WINDOW)),
        "光标移过去那一刻落点上最上层要是目标窗口"
    );
}

#[test]
fn b1_全局滚轮_等落点上最上层变成目标窗口再投() {
    let area = n("AXScrollArea")
        .actions(&["AXScrollUpByPage", "AXScrollDownByPage"])
        .frame(150.0, 260.0, 400.0, 300.0)
        .build();
    let system = textedit_behind_notes(window_node().node(area).build())
        .with_raw_wheel_failure()
        .with_layer_lag(Duration::from_millis(150), Duration::ZERO);
    let tops = system.top_at_delivery.clone();
    let wheeled = system.wheeled.clone();
    let service = common::service(system);

    let index = index_by_role(&read_state(&service), "AXScrollArea");
    let reply = act(
        &service,
        "app.scroll",
        json!({ "element": index, "direction": "down", "foreground": "auto" }),
    );

    assert_eq!(wire(&reply)["method"], "mouse", "{reply}");
    assert_eq!(
        {
            let n = wheeled.lock().unwrap().len();
            n
        },
        1
    );
    assert_eq!(
        {
            let first = tops.lock().unwrap().first().copied();
            first
        },
        Some(Some(DOC_WINDOW)),
        "滚轮投出去那一刻落点上最上层要是目标窗口"
    );
}

#[test]
fn b3_还前台后等目标窗口退下去再放回暂扣的输入() {
    // 还前台之后目标窗口还压着 150 毫秒：早放的话用户的点击会落到目标窗口上。
    let system = lagging(0, 150);
    let holds = system.hold_log.clone();
    let times = system.activation_times.clone();
    let service = common::service(system);

    let reply = drag(&service);
    let _ = wire(&reply);

    let gave_back = times
        .lock()
        .unwrap()
        .iter()
        .rev()
        .find(|(pid, _)| *pid == NOTES_PID)
        .map(|(_, at)| *at)
        .expect("要还前台");
    let released = holds
        .lock()
        .unwrap()
        .iter()
        .find(|(what, _)| *what == "release")
        .map(|(_, at)| *at)
        .expect("要放开暂扣");
    assert!(
        released.duration_since(gave_back) >= Duration::from_millis(140),
        "目标窗口退下去之前不放回输入：还前台后 {:?} 就放了",
        released.duration_since(gave_back)
    );
}

#[test]
fn b3_目标窗口一直不退_以暂扣上限为界放回输入() {
    let system = lagging(0, 10_000);
    let holds = system.hold_log.clone();
    let holding = system.holding.clone();
    let service = service_with_limits(
        system,
        Limits {
            foreground_hold: Duration::from_millis(500),
            ..test_limits()
        },
    );

    let started = Instant::now();
    let _ = drag(&service);
    let elapsed = started.elapsed();

    assert!(!*holding.lock().unwrap(), "暂扣要放开");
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
        "不能等过暂扣上限：{:?}",
        released.duration_since(held)
    );
    assert!(elapsed < Duration::from_secs(2), "{elapsed:?}");
}

#[test]
fn b4_守卫_组合键与定向原始点击不等层级() {
    // 守现状：只有真实光标的动作等层级。层级滞后设得很长，这两种动作照样很快做完。
    let system = lagging(400, 400);
    let globals = system.posted_global_keys.clone();
    let service = common::service(system);
    let started = Instant::now();
    let reply = act(
        &service,
        "app.pressKey",
        json!({ "key": "a", "modifiers": ["cmd"], "foreground": "auto" }),
    );
    let _ = wire(&reply);
    assert!(
        started.elapsed() < Duration::from_millis(350),
        "组合键不等层级：{:?}",
        started.elapsed()
    );
    assert_eq!(
        {
            let sent = globals.lock().unwrap().clone();
            sent
        },
        vec![(
            KeyName::Char('a'),
            vec![cu_helper::system::KeyModifier::Cmd]
        )]
    );

    let save = button("保存").frame(150.0, 260.0, 80.0, 30.0).build();
    let system = textedit_behind_notes(window_node().node(save).build())
        .with_layer_lag(Duration::from_millis(400), Duration::from_millis(400));
    let clicks = system.raw_clicks.clone();
    let service = common::service(system);
    let index = index_by_role(&read_state(&service), "AXButton");
    let started = Instant::now();
    let reply = act(
        &service,
        "app.click",
        json!({ "element": index, "via": "foreground", "foreground": "auto" }),
    );
    let _ = wire(&reply);
    assert!(
        started.elapsed() < Duration::from_millis(350),
        "定向原始点击不等层级：{:?}",
        started.elapsed()
    );
    assert_eq!(
        {
            let n = clicks.lock().unwrap().len();
            n
        },
        1
    );
}
