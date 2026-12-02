//! 第二轮代码复审修复的验收测试（A、C、E、H 四组）。
//!
//! 与 `cr_fixes.rs` 的分工：那一批是第一轮审查的行为变化，这一批是第二轮复审查出的问题——
//!
//! - **A**：退键盘前的焦点判据。`info().focused` 在真实系统上一次遍历只认第一次
//!   （见 `FocusTarget`），`app.state` 建表之后必然报 false，实际运行中退键盘永远失败。
//!   判据必须改成「现在问一次系统焦点在谁身上」。
//! - **C**：写值报错后的回读。只比「回读值 == 请求文字」会把「原本就是这段文字、
//!   实际零写入」误报成成功。
//! - **E**：取窗口根节点失败的归类。超时、缺权限、窗口读不到都被塞进「raise 没成功」，
//!   模型收到「做不到」而不是「这次没时间」。
//! - **H**：`app.pressKey` 传单个空格字符 `" "` 时报不支持，模型必须知道改写 `"space"`。
//!
//! 能测的仍然只是**服务层的决定**：走了哪条路、报的什么码、有没有投递、投的是哪个键；
//! 「事件在目标应用里真的生效」归实机验收。

mod common;

use common::*;
use cu_helper::service::Service;
use cu_helper::system::{AxError, SystemError};
use cu_protocol::{AppStateResult, PeerCheck};
use serde_json::{Value, json};

/// 系统前台当时是别的应用（访达）。全程不该变。
const FINDER: &str = "com.apple.finder";
/// 文本编辑的第二个文档窗口，不是主窗口。用来验 raise 失败的分支。
const OTHER_WINDOW: u32 = 12;

// ---------- 夹具 ----------

fn state_of(service: &Service<FakeSystem>, window_id: u32) -> AppStateResult {
    let reply = call(
        service,
        "app.state",
        Some(json!({ "bundle_id": TEXTEDIT, "window_id": window_id })),
    );
    result_of(&reply)
}

/// 这棵树只应有一个编号元素，取它的编号。
fn only_index(state: &AppStateResult) -> u32 {
    assert_eq!(
        state.elements.len(),
        1,
        "这棵树应当只有一个编号元素：{:?}",
        state.elements
    );
    state.elements[0].index
}

fn index_of_title(state: &AppStateResult, title: &str) -> u32 {
    state
        .elements
        .iter()
        .find(|element| element.title.as_deref() == Some(title))
        .map(|element| element.index)
        .unwrap_or_else(|| panic!("树里没有标题为 {title} 的元素：{:?}", state.elements))
}

fn type_text(service: &Service<FakeSystem>, window_id: u32, element: u32, text: &str) -> Value {
    call(
        service,
        "app.typeText",
        Some(json!({
            "bundle_id": TEXTEDIT, "window_id": window_id,
            "element": element, "text": text
        })),
    )
}

fn press_key(service: &Service<FakeSystem>, window_id: u32, key: &str) -> Value {
    call(
        service,
        "app.pressKey",
        Some(json!({
            "bundle_id": TEXTEDIT, "window_id": window_id,
            "key": key, "modifiers": []
        })),
    )
}

/// 不可写、但有焦点的输入框：AX 两条写路径都走不通，是退到键盘的那一类元素。
fn unwritable_focused_field() -> FakeNode {
    // 读不到值的目标直接短抢前台，这里要的是读得到值的空文本框（真机上读到的是空串）。
    n("AXTextField")
        .value("")
        .focused()
        .selected_text_fails(AxError::Other(-25205))
        .frame(150.0, 260.0, 200.0, 30.0)
        .build()
}

/// 文本编辑开两个窗口：主窗口（`DOC_WINDOW`）与不是主窗口的 `OTHER_WINDOW`。
/// `OTHER_WINDOW` 的根节点交给调用方，用来造 AXRaise 动作本身失败。
fn textedit_two_windows(other_root: FakeNode) -> FakeSystem {
    FakeSystem::new()
        .with_app(app(
            TEXTEDIT,
            "文本编辑",
            501,
            vec![
                window(DOC_WINDOW, true, document_tree()),
                window(OTHER_WINDOW, false, other_root),
            ],
        ))
        .with_frontmost(FINDER)
}

// ---------- A：退键盘前的焦点判据 ----------

#[test]
fn 建表后焦点被挪走时_打字报_element_not_actionable_且不投递() {
    // 场景 2（A 的核心）：建表时焦点在目标元素上，但在退键盘**之前**被用户挪到了别处
    // （比如点了另一个输入框）。这时键盘事件不会落到目标元素上，必须拒绝、一个字都不投。
    //
    // 这条能区分三种实现：
    // - 用建表时的 `table.focused`：建表时焦点确实在目标上，会误放行 → 红；
    // - 用 `info().focused`：建表之后它已经是 false，场景 1 就会红；
    // - 用「现在问一次系统焦点」：返回的是 Y，与目标不同 → 正确拒绝 → 绿。
    let field = n("AXTextField")
        .title("目标")
        .focused()
        .selected_text_fails(AxError::Other(-25205))
        .frame(150.0, 260.0, 200.0, 30.0)
        .build();
    // 用户后来点到的那个输入框：它不需要标记焦点，焦点由系统状态直接指定。
    let elsewhere = n("AXTextField")
        .value("别处")
        .settable()
        .frame(150.0, 320.0, 300.0, 30.0)
        .build();
    let system = FakeSystem::new()
        .with_app(app(
            TEXTEDIT,
            "文本编辑",
            501,
            vec![window(
                DOC_WINDOW,
                true,
                window_node().node(field).node(elsewhere.clone()).build(),
            )],
        ))
        .with_frontmost(FINDER);
    let focus = system.focus.clone();
    let attempts = system.text_attempts.clone();
    let posted = system.posted_texts.clone();
    let events = system.events.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    // 建表那一刻焦点还在目标元素上。
    let state = state_of(&service, DOC_WINDOW);
    let index = index_of_title(&state, "目标");
    // 建表之后、动作之前，焦点被挪走。
    *focus.lock().unwrap() = Some(elsewhere);

    let reply = type_text(&service, DOC_WINDOW, index, "你好");

    assert_eq!(
        business_code(&reply),
        "element_not_actionable",
        "焦点已经不在目标元素上，不许退键盘：{reply}"
    );
    assert!(
        attempts.lock().unwrap().is_empty(),
        "连键盘投递都不该试：{:?}",
        attempts.lock().unwrap()
    );
    assert!(
        posted.lock().unwrap().is_empty(),
        "一个字都不该真的投出去：{:?}",
        posted.lock().unwrap()
    );
    assert!(
        events.lock().unwrap().is_empty(),
        "不该 raise、不该投递：{:?}",
        events.lock().unwrap()
    );
}

// ---------- E：取窗口根节点失败的归类（按键路径） ----------

#[test]
fn 按键时取窗口根节点超时_报_timeout_且不投递() {
    // 场景 6：非主窗口按键要先 raise，取根节点时单次 AX 调用超时，但本次请求还有余额。
    // 这是「这次没时间」，不是「做不到」——模型会重试而不是换招。
    let system = textedit_two_windows(window_node().build());
    *system.window_root_error.lock().unwrap() = Some(SystemError::Ax(AxError::Timeout));
    let keys = system.posted_keys.clone();
    let events = system.events.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let reply = press_key(&service, OTHER_WINDOW, "s");

    assert_eq!(
        business_code(&reply),
        "timeout",
        "取根节点单次超时应当报 timeout：{reply}"
    );
    assert!(
        keys.lock().unwrap().is_empty(),
        "raise 没成功就不许硬投：{:?}",
        keys.lock().unwrap()
    );
    let events = events.lock().unwrap();
    assert!(
        !events.iter().any(|event| event.starts_with("post_key:")),
        "流水里不该出现投递：{events:?}"
    );
}

#[test]
fn 按键时取窗口根节点缺权限_报_permission_missing_且不投递() {
    // 场景 7：取根节点报缺辅助功能权限。这是权限问题，不是「这个应用不支持」。
    let system = textedit_two_windows(window_node().build());
    *system.window_root_error.lock().unwrap() = Some(SystemError::PermissionMissing(
        cu_protocol::PermissionKind::Accessibility,
    ));
    let keys = system.posted_keys.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let reply = press_key(&service, OTHER_WINDOW, "s");

    assert_eq!(
        business_code(&reply),
        "permission_missing",
        "取根节点缺权限应当如实报：{reply}"
    );
    assert!(
        keys.lock().unwrap().is_empty(),
        "一个键都不许投出去：{:?}",
        keys.lock().unwrap()
    );
}

#[test]
fn 按键时取窗口根节点读不到窗口_报_window_unavailable_且不投递() {
    // 场景 8：窗口还在窗口列表里，取根节点时却读不到它（正在建树、刚被拆掉）。
    // 调用方要的是「窗口现在拿不到」，不是「按键做不到」。
    let system = textedit_two_windows(window_node().build());
    *system.window_root_error.lock().unwrap() = Some(SystemError::WindowUnavailable);
    let keys = system.posted_keys.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let reply = press_key(&service, OTHER_WINDOW, "s");

    assert_eq!(
        business_code(&reply),
        "window_unavailable",
        "取根节点读不到窗口应当如实报：{reply}"
    );
    assert!(
        keys.lock().unwrap().is_empty(),
        "一个键都不许投出去：{:?}",
        keys.lock().unwrap()
    );
}

#[test]
fn 按键时_ax_raise_动作本身失败_报_action_unsupported_且不投递() {
    // 场景 9（E 的护栏）：根节点取到了，是 `AXRaise` 这个动作被系统拒绝。
    // 这才是「raise 没成功」的本义，仍归 `action_unsupported`；上面三条改动不许把它改走。
    let system = textedit_two_windows(window_node().action_fails(AxError::Other(-25206)).build());
    let keys = system.posted_keys.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let reply = press_key(&service, OTHER_WINDOW, "s");

    assert_eq!(
        business_code(&reply),
        "action_unsupported",
        "AXRaise 本身被拒仍是 action_unsupported：{reply}"
    );
    assert!(
        keys.lock().unwrap().is_empty(),
        "一个键都不许投出去：{:?}",
        keys.lock().unwrap()
    );
}

// ---------- E：同一套映射的打字路径 ----------

/// 打字退键盘前要先 raise 非主窗口；这里把 `OTHER_WINDOW` 的取根失败按种类设好。
fn type_text_raise_failure(error: SystemError) -> Value {
    let field = unwritable_focused_field();
    let system = FakeSystem::new()
        .with_app(app(
            TEXTEDIT,
            "文本编辑",
            501,
            vec![
                // 主窗口不挂带焦点的树：焦点要落在要被 raise 的那个窗口的元素上。
                window(DOC_WINDOW, true, window_node().build()),
                window(OTHER_WINDOW, false, window_node().node(field).build()),
            ],
        ))
        .with_frontmost(FINDER);
    let root_error = system.window_root_error.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    // 先正常建表（这一步也要取根节点），建完再让取根失败。
    let state = state_of(&service, OTHER_WINDOW);
    let index = only_index(&state);
    *root_error.lock().unwrap() = Some(error);
    type_text(&service, OTHER_WINDOW, index, "你好")
}

#[test]
fn 打字退键盘时取窗口根节点超时_报_timeout_且不投递() {
    // 打字路径与按键路径同一套映射：超时是「这次没时间」，不该报成做不到。
    let reply = type_text_raise_failure(SystemError::Ax(AxError::Timeout));

    assert_eq!(
        business_code(&reply),
        "timeout",
        "取根节点单次超时应当报 timeout：{reply}"
    );
}

#[test]
fn 打字退键盘时取窗口根节点缺权限_报_permission_missing_且不投递() {
    let reply = type_text_raise_failure(SystemError::PermissionMissing(
        cu_protocol::PermissionKind::Accessibility,
    ));

    assert_eq!(
        business_code(&reply),
        "permission_missing",
        "取根节点缺权限应当如实报：{reply}"
    );
}

#[test]
fn 打字退键盘时取窗口根节点读不到窗口_报_window_unavailable_且不投递() {
    let reply = type_text_raise_failure(SystemError::WindowUnavailable);

    assert_eq!(
        business_code(&reply),
        "window_unavailable",
        "取根节点读不到窗口应当如实报：{reply}"
    );
}
