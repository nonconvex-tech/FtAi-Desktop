//! Chromium 内核的应用在后台时，应用级焦点读不到、写 AX 假成功、定向发键不插字。打字直接短抢，
//! 不许抢时如实报；焦点改认元素自报的 `AXFocused`。
//!
//! 假系统里「Chromium 应用」就是标了 `with_chromium` 的文本编辑（包名不影响判断），网页元素用
//! `chromium_page` 标出后台时的那几种表现。用户的前台是备忘录，文本编辑在后台，除非用例另说。

mod common;

use common::*;
use cu_helper::service::Service;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};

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
