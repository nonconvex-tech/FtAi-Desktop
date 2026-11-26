//! 打字与按键的三条路（AX → 定向发键 → 短抢前台），以及「字只进一遍」。
//!
//! 假系统里定向投递（`post_text`）的字落进焦点元素，全局投递（`post_text_global`）只在焦点元素
//! 所在的应用在前台时才落进去；两条都只在值读得到、没配 `ignores_keyboard` 时改值。
//! 用户的前台是备忘录，文本编辑在后台，除非用例另说。

mod common;

use common::*;
use cu_helper::config::Limits;
use cu_helper::service::Service;
use cu_helper::system::{AxError, KeyModifier, KeyName};
use serde_json::{Value, json};
use std::time::{Duration, Instant};

/// 有焦点的多行文本框，窗口内 (50, 60) 起。
fn field(value: &str) -> NodeBuilder {
    n("AXTextArea")
        .value(value)
        .focused()
        .frame(150.0, 260.0, 400.0, 120.0)
}

fn type_text(service: &Service<FakeSystem>, index: u32, extra: Value) -> Value {
    let mut params = json!({ "element": index, "text": "你好" });
    if let (Some(params), Value::Object(extra)) = (params.as_object_mut(), extra) {
        params.extend(extra);
    }
    act(service, "app.typeText", params)
}

fn press_key(service: &Service<FakeSystem>, key: &str, modifiers: &[&str], extra: Value) -> Value {
    let mut params = json!({ "key": key, "modifiers": modifiers });
    if let (Some(params), Value::Object(extra)) = (params.as_object_mut(), extra) {
        params.extend(extra);
    }
    act(service, "app.pressKey", params)
}

/// `flow` 里 `first` 出现在 `then` 之前（两个都要出现）。
fn in_order(flow: &[String], first: &str, then: &str) -> bool {
    let a = flow.iter().position(|event| event == first);
    let b = flow.iter().position(|event| event == then);
    matches!((a, b), (Some(a), Some(b)) if a < b)
}

#[test]
fn ax_写入后回读不一致_改走定向发键并回读_字只进一遍() {
    // AX 写入报成功、回读没变（ignore_writes）：改走定向发键，键盘的字落进去了。
    let node = field("abc").settable().ignore_writes().build();
    let system = textedit_behind_notes(window_node().node(node.clone()).build());
    let posted = system.posted_texts.clone();
    let globals = system.global_texts.clone();
    let activated = system.activated_pids.clone();
    let service = common::service(system);

    let index = index_by_role(&read_state(&service), "AXTextArea");
    let reply = type_text(&service, index, json!({}));

    let result = wire(&reply);
    assert_eq!(result["method"], "keyboard", "{reply}");
    assert_eq!(result["confirmed"], true, "定向发键之后回读到了：{reply}");
    assert_eq!(
        *posted.lock().unwrap(),
        vec![(TEXTEDIT_PID, "你好".to_string())]
    );
    assert_eq!(node.value_now().as_deref(), Some("abc你好"), "字只进一遍");
    assert!(globals.lock().unwrap().is_empty(), "不用短抢");
    assert!(activated.lock().unwrap().is_empty());
}

#[test]
fn ax_写入报错但随后落地_等_300_毫秒再读_已经写进去就不再发() {
    // AX 的返回码不可靠：报错，150 毫秒后字照样进去了。改走定向前要等一下再读一次。
    let node = field("abc")
        .late_selected_text(Duration::from_millis(150))
        .build();
    let system = textedit_behind_notes(window_node().node(node.clone()).build());
    let attempts = system.text_attempts.clone();
    let globals = system.global_texts.clone();
    let service = common::service(system);

    let index = index_by_role(&read_state(&service), "AXTextArea");
    let reply = type_text(&service, index, json!({ "foreground": "auto" }));

    let result = wire(&reply);
    assert_eq!(result["method"], "ax_selected_text", "{reply}");
    assert_eq!(result["confirmed"], true, "{reply}");
    assert!(
        attempts.lock().unwrap().is_empty(),
        "已经写进去了，定向发键一次都不许试：{:?}",
        attempts.lock().unwrap()
    );
    assert!(globals.lock().unwrap().is_empty());
    assert_eq!(node.value_now().as_deref(), Some("abc你好"), "字只进一遍");
}

/// AX 两条写路径都不行（AXSelectedText 失败、值不可写），值读得到。
fn unwritable(value: &str) -> NodeBuilder {
    field(value).selected_text_fails(AxError::Other(-25205))
}

#[test]
fn ax_和定向都失败_短抢前台发键_字只进一遍() {
    let node = unwritable("abc").build();
    let system =
        textedit_behind_notes(window_node().node(node.clone()).build()).with_post_text_failure();
    let attempts = system.text_attempts.clone();
    let globals = system.global_texts.clone();
    let events = system.events.clone();
    let activated = system.activated_pids.clone();
    let holding = system.holding.clone();
    let service = common::service(system);

    let index = index_by_role(&read_state(&service), "AXTextArea");
    let reply = type_text(&service, index, json!({ "foreground": "auto" }));

    let result = wire(&reply);
    assert_eq!(result["method"], "keyboard", "{reply}");
    assert_eq!(result["confirmed"], true, "{reply}");
    assert!(result["foreground_held_ms"].is_u64(), "{reply}");
    assert_eq!(
        *attempts.lock().unwrap(),
        vec![(TEXTEDIT_PID, "你好".to_string())],
        "定向先试过一次"
    );
    assert_eq!(*globals.lock().unwrap(), vec!["你好".to_string()]);
    assert_eq!(node.value_now().as_deref(), Some("abc你好"), "字只进一遍");
    let flow = grab_flow(&events);
    assert!(in_order(&flow, "hold", "activate:501"), "{flow:?}");
    assert!(
        in_order(&flow, "activate:501", "post_text_global:你好"),
        "{flow:?}"
    );
    assert!(
        in_order(&flow, "post_text_global:你好", "activate:777"),
        "{flow:?}"
    );
    assert!(in_order(&flow, "activate:777", "release"), "{flow:?}");
    assert_eq!(*activated.lock().unwrap(), vec![TEXTEDIT_PID, NOTES_PID]);
    assert!(!*holding.lock().unwrap());
}

#[test]
fn ax_和定向都失败但这一轮不许抢_报_foreground_not_allowed() {
    let node = unwritable("abc").build();
    let system =
        textedit_behind_notes(window_node().node(node.clone()).build()).with_post_text_failure();
    let globals = system.global_texts.clone();
    let activated = system.activated_pids.clone();
    let service = common::service(system);

    let index = index_by_role(&read_state(&service), "AXTextArea");
    let reply = type_text(&service, index, json!({}));

    assert_eq!(business_code(&reply), "foreground_not_allowed", "{reply}");
    assert!(globals.lock().unwrap().is_empty());
    assert!(activated.lock().unwrap().is_empty(), "前台不动");
    assert_eq!(node.value_now().as_deref(), Some("abc"));
}

#[test]
fn 读不到内容的目标_直接短抢前台发键_回报未确认() {
    // 读不到值（VS Code 这类）：没法回读，AX 与定向都不试，直接短抢。
    let node = n("AXTextArea")
        .focused()
        .settable()
        .frame(150.0, 260.0, 400.0, 120.0)
        .build();
    let system = textedit_behind_notes(window_node().node(node.clone()).build());
    let attempts = system.text_attempts.clone();
    let globals = system.global_texts.clone();
    let activated = system.activated_pids.clone();
    let service = common::service(system);

    let index = index_by_role(&read_state(&service), "AXTextArea");
    let reply = type_text(&service, index, json!({ "foreground": "auto" }));

    let result = wire(&reply);
    assert_eq!(result["method"], "keyboard", "{reply}");
    assert_eq!(result["confirmed"], false, "无法回读：{reply}");
    assert!(result["foreground_held_ms"].is_u64(), "{reply}");
    assert!(node.written_selected_texts().is_empty(), "不试 AX");
    assert!(node.written_values().is_empty(), "不试 AX");
    assert!(attempts.lock().unwrap().is_empty(), "不试定向");
    assert_eq!(
        *globals.lock().unwrap(),
        vec!["你好".to_string()],
        "只发一遍"
    );
    assert_eq!(*activated.lock().unwrap(), vec![TEXTEDIT_PID, NOTES_PID]);

    // 不许抢时如实报，一个字都不发。
    let node = n("AXTextArea")
        .focused()
        .settable()
        .frame(150.0, 260.0, 400.0, 120.0)
        .build();
    let system = textedit_behind_notes(window_node().node(node.clone()).build());
    let globals = system.global_texts.clone();
    let service = common::service(system);
    let index = index_by_role(&read_state(&service), "AXTextArea");
    let reply = type_text(&service, index, json!({}));
    assert_eq!(business_code(&reply), "foreground_not_allowed", "{reply}");
    assert!(globals.lock().unwrap().is_empty());
    assert!(node.written_selected_texts().is_empty());
}

#[test]
fn 定向发键前用户只在别处有输入_不再等全局安静_直接发() {
    // 让路对齐 Codex：定向发键不再等全局安静，只按「用户在不在操作这个应用」判
    // （见 `tests/yield_user.rs`）。用户一直在别处操作（`idle` 不变），等用户的上限放长到 3 秒：
    // 还按旧规矩等的实现会等满 3 秒再报 `user_active`。
    let node = unwritable("").build();
    let system = textedit_behind_notes(window_node().node(node.clone()).build()).with_idle(0.2);
    let posted = system.posted_texts.clone();
    let service = service_with_limits(
        system,
        Limits {
            user_wait: Duration::from_secs(3),
            ..test_limits()
        },
    );

    let index = index_by_role(&read_state(&service), "AXTextArea");
    let started = Instant::now();
    let reply = type_text(&service, index, json!({}));
    let elapsed = started.elapsed();

    let result = wire(&reply);
    assert_eq!(result["method"], "keyboard", "{reply}");
    assert!(result.get("waited_ms").is_none(), "不等用户：{reply}");
    assert!(
        elapsed < Duration::from_secs(2),
        "只有换路前的回读等待，不等用户：{elapsed:?}"
    );
    assert_eq!(
        *posted.lock().unwrap(),
        vec![(TEXTEDIT_PID, "你好".to_string())]
    );
}

#[test]
fn 无修饰键的按键_定向发不进去时走短抢() {
    let system = textedit_behind_notes(window_node().build()).with_directed_key_failure();
    let events = system.events.clone();
    let globals = system.posted_global_keys.clone();
    let service = common::service(system);

    let reply = press_key(&service, "a", &[], json!({ "foreground": "auto" }));

    let result = wire(&reply);
    assert_eq!(result["method"], "keyboard", "{reply}");
    assert!(result["foreground_held_ms"].is_u64(), "{reply}");
    assert_eq!(
        *globals.lock().unwrap(),
        vec![(KeyName::Char('a'), Vec::new())]
    );
    assert_eq!(
        grab_flow(&events),
        [
            "hold",
            "activate:501",
            "post_key_global:a",
            "activate:777",
            "release"
        ],
        "定向失败没留下流水；短抢的顺序是暂扣 → 激活 → 全局发键 → 还前台 → 放回"
    );

    // 不许抢时如实报。
    let system = textedit_behind_notes(window_node().build()).with_directed_key_failure();
    let globals = system.posted_global_keys.clone();
    let service = common::service(system);
    let reply = press_key(&service, "a", &[], json!({}));
    assert_eq!(business_code(&reply), "foreground_not_allowed", "{reply}");
    assert!(globals.lock().unwrap().is_empty());
}

#[test]
fn 组合键_短抢前台全局投递() {
    let system = textedit_behind_notes(window_node().build());
    let events = system.events.clone();
    let keys = system.posted_keys.clone();
    let service = common::service(system);

    let reply = press_key(&service, "a", &["cmd"], json!({ "foreground": "auto" }));

    let result = wire(&reply);
    assert_eq!(result["method"], "keyboard", "{reply}");
    assert!(result["foreground_held_ms"].is_u64(), "{reply}");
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
    assert!(keys.lock().unwrap().is_empty(), "组合键不走定向");
}

#[test]
fn 组合键_目标就在前台且用户没操作_直接全局投递_不抢不扣() {
    let system = textedit_in_front(window_node().build());
    let globals = system.posted_global_keys.clone();
    let activated = system.activated_pids.clone();
    let holds = system.hold_log.clone();
    let service = common::service(system);

    let reply = press_key(&service, "a", &["cmd"], json!({}));

    assert!(wire(&reply).get("foreground_held_ms").is_none(), "{reply}");
    assert_eq!(
        *globals.lock().unwrap(),
        vec![(KeyName::Char('a'), vec![KeyModifier::Cmd])]
    );
    assert!(activated.lock().unwrap().is_empty());
    assert!(holds.lock().unwrap().is_empty());
}

/// 「编辑 → 全选」，菜单项只有文本编辑在前台时才启用（后台应用的菜单项被系统置灰）。
fn menu_system() -> (FakeSystem, FakeNode) {
    let system = FakeSystem::new();
    let item = n("AXMenuItem")
        .title("全选")
        .actions(&["AXPress"])
        .enabled_only_in_front(system.frontmost.clone(), TEXTEDIT)
        .build();
    let bar = n("AXMenuBar")
        .child(
            n("AXMenuBarItem")
                .title("编辑")
                .child(n("AXMenu").node(item.clone())),
        )
        .build();
    let system = system
        .with_app(
            app(
                TEXTEDIT,
                "文本编辑",
                TEXTEDIT_PID,
                vec![window(DOC_WINDOW, true, window_node().build())],
            )
            .with_menu_bar(bar),
        )
        .with_app(notes())
        .with_frontmost(NOTES);
    (system, item)
}

#[test]
fn 菜单项被系统置灰_短抢前台后再按下() {
    let (system, item) = menu_system();
    let activated = system.activated_pids.clone();
    let holding = system.holding.clone();
    let service = common::service(system);

    let reply = act(
        &service,
        "app.menu",
        json!({ "path": ["编辑", "全选"], "foreground": "auto" }),
    );

    let result = wire(&reply);
    assert_eq!(result["method"], "ax_action", "{reply}");
    assert!(result["foreground_held_ms"].is_u64(), "{reply}");
    assert_eq!(item.performed_actions(), ["AXPress"]);
    assert_eq!(
        item.fronts_at_action(),
        [Some(TEXTEDIT.to_string())],
        "按下时目标在前台"
    );
    assert_eq!(*activated.lock().unwrap(), vec![TEXTEDIT_PID, NOTES_PID]);
    assert!(!*holding.lock().unwrap());
}

#[test]
fn 菜单项被系统置灰但这一轮不许抢_报_foreground_not_allowed() {
    let (system, item) = menu_system();
    let activated = system.activated_pids.clone();
    let service = common::service(system);

    let reply = act(&service, "app.menu", json!({ "path": ["编辑", "全选"] }));

    assert_eq!(business_code(&reply), "foreground_not_allowed", "{reply}");
    assert!(item.performed_actions().is_empty());
    assert!(activated.lock().unwrap().is_empty());
}
