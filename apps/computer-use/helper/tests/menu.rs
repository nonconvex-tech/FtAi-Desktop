//! `app.menu`：沿菜单栏找菜单项，找到就对它执行 `AXPress`。
//!
//! 能测的是**服务层的决定**：有没有去取菜单栏、路径走得通不通、按的是不是那一项、
//! 路径不存在时报什么、用户正在操作时做不做、不碰前台。
//!
//! **测不到的是「菜单命令真的执行了」**：`AXPress` 落到菜单项上之后应用做了什么，
//! 假系统给不出答案，只能实机看。这里只验「按了哪一项」。
//!
//! 菜单栏挂在**应用**上，不在窗口树里：假系统按 `FakeApp::with_menu_bar` 挂的树回答
//! `menu_bar_root`，节点结构照 macOS 的真实层级摆（`AXMenuBar` → `AXMenuBarItem` →
//! `AXMenu` → `AXMenuItem`）。

mod common;

use common::*;
use cu_helper::service::Service;
use cu_protocol::{AppStateResult, PeerCheck};
use serde_json::{Value, json};

/// 系统前台当时是别的应用（访达）。全程不该变。
const FINDER: &str = "com.apple.finder";

/// 一个菜单项（带 `AXPress`，可以被按）。
fn menu_item(title: &str) -> FakeNode {
    n("AXMenuItem").title(title).actions(&["AXPress"]).build()
}

/// 文本编辑的菜单栏：`格式`（斜体、粗体）与 `文件`（新建）。
fn menu_bar(bold: &FakeNode, italic: &FakeNode) -> FakeNode {
    n("AXMenuBar")
        .child(
            n("AXMenuBarItem")
                .title("格式")
                .child(n("AXMenu").node(italic.clone()).node(bold.clone())),
        )
        .child(
            n("AXMenuBarItem")
                .title("文件")
                .child(n("AXMenu").node(menu_item("新建"))),
        )
        .build()
}

fn state_of(service: &Service<FakeSystem>) -> AppStateResult {
    let reply = call(
        service,
        "app.state",
        Some(json!({ "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW })),
    );
    result_of(&reply)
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

/// 带菜单栏的文本编辑（一个主窗口，一个输入框）。
fn textedit_with_menu(bar: FakeNode) -> FakeSystem {
    FakeSystem::new()
        .with_app(
            app(
                TEXTEDIT,
                "文本编辑",
                501,
                vec![window(
                    DOC_WINDOW,
                    true,
                    window_node()
                        .child(
                            n("AXTextArea")
                                .value("")
                                .focused()
                                .settable()
                                .frame(150.0, 260.0, 400.0, 120.0),
                        )
                        .build(),
                )],
            )
            .with_menu_bar(bar),
        )
        .with_frontmost(FINDER)
}

#[test]
fn 菜单路径能走通时按下那一项() {
    // 场景 9：「格式 → 粗体」走得通 → 找到那一项并对它执行 AXPress，返回成功。
    let bold = menu_item("粗体");
    let italic = menu_item("斜体");
    let system = textedit_with_menu(menu_bar(&bold, &italic));
    let events = system.events.clone();
    let activated = system.activated_pids.clone();
    let front = system.frontmost.clone();
    let menu_bar_calls = system.menu_bar_calls.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let _ = state_of(&service);
    let reply = open_menu(&service, DOC_WINDOW, &["格式", "粗体"]);

    assert!(reply.get("error").is_none(), "菜单路径应当走得通：{reply}");
    assert_eq!(
        bold.performed_actions(),
        ["AXPress"],
        "命中的那一项要被执行 AXPress"
    );
    assert!(italic.performed_actions().is_empty(), "别的菜单项不该被按");
    assert_eq!(
        *menu_bar_calls.lock().unwrap(),
        1,
        "菜单栏取一次就够，别每层都重新取"
    );
    assert_eq!(
        *events.lock().unwrap(),
        vec!["menu_bar:501".to_string()],
        "走菜单不该 raise 窗口、也不该 activate"
    );
    assert!(activated.lock().unwrap().is_empty(), "不该发激活请求");
    assert_eq!(
        front.lock().unwrap().as_deref(),
        Some(FINDER),
        "前台应用不该变"
    );
}

#[test]
fn 菜单路径不存在时报_action_unsupported_且不按任何菜单项() {
    // 场景 10：路径不存在复用 action_unsupported，不新增错误码。
    // 关键是否定断言：不许「找不到就随便按一个」，也不许借机 raise 或激活。
    let bold = menu_item("粗体");
    let italic = menu_item("斜体");
    let system = textedit_with_menu(menu_bar(&bold, &italic));
    let events = system.events.clone();
    let activated = system.activated_pids.clone();
    let front = system.frontmost.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let _ = state_of(&service);
    for path in [vec!["格式", "下划线"], vec!["插入", "图片"]] {
        let reply = open_menu(&service, DOC_WINDOW, &path);
        assert_eq!(
            business_code(&reply),
            "action_unsupported",
            "路径 {path:?} 不存在：{reply}"
        );
    }

    assert!(
        bold.performed_actions().is_empty(),
        "路径没走通时一项都不许按"
    );
    assert!(
        italic.performed_actions().is_empty(),
        "路径没走通时一项都不许按"
    );
    let events = events.lock().unwrap();
    assert!(
        !events.iter().any(|event| event.starts_with("raise:")),
        "路径不存在不该 raise：{events:?}"
    );
    assert!(
        !events.iter().any(|event| event.starts_with("activate:")),
        "路径不存在不该激活：{events:?}"
    );
    assert!(activated.lock().unwrap().is_empty());
    assert_eq!(
        front.lock().unwrap().as_deref(),
        Some(FINDER),
        "前台应用不该变"
    );
}

#[test]
fn 用户刚在别处敲过键盘时走菜单_照常按下_不再等全局安静() {
    // 让路对齐 Codex：按菜单项不再等全局安静，只按「用户在不在操作这个应用」判
    // （见 `tests/yield_user.rs`）。这里只有全局的外部输入，文本编辑本身没被操作过。
    let bold = menu_item("粗体");
    let italic = menu_item("斜体");
    let system = textedit_with_menu(menu_bar(&bold, &italic)).with_idle(0.5);
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let _ = state_of(&service);
    let started = std::time::Instant::now();
    let reply = open_menu(&service, DOC_WINDOW, &["格式", "粗体"]);
    let elapsed = started.elapsed();

    assert!(reply.get("error").is_none(), "{reply}");
    assert!(
        reply["result"].get("waited_ms").is_none(),
        "不等用户：{reply}"
    );
    assert!(
        elapsed < std::time::Duration::from_millis(250),
        "不等全局安静：{elapsed:?}"
    );
    assert_eq!(bold.performed_actions(), ["AXPress"], "按下路径末端那一项");
    assert!(italic.performed_actions().is_empty());
}

#[test]
fn 应用没在运行时走菜单报_app_not_found_且不取菜单栏() {
    // 场景 11：应用都没在跑，既没有菜单栏可取，也不该做任何动作。
    let system = FakeSystem::new();
    let menu_bar_calls = system.menu_bar_calls.clone();
    let events = system.events.clone();
    let activated = system.activated_pids.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let reply = open_menu(&service, DOC_WINDOW, &["格式", "粗体"]);
    assert_eq!(business_code(&reply), "app_not_found", "{reply}");
    assert_eq!(
        *menu_bar_calls.lock().unwrap(),
        0,
        "应用没在运行就不该去取菜单栏"
    );
    assert!(
        events.lock().unwrap().is_empty(),
        "不该有任何流水：{:?}",
        events.lock().unwrap()
    );
    assert!(activated.lock().unwrap().is_empty());
}

#[test]
fn 窗口不存在时走菜单报_window_unavailable_且不按菜单项() {
    // 场景 11：`window_id` 对不上说明调用方拿的是过期状态。
    // 菜单栏虽然挂在应用上，但拿着一个不存在的窗口去点菜单，指的是别的状态。
    let bold = menu_item("粗体");
    let italic = menu_item("斜体");
    let system = textedit_with_menu(menu_bar(&bold, &italic));
    let activated = system.activated_pids.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let reply = open_menu(&service, 9999, &["格式", "粗体"]);
    assert_eq!(business_code(&reply), "window_unavailable", "{reply}");
    assert!(bold.performed_actions().is_empty(), "一项都不许按");
    assert!(italic.performed_actions().is_empty());
    assert!(activated.lock().unwrap().is_empty());
}
