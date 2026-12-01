//! 读状态附上相对上次的变化，动作之后等界面稳定（小程序一侧）：
//!
//! - 读状态附上相对这个窗口上一次读取的变化：同一窗口读过就附，没变也写明；元素按角色、子角色、标题、
//!   说明对上，值、可用、选中、焦点变了算变化，只挪了位置不算；合计最多列 30 条，其余给个数。
//! - 上次读之后对这个应用做过动作时，读状态等界面稳定：连续两次遍历一样就返回，最多 `settle_wait`；
//!   看到加载迹象（进度条、忙碌转圈，转圈没有文字会被裁掉，也要认出来）再多等 `settle_loading_wait`；
//!   到上限还在变就如实回报。没做过动作的读状态不等。

mod common;

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::{Duration, Instant};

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

/// 后台每 5 毫秒改一次这个节点的值，直到 `stop` 置位或改满 `times` 次（0 表示不限），最后一次改成 `last`。
fn keep_changing(
    node: FakeNode,
    stop: Arc<AtomicBool>,
    times: usize,
    last: &'static str,
) -> thread::JoinHandle<()> {
    thread::spawn(move || {
        let mut i = 0usize;
        while !stop.load(Ordering::SeqCst) && (times == 0 || i < times) {
            node.set_value_now(&format!("处理中 {i}"));
            i += 1;
            thread::sleep(Duration::from_millis(5));
        }
        if times != 0 {
            node.set_value_now(last);
        }
    })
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
fn 做过动作之后读状态等到界面稳定再返回() {
    let label = status("处理中");
    let root = window_node().node(submit()).node(label.clone()).build();
    let service = service_with(root, settle_limits(30, 1_000, 2_000));
    let before = state_of(&service);
    let reply = call(
        &service,
        "app.click",
        Some(
            json!({ "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW, "element": index_of(&before, "提交") }),
        ),
    );
    assert!(reply.get("error").is_none(), "{reply}");

    // 动作之后界面还在刷新约 150 毫秒（每 5 毫秒变一次，比轮询间隔快），最后停在「完成」
    let stop = Arc::new(AtomicBool::new(false));
    let worker = keep_changing(label, stop.clone(), 30, "完成");
    let state = state_of(&service);
    stop.store(true, Ordering::SeqCst);
    worker.join().unwrap();

    let settle = state.settle.expect("做过动作之后要等界面稳定");
    assert!(!settle.still_changing, "{settle:?}");
    assert!(
        settle.waited_ms >= 100,
        "界面刷新期间不能提前返回：{settle:?}"
    );
    assert!(
        state
            .elements
            .iter()
            .any(|e| e.value.as_deref() == Some("完成")),
        "返回的是稳定之后的样子：{:?}",
        state.elements
    );
}

#[test]
fn 一直在变时等到上限如实回报() {
    let label = status("处理中");
    let root = window_node().node(submit()).node(label.clone()).build();
    let service = service_with(root, settle_limits(30, 200, 400));
    let before = state_of(&service);
    let reply = call(
        &service,
        "app.click",
        Some(
            json!({ "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW, "element": index_of(&before, "提交") }),
        ),
    );
    assert!(reply.get("error").is_none(), "{reply}");
    let stop = Arc::new(AtomicBool::new(false));
    let worker = keep_changing(label, stop.clone(), 0, "");
    let state = state_of(&service);
    stop.store(true, Ordering::SeqCst);
    worker.join().unwrap();

    let settle = state.settle.expect("做过动作之后要等界面稳定");
    assert!(settle.still_changing, "{settle:?}");
    assert!(
        (200..450).contains(&settle.waited_ms),
        "没有加载迹象时只等 settle_wait：{settle:?}"
    );
}

#[test]
fn 有加载迹象时多等一段_转圈被裁掉也认得出() {
    let label = status("处理中");
    // 忙碌转圈没有文字、没有动作，不进编号表，但要认出是在加载
    let root = window_node()
        .node(submit())
        .node(label.clone())
        .node(n("AXBusyIndicator").build())
        .build();
    let service = service_with(root, settle_limits(30, 200, 400));
    let before = state_of(&service);
    assert!(
        before.elements.iter().all(|e| e.role != "AXBusyIndicator"),
        "前提：转圈不进编号表"
    );
    let reply = call(
        &service,
        "app.click",
        Some(
            json!({ "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW, "element": index_of(&before, "提交") }),
        ),
    );
    assert!(reply.get("error").is_none(), "{reply}");
    let stop = Arc::new(AtomicBool::new(false));
    let worker = keep_changing(label, stop.clone(), 0, "");
    let state = state_of(&service);
    stop.store(true, Ordering::SeqCst);
    worker.join().unwrap();

    let settle = state.settle.expect("做过动作之后要等界面稳定");
    assert!(settle.still_changing, "{settle:?}");
    assert!(
        settle.waited_ms >= 600,
        "有加载迹象时等到 settle_wait + settle_loading_wait：{settle:?}"
    );
}

#[test]
fn 上次读之后没做过动作就不等() {
    let label = status("处理中");
    let root = window_node().node(submit()).node(label.clone()).build();
    let service = service_with(root, settle_limits(30, 1_000, 2_000));
    state_of(&service);
    let stop = Arc::new(AtomicBool::new(false));
    let worker = keep_changing(label, stop.clone(), 0, "");
    let started = Instant::now();
    let state = state_of(&service);
    let elapsed = started.elapsed();
    stop.store(true, Ordering::SeqCst);
    worker.join().unwrap();

    assert_eq!(
        state.settle, None,
        "没做过动作的读状态不等：{:?}",
        state.settle
    );
    assert!(elapsed < Duration::from_millis(300), "不该等：{elapsed:?}");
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

// ---------- 等界面稳定：截断与时间预算 ----------

#[test]
fn 遍历被截断时不等稳定_也不报还在变() {
    let label = status("处理中");
    let mut root = window_node().node(submit()).node(label.clone());
    for i in 0..20 {
        root = root.node(status(&format!("行 {i}")));
    }
    let limits = Limits {
        max_nodes: 6,
        ..settle_limits(30, 1_000, 2_000)
    };
    let service = service_with(root.build(), limits);
    let before = state_of(&service);
    assert!(before.truncated.is_some(), "前提：这个窗口读不全");
    let reply = call(
        &service,
        "app.click",
        Some(
            json!({ "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW, "element": index_of(&before, "提交") }),
        ),
    );
    assert!(reply.get("error").is_none(), "{reply}");

    let stop = Arc::new(AtomicBool::new(false));
    let worker = keep_changing(label, stop.clone(), 0, "");
    let state = state_of(&service);
    stop.store(true, Ordering::SeqCst);
    worker.join().unwrap();

    let settle = state.settle.expect("做过动作之后照样带上等待的结果");
    assert!(
        !settle.still_changing,
        "截断的遍历比不出稳不稳，不能报还在变：{settle:?}"
    );
    assert!(
        settle.waited_ms < 30,
        "截断的遍历不参与比较，不再遍历：{settle:?}"
    );
}

#[test]
fn 单次遍历很慢_剩下的时间不够再遍历一次加截图就停_截图照常回_不超时() {
    let label = status("处理中");
    // 每读一次这个节点要 150 毫秒：一次遍历至少 150 毫秒
    label.set_delay(Duration::from_millis(150));
    let root = window_node().node(submit()).node(label.clone()).build();
    let limits = Limits {
        request_timeout: Duration::from_millis(1_200),
        settle_capture_reserve: Duration::from_millis(300),
        ..settle_limits(30, 5_000, 5_000)
    };
    let service = service_with_limits(
        FakeSystem::new().with_app(app(
            TEXTEDIT,
            "文本编辑",
            TEXTEDIT_PID,
            vec![window(DOC_WINDOW, true, root)],
        )),
        limits,
    );
    let before = state_of(&service);
    let reply = call(
        &service,
        "app.click",
        Some(
            json!({ "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW, "element": index_of(&before, "提交") }),
        ),
    );
    assert!(reply.get("error").is_none(), "{reply}");

    let stop = Arc::new(AtomicBool::new(false));
    let worker = keep_changing(label, stop.clone(), 0, "");
    let started = Instant::now();
    let reply = call(
        &service,
        "app.state",
        Some(json!({ "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW, "screenshot": {} })),
    );
    let took = started.elapsed();
    stop.store(true, Ordering::SeqCst);
    worker.join().unwrap();

    assert!(
        reply.get("error").is_none(),
        "等稳定不能把截图的时间用光：{reply}"
    );
    assert!(
        reply["result"]["screenshot"].is_object(),
        "截图照常回：{reply}"
    );
    assert!(took < Duration::from_millis(1_200), "没到总时限：{took:?}");
}

#[test]
fn 剩下的时间不够重读一次就返回_没比较过不报还在变() {
    let label = status("处理中");
    // 每读一次这个节点要 150 毫秒；总时限 600 毫秒、截图预留 300 毫秒：第一次读完就不够再读一次
    label.set_delay(Duration::from_millis(150));
    let root = window_node().node(submit()).node(label.clone()).build();
    let limits = Limits {
        request_timeout: Duration::from_millis(600),
        settle_capture_reserve: Duration::from_millis(300),
        ..settle_limits(30, 5_000, 5_000)
    };
    let service = service_with(root, limits);
    let before = state_of(&service);
    let reply = call(
        &service,
        "app.click",
        Some(
            json!({ "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW, "element": index_of(&before, "提交") }),
        ),
    );
    assert!(reply.get("error").is_none(), "{reply}");

    let settle = state_of(&service).settle.expect("做过动作之后要等界面稳定");
    assert!(
        !settle.still_changing,
        "一次都没重读，比不出变没变：{settle:?}"
    );
}
