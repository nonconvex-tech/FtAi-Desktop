//! 代码审查提出的 7 条行为变化的验收测试。
//!
//! 这里按 14 个验收场景逐条写：场景与行为变化的对应关系写在每个
//! 用例的注释里。能测的仍然只是**服务层的决定**——投给了谁、有没有 raise、按了哪一项、
//! 报的什么码；「事件在目标应用里真的生效」归实机验收。
//!
//! 几条「原有行为不能被改坏」的场景（场景 2、4、6、10、13、14 中的打字侧）在本批修复前
//! 就是绿的，它们是护栏：修复把新判据加进来时，不能顺手把这些已有行为一起改掉。

mod common;

use common::*;
use cu_helper::service::Service;
use cu_helper::system::AxError;
use cu_protocol::{AppStateResult, PeerCheck};
use serde_json::{Value, json};

/// 系统前台当时是别的应用（访达）。全程不该变。
const FINDER: &str = "com.apple.finder";
/// 文本编辑的第二个文档窗口，不是主窗口。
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

/// 按标题找编号。这些场景里的元素大多没有唯一的角色，用标题定位最直接。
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

fn press_key(
    service: &Service<FakeSystem>,
    window_id: u32,
    key: &str,
    modifiers: &[&str],
) -> Value {
    call(
        service,
        "app.pressKey",
        Some(json!({
            "bundle_id": TEXTEDIT, "window_id": window_id,
            "key": key, "modifiers": modifiers
        })),
    )
}

fn open_menu(service: &Service<FakeSystem>, window_id: u32, path: &[&str]) -> Value {
    call(
        service,
        "app.menu",
        Some(json!({
            "bundle_id": TEXTEDIT, "window_id": window_id, "path": path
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

/// 文本编辑一个主窗口，挂上给定的菜单栏。
fn textedit_with_bar(bar: FakeNode) -> FakeSystem {
    FakeSystem::new()
        .with_app(
            app(
                TEXTEDIT,
                "文本编辑",
                501,
                vec![window(DOC_WINDOW, true, window_node().build())],
            )
            .with_menu_bar(bar),
        )
        .with_frontmost(FINDER)
}

/// 一个真正的菜单项（带 `AXPress`，可以被按）。
fn menu_item(title: &str) -> FakeNode {
    n("AXMenuItem").title(title).actions(&["AXPress"]).build()
}

// ---------- 打字：场景 3、4（行为变化 2） ----------

#[test]
fn 打字时元素不可写且不是焦点元素报_element_not_actionable_且不投递() {
    // 场景 3：焦点在搜索框，调用方指定另一个不可写的元素。键盘事件只会进焦点元素，
    // 这时退键盘等于把文字打进了别处——必须报错、一个字都不投递。
    // 目标元素靠标题留在编号表里（有文字、无动作、值不可写）。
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
    let events = system.events.clone();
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
    assert!(
        events.lock().unwrap().is_empty(),
        "不该 raise、不该投递：{:?}",
        events.lock().unwrap()
    );
}

// ---------- 打字：场景 5（行为变化 3） ----------

#[test]
fn 打字要退键盘但_raise_失败时报错且一个字都不投递() {
    // 场景 5：目标不是主窗口，raise 的 AX 动作失败。没 raise 成功意味着文字会落进主窗口，
    // 等于已知错投还继续投——必须终止并报错。
    // 没有规定这里报哪个错误码，所以只锁「报错」与「一个字都没投递」。
    let field = unwritable_focused_field();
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
                    window_node()
                        .action_fails(AxError::Other(-25206))
                        .node(field)
                        .build(),
                ),
            ],
        ))
        .with_frontmost(FINDER);
    let attempts = system.text_attempts.clone();
    let posted = system.posted_texts.clone();
    let activated = system.activated_pids.clone();
    let front = system.frontmost.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let state = state_of(&service, OTHER_WINDOW);
    let index = only_index(&state);
    let reply = type_text(&service, OTHER_WINDOW, index, "你好");

    assert!(
        reply.get("error").is_some(),
        "raise 失败时打字必须报错，不能照样投递：{reply}"
    );
    assert!(
        attempts.lock().unwrap().is_empty(),
        "raise 失败不许「反正投了试试」：{:?}",
        attempts.lock().unwrap()
    );
    assert!(
        posted.lock().unwrap().is_empty(),
        "一个字都不该真的投出去：{:?}",
        posted.lock().unwrap()
    );
    assert!(activated.lock().unwrap().is_empty(), "不该发激活请求");
    assert_eq!(
        front.lock().unwrap().as_deref(),
        Some(FINDER),
        "前台应用不该变"
    );
}

// ---------- 打字：场景 7、8（行为变化 4） ----------

#[test]
fn 写值报错后回读也失败时报_stale_element_且不退键盘() {
    // 场景 16：写 AXValue 报错，元素在写完之后失效了——回读本身也读不到。
    // 元素都不在了，退键盘没有可投递的对象；按已定的规则报 stale_element，
    // 既不退键盘、也不投一个字。
    let field = n("AXTextArea")
        .value("")
        .focused()
        .settable()
        .selected_text_fails(AxError::Other(-25205))
        .set_value_fails(AxError::Other(-25205))
        .invalidates_on_value_write()
        .frame(150.0, 260.0, 400.0, 120.0)
        .build();
    let system = textedit_with(field.clone());
    let attempts = system.text_attempts.clone();
    let posted = system.posted_texts.clone();
    let events = system.events.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let state = state_of(&service, DOC_WINDOW);
    let index = only_index(&state);
    let reply = type_text(&service, DOC_WINDOW, index, "你好");

    assert_eq!(
        business_code(&reply),
        "stale_element",
        "回读时元素已失效：{reply}"
    );
    assert_eq!(field.written_values(), ["你好"], "写值这一步应当先试过");
    assert!(
        attempts.lock().unwrap().is_empty(),
        "元素不在了，连键盘投递都不该试：{:?}",
        attempts.lock().unwrap()
    );
    assert!(
        posted.lock().unwrap().is_empty(),
        "一个字都不该投出去：{:?}",
        posted.lock().unwrap()
    );
    let events = events.lock().unwrap();
    assert!(
        !events.iter().any(|event| event.starts_with("post_text:")),
        "流水里不该出现投递：{events:?}"
    );
}

// ---------- 菜单：场景 11、12、13（行为变化 6） ----------

#[test]
fn 单级路径指向菜单栏项时报_action_unsupported_且不发任何动作() {
    // 场景 11：调用方少写了一层，`["格式"]` 命中的是菜单栏上那一项（`AXMenuBarItem`）。
    // 对它执行 AXPress 会把整个菜单在屏幕上展开，与「全程不改界面」直接冲突。
    let bold = menu_item("粗体");
    let format = n("AXMenuBarItem")
        .title("格式")
        .child(n("AXMenu").node(bold.clone()))
        .build();
    let bar = n("AXMenuBar").node(format.clone()).build();
    let system = textedit_with_bar(bar);
    let events = system.events.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let reply = open_menu(&service, DOC_WINDOW, &["格式"]);

    assert_eq!(
        business_code(&reply),
        "action_unsupported",
        "单级路径指向菜单栏项时不许按：{reply}"
    );
    assert!(
        format.performed_actions().is_empty(),
        "菜单栏项一律不许按（会把菜单展开）：{:?}",
        format.performed_actions()
    );
    assert!(
        bold.performed_actions().is_empty(),
        "它下面的菜单项也不许按：{:?}",
        bold.performed_actions()
    );
    assert_eq!(
        *events.lock().unwrap(),
        vec!["menu_bar:501".to_string()],
        "除了取菜单栏，不该有任何动作"
    );
}

#[test]
fn 路径末节点是禁用的菜单项时报_action_unsupported_且不按() {
    // 场景 12：禁用的菜单项按了也不会执行功能，却算一次真实的界面动作。
    // 与「按了没用」同一类信号，按 `action_unsupported` 报、一个动作都不发。
    //
    // 前台必须是目标应用：应用在后台时菜单项同样会变灰，那种灰是「先激活再试」的信号
    // （见下一条测试），不是「这一项做不到」。这条验的是「已经在前台还是灰」的那种。
    let bold = n("AXMenuItem")
        .title("粗体")
        .actions(&["AXPress"])
        .disabled()
        .build();
    let bar = n("AXMenuBar")
        .child(
            n("AXMenuBarItem")
                .title("格式")
                .child(n("AXMenu").node(bold.clone())),
        )
        .build();
    let system = textedit_with_bar(bar).with_frontmost(TEXTEDIT);
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let reply = open_menu(&service, DOC_WINDOW, &["格式", "粗体"]);

    assert_eq!(
        business_code(&reply),
        "action_unsupported",
        "禁用的菜单项不许按：{reply}"
    );
    assert!(
        bold.performed_actions().is_empty(),
        "禁用的菜单项一个动作都不许发：{:?}",
        bold.performed_actions()
    );
}

#[test]
fn 应用不在前台时禁用的菜单项报_foreground_not_allowed_而不是_action_unsupported() {
    // 实机实测：TextEdit 在后台时「编辑」菜单的粘贴与全选全是灰的，切到前台立刻变亮。
    // 这一步要短抢前台，没给 foreground=auto 就报 foreground_not_allowed
    // （由 needs_foreground 改名而来）；报 `action_unsupported` 会让模型以为这条路走不通。
    // 一个动作同样都不许发。
    let bold = n("AXMenuItem")
        .title("粗体")
        .actions(&["AXPress"])
        .disabled()
        .build();
    let bar = n("AXMenuBar")
        .child(
            n("AXMenuBarItem")
                .title("格式")
                .child(n("AXMenu").node(bold.clone())),
        )
        .build();
    let system = textedit_with_bar(bar).with_frontmost(FINDER);
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let reply = open_menu(&service, DOC_WINDOW, &["格式", "粗体"]);

    assert_eq!(
        business_code(&reply),
        "foreground_not_allowed",
        "后台变灰的菜单项要报「这一轮不许抢」：{reply}"
    );
    assert!(
        bold.performed_actions().is_empty(),
        "一个动作都不许发：{:?}",
        bold.performed_actions()
    );
}

#[test]
fn 正常的两级菜单路径照常按下() {
    // 场景 13（护栏）：末节点是真正的菜单项、又启用着，照常执行 AXPress。
    // 角色与启用校验不能把正常路径一起挡掉。
    let bold = menu_item("粗体");
    let italic = menu_item("斜体");
    let bar = n("AXMenuBar")
        .child(
            n("AXMenuBarItem")
                .title("格式")
                .child(n("AXMenu").node(italic.clone()).node(bold.clone())),
        )
        .build();
    let system = textedit_with_bar(bar);
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let reply = open_menu(&service, DOC_WINDOW, &["格式", "粗体"]);

    assert!(reply.get("error").is_none(), "正常路径应当走得通：{reply}");
    assert_eq!(
        bold.performed_actions(),
        ["AXPress"],
        "命中的那一项要被按下"
    );
    assert!(
        italic.performed_actions().is_empty(),
        "别的菜单项不该被按：{:?}",
        italic.performed_actions()
    );
}

// ---------- 投递失败：场景 14（行为变化 7） ----------

#[test]
fn 键盘投递被拒收时打字与按键报同一个错误码() {
    // 场景 14：同一个「投递不进去」的底层失败，两条路必须回报同一个错误码。
    // 打字侧现在就从 `Ok(None)` 分支回 action_unsupported；按键侧走的是系统错误映射，
    // 修复前会报成 internal_error，模型分不清两者是同一件事。
    let typing_system = textedit_with(unwritable_focused_field()).with_post_text_failure();
    let typing_service = Service::new(typing_system, test_limits(), PeerCheck::SameUser);
    let state = state_of(&typing_service, DOC_WINDOW);
    let index = only_index(&state);
    let typing = type_text(&typing_service, DOC_WINDOW, index, "你好");

    // 定向投递失败之后要短抢前台，没给 foreground=auto，两条路都报 foreground_not_allowed。
    let key_system = textedit_with(unwritable_focused_field()).with_post_key_failure();
    let key_service = Service::new(key_system, test_limits(), PeerCheck::SameUser);
    let key = press_key(&key_service, DOC_WINDOW, "return", &[]);

    assert_eq!(
        business_code(&typing),
        "foreground_not_allowed",
        "打字退键盘时投递被拒收：{typing}"
    );
    assert_eq!(
        business_code(&key),
        "foreground_not_allowed",
        "按键投递被拒收：同一个失败要报同一个码：{key}"
    );
}
