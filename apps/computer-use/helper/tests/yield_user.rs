//! 用户在操作时的让路，对齐 Codex。
//!
//! 小程序这一侧锁三件事：
//! - 哪些输入算「用户在操作这个应用」（纯函数 `input_target`，实机监听与假系统走同一条规则）；
//! - 受管的调用在开始前怎么判：被操作的应用 `user_quiet` 内被操作过回 `user_interacting`（带
//!   `retry_after_ms`，小程序不等）；停手之后，读过状态且之后被操作过的，查找与写动作回 `user_changed`，
//!   读状态照常并清掉；没读过状态的照常执行；
//! - 定向发键、按菜单、目标已在前台的动作不再等全局安静，短抢前台前的全局等待不变。
//!
//! 「用户的输入」经 `UserHands` 模拟：光标下是谁走 `pointer_owner`、算在谁头上走 `input_target`，
//! 与真实输入监视同一条路；判定边界的用例直接喂「某进程最后被操作的时刻」。

mod common;

use common::*;
use cu_helper::config::Limits;
use cu_helper::focus_guard::PointerOwner;
use cu_helper::service::Service;
use cu_helper::system::{InputKind, WindowAtPoint, input_target, on_menu_bar};
use cu_protocol::WindowInfo;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const NOTES_WINDOW: u32 = 3001;

// ---------- 夹具 ----------

/// 假系统记下的定向发键：进程号、键、修饰键。
type PostedKeys = Arc<
    Mutex<
        Vec<(
            i32,
            cu_helper::system::KeyName,
            Vec<cu_helper::system::KeyModifier>,
        )>,
    >,
>;

/// 一张桌面：文本编辑（被操作的应用）与备忘录各开一个窗口，外加程序坞。
struct Desk {
    service: Service<FakeSystem>,
    interactions: Arc<Mutex<HashMap<i32, Instant>>>,
    /// 「保存」按钮（AX 按下）。
    save: FakeNode,
    posted_keys: PostedKeys,
    /// 此刻开着第 101 层菜单窗口的进程。
    menus_open: Arc<Mutex<HashSet<i32>>>,
}

/// 文本编辑的窗口内容：保存按钮、空文本框、画布、滚动区域。
fn editor_root(save: &FakeNode, field: &FakeNode) -> FakeNode {
    window_node()
        .node(save.clone())
        .node(field.clone())
        .child(
            n("AXGroup")
                .description("画布")
                .frame(150.0, 400.0, 400.0, 300.0),
        )
        .child(
            n("AXScrollArea")
                .actions(&["AXScrollUpByPage", "AXScrollDownByPage"])
                .frame(600.0, 300.0, 250.0, 200.0),
        )
        .build()
}

fn notes_with_window() -> FakeApp {
    let frame = rect(1000.0, 100.0, 600.0, 500.0);
    app(
        NOTES,
        "备忘录",
        NOTES_PID,
        vec![FakeWindow {
            info: WindowInfo {
                window_id: NOTES_WINDOW,
                title: Some("备忘录".to_string()),
                main: true,
                focused: true,
                minimized: false,
                on_screen: true,
                frame,
            },
            root: n("AXWindow").frame(1000.0, 100.0, 600.0, 500.0).build(),
            root_delay: Duration::ZERO,
            layer: 0,
            panel: false,
        }],
    )
}

fn desk_system(front: &str) -> (FakeSystem, FakeNode) {
    let save = button("保存").frame(600.0, 220.0, 80.0, 30.0).build();
    let field = n("AXTextField")
        .value("")
        .focused()
        .selected_text_fails(cu_helper::system::AxError::Other(-25205))
        .frame(150.0, 260.0, 200.0, 30.0)
        .build();
    let bold = n("AXMenuItem").title("粗体").actions(&["AXPress"]).build();
    let bar = n("AXMenuBar")
        .child(
            n("AXMenuBarItem")
                .title("格式")
                .child(n("AXMenu").node(bold.clone())),
        )
        .build();
    let system = FakeSystem::new()
        .with_app(
            app(
                TEXTEDIT,
                "文本编辑",
                TEXTEDIT_PID,
                vec![window(DOC_WINDOW, true, editor_root(&save, &field))],
            )
            .with_menu_bar(bar),
        )
        .with_app(notes_with_window())
        .with_dock()
        .with_dock_icon(800.0, 1030.0, 60.0, 50.0)
        .with_frontmost(front);
    (system, save)
}

fn desk_from(system: FakeSystem, save: FakeNode, limits: Limits) -> Desk {
    Desk {
        interactions: system.app_interactions.clone(),
        posted_keys: system.posted_keys.clone(),
        menus_open: system.menus_open.clone(),
        service: service_with_limits(system, limits),
        save,
    }
}

/// `front` 在前台的桌面。
fn desk(front: &str, limits: Limits) -> Desk {
    let (system, save) = desk_system(front);
    desk_from(system, save, limits)
}

/// 读状态之后拿到的编号。
struct Indices {
    save: u32,
}

impl Desk {
    fn call(&self, method: &str, extra: Value) -> Value {
        act(&self.service, method, extra)
    }

    fn state(&self) -> Value {
        self.call("app.state", json!({}))
    }

    /// 读一次状态（必须成功），返回要用的编号。
    fn read(&self) -> Indices {
        let state = read_state(&self.service);
        Indices {
            save: index_by_role(&state, "AXButton"),
        }
    }

    fn click_save(&self, at: &Indices) -> Value {
        self.call("app.click", json!({ "element": at.save }))
    }

    fn press(&self, key: &str) -> Value {
        self.call("app.pressKey", json!({ "key": key, "modifiers": [] }))
    }

    fn find(&self) -> Value {
        self.call("app.find", json!({ "text": "保存" }))
    }

    /// 被操作的应用（文本编辑）在 `ago` 以前被用户操作过。
    fn touch_editor(&self, ago: Duration) {
        touch_app(&self.interactions, TEXTEDIT_PID, ago);
    }

    /// 被操作的应用（文本编辑）的进程开着（`true`）或关掉（`false`）第 101 层菜单窗口。
    fn editor_menu(&self, open: bool) {
        let mut menus = self.menus_open.lock().unwrap();
        if open {
            menus.insert(TEXTEDIT_PID);
        } else {
            menus.remove(&TEXTEDIT_PID);
        }
    }
}

fn retry_after_ms(reply: &Value) -> u64 {
    assert_eq!(business_code(reply), "user_interacting", "{reply}");
    reply["error"]["data"]["retry_after_ms"]
        .as_u64()
        .unwrap_or_else(|| panic!("user_interacting 要带 retry_after_ms：{reply}"))
}

fn assert_ok(reply: &Value, situation: &str) {
    assert!(
        reply.get("error").is_none(),
        "{situation}：期望照常执行，实际：{reply}"
    );
}

// ---------- 哪些输入算「在操作这个应用」（input_target） ----------

const FRONT: i32 = 70;
const OTHER: i32 = 90;

const POINTERS: [PointerOwner; 4] = [
    PointerOwner::App(FRONT),
    PointerOwner::App(OTHER),
    PointerOwner::Dock,
    PointerOwner::Unknown,
];

#[test]
fn 按键算前台进程_不论光标在哪() {
    for pointer in POINTERS {
        for on_menu_bar in [false, true] {
            assert_eq!(
                input_target(InputKind::Key, Some(FRONT), pointer, on_menu_bar),
                Some(FRONT),
                "按键落在前台应用上，与光标无关：pointer={pointer:?} on_menu_bar={on_menu_bar}"
            );
        }
    }
}

#[test]
fn 没有前台进程时按键不算任何应用() {
    assert_eq!(
        input_target(InputKind::Key, None, PointerOwner::App(OTHER), false),
        None
    );
}

#[test]
fn 鼠标按下与滚动算光标下窗口的进程_不论它在不在前台() {
    for kind in [InputKind::MouseDown, InputKind::Scroll] {
        assert_eq!(
            input_target(kind, Some(FRONT), PointerOwner::App(OTHER), false),
            Some(OTHER),
            "{kind:?}：光标下是后台应用的窗口，算后台应用"
        );
        assert_eq!(
            input_target(kind, Some(FRONT), PointerOwner::App(FRONT), false),
            Some(FRONT),
            "{kind:?}：光标下是前台应用的窗口"
        );
        assert_eq!(
            input_target(kind, None, PointerOwner::App(OTHER), false),
            Some(OTHER),
            "{kind:?}：读不到前台也照样按光标下的窗口算"
        );
    }
}

#[test]
fn 光标在菜单栏上按下或滚动算前台进程() {
    for kind in [InputKind::MouseDown, InputKind::Scroll] {
        for pointer in POINTERS {
            assert_eq!(
                input_target(kind, Some(FRONT), pointer, true),
                Some(FRONT),
                "{kind:?}：菜单栏是前台应用的，pointer={pointer:?}"
            );
        }
        assert_eq!(
            input_target(kind, None, PointerOwner::Unknown, true),
            None,
            "{kind:?}：菜单栏上但读不到前台，不算任何应用"
        );
    }
}

#[test]
fn 光标在程序坞上按下或滚动不算() {
    for kind in [InputKind::MouseDown, InputKind::Scroll] {
        assert_eq!(
            input_target(kind, Some(FRONT), PointerOwner::Dock, false),
            None,
            "{kind:?}：点程序坞里的图标不算操作那个应用"
        );
    }
}

#[test]
fn 判断不了光标下是谁时按下或滚动不算() {
    for kind in [InputKind::MouseDown, InputKind::Scroll] {
        assert_eq!(
            input_target(kind, Some(FRONT), PointerOwner::Unknown, false),
            None,
            "{kind:?}：桌面、读不到窗口归属，不算"
        );
    }
}

#[test]
fn 鼠标移动与只按修饰键一律不算() {
    for front in [Some(FRONT), None] {
        for pointer in POINTERS {
            for on_menu_bar in [false, true] {
                assert_eq!(
                    input_target(InputKind::Other, front, pointer, on_menu_bar),
                    None,
                    "front={front:?} pointer={pointer:?} on_menu_bar={on_menu_bar}"
                );
            }
        }
    }
}

// ---------- 菜单栏判断（on_menu_bar） ----------
//
// 含住这一点的窗口从前往后排：第 20 层以上、第 101 层以下最靠前的那个是第 24 层，才算在菜单栏上。

/// 第 `layer` 层上的一个窗口（窗口号、进程号随层号取，各不相同）。
fn at_layer(layer: i64) -> WindowAtPoint {
    WindowAtPoint {
        window_id: 9000 + layer as u32,
        pid: 400 + layer as i32,
        layer,
    }
}

#[test]
fn 菜单栏_状态栏图标第_25_层盖在菜单栏第_24_层上_不算() {
    assert!(!on_menu_bar(&[at_layer(25), at_layer(24)]));
}

#[test]
fn 菜单栏_最前是展开的菜单第_101_层_其下是菜单栏第_24_层_算() {
    assert!(on_menu_bar(&[at_layer(101), at_layer(24)]));
}

#[test]
fn 菜单栏_只有程序坞那一层第_20_层_不算() {
    assert!(!on_menu_bar(&[at_layer(20)]));
}

#[test]
fn 菜单栏_没有窗口含住这一点_不算() {
    assert!(!on_menu_bar(&[]));
}

// ---------- 判定：user_interacting ----------

#[test]
fn 不受管的方法不受用户操作影响() {
    let desk = desk(NOTES, test_limits());
    desk.touch_editor(Duration::ZERO);

    for (method, params) in [
        ("hello", None),
        ("permissions.status", None),
        (
            "permissions.request",
            Some(json!({ "kind": "accessibility" })),
        ),
        ("apps.list", None),
        ("app.windows", Some(json!({ "bundle_id": TEXTEDIT }))),
    ] {
        let reply = call(&desk.service, method, params);
        assert_ok(&reply, method);
    }
    // 对照：同一时刻受管的调用要让路。
    let _ = retry_after_ms(&desk.state());
}

// ---------- 被操作的应用开着菜单 ----------
//
// 用户点开被操作应用的菜单后在里面移动光标（移动不算操作），满 5 秒后模型的按键、点击会落进菜单。
// 判据是被操作应用的进程有没有第 101 层菜单窗口（假系统的 `menus_open`），目标在前台、后台都算；
// 不看弹出框与组字（`front_busy`）。只挡写动作，回 `user_interacting`，`retry_after_ms` 固定 1000，
// 什么都不做。顺序：先看 5 秒安静（没满按原规则回剩余毫秒），再看菜单，再看「改过」。

/// 菜单开着时写动作回的 `retry_after_ms`：固定 1000 毫秒，不按停手了多久算。
const MENU_RETRY_MS: u64 = 1000;

/// 用户最后一次操作在这么久以前：已过默认的 `user_quiet`（5 秒）。
const LONG_AGO: Duration = Duration::from_secs(6);

#[test]
fn 菜单_被操作应用开着菜单时_读状态与查找照常返回() {
    for front in [TEXTEDIT, NOTES] {
        let desk = desk(front, test_limits());
        let _ = desk.read();
        desk.touch_editor(LONG_AGO);
        desk.editor_menu(true);

        assert_ok(&desk.state(), front);
        assert_ok(&desk.find(), front);
        // 对照：同一时刻写动作要让路——上面放行不是因为菜单的判定没生效。
        assert_eq!(
            retry_after_ms(&desk.press("escape")),
            MENU_RETRY_MS,
            "{front}"
        );
        assert!(desk.posted_keys.lock().unwrap().is_empty(), "{front}");
    }
}

// ---------- 菜单是模型自己弹的：不挡 ----------
//
// 模型能用执行无障碍动作（`AXShowMenu`）自己弹出菜单，菜单留在屏上；只按「开着菜单就挡」的话，它接着点菜单项、按 Esc
// 都会被挡满 60 秒。小程序按应用记最后一次对它执行写动作的时刻（通过让路、开始执行时记；被让路挡回的
// 不算）。菜单开着时只在两种情况下挡写动作：这个应用从没被小程序写过；或用户最后一次操作它晚于小程序
// 最后一次写它。其余放行。调用开始时的判定与等完全局安静后的重判用同一条规则。

impl Desk {
    /// 发给被操作的应用（文本编辑）的 Esc 有几次。
    fn escapes_to_editor(&self) -> usize {
        escapes_to_editor_in(&self.posted_keys)
    }
}

#[test]
fn 菜单_模型只写过别的应用_被操作的应用从没被写过而开着菜单_照旧挡() {
    // 按应用记：模型对备忘录的写动作不算写过文本编辑。
    let desk = desk(NOTES, test_limits());
    let at = desk.read();
    let to_notes = call(
        &desk.service,
        "app.pressKey",
        Some(json!({
            "bundle_id": NOTES,
            "window_id": NOTES_WINDOW,
            "key": "escape",
            "modifiers": []
        })),
    );
    assert_ok(&to_notes, "模型写的是备忘录");
    desk.editor_menu(true);

    assert_eq!(
        retry_after_ms(&desk.press("escape")),
        MENU_RETRY_MS,
        "按 Esc"
    );
    assert_eq!(retry_after_ms(&desk.click_save(&at)), MENU_RETRY_MS, "点击");
    assert_eq!(desk.escapes_to_editor(), 0, "没给文本编辑发键");
    assert!(desk.save.performed_actions().is_empty(), "保存没被按");
}

/// 定向发给文本编辑的 Esc 有几次。
fn escapes_to_editor_in(keys: &PostedKeys) -> usize {
    keys.lock()
        .unwrap()
        .iter()
        .filter(|(pid, key, _)| *pid == TEXTEDIT_PID && *key == cu_helper::system::KeyName::Escape)
        .count()
}
