//! 编号的失效判定：动作前核对编号指向的元素还是不是 `app.state` 当时那个。
//!
//! 核对规则：角色相同 + 位置误差不超过 2 点（不看标题）；底层说元素已失效也算过期。
//! 动作成功后同一窗口的编号表作废，别的窗口不受影响。

mod common;

use common::*;
use cu_helper::service::Service;
use cu_protocol::AppStateResult;
use serde_json::{Value, json};

fn service_of(windows: Vec<FakeWindow>) -> Service<FakeSystem> {
    service(FakeSystem::new().with_app(app(TEXTEDIT, "文本编辑", 501, windows)))
}

fn state_of(service: &Service<FakeSystem>, window_id: u32) -> AppStateResult {
    result_of(&call(
        service,
        "app.state",
        Some(json!({ "bundle_id": TEXTEDIT, "window_id": window_id })),
    ))
}

fn element_params(window_id: u32, element: u32) -> Value {
    json!({ "bundle_id": TEXTEDIT, "window_id": window_id, "element": element })
}

fn only_index(state: &AppStateResult) -> u32 {
    assert_eq!(
        state.elements.len(),
        1,
        "这棵树应当只有一个编号元素：{:?}",
        state.elements
    );
    state.elements[0].index
}

#[test]
fn 没先读编号表就动作报_no_state() {
    let service = service_of(vec![window(DOC_WINDOW, true, document_tree())]);

    let reply = call(&service, "app.click", Some(element_params(DOC_WINDOW, 1)));
    assert_eq!(business_code(&reply), "no_state", "{reply}");

    let reply = call(
        &service,
        "app.setValue",
        Some(json!({
            "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW,
            "element": 6, "value": "新内容"
        })),
    );
    assert_eq!(business_code(&reply), "no_state", "{reply}");
}

#[test]
fn 读完状态后元素挪出两点报_stale_element() {
    let save = button("保存").frame(150.0, 260.0, 80.0, 30.0).build();
    let service = service_of(vec![window(
        DOC_WINDOW,
        true,
        window_node().node(save.clone()).build(),
    )]);
    let index = only_index(&state_of(&service, DOC_WINDOW));

    // 界面重排，同一个元素挪了 5 点：编号已经指向别处。
    save.set_frame(155.0, 260.0, 80.0, 30.0);
    let reply = call(
        &service,
        "app.click",
        Some(element_params(DOC_WINDOW, index)),
    );
    assert_eq!(business_code(&reply), "stale_element", "{reply}");
    assert!(
        save.performed_actions().is_empty(),
        "过期的编号上不得执行动作"
    );
}

#[test]
fn 位置正好差两点还在容差内照常动作() {
    let save = button("保存").frame(150.0, 260.0, 80.0, 30.0).build();
    let service = service_of(vec![window(
        DOC_WINDOW,
        true,
        window_node().node(save.clone()).build(),
    )]);
    let index = only_index(&state_of(&service, DOC_WINDOW));

    // 容差是 2 点（含）：挪 2 点仍然算同一个元素。
    save.set_frame(152.0, 260.0, 80.0, 30.0);
    let reply = call(
        &service,
        "app.click",
        Some(element_params(DOC_WINDOW, index)),
    );
    assert!(reply.get("error").is_none(), "2 点以内不算失效：{reply}");
    assert_eq!(save.performed_actions(), ["AXPress"]);
}

#[test]
fn 同名同位置但角色变了报_stale_element() {
    let node = button("保存").frame(150.0, 260.0, 80.0, 30.0).build();
    let service = service_of(vec![window(
        DOC_WINDOW,
        true,
        window_node().node(node.clone()).build(),
    )]);
    let index = only_index(&state_of(&service, DOC_WINDOW));

    node.set_role("AXStaticText");
    let reply = call(
        &service,
        "app.click",
        Some(element_params(DOC_WINDOW, index)),
    );
    assert_eq!(business_code(&reply), "stale_element", "{reply}");
    assert!(node.performed_actions().is_empty());
}

#[test]
fn 标题变了不算失效() {
    let save = button("保存").frame(150.0, 260.0, 80.0, 30.0).build();
    let service = service_of(vec![window(
        DOC_WINDOW,
        true,
        window_node().node(save.clone()).build(),
    )]);
    let index = only_index(&state_of(&service, DOC_WINDOW));

    // 核对不看标题：按钮上的文字变了（比如变成「保存中…」）不算元素换了。
    save.set_title("保存中…");
    let reply = call(
        &service,
        "app.click",
        Some(element_params(DOC_WINDOW, index)),
    );
    assert!(reply.get("error").is_none(), "改标题不算失效：{reply}");
    assert_eq!(save.performed_actions(), ["AXPress"]);
}

#[test]
fn 动作成功后同一窗口的编号表作废() {
    let save = button("保存").frame(150.0, 260.0, 80.0, 30.0).build();
    let service = service_of(vec![window(
        DOC_WINDOW,
        true,
        window_node().node(save.clone()).build(),
    )]);
    let index = only_index(&state_of(&service, DOC_WINDOW));

    let reply = call(
        &service,
        "app.click",
        Some(element_params(DOC_WINDOW, index)),
    );
    assert!(reply.get("error").is_none(), "第一次点击应当成功：{reply}");

    // 动作之后界面可能整个变了，编号一律作废，哪怕元素看起来没动。
    let reply = call(
        &service,
        "app.click",
        Some(element_params(DOC_WINDOW, index)),
    );
    assert_eq!(business_code(&reply), "stale_element", "{reply}");
    assert_eq!(
        save.performed_actions(),
        ["AXPress"],
        "第二次不得真的再点一次"
    );
}

#[test]
fn 动作成功之后_find_报_stale_element_而不是_no_state() {
    // 为什么需要这条：动作之后表还在、只是快照作废了。模型要能区分
    // 「这张表过期了，重读 app.state 就行」（stale_element）与「从来没读过状态」
    // （no_state，属于没按流程走）。`app.find` 与动作读的是同一张表，
    // 不能因为快照被清空就退化成「没读过」。
    let save = button("保存").frame(150.0, 260.0, 80.0, 30.0).build();
    let service = service_of(vec![window(
        DOC_WINDOW,
        true,
        window_node().node(save.clone()).build(),
    )]);
    let index = only_index(&state_of(&service, DOC_WINDOW));

    let reply = call(
        &service,
        "app.click",
        Some(element_params(DOC_WINDOW, index)),
    );
    assert!(reply.get("error").is_none(), "第一次点击应当成功：{reply}");

    let reply = call(
        &service,
        "app.find",
        Some(json!({
            "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW, "text": "保存"
        })),
    );
    assert_eq!(business_code(&reply), "stale_element", "{reply}");
}

#[test]
fn 动作成功只作废这个窗口的编号表() {
    let a = button("保存").frame(150.0, 260.0, 80.0, 30.0).build();
    let b = button("关闭").frame(150.0, 260.0, 80.0, 30.0).build();
    let service = service_of(vec![
        window(DOC_WINDOW, true, window_node().node(a.clone()).build()),
        window(12, false, window_node().node(b.clone()).build()),
    ]);
    let index_a = only_index(&state_of(&service, DOC_WINDOW));
    let index_b = only_index(&state_of(&service, 12));

    let reply = call(
        &service,
        "app.click",
        Some(element_params(DOC_WINDOW, index_a)),
    );
    assert!(reply.get("error").is_none(), "{reply}");

    // 另一个窗口的编号表不受影响。
    let reply = call(&service, "app.click", Some(element_params(12, index_b)));
    assert!(
        reply.get("error").is_none(),
        "别的窗口的表不该被作废：{reply}"
    );
    assert_eq!(a.performed_actions(), ["AXPress"]);
    assert_eq!(b.performed_actions(), ["AXPress"]);
}

#[test]
fn 底层说元素已失效时报_stale_element() {
    let save = button("保存").frame(150.0, 260.0, 80.0, 30.0).build();
    let service = service_of(vec![window(
        DOC_WINDOW,
        true,
        window_node().node(save.clone()).build(),
    )]);
    let index = only_index(&state_of(&service, DOC_WINDOW));

    // 界面刷新后元素没了：读它的任何属性都回 INVALID_UI_ELEMENT 一类错误。
    save.set_invalid();
    let reply = call(
        &service,
        "app.click",
        Some(element_params(DOC_WINDOW, index)),
    );
    assert_eq!(business_code(&reply), "stale_element", "{reply}");
    assert!(save.performed_actions().is_empty());
}

#[test]
fn 动作之后按坐标点和往当前焦点打字不用重读状态() {
    // 为什么需要这条：两者都不靠编号。原来编号一作废就一律报过期，「点一下输入框再打字」每次都要多读一遍状态。
    let field = n("AXTextField")
        .value("")
        .focused()
        .settable()
        .frame(150.0, 260.0, 300.0, 30.0)
        .build();
    let save = button("保存").frame(150.0, 320.0, 80.0, 30.0).build();
    let service = service_of(vec![window(
        DOC_WINDOW,
        true,
        window_node().node(field).node(save).build(),
    )]);
    let save_index = state_of(&service, DOC_WINDOW)
        .elements
        .iter()
        .find(|element| element.role == "AXButton")
        .expect("读得到按钮")
        .index;
    let click = |params: Value| call(&service, "app.click", Some(params));
    let reply = click(element_params(DOC_WINDOW, save_index));
    assert!(reply.get("error").is_none(), "{reply}");

    let reply = click(json!({
        "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW, "point": { "x": 60.0, "y": 130.0 }
    }));
    assert!(reply.get("error").is_none(), "按坐标点：{reply}");
    let reply = call(
        &service,
        "app.typeText",
        Some(json!({ "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW, "text": "你好" })),
    );
    assert_eq!(wire(&reply)["value_after"], "你好", "{reply}");

    // 用编号的照旧要重读。
    let reply = click(element_params(DOC_WINDOW, save_index));
    assert_eq!(business_code(&reply), "stale_element", "{reply}");
}
