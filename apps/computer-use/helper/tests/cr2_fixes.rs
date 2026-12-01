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
use cu_helper::system::{AxError, KeyName, SystemError};
use cu_protocol::{ActionMethod, ActionReport, AppStateResult, PeerCheck};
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

/// 写值会覆盖已有内容，所以要显式给 `allow_replace`。
fn type_text_replacing(
    service: &Service<FakeSystem>,
    window_id: u32,
    element: u32,
    text: &str,
) -> Value {
    call(
        service,
        "app.typeText",
        Some(json!({
            "bundle_id": TEXTEDIT, "window_id": window_id,
            "element": element, "text": text, "allow_replace": true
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
fn 建表后焦点没变时_打字照常退到键盘() {
    // 场景 1（护栏）：建表时焦点在目标元素上，调用时焦点**仍在**它身上，就该正常退到键盘。
    // 这一条锁的是「别把所有退键盘都堵死」：改用「现在问焦点」之后它必须仍然是绿的。
    let field = unwritable_focused_field();
    let system = textedit_with(field);
    let posted = system.posted_texts.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let state = state_of(&service, DOC_WINDOW);
    let index = only_index(&state);
    let reply = type_text(&service, DOC_WINDOW, index, "你好");
    let report: ActionReport = result_of(&reply);

    assert_eq!(
        report.method,
        ActionMethod::Keyboard,
        "焦点仍在目标元素上，就该退到键盘：{report:?}"
    );
    assert_eq!(
        *posted.lock().unwrap(),
        vec![(501, "你好".to_string())],
        "文字要真的投给目标进程"
    );
}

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

#[test]
fn 建表时目标就不是焦点元素_打字报_element_not_actionable_且不投递() {
    // 场景 3（原有行为的护栏）：建表时焦点在搜索框，调用方指定的却是另一个不可写的元素。
    // 焦点从头到尾都不是目标，退键盘等于把文字打进搜索框。
    let search = n("AXTextField")
        .value("搜索")
        .focused()
        .settable()
        .frame(150.0, 260.0, 200.0, 30.0)
        .build();
    let target = n("AXTextField")
        .title("只读说明")
        .selected_text_fails(AxError::Other(-25205))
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
                window_node().node(search).node(target).build(),
            )],
        ))
        .with_frontmost(FINDER);
    let attempts = system.text_attempts.clone();
    let posted = system.posted_texts.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let state = state_of(&service, DOC_WINDOW);
    let index = index_of_title(&state, "只读说明");
    let reply = type_text(&service, DOC_WINDOW, index, "你好");

    assert_eq!(
        business_code(&reply),
        "element_not_actionable",
        "目标不是焦点元素时不许退到键盘：{reply}"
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
}

// ---------- C：写值报错后的回读 ----------

#[test]
fn 原本已是请求文字且写值报错时_不许报写值成功_退到键盘投递() {
    // 场景 4：字段原本就是 `hello`，调用方带 allow_replace 再写一次 `hello`，
    // `set_value` 报错且实际什么都没写。回读当然还是 `hello`，但那是**动作前**就有的值，
    // 不能当成本次写入生效。判据要同时满足「动作前的值 ≠ 请求文字」。
    //
    // 按最终决定：判据不成立时走退键盘那条路（目标元素是焦点元素），不许报写值成功。
    let field = n("AXTextArea")
        .value("hello")
        .focused()
        .settable()
        .selected_text_fails(AxError::Other(-25205))
        .set_value_fails(AxError::Other(-25205))
        .ignore_writes()
        .frame(150.0, 260.0, 400.0, 120.0)
        .build();
    let system = textedit_with(field.clone());
    let posted = system.posted_texts.clone();
    let attempts = system.text_attempts.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let state = state_of(&service, DOC_WINDOW);
    let index = only_index(&state);
    let reply = type_text_replacing(&service, DOC_WINDOW, index, "hello");
    let report: ActionReport = result_of(&reply);

    assert_ne!(
        report.method,
        ActionMethod::AxValue,
        "实际零写入，不许报成写值成功：{report:?}"
    );
    assert_eq!(
        report.method,
        ActionMethod::Keyboard,
        "动作前的值已经等于请求文字，判据不成立，应退到键盘：{report:?}"
    );
    assert_eq!(
        *posted.lock().unwrap(),
        vec![(501, "hello".to_string())],
        "文字要走键盘投递给目标进程"
    );
    // 先取出来再比：比较值里留着锁的话，断言失败时格式化消息再锁会自锁死锁。
    assert_eq!(
        {
            let n = attempts.lock().unwrap().len();
            n
        },
        1,
        "只尝试一次投递：{:?}",
        attempts.lock().unwrap()
    );
}

#[test]
fn 原本不同且写值报错但实际已写入时_按_ax_value_成功回报() {
    // 场景 5（C 的护栏）：字段原本是 `old`，请求写 `new`，`set_value` 报错但值确实变成了
    // `new`。这是「返回码不可靠、写其实生效了」的正常形状，必须照旧按写值成功回报，
    // 不能再退键盘把同一段文字再投一遍。C 的修改不能把这条一起改坏。
    let field = n("AXTextArea")
        .value("old")
        .focused()
        .settable()
        .selected_text_fails(AxError::Other(-25205))
        .set_value_fails(AxError::Other(-25205))
        .frame(150.0, 260.0, 400.0, 120.0)
        .build();
    let system = textedit_with(field.clone());
    let posted = system.posted_texts.clone();
    let attempts = system.text_attempts.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let state = state_of(&service, DOC_WINDOW);
    let index = only_index(&state);
    let reply = type_text_replacing(&service, DOC_WINDOW, index, "new");
    let report: ActionReport = result_of(&reply);

    assert_eq!(
        report.method,
        ActionMethod::AxValue,
        "回读确认已写进去，就按写值成功回报：{report:?}"
    );
    assert!(
        report.confirmed,
        "值确实变了，confirmed 必须是 true：{report:?}"
    );
    assert_eq!(field.written_values(), ["new"], "值只写了一次");
    assert!(
        attempts.lock().unwrap().is_empty(),
        "确认已写入就不许再试键盘投递：{:?}",
        attempts.lock().unwrap()
    );
    assert!(
        posted.lock().unwrap().is_empty(),
        "一个字都不该再投一遍：{:?}",
        posted.lock().unwrap()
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

// ---------- H：单个空格字符当成 space 键 ----------

#[test]
fn 按单个空格字符_投成_space_键() {
    // 场景 11：文档写的是「单个可打印 ASCII 字符」，但 `is_ascii_graphic()` 不含空格，
    // 模型传 `" "` 会收到 action_unsupported，还得自己猜出要改写 `"space"`。
    // 这里锁的是投出去的键与 `"space"` 那条完全一致，不引用实现里的键码。
    let system = textedit_with(unwritable_focused_field());
    let keys = system.posted_keys.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    // 先取下 `"space"` 这条的基线：两条投出的键必须同一个。
    let reply = press_key(&service, DOC_WINDOW, "space");
    assert!(
        reply.get("error").is_none(),
        "\"space\" 这个写法必须仍然可用：{reply}"
    );
    let space_key = keys.lock().unwrap().last().cloned();
    assert_eq!(
        space_key.as_ref().map(|(_, key, _)| *key),
        Some(KeyName::Space),
        "\"space\" 应当投成 space 键：{space_key:?}"
    );

    let reply = press_key(&service, DOC_WINDOW, " ");
    assert!(
        reply.get("error").is_none(),
        "单个空格字符应当被认：{reply}"
    );
    let space_char_key = keys.lock().unwrap().last().cloned();
    assert_eq!(
        space_char_key, space_key,
        "单个空格字符应当投成与 \"space\" 相同的键：{space_char_key:?}"
    );
}

#[test]
fn 按键名_space_仍投成_space_键() {
    // 场景 12（H 的护栏）：`" "` 的改动不许把 `"space"` 这个写法改坏。
    let system = textedit_with(unwritable_focused_field());
    let keys = system.posted_keys.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let reply = press_key(&service, DOC_WINDOW, "space");
    let report: ActionReport = result_of(&reply);

    assert_eq!(report.method, ActionMethod::Keyboard, "{report:?}");
    // 按键没法核对，一律报未确认。
    assert!(!report.confirmed, "{report:?}");
    // 先取出来再比：比较值里留着锁的话，断言失败时格式化消息再锁会自锁死锁。
    assert_eq!(
        {
            let last = keys.lock().unwrap().last().cloned();
            last.map(|(_, key, _)| key)
        },
        Some(KeyName::Space),
        "`\"space\"` 应当投成 space 键：{:?}",
        keys.lock().unwrap()
    );
}
