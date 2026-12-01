//! 后台按回车、Tab、空格、退格被应用丢掉时，不用无障碍补做。
//!
//! 实机：新建的文本编辑文档窗口里，定向投的这四个键会被丢掉，字符键却能进；机制没查清。
//! 不补做的原因：投键之后回读没变，分不清是键被丢了还是应用还没处理完。应用处理慢时再补一次，
//! 同一个键就生效两次（退格删两个字、回车多一个换行），改的是用户的数据。所以只照旧投键、
//! 回报未确认，由模型重读状态后决定下一步。
//!
//! 假系统默认「命名键投进去不落地」（实机新窗口的样子）；`named_keys_land` 模拟收得下的窗口。

mod common;

use common::*;
use cu_helper::service::Service;
use cu_helper::system::KeyName;
use cu_protocol::{ActionMethod, ActionReport, PeerCheck};
use serde_json::json;
use std::time::{Duration, Instant};

const FINDER: &str = "com.apple.finder";

/// 文本编辑的正文：多行文本，内容 `value`，选区 `location` 起 `length` 个码元。
fn body(value: &str, location: usize, length: usize) -> FakeNode {
    n("AXTextArea")
        .value(value)
        .focused()
        .settable()
        .frame(150.0, 260.0, 400.0, 120.0)
        .selection_range(location, length)
        .edits_at_caret()
        .build()
}

/// 只有文本编辑一个应用、一个主窗口，焦点是 `field`。前台是访达。
fn textedit(field: FakeNode) -> FakeSystem {
    FakeSystem::new()
        .with_app(app(
            TEXTEDIT,
            "文本编辑",
            501,
            vec![window(DOC_WINDOW, true, window_node().node(field).build())],
        ))
        .with_frontmost(FINDER)
}

fn press(system: FakeSystem, key: &str) -> (ActionReport, Duration) {
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);
    let started = Instant::now();
    let reply = call(
        &service,
        "app.pressKey",
        Some(
            json!({ "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW, "key": key, "modifiers": [] }),
        ),
    );
    let report: ActionReport = result_of(&reply);
    (report, started.elapsed())
}

// ---------- 键被丢：不补做 ----------

#[test]
fn 四个命名键被丢_只投一次键_不用无障碍补做_报按键未确认() {
    for (key, name) in [
        ("return", KeyName::Return),
        ("tab", KeyName::Tab),
        ("space", KeyName::Space),
        ("delete", KeyName::Delete),
    ] {
        let field = body("一二", 1, 0);
        let system = textedit(field.clone());
        let keys = system.posted_keys.clone();
        let (report, _) = press(system, key);

        assert_eq!(
            *keys.lock().unwrap(),
            vec![(501, name, Vec::new())],
            "{key}：只投一次键"
        );
        assert!(
            field.written_selected_texts().is_empty(),
            "{key}：不用无障碍补做：{:?}",
            field.written_selected_texts()
        );
        assert!(
            field.written_selections().is_empty(),
            "{key}：不动选区：{:?}",
            field.written_selections()
        );
        assert_eq!(field.value_now().as_deref(), Some("一二"), "{key}");
        assert_eq!(report.method, ActionMethod::Keyboard, "{key}：{report:?}");
        assert!(!report.confirmed, "{key}：按键报未确认：{report:?}");
    }
}

#[test]
fn 退格被丢_有选中内容_也不删选中的部分() {
    let field = body("一二三", 1, 1);
    let (report, _) = press(textedit(field.clone()), "delete");
    assert_eq!(field.value_now().as_deref(), Some("一二三"), "内容不变");
    assert!(field.written_selected_texts().is_empty());
    assert_eq!(report.method, ActionMethod::Keyboard, "{report:?}");
    assert!(!report.confirmed, "{report:?}");
}

#[test]
fn 回车投进去生效了_照旧报按键未确认() {
    // 聊天输入框按回车是发送：投进去有了效果，不再写别的。
    let field = body("一", 1, 0);
    let system = textedit(field.clone()).named_keys_land();
    let (report, _) = press(system, "return");
    assert_eq!(
        field.value_now().as_deref(),
        Some("一\n"),
        "只有投进去的那一个换行"
    );
    assert!(field.written_selected_texts().is_empty(), "不用无障碍补做");
    assert_eq!(report.method, ActionMethod::Keyboard, "{report:?}");
    assert!(!report.confirmed, "按键照旧报未确认：{report:?}");
}
