//! `app.typeText` 的路径选择与键盘退路。
//!
//! 顺序对所有应用一视同仁：
//!
//! 1. `AXSelectedText` → 成功回 `ax_selected_text`
//! 2. 失败且元素可写 → 写 `AXValue` → 成功回 `ax_value`
//! 3. 失败或元素不可写 → 键盘投递 → 回 `keyboard`
//!
//! 这里能测的是**服务层的决定**：走了哪条路、投给了谁、投之前有没有 raise 目标窗口、
//! 用户刚动过键鼠时做不做、出错时有没有留下半截输入。
//!
//! **测不到的是「事件真的被目标应用收下并生效」**：`CGEventPostToPid` 会不会被目标应用
//! 收下、键盘事件落到哪个窗口，假系统给不出答案。下面所有用例只验「服务层决定投递、
//! 投给了谁、顺序如何」，生效与否归实机验收。别把这里的绿当成键盘退路在真机上可用。
//!
//! 反证「没碰焦点」是每条成功用例的硬要求：只断言「返回成功」的测试挡不住实现偷偷发激活。

mod common;

use common::*;
use cu_helper::service::Service;
use cu_helper::system::AxError;
use cu_protocol::{AppStateResult, PeerCheck};
use serde_json::{Value, json};

/// 系统前台当时是别的应用（访达）。全程不该变。
const FINDER: &str = "com.apple.finder";
/// 文本编辑的第二个文档窗口，不是主窗口。用来验「打给非主窗口」。
const OTHER_WINDOW: u32 = 12;

// ---------- 三种元素：决定走到哪一层 ----------

/// AX 两条写路径都行：`AXSelectedText` 就能写成。
fn ax_writable_field(value: &str) -> FakeNode {
    n("AXTextArea")
        .value(value)
        .focused()
        .settable()
        .frame(150.0, 260.0, 400.0, 120.0)
        .build()
}

/// `AXSelectedText` 写不进去、但 `AXValue` 可写：用来验第 2 层，不该直接跳键盘。
fn value_only_field(value: &str) -> FakeNode {
    n("AXTextArea")
        .value(value)
        .focused()
        .settable()
        .selected_text_fails(AxError::Other(-25205))
        .frame(150.0, 260.0, 400.0, 120.0)
        .build()
}

/// AX 两条写路径都不行（`AXSelectedText` 失败、值不可写）：这是退到键盘的唯一入口。
fn unwritable_field() -> FakeNode {
    // 读不到值的目标直接短抢前台，这里要的是读得到值的空文本框（真机上读到的是空串）。
    n("AXTextField")
        .value("")
        .focused()
        .selected_text_fails(AxError::Other(-25205))
        .frame(150.0, 260.0, 200.0, 30.0)
        .build()
}

fn state_of(service: &Service<FakeSystem>, bundle_id: &str, window_id: u32) -> AppStateResult {
    let reply = call(
        service,
        "app.state",
        Some(json!({ "bundle_id": bundle_id, "window_id": window_id })),
    );
    result_of(&reply)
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

fn index_of_role(state: &AppStateResult, role: &str) -> u32 {
    state
        .elements
        .iter()
        .find(|element| element.role == role)
        .map(|element| element.index)
        .unwrap_or_else(|| panic!("树里没有 {role}：{:?}", state.elements))
}

fn type_text(
    service: &Service<FakeSystem>,
    bundle_id: &str,
    window_id: u32,
    element: u32,
    text: &str,
) -> Value {
    call(
        service,
        "app.typeText",
        Some(json!({
            "bundle_id": bundle_id, "window_id": window_id,
            "element": element, "text": text
        })),
    )
}

/// 只有文本编辑一个应用、一个主窗口，窗口里放 `field`。
fn textedit_with(field: FakeNode) -> FakeSystem {
    FakeSystem::new()
        .with_app(app(
            TEXTEDIT,
            "文本编辑",
            501,
            vec![window(DOC_WINDOW, true, window_node().node(field).build())],
        ))
        .with_frontmost(FINDER)
}

/// 文本编辑开两个窗口：A（`DOC_WINDOW`）是主窗口，B（`OTHER_WINDOW`）里放 `field`。
///
/// 应用焦点固定在 `field` 上：用这两份夹具的用例验的是「先 raise 再投递、前台不变」
/// 与 AX 优先，焦点不该由它们顺带验证。不固定的话，`with_app` 会按窗口顺序取第一个
/// 带焦点标记的节点——主窗口那棵树里的正文先占走焦点，目标字段就永远不是焦点元素，
/// 退键盘被当成「焦点不在目标上」拒绝。
fn textedit_two_windows(field: FakeNode) -> FakeSystem {
    let system = FakeSystem::new()
        .with_app(app(
            TEXTEDIT,
            "文本编辑",
            501,
            vec![
                window(DOC_WINDOW, true, document_tree()),
                window(
                    OTHER_WINDOW,
                    false,
                    window_node().node(field.clone()).build(),
                ),
            ],
        ))
        .with_frontmost(FINDER);
    *system.focus.lock().unwrap() = Some(field);
    system
}

// ---------- 退到键盘 ----------

#[test]
fn 已有内容又不给_allow_replace_时报错_不许绕到键盘() {
    // `would_replace_content` 的保护不变——可写但已有内容又没给 allow_replace
    // 时照常报错，不许偷偷绕到键盘上把用户的内容换掉。
    let field = value_only_field("旧内容");
    let system = textedit_with(field.clone());
    let posted = system.posted_texts.clone();
    let attempts = system.text_attempts.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let index = only_index(&state_of(&service, TEXTEDIT, DOC_WINDOW));
    let reply = type_text(&service, TEXTEDIT, DOC_WINDOW, index, "你好");

    assert_eq!(
        business_code(&reply),
        "would_replace_content",
        "已有内容又不给 allow_replace：{reply}"
    );
    assert!(
        field.written_values().is_empty(),
        "报错就不许写 AXValue：{:?}",
        field.written_values()
    );
    assert!(
        posted.lock().unwrap().is_empty(),
        "更不许绕到键盘投递：{:?}",
        posted.lock().unwrap()
    );
    assert!(
        attempts.lock().unwrap().is_empty(),
        "连键盘投递都不该试：{:?}",
        attempts.lock().unwrap()
    );
}

// ---------- 拒绝路径 ----------

#[test]
fn 目标是安全输入框时打字报_secure_input_且两路都不做() {
    // 场景 7：密码框上一个字都不写，键盘也不投。
    let field = n("AXSecureTextField")
        .focused()
        .settable()
        .frame(150.0, 260.0, 300.0, 30.0)
        .build();
    let system = textedit_with(field.clone());
    let attempts = system.text_attempts.clone();
    let events = system.events.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let index = only_index(&state_of(&service, TEXTEDIT, DOC_WINDOW));
    let reply = type_text(&service, TEXTEDIT, DOC_WINDOW, index, "密码");
    assert_eq!(business_code(&reply), "secure_input", "{reply}");

    assert!(
        attempts.lock().unwrap().is_empty(),
        "安全输入框上一个字都不该投递：{:?}",
        attempts.lock().unwrap()
    );
    assert!(field.written_selected_texts().is_empty());
    assert!(field.written_values().is_empty());
    assert!(
        events.lock().unwrap().is_empty(),
        "不该有 raise 或投递流水：{:?}",
        events.lock().unwrap()
    );
}

#[test]
fn 系统处于安全输入状态时打字报_secure_input_且不投递() {
    // 场景 7 的后一半：系统级的安全输入与具体元素无关，普通输入框也一样不写。
    let field = ax_writable_field("");
    let system = textedit_with(field.clone()).with_secure_input();
    let attempts = system.text_attempts.clone();
    let events = system.events.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let index = only_index(&state_of(&service, TEXTEDIT, DOC_WINDOW));
    let reply = type_text(&service, TEXTEDIT, DOC_WINDOW, index, "你好");
    assert_eq!(business_code(&reply), "secure_input", "{reply}");

    assert!(attempts.lock().unwrap().is_empty());
    assert!(field.written_selected_texts().is_empty());
    assert!(field.written_values().is_empty());
    assert!(events.lock().unwrap().is_empty());
}

#[test]
fn 用户刚敲过键盘时_ax_点击与写值照常工作() {
    // 边界的另一侧：`app.setValue`、`app.click` 是不碰焦点的 AX 动作，
    // `user_active` 不能顺手把它们也挡掉——那会让只读与写值的日常流程突然失灵。
    let button = button("保存").frame(150.0, 260.0, 80.0, 30.0).build();
    let field = ax_writable_field("");
    let system = FakeSystem::new()
        .with_app(app(
            TEXTEDIT,
            "文本编辑",
            501,
            vec![window(
                DOC_WINDOW,
                true,
                window_node()
                    .node(button.clone())
                    .node(field.clone())
                    .build(),
            )],
        ))
        .with_idle(0.5);
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let state = state_of(&service, TEXTEDIT, DOC_WINDOW);
    let field_index = index_of_role(&state, "AXTextArea");
    let reply = call(
        &service,
        "app.setValue",
        Some(json!({
            "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW,
            "element": field_index, "value": "新内容"
        })),
    );
    assert!(
        reply.get("error").is_none(),
        "用户刚敲过键盘时写值也该照常工作：{reply}"
    );
    assert_eq!(field.written_values(), ["新内容"]);

    let state = state_of(&service, TEXTEDIT, DOC_WINDOW);
    let button_index = index_of_role(&state, "AXButton");
    let reply = call(
        &service,
        "app.click",
        Some(json!({
            "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW, "element": button_index
        })),
    );
    assert!(
        reply.get("error").is_none(),
        "用户刚敲过键盘时点击也该照常工作：{reply}"
    );
    assert_eq!(button.performed_actions(), ["AXPress"]);
}

// ---------- 边界 ----------

#[test]
fn 应用没在运行时打字报错且一个字都不投递() {
    // 场景 11：没有这个应用就没有可投递的对象。这里不锁具体错误码：
    // 写入动作在没读过编号表时先报 `no_state`，与「应用不存在」的先后次序由实现方定。
    let system = FakeSystem::new();
    let attempts = system.text_attempts.clone();
    let events = system.events.clone();
    let activated = system.activated_pids.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let reply = type_text(&service, TEXTEDIT, DOC_WINDOW, 1, "你好");
    assert!(
        reply.get("error").is_some(),
        "应用没在运行不该报成功：{reply}"
    );
    assert!(
        attempts.lock().unwrap().is_empty(),
        "一个字都不该投递：{:?}",
        attempts.lock().unwrap()
    );
    assert!(
        events.lock().unwrap().is_empty(),
        "不该有 raise 或投递流水：{:?}",
        events.lock().unwrap()
    );
    assert!(activated.lock().unwrap().is_empty());
}

// ---------- 抬窗口之后回读主窗口 ----------

#[test]
fn 退到键盘时_目标不是主窗口_抬了却没成主窗口_不投递_报_action_unsupported() {
    let field = unwritable_field();
    let system = textedit_two_windows(field.clone());
    let posted = system.posted_texts.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let index = only_index(&state_of(&service, TEXTEDIT, OTHER_WINDOW));
    let reply = type_text(&service, TEXTEDIT, OTHER_WINDOW, index, "你好");

    assert_eq!(business_code(&reply), "action_unsupported", "{reply}");
    assert!(
        posted.lock().unwrap().is_empty(),
        "明知会落进别的窗口就不投"
    );
}
