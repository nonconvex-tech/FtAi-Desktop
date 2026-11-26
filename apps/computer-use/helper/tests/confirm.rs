//! 动作后的等待与核对，以及动作的超时。
//!
//! 动作后固定等 0.5 秒再回读目标元素的值：变了就 `confirmed: true`；没变再等 0.5 秒重读一次，
//! 仍没变就 `confirmed: false`（不是错误）。请求总时长沿用 10 秒硬上限，各段等待截到剩余时间。

mod common;

use common::*;
use cu_helper::config::Limits;
use cu_helper::service::Service;
use cu_protocol::{ActionReport, AppStateResult, HelloResult, PeerCheck};
use serde_json::json;
use std::time::{Duration, Instant};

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

fn set_value(service: &Service<FakeSystem>, index: u32, value: &str) -> serde_json::Value {
    call(
        service,
        "app.setValue",
        Some(json!({
            "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW,
            "element": index, "value": value, "allow_replace": true
        })),
    )
}

#[test]
fn 值变了_等半秒后核对为真() {
    let field = n("AXTextField").value("旧内容").settable().build();
    let service = service_with(test_limits(), window_node().node(field.clone()).build());
    let index = only_index(&state_of(&service));

    let started = Instant::now();
    let reply = set_value(&service, index, "新内容");
    let elapsed = started.elapsed();

    let report: cu_protocol::ActionReport = result_of(&reply);
    assert!(report.confirmed, "值确实变了，核对应当为真：{report:?}");
    assert_eq!(report.value_after.as_deref(), Some("新内容"));
    assert!(
        elapsed >= Duration::from_millis(450),
        "动作后要先等半秒再回读：{elapsed:?}"
    );
}

#[test]
fn 值没变_两次重读后核对为假但方法成功() {
    // 写进去不生效的元素：回读还是旧值。
    let field = n("AXTextField")
        .value("旧内容")
        .settable()
        .ignore_writes()
        .build();
    let service = service_with(test_limits(), window_node().node(field.clone()).build());
    let index = only_index(&state_of(&service));

    let started = Instant::now();
    let reply = set_value(&service, index, "新内容");
    let elapsed = started.elapsed();

    assert!(
        reply.get("error").is_none(),
        "核对不上不是错误，方法照常成功：{reply}"
    );
    let report: cu_protocol::ActionReport = result_of(&reply);
    assert!(!report.confirmed, "回读还是旧值，核对应当为假：{report:?}");
    assert_eq!(report.value_after.as_deref(), Some("旧内容"));
    assert!(
        elapsed >= Duration::from_millis(900),
        "没变时要再等半秒重读一次，两次等待加起来不低于 0.9 秒：{elapsed:?}"
    );
}

#[test]
fn 读完状态后应用卡住_动作按时回_timeout_之后照常() {
    let field = n("AXTextField").value("旧内容").settable().build();
    let limits = Limits {
        request_timeout: Duration::from_millis(500),
        ..test_limits()
    };
    let service = service_with(limits, window_node().node(field.clone()).build());
    let index = only_index(&state_of(&service));

    // 读完编号表之后应用才卡住：之后每次 AX 调用都要 2 秒，远超这次请求剩下的时间。
    field.set_delay(Duration::from_secs(2));
    let started = Instant::now();
    let reply = set_value(&service, index, "新内容");
    let elapsed = started.elapsed();

    assert_eq!(business_code(&reply), "timeout", "{reply}");
    assert!(
        elapsed < Duration::from_secs(5),
        "要在请求上限附近回，不能拖到 10 秒：{elapsed:?}"
    );
    assert!(
        field.written_values().is_empty(),
        "过了截止就不要再写：{:?}",
        field.written_values()
    );

    // 卡住的那次请求不占着串行队列：之后照常处理。
    field.set_delay(Duration::ZERO);
    let hello: HelloResult = result_of(&call(&service, "hello", None));
    assert_eq!(hello.protocol_version, 1);
}

#[test]
fn 动作超时后编号表同样作废() {
    let field = n("AXTextField").value("旧内容").settable().build();
    let limits = Limits {
        request_timeout: Duration::from_millis(500),
        ..test_limits()
    };
    let service = service_with(limits, window_node().node(field.clone()).build());
    let index = only_index(&state_of(&service));

    field.set_delay(Duration::from_secs(2));
    let reply = set_value(&service, index, "新内容");
    assert_eq!(business_code(&reply), "timeout", "{reply}");

    // 超时之后界面可能已经变了一半，与成功一样不能再信这张表。
    field.set_delay(Duration::ZERO);
    let reply = set_value(&service, index, "新内容");
    assert_eq!(business_code(&reply), "stale_element", "{reply}");
    assert!(
        field.written_values().is_empty(),
        "两次都没写进去：{:?}",
        field.written_values()
    );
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
fn 打字替换选中的长文字_换成更短的词_核对为真() {
    // 输入框里选中了 11 个字，打一个 3 个字的词把它换掉：整个值变短了。
    // 「变短」不等于「没写成」——这次打的字确实在值里，就应当报确认。
    let selected = "甲乙丙丁戊己庚辛壬癸子";
    let field = n("AXTextField")
        .value(&format!("前文{selected}后文"))
        .settable()
        .focused()
        .selected_text(selected)
        .replaces_selected_text()
        .build();
    let service = service_with(test_limits(), window_node().node(field.clone()).build());
    let index = only_index(&state_of(&service));

    let report = type_text(&service, index, "新词短");
    assert!(
        report.confirmed,
        "选中的旧文字被换成了这次打的字，核对应当为真：{report:?}"
    );
    let value_after = report.value_after.expect("写进去了就该回读到值");
    assert!(
        value_after.contains("新词短"),
        "回读到的值要包含这次打的字：{value_after}"
    );
    assert!(
        !value_after.contains(selected),
        "选中的旧内容应当被替换掉：{value_after}"
    );
    assert!(
        value_after.contains("前文") && value_after.contains("后文"),
        "没被选中的内容要原样保留：{value_after}"
    );
    assert_eq!(field.written_selected_texts(), ["新词短"]);
    assert!(
        field.written_values().is_empty(),
        "首选路径成了就不该退到写值"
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
