//! 动作后的等待与核对，以及动作的超时。
//!
//! 动作后固定等 0.5 秒再回读目标元素的值：变了就 `confirmed: true`；没变再等 0.5 秒重读一次，
//! 仍没变就 `confirmed: false`（不是错误）。请求总时长沿用 10 秒硬上限，各段等待截到剩余时间。

mod common;

use common::*;
use cu_helper::config::Limits;
use cu_helper::service::Service;
use cu_protocol::{ActionReport, AppStateResult, PeerCheck};
use serde_json::json;

fn service_with(limits: Limits, root: FakeNode) -> Service<FakeSystem> {
    Service::new(
        FakeSystem::new().with_app(app(
            TEXTEDIT,
            "文本编辑",
            501,
            vec![window(DOC_WINDOW, true, root)],
        )),
        limits,
        PeerCheck::SameUser,
    )
}

fn state_of(service: &Service<FakeSystem>) -> AppStateResult {
    result_of(&call(
        service,
        "app.state",
        Some(json!({ "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW })),
    ))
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

// ---------- 打字的核对 ----------
//
// 现在的核对拿「整个输入框的值」比「本次插入的文本」，追加场景两者永远不等，
// `confirmed` 恒为 false。实机上是「内容正确追加了，回报却说没确认到」。

fn type_text(service: &Service<FakeSystem>, index: u32, text: &str) -> ActionReport {
    let reply = call(
        service,
        "app.typeText",
        Some(json!({
            "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW,
            "element": index, "text": text
        })),
    );
    result_of(&reply)
}

#[test]
fn 打字追加在原内容后面_核对为真() {
    // 输入框里已有「第一批测试文字」，输入框把新文字接在后面。
    let field = n("AXTextField")
        .value("第一批测试文字")
        .settable()
        .appends_selected_text()
        .build();
    let service = service_with(test_limits(), window_node().node(field.clone()).build());
    let index = only_index(&state_of(&service));

    let report = type_text(&service, index, "第二批");
    assert!(
        report.confirmed,
        "内容确实追加进去了，核对应当为真：{report:?}"
    );
    assert_eq!(
        report.value_after.as_deref(),
        Some("第一批测试文字第二批"),
        "回读到的是整个输入框的内容"
    );
}

#[test]
fn 守卫_原有内容被覆盖_核对为假() {
    // 同样的输入，但原有内容被覆盖成了「第二批」：这不是追加成功。
    let field = n("AXTextField").value("第一批测试文字").settable().build();
    let service = service_with(test_limits(), window_node().node(field.clone()).build());
    let index = only_index(&state_of(&service));

    let reply = call(
        &service,
        "app.typeText",
        Some(json!({
            "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW,
            "element": index, "text": "第二批"
        })),
    );
    assert!(
        reply.get("error").is_none(),
        "动作已经做了，核对不上不是错误：{reply}"
    );
    let report: ActionReport = result_of(&reply);
    assert!(
        !report.confirmed,
        "原有内容被覆盖了，不能报确认：{report:?}"
    );
}
