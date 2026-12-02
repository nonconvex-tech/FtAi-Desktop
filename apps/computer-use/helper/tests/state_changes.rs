//! 读状态附上相对上次的变化，动作之后等界面稳定（小程序一侧）：
//!
//! - 读状态附上相对这个窗口上一次读取的变化：同一窗口读过就附，没变也写明；元素按角色、子角色、标题、
//!   说明对上，值、可用、选中、焦点变了算变化，只挪了位置不算；合计最多列 30 条，其余给个数。
//! - 上次读之后对这个应用做过动作时，读状态等界面稳定：连续两次遍历一样就返回，最多 `settle_wait`；
//!   看到加载迹象（进度条、忙碌转圈，转圈没有文字会被裁掉，也要认出来）再多等 `settle_loading_wait`；
//!   到上限还在变就如实回报。没做过动作的读状态不等。

mod common;

use std::time::Duration;

use common::*;
use cu_helper::config::Limits;
use cu_helper::service::Service;
use cu_protocol::AppStateResult;
use serde_json::json;

fn state_of(service: &Service<FakeSystem>) -> AppStateResult {
    result_of(&call(
        service,
        "app.state",
        Some(json!({ "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW })),
    ))
}

fn index_of(state: &AppStateResult, title: &str) -> u32 {
    state
        .elements
        .iter()
        .find(|element| element.title.as_deref() == Some(title))
        .unwrap_or_else(|| panic!("没有「{title}」：{:?}", state.elements))
        .index
}

/// 能点的「提交」按钮：点击要有位置。
fn submit() -> FakeNode {
    button("提交").frame(150.0, 260.0, 80.0, 30.0).build()
}

fn status(value: &str) -> FakeNode {
    n("AXStaticText").value(value).build()
}

fn service_with(root: FakeNode, limits: Limits) -> Service<FakeSystem> {
    service_with_limits(
        FakeSystem::new().with_app(app(
            TEXTEDIT,
            "文本编辑",
            TEXTEDIT_PID,
            vec![window(DOC_WINDOW, true, root)],
        )),
        limits,
    )
}

fn settle_limits(poll_ms: u64, wait_ms: u64, loading_ms: u64) -> Limits {
    Limits {
        settle_poll: Duration::from_millis(poll_ms),
        settle_wait: Duration::from_millis(wait_ms),
        settle_loading_wait: Duration::from_millis(loading_ms),
        ..test_limits()
    }
}

#[test]
fn 窗口第一次读不带变化_第二次读一样时写明没有变化() {
    let root = window_node().node(button("保存").build()).build();
    let service = service(FakeSystem::new().with_app(app(
        TEXTEDIT,
        "文本编辑",
        TEXTEDIT_PID,
        vec![window(DOC_WINDOW, true, root)],
    )));
    let first = state_of(&service);
    assert_eq!(first.changes, None, "之前没读过这个窗口：{first:?}");
    let second = state_of(&service);
    let changes = second.changes.expect("读过的窗口要附变化");
    assert_eq!(
        (
            changes.added_count,
            changes.removed_count,
            changes.changed_count
        ),
        (0, 0, 0)
    );
    assert!(changes.added.is_empty() && changes.removed.is_empty() && changes.changed.is_empty());
}

#[test]
fn 两次读之间增删改_按角色与名字对上元素() {
    let keep = button("保存").build();
    let gone = button("另存为").build();
    let field = n("AXTextField").value("a").settable().build();
    let root = window_node()
        .node(keep.clone())
        .node(gone.clone())
        .node(field.clone())
        .build();
    let service = service(FakeSystem::new().with_app(app(
        TEXTEDIT,
        "文本编辑",
        TEXTEDIT_PID,
        vec![window(DOC_WINDOW, true, root.clone())],
    )));
    state_of(&service);

    // 「另存为」没了、多了「确定」、文本框的值变了
    field.set_value_now("ab");
    root.set_children(vec![keep, field, button("确定").build()]);
    let state = state_of(&service);
    let changes = state.changes.clone().expect("读过的窗口要附变化");
    assert_eq!(
        (
            changes.added_count,
            changes.removed_count,
            changes.changed_count
        ),
        (1, 1, 1),
        "{changes:?}"
    );

    assert_eq!(changes.added[0].title.as_deref(), Some("确定"));
    assert_eq!(
        changes.added[0].index,
        index_of(&state, "确定"),
        "新增的元素用这次的编号"
    );
    assert_eq!(changes.removed[0].title.as_deref(), Some("另存为"));
    let change = &changes.changed[0];
    assert_eq!(change.before.value.as_deref(), Some("a"));
    assert_eq!(change.after.value.as_deref(), Some("ab"));
    assert_eq!(change.after.role, "AXTextField");
}

#[test]
fn 只挪了位置不算变化() {
    let save = button("保存").frame(150.0, 260.0, 80.0, 30.0).build();
    let root = window_node().node(save.clone()).build();
    let service = service(FakeSystem::new().with_app(app(
        TEXTEDIT,
        "文本编辑",
        TEXTEDIT_PID,
        vec![window(DOC_WINDOW, true, root)],
    )));
    state_of(&service);
    save.set_frame(170.0, 290.0, 80.0, 30.0);
    let changes = state_of(&service).changes.expect("读过的窗口要附变化");
    assert_eq!(
        (
            changes.added_count,
            changes.removed_count,
            changes.changed_count
        ),
        (0, 0, 0),
        "{changes:?}"
    );
}

#[test]
fn 变化合计最多列30条_个数是全部的() {
    let root = window_node().node(button("保存").build()).build();
    let service = service(FakeSystem::new().with_app(app(
        TEXTEDIT,
        "文本编辑",
        TEXTEDIT_PID,
        vec![window(DOC_WINDOW, true, root.clone())],
    )));
    state_of(&service);
    root.set_children(
        (1..=40)
            .map(|i| button(&format!("新按钮{i}")).build())
            .collect(),
    );
    let changes = state_of(&service).changes.expect("读过的窗口要附变化");
    assert_eq!(
        (changes.added_count, changes.removed_count),
        (40, 1),
        "{changes:?}"
    );
    let listed = changes.added.len() + changes.removed.len() + changes.changed.len();
    assert_eq!(listed, cu_protocol::MAX_LISTED_CHANGES, "合计最多列 30 条");
}

#[test]
fn 做过动作之后等稳定_焦点元素照样认得出() {
    // 焦点元素一次遍历只认一次（真实实现每次取根都新建焦点目标）：等稳定时重读要重新取根，
    // 不然第二次遍历认不出焦点，之后不给元素的打字找不到目标。
    let root = window_node()
        .node(submit())
        .node(n("AXTextField").value("草稿").settable().focused().build())
        .build();
    let service = service_with(root, settle_limits(10, 300, 300));
    let before = state_of(&service);
    assert!(before.focused.is_some(), "前提：读得到焦点");
    let reply = call(
        &service,
        "app.click",
        Some(
            json!({ "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW, "element": index_of(&before, "提交") }),
        ),
    );
    assert!(reply.get("error").is_none(), "{reply}");
    let after = state_of(&service);
    assert!(after.settle.is_some(), "做过动作之后要等界面稳定");
    assert_eq!(
        after.focused.as_ref().and_then(|e| e.value.as_deref()),
        Some("草稿"),
        "等稳定之后焦点照样认得出：{after:?}"
    );
}

// ---------- 按元素引用对上 ----------

/// 一列只有值、没有名字的文字行（文字元素的内容在值里，名字基本为空）。
fn rows(values: &[&str]) -> Vec<FakeNode> {
    values.iter().map(|value| status(value)).collect()
}

fn changes_counts(state: &AppStateResult) -> (usize, usize, usize) {
    let changes = state.changes.clone().expect("读过的窗口要附变化");
    (
        changes.added_count,
        changes.removed_count,
        changes.changed_count,
    )
}

#[test]
fn 文字元素名字为空_列表顶部插入一行_只算新增这一行_后面的不算变化() {
    let old = rows(&["甲", "乙", "丙"]);
    let list = n("AXList").build();
    list.set_children(old.clone());
    let root = window_node().node(list.clone()).build();
    let service = service(FakeSystem::new().with_app(app(
        TEXTEDIT,
        "文本编辑",
        TEXTEDIT_PID,
        vec![window(DOC_WINDOW, true, root)],
    )));
    state_of(&service);

    let mut now = vec![status("新")];
    now.extend(old);
    list.set_children(now);
    let state = state_of(&service);

    assert_eq!(
        changes_counts(&state),
        (1, 0, 0),
        "按元素引用对上，原来的三行都还在、没变：{:?}",
        state.changes
    );
    let changes = state.changes.unwrap();
    assert_eq!(changes.added[0].value.as_deref(), Some("新"));
}

#[test]
fn 做过动作之后编号表作废_再读也按元素引用对上() {
    let old = rows(&["甲", "乙"]);
    let list = n("AXList").build();
    list.set_children(old.clone());
    let root = window_node().node(submit()).node(list.clone()).build();
    let service = service(FakeSystem::new().with_app(app(
        TEXTEDIT,
        "文本编辑",
        TEXTEDIT_PID,
        vec![window(DOC_WINDOW, true, root)],
    )));
    let before = state_of(&service);
    let reply = call(
        &service,
        "app.click",
        Some(
            json!({ "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW, "element": index_of(&before, "提交") }),
        ),
    );
    assert!(reply.get("error").is_none(), "{reply}");

    let mut now = vec![status("新")];
    now.extend(old);
    list.set_children(now);
    let state = state_of(&service);

    assert_eq!(changes_counts(&state), (1, 0, 0), "{:?}", state.changes);
}
