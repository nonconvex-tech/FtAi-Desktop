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
use cu_protocol::{Point, WindowInfo};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// 缩短的「停手多久算停」：要等它过去的用例不必真等 5 秒。
const QUIET: Duration = Duration::from_millis(300);
/// 等 `QUIET` 过去时多睡一截，免得卡在边界上。
const PAST_QUIET: Duration = Duration::from_millis(450);
/// 「立刻回」的上限。比测试限额里等用户的上限（`user_wait` 300 毫秒）短：
/// 还按旧规矩等全局安静的实现会超过它。
const PROMPT: Duration = Duration::from_millis(200);

const NOTES_WINDOW: u32 = 3001;
/// 文本编辑的第二个窗口。
const SECOND_WINDOW: u32 = 12;

/// 文本编辑窗口里的一点（屏幕坐标；窗口在 (100, 200) 起 800 × 600）。
const ON_EDITOR: Point = Point { x: 300.0, y: 450.0 };
/// 备忘录窗口里的一点（窗口在 (1000, 100) 起 600 × 500，与文本编辑不重叠）。
const ON_NOTES: Point = Point {
    x: 1200.0,
    y: 300.0,
};
/// 菜单栏上的一点：没有任何应用窗口。
const ON_MENU_BAR: Point = Point { x: 400.0, y: 10.0 };
/// 程序坞里一个图标上的一点（见 `desk` 里的 `with_dock_icon`）。
const ON_DOCK_ICON: Point = Point {
    x: 820.0,
    y: 1050.0,
};

fn quiet_limits() -> Limits {
    Limits {
        user_quiet: QUIET,
        ..test_limits()
    }
}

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
/// 假系统记下的后台原始点击，与投递时附带的说明。
type RawClicks = Arc<Mutex<Vec<(cu_helper::system::RawClick, Option<String>)>>>;
/// 假系统记下的后台滚轮，与投递时附带的说明。
type RawWheels = Arc<Mutex<Vec<(cu_helper::system::RawWheel, Option<String>)>>>;

/// 一张桌面：文本编辑（被操作的应用）与备忘录各开一个窗口，外加程序坞。
struct Desk {
    service: Service<FakeSystem>,
    hands: UserHands,
    interactions: Arc<Mutex<HashMap<i32, Instant>>>,
    /// 「保存」按钮（AX 按下）。
    save: FakeNode,
    /// 读得到值、AX 写不进去的空文本框：打字会退到定向发键。
    field: FakeNode,
    /// 菜单栏「格式 → 粗体」。
    bold: FakeNode,
    events: Arc<Mutex<Vec<String>>>,
    posted_keys: PostedKeys,
    posted_texts: Arc<Mutex<Vec<(i32, String)>>>,
    text_attempts: Arc<Mutex<Vec<(i32, String)>>>,
    raw_clicks: RawClicks,
    raw_wheels: RawWheels,
    moved: Arc<Mutex<Vec<Point>>>,
    dragged: Arc<Mutex<Vec<(Point, Point)>>>,
    clipboard_writes: Arc<Mutex<Vec<Option<String>>>>,
    window_root_calls: Arc<Mutex<usize>>,
    activated: Arc<Mutex<Vec<i32>>>,
    restored: Arc<Mutex<Vec<u32>>>,
    /// 此刻开着第 101 层菜单窗口的进程。
    menus_open: Arc<Mutex<HashSet<i32>>>,
    /// 前台开着弹出框或在组字。
    front_busy: Arc<Mutex<bool>>,
    /// 全局多少秒没有外部输入（不足 1 秒算「用户刚动过」）。设成无穷大就是用户停手了。
    idle: Arc<Mutex<f64>>,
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

fn desk_system(front: &str) -> (FakeSystem, FakeNode, FakeNode, FakeNode) {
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
    (system, save, field, bold)
}

fn desk_from(
    system: FakeSystem,
    save: FakeNode,
    field: FakeNode,
    bold: FakeNode,
    limits: Limits,
) -> Desk {
    Desk {
        hands: system.hands(),
        interactions: system.app_interactions.clone(),
        events: system.events.clone(),
        posted_keys: system.posted_keys.clone(),
        posted_texts: system.posted_texts.clone(),
        text_attempts: system.text_attempts.clone(),
        raw_clicks: system.raw_clicks.clone(),
        raw_wheels: system.raw_wheels.clone(),
        moved: system.moved_mouse.clone(),
        dragged: system.dragged_mouse.clone(),
        clipboard_writes: system.clipboard_writes.clone(),
        window_root_calls: system.window_root_calls.clone(),
        activated: system.activated_pids.clone(),
        restored: system.restored_windows.clone(),
        menus_open: system.menus_open.clone(),
        front_busy: system.front_busy.clone(),
        idle: system.idle.clone(),
        service: service_with_limits(system, limits),
        save,
        field,
        bold,
    }
}

/// `front` 在前台的桌面。
fn desk(front: &str, limits: Limits) -> Desk {
    let (system, save, field, bold) = desk_system(front);
    desk_from(system, save, field, bold, limits)
}

/// 读状态之后拿到的编号。
struct Indices {
    save: u32,
    field: u32,
    canvas_point: Value,
    area: u32,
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
            field: index_by_role(&state, "AXTextField"),
            // 画布里窗口内 (100, 250) 那一点，屏幕 (200, 450)。
            canvas_point: json!({ "x": 100.0, "y": 250.0 }),
            area: index_by_role(&state, "AXScrollArea"),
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

    fn type_in(&self, at: &Indices) -> Value {
        self.call(
            "app.typeText",
            json!({ "element": at.field, "text": "你好" }),
        )
    }

    fn menu(&self) -> Value {
        self.call("app.menu", json!({ "path": ["格式", "粗体"] }))
    }

    /// 被操作的应用（文本编辑）在 `ago` 以前被用户操作过。
    fn touch_editor(&self, ago: Duration) {
        touch_app(&self.interactions, TEXTEDIT_PID, ago);
    }

    /// 全部受管的调用：读状态、查找、各写动作。
    fn managed_calls(&self, at: &Indices) -> Vec<(&'static str, Value)> {
        vec![
            ("app.state", json!({})),
            ("app.find", json!({ "text": "保存" })),
            ("app.click", json!({ "element": at.save })),
            ("app.click", json!({ "point": at.canvas_point.clone() })),
            (
                "app.typeText",
                json!({ "element": at.field, "text": "你好" }),
            ),
            ("app.pressKey", json!({ "key": "escape", "modifiers": [] })),
            (
                "app.scroll",
                json!({ "element": at.area, "direction": "down" }),
            ),
            (
                "app.drag",
                json!({
                    "from": { "x": 60.0, "y": 220.0 },
                    "to": { "x": 300.0, "y": 400.0 },
                    "foreground": "auto"
                }),
            ),
            ("app.menu", json!({ "path": ["格式", "粗体"] })),
            (
                "app.hover",
                json!({ "point": { "x": 100.0, "y": 250.0 }, "foreground": "auto" }),
            ),
            ("app.paste", json!({ "text": "你好" })),
        ]
        .into_iter()
        .chain(other_writes(at))
        .collect()
    }

    /// 全部写动作：受管的调用去掉读状态与查找。
    fn writes(&self, at: &Indices) -> Vec<(&'static str, Value)> {
        self.managed_calls(at)
            .into_iter()
            .filter(|(method, _)| !matches!(*method, "app.state" | "app.find"))
            .collect()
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

    /// 什么都没做：没投任何事件、没按任何元素、没写剪贴板、没激活。
    fn assert_nothing_done(&self, situation: &str) {
        assert!(
            self.events.lock().unwrap().is_empty(),
            "{situation}：不该有 raise、激活或投递：{:?}",
            self.events.lock().unwrap()
        );
        assert!(
            self.posted_keys.lock().unwrap().is_empty(),
            "{situation}：不该按键"
        );
        assert!(
            self.posted_texts.lock().unwrap().is_empty(),
            "{situation}：不该打字"
        );
        assert!(
            self.text_attempts.lock().unwrap().is_empty(),
            "{situation}：连打字都不该试"
        );
        assert!(
            self.raw_clicks.lock().unwrap().is_empty(),
            "{situation}：不该点"
        );
        assert!(
            self.raw_wheels.lock().unwrap().is_empty(),
            "{situation}：不该滚"
        );
        assert!(
            self.moved.lock().unwrap().is_empty(),
            "{situation}：光标不该动"
        );
        assert!(
            self.dragged.lock().unwrap().is_empty(),
            "{situation}：不该拖"
        );
        assert!(
            self.clipboard_writes.lock().unwrap().is_empty(),
            "{situation}：不该写剪贴板"
        );
        assert!(
            self.activated.lock().unwrap().is_empty(),
            "{situation}：不该激活"
        );
        assert!(
            self.restored.lock().unwrap().is_empty(),
            "{situation}：不该恢复窗口"
        );
        assert!(
            self.save.performed_actions().is_empty(),
            "{situation}：保存按钮不该被按"
        );
        assert!(
            self.bold.performed_actions().is_empty(),
            "{situation}：菜单项不该被按"
        );
        assert!(
            self.field.written_selected_texts().is_empty()
                && self.field.written_values().is_empty(),
            "{situation}：文本框不该被写"
        );
    }
}

fn retry_after_ms(reply: &Value) -> u64 {
    assert_eq!(business_code(reply), "user_interacting", "{reply}");
    reply["error"]["data"]["retry_after_ms"]
        .as_u64()
        .unwrap_or_else(|| panic!("user_interacting 要带 retry_after_ms：{reply}"))
}

fn timed(call: impl FnOnce() -> Value) -> (Value, Duration) {
    let started = Instant::now();
    let reply = call();
    (reply, started.elapsed())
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

// ---------- 限额 ----------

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

#[test]
fn 停手满_5_秒才算停_是默认值() {
    assert_eq!(Limits::default().user_quiet, Duration::from_secs(5));
}

// ---------- 判定：user_interacting ----------

#[test]
fn 被操作的应用刚被操作过_全部受管调用立刻回_user_interacting_什么都不做() {
    let desk = desk(NOTES, test_limits());
    let at = desk.read();
    let roots_after_read = *desk.window_root_calls.lock().unwrap();
    desk.touch_editor(Duration::ZERO);

    for (method, extra) in desk.managed_calls(&at) {
        let (reply, elapsed) = timed(|| desk.call(method, extra.clone()));
        let retry = retry_after_ms(&reply);
        assert!(
            retry > 0 && retry <= 5000,
            "{method}：还差不到 5 秒：{reply}"
        );
        assert!(
            elapsed < PROMPT,
            "{method}：小程序不等用户，立刻回（等待放在插件里）：{elapsed:?}"
        );
    }
    desk.assert_nothing_done("用户在操作");
    assert_eq!(
        *desk.window_root_calls.lock().unwrap(),
        roots_after_read,
        "读状态被挡回来时不该去读界面树"
    );
}

#[test]
fn retry_after_ms_是还差多少毫秒才满_user_quiet() {
    // 默认 5 秒：用户 3 秒前停手，还差约 2000 毫秒。
    let desk = desk(NOTES, test_limits());
    desk.touch_editor(Duration::from_secs(3));
    let retry = retry_after_ms(&desk.state());
    assert!(
        (1900..=2000).contains(&retry),
        "停手 3 秒、要 5 秒：还差约 2000 毫秒，实际 {retry}"
    );

    desk.touch_editor(Duration::from_millis(4900));
    let retry = retry_after_ms(&desk.state());
    assert!((1..=100).contains(&retry), "还差约 100 毫秒，实际 {retry}");

    // 满 5 秒就放行；之前被挡回来的读状态都不算读过，这次照常读。
    desk.touch_editor(Duration::from_millis(5100));
    assert_ok(&desk.state(), "停手已满 5 秒");
}

#[test]
fn 别的进程被操作_不影响被操作的应用() {
    let desk = desk(NOTES, test_limits());
    let at = desk.read();
    touch_app(&desk.interactions, NOTES_PID, Duration::ZERO);

    let (state, elapsed) = timed(|| desk.state());
    assert_ok(&state, "读状态");
    assert!(elapsed < Duration::from_secs(1), "{elapsed:?}");
    assert_ok(&desk.find(), "查找");
    // 点击之后编号表作废（动作后的常规），所以查找排在它前面。AX 按下之后要等 500 毫秒回读核对，不套 PROMPT。
    assert_ok(&desk.click_save(&at), "点击");
    assert_eq!(desk.save.performed_actions(), ["AXPress"]);
    let (key, elapsed) = timed(|| desk.press("escape"));
    assert_ok(&key, "按键");
    assert!(elapsed < PROMPT, "{elapsed:?}");
    assert_eq!(desk.posted_keys.lock().unwrap().len(), 1);
    assert_ok(&desk.menu(), "按菜单");
    assert_eq!(desk.bold.performed_actions(), ["AXPress"]);

    // 对照：同一张桌面上被操作的应用自己被操作过就要让路——上面放行不是因为判定没生效。
    desk.touch_editor(Duration::ZERO);
    let _ = retry_after_ms(&desk.state());
}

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

// ---------- 判定：user_changed ----------

#[test]
fn 读过状态之后被操作过_停手后查找与写动作回_user_changed_什么都不做() {
    let desk = desk(NOTES, quiet_limits());
    let at = desk.read();
    desk.touch_editor(Duration::ZERO);
    std::thread::sleep(PAST_QUIET);

    for (method, extra) in desk.managed_calls(&at) {
        if method == "app.state" {
            continue;
        }
        let (reply, elapsed) = timed(|| desk.call(method, extra.clone()));
        assert_eq!(business_code(&reply), "user_changed", "{method}：{reply}");
        assert!(
            reply["error"]["data"].get("retry_after_ms").is_none(),
            "{method}：user_changed 不带 retry_after_ms：{reply}"
        );
        assert!(elapsed < PROMPT, "{method}：立刻退回：{elapsed:?}");
    }
    desk.assert_nothing_done("用户改过");
}

#[test]
fn 读一次状态清掉_改过_之后照常执行() {
    let desk = desk(NOTES, quiet_limits());
    let at = desk.read();
    desk.touch_editor(Duration::ZERO);
    std::thread::sleep(PAST_QUIET);
    assert_eq!(business_code(&desk.click_save(&at)), "user_changed");

    let state = desk.state();
    assert_ok(&state, "停手之后读状态照常返回");
    let _ = desk.read();

    // 写动作之后编号表作废，查找排在前面。
    assert_ok(&desk.find(), "重读之后查找");
    assert_ok(&desk.press("escape"), "重读之后按键");
    assert_eq!(desk.posted_keys.lock().unwrap().len(), 1);
    let at = desk.read();
    assert_ok(&desk.click_save(&at), "重读之后点击");
    assert_eq!(desk.save.performed_actions(), ["AXPress"]);
}

#[test]
fn 读状态被挡回来不算读过_停手后动作仍回_user_changed() {
    let desk = desk(NOTES, quiet_limits());
    let at = desk.read();
    desk.touch_editor(Duration::ZERO);
    let _ = retry_after_ms(&desk.state());
    std::thread::sleep(PAST_QUIET);

    assert_eq!(
        business_code(&desk.click_save(&at)),
        "user_changed",
        "最后一次成功的读状态在用户操作之前"
    );
    assert!(desk.save.performed_actions().is_empty());
}

#[test]
fn 用户最后一次操作早于最后一次读状态_不判改过() {
    let desk = desk(NOTES, quiet_limits());
    desk.touch_editor(Duration::from_secs(1));
    let at = desk.read();

    assert_ok(&desk.find(), "查找");
    assert_ok(&desk.click_save(&at), "点击");
    assert_eq!(desk.save.performed_actions(), ["AXPress"]);
    assert_ok(&desk.press("escape"), "按键");
    assert_eq!(desk.posted_keys.lock().unwrap().len(), 1);

    // 对照：读状态之后用户再操作一次，停手后就判改过——比的是先后，不是「有没有操作过」。
    let at = desk.read();
    desk.touch_editor(Duration::ZERO);
    std::thread::sleep(PAST_QUIET);
    assert_eq!(business_code(&desk.click_save(&at)), "user_changed");
    assert_eq!(
        desk.save.performed_actions(),
        ["AXPress"],
        "只按过前面那一次"
    );
}

#[test]
fn 没读过状态的应用不判改过_停手后照常执行() {
    let desk = desk(NOTES, quiet_limits());
    desk.touch_editor(Duration::from_secs(1));

    let (key, elapsed) = timed(|| desk.press("escape"));
    assert_ok(&key, "没读过状态的按键");
    assert!(elapsed < PROMPT, "{elapsed:?}");
    assert_eq!(desk.posted_keys.lock().unwrap().len(), 1);
    assert_ok(&desk.menu(), "没读过状态的菜单");
    assert_eq!(desk.bold.performed_actions(), ["AXPress"]);

    // 对照：读过状态之后用户再操作，停手后按键就判改过。
    let _ = desk.read();
    desk.touch_editor(Duration::ZERO);
    std::thread::sleep(PAST_QUIET);
    assert_eq!(business_code(&desk.press("escape")), "user_changed");
    assert_eq!(desk.posted_keys.lock().unwrap().len(), 1, "这次没有执行");
}

#[test]
fn 没读过状态时坐标点击停手后不退回改过_回复与用户没操作过时一样() {
    // 小程序的坐标点击本来就要先读过这个窗口的状态（命中测试用编号表），没读过报 `no_state`。
    // 这里只锁「不因用户操作过而退回 user_changed」：回复与一张用户从没碰过的桌面上的同一次调用一样。
    let control = desk(NOTES, quiet_limits());
    let expected = control.call("app.click", json!({ "point": { "x": 100.0, "y": 250.0 } }));

    let desk = desk(NOTES, quiet_limits());
    desk.touch_editor(Duration::from_secs(1));
    let reply = desk.call("app.click", json!({ "point": { "x": 100.0, "y": 250.0 } }));

    assert_ne!(
        reply["error"]["data"]["code"], "user_changed",
        "没读过状态不判改过：{reply}"
    );
    assert_eq!(reply["error"], expected["error"], "{reply} vs {expected}");
    assert_eq!(reply["result"], expected["result"], "{reply} vs {expected}");

    // 对照：用户正在操作时同一次调用要让路（检查在调用开始前，排在「没读过状态」之前）。
    desk.touch_editor(Duration::ZERO);
    let _ = retry_after_ms(&desk.call("app.click", json!({ "point": { "x": 100.0, "y": 250.0 } })));
}

#[test]
fn 读过状态按包名算_换一个窗口也判改过() {
    // 「读过状态」按应用（包名）记，不按窗口：读了 A 窗口，用户改过之后对 B 窗口的动作同样退回。
    let save = button("保存").frame(600.0, 220.0, 80.0, 30.0).build();
    let field = n("AXTextField")
        .value("")
        .focused()
        .frame(150.0, 260.0, 200.0, 30.0)
        .build();
    let system = FakeSystem::new()
        .with_app(app(
            TEXTEDIT,
            "文本编辑",
            TEXTEDIT_PID,
            vec![
                window(DOC_WINDOW, true, editor_root(&save, &field)),
                window(SECOND_WINDOW, false, window_node().build()),
            ],
        ))
        .with_app(notes())
        .with_frontmost(NOTES);
    let interactions = system.app_interactions.clone();
    let keys = system.posted_keys.clone();
    let service = service_with_limits(system, quiet_limits());

    let _ = read_state_of(&service, DOC_WINDOW);
    touch_app(&interactions, TEXTEDIT_PID, Duration::ZERO);
    std::thread::sleep(PAST_QUIET);
    let reply = act_on(
        &service,
        "app.pressKey",
        SECOND_WINDOW,
        json!({ "key": "escape", "modifiers": [] }),
    );

    assert_eq!(business_code(&reply), "user_changed", "{reply}");
    assert!(keys.lock().unwrap().is_empty());
}

// ---------- 设值、执行动作、恢复窗口同样受管 ----------

/// 与其他写动作完全一致地受管的三个写动作。
fn other_writes(at: &Indices) -> Vec<(&'static str, Value)> {
    vec![
        (
            "app.setValue",
            json!({ "element": at.field, "value": "新内容" }),
        ),
        (
            "app.performAction",
            json!({ "element": at.save, "action": "AXPress" }),
        ),
        ("app.restoreWindow", json!({})),
    ]
}

#[test]
fn 设值_执行动作_恢复窗口_用户在操作时立刻回_user_interacting_什么都不做() {
    let desk = desk(NOTES, test_limits());
    let at = desk.read();
    desk.touch_editor(Duration::ZERO);

    for (method, extra) in other_writes(&at) {
        let (reply, elapsed) = timed(|| desk.call(method, extra.clone()));
        let retry = retry_after_ms(&reply);
        assert!(retry > 0 && retry <= 5000, "{method}：{reply}");
        assert!(elapsed < PROMPT, "{method}：立刻回：{elapsed:?}");
    }
    desk.assert_nothing_done("用户在操作");
}

#[test]
fn 设值_执行动作_恢复窗口_读过状态后被改过_停手后回_user_changed_什么都不做() {
    let desk = desk(NOTES, quiet_limits());
    let at = desk.read();
    desk.touch_editor(Duration::ZERO);
    std::thread::sleep(PAST_QUIET);

    for (method, extra) in other_writes(&at) {
        let (reply, elapsed) = timed(|| desk.call(method, extra.clone()));
        assert_eq!(business_code(&reply), "user_changed", "{method}：{reply}");
        assert!(elapsed < PROMPT, "{method}：立刻退回：{elapsed:?}");
    }
    desk.assert_nothing_done("用户改过");
}

// ---------- 检查的先后 ----------
//
// 先做「怎么等都做不了」的检查：拒绝清单（`blocked_app`）、自己的应用（`self_app`）、缺权限
// （`permission_missing`）；再让路（`user_interacting`、`user_changed`）；最后才是依赖状态的检查
// （`no_state`、`stale_element`）。

const KEYCHAIN: &str = "com.apple.keychainaccess";
const KEYCHAIN_PID: i32 = 610;
const KEYCHAIN_WINDOW: u32 = 4001;
/// 开发版 FtAi 用的是 Electron 默认包名：只能靠「是调用方的祖先进程」认出它是自己。
const OWN_APP: &str = "com.github.Electron";
const OWN_PID: i32 = 620;
const OWN_WINDOW: u32 = 4002;

fn side_app(bundle_id: &str, name: &str, pid: i32, window_id: u32) -> FakeApp {
    app(
        bundle_id,
        name,
        pid,
        vec![window(
            window_id,
            true,
            window_node()
                .child(button("确定").frame(600.0, 220.0, 80.0, 30.0))
                .build(),
        )],
    )
}

/// 对包名 `bundle_id` 的窗口 `window_id` 做一次调用：`extra` 合进 `bundle_id` 与 `window_id`。
fn call_on(desk: &Desk, bundle_id: &str, window_id: u32, method: &str, extra: Value) -> Value {
    let mut params = json!({ "bundle_id": bundle_id, "window_id": window_id });
    if let (Some(params), Value::Object(extra)) = (params.as_object_mut(), extra) {
        params.extend(extra);
    }
    call(&desk.service, method, Some(params))
}

/// 拒绝类检查要挡住的几种调用：读状态、按编号点击（没读过状态）、按键。
fn refused_calls() -> Vec<(&'static str, Value)> {
    vec![
        ("app.state", json!({})),
        ("app.click", json!({ "element": 1 })),
        ("app.pressKey", json!({ "key": "escape", "modifiers": [] })),
    ]
}

#[test]
fn 用户正在操作被拒的应用时_立刻回_blocked_app_不回_user_interacting() {
    let (system, save, field, bold) = desk_system(NOTES);
    let system = system.with_app(side_app(
        KEYCHAIN,
        "钥匙串访问",
        KEYCHAIN_PID,
        KEYCHAIN_WINDOW,
    ));
    let desk = desk_from(system, save, field, bold, test_limits());
    touch_app(&desk.interactions, KEYCHAIN_PID, Duration::ZERO);

    for (method, extra) in refused_calls() {
        let (reply, elapsed) =
            timed(|| call_on(&desk, KEYCHAIN, KEYCHAIN_WINDOW, method, extra.clone()));
        assert_eq!(business_code(&reply), "blocked_app", "{method}：{reply}");
        assert!(
            elapsed < PROMPT,
            "{method}：怎么等都做不了，不陪用户等：{elapsed:?}"
        );
    }
    // 对照：同一时刻被操作的文本编辑要让路——上面不是因为让路没生效。
    desk.touch_editor(Duration::ZERO);
    let _ = retry_after_ms(&desk.state());
}

#[test]
fn 用户正在操作自己的应用时_立刻回_self_app_不回_user_interacting() {
    let (system, save, field, bold) = desk_system(NOTES);
    let system = system
        .with_app(side_app(OWN_APP, "FtAi Desktop Dev", OWN_PID, OWN_WINDOW))
        .with_parent(PEER.pid, OWN_PID);
    let desk = desk_from(system, save, field, bold, test_limits());
    touch_app(&desk.interactions, OWN_PID, Duration::ZERO);

    for (method, extra) in refused_calls() {
        let (reply, elapsed) = timed(|| call_on(&desk, OWN_APP, OWN_WINDOW, method, extra.clone()));
        assert_eq!(business_code(&reply), "self_app", "{method}：{reply}");
        assert!(elapsed < PROMPT, "{method}：{elapsed:?}");
    }
    desk.touch_editor(Duration::ZERO);
    let _ = retry_after_ms(&desk.state());
}

#[test]
fn 缺辅助功能权限时用户正在操作_立刻回_permission_missing_不回_user_interacting() {
    let (system, save, field, bold) = desk_system(NOTES);
    let system = system.without(cu_protocol::PermissionKind::Accessibility);
    let missing = desk_from(system, save, field, bold, test_limits());
    missing.touch_editor(Duration::ZERO);

    // 读状态与按编号点击都离不开辅助功能；点击这里没读过状态，缺权限也排在 `no_state` 之前。
    for (method, extra) in [
        ("app.state", json!({})),
        ("app.click", json!({ "element": 1 })),
    ] {
        let (reply, elapsed) = timed(|| missing.call(method, extra.clone()));
        assert_eq!(
            business_code(&reply),
            "permission_missing",
            "{method}：{reply}"
        );
        assert_eq!(
            reply["error"]["data"]["permission"], "accessibility",
            "{method}：{reply}"
        );
        assert!(elapsed < PROMPT, "{method}：{elapsed:?}");
    }
    missing.assert_nothing_done("缺权限");
    // 对照：权限齐全的同一张桌面、同样的用户操作，要让路。
    let control = desk(NOTES, test_limits());
    control.touch_editor(Duration::ZERO);
    let _ = retry_after_ms(&control.state());
}

#[test]
fn 编号过时之前先让路_用户在操作回_user_interacting_停手后回_user_changed() {
    let desk = desk(NOTES, quiet_limits());
    let at = desk.read();
    assert_ok(&desk.click_save(&at), "第一次点击");
    assert_eq!(
        business_code(&desk.click_save(&at)),
        "stale_element",
        "前提：动作之后编号表作废"
    );

    desk.touch_editor(Duration::ZERO);
    let _ = retry_after_ms(&desk.click_save(&at));
    std::thread::sleep(PAST_QUIET);
    assert_eq!(business_code(&desk.click_save(&at)), "user_changed");
    assert_eq!(desk.save.performed_actions(), ["AXPress"], "只按过第一次");
}

// ---------- 验收场景（经 UserHands 模拟真实输入） ----------

#[test]
fn 场景_后台应用窗口上滚动时模型点击_挂起_停手后退回改过_没有执行() {
    let desk = desk(NOTES, quiet_limits());
    let at = desk.read();
    for _ in 0..3 {
        desk.hands.input(InputKind::Scroll, ON_EDITOR, false);
    }

    let click = || desk.call("app.click", json!({ "point": at.canvas_point.clone() }));
    let retry = retry_after_ms(&click());
    assert!(retry <= QUIET.as_millis() as u64, "{retry}");
    std::thread::sleep(PAST_QUIET);
    assert_eq!(business_code(&click()), "user_changed");
    desk.assert_nothing_done("后台滚动之后");
}

#[test]
fn 场景_用户点被操作应用的文字再按方向键时读状态_挂起_停手后正常返回() {
    // 用户点了文本编辑，它到了前台。
    let desk = desk(TEXTEDIT, quiet_limits());
    let _ = desk.read();
    desk.hands.input(InputKind::MouseDown, ON_EDITOR, false);
    for _ in 0..3 {
        desk.hands.input(InputKind::Key, ON_EDITOR, false);
    }

    let _ = retry_after_ms(&desk.state());
    std::thread::sleep(PAST_QUIET);
    let state: cu_protocol::AppStateResult = result_of(&desk.state());
    assert!(
        state
            .elements
            .iter()
            .any(|element| element.role == "AXButton"),
        "返回最新状态：{:?}",
        state.elements
    );
    // 这次读状态清掉了「改过」：接着的动作照常执行。
    let at = desk.read();
    assert_ok(&desk.click_save(&at), "读状态之后的点击");
}

#[test]
fn 场景_被操作应用在前台时用户只按一下_esc_模型马上按键_挂起约_5_秒后退回改过() {
    let desk = desk(TEXTEDIT, quiet_limits());
    let _ = desk.read();
    // 光标在别的应用的窗口上：按键算前台应用的，与光标无关。
    desk.hands.input(InputKind::Key, ON_NOTES, false);

    let retry = retry_after_ms(&desk.press("return"));
    assert!(
        retry > QUIET.as_millis() as u64 / 2,
        "刚按的 Esc：还要等差不多一整个 user_quiet：{retry}"
    );
    std::thread::sleep(PAST_QUIET);
    assert_eq!(business_code(&desk.press("return")), "user_changed");
    assert!(desk.posted_keys.lock().unwrap().is_empty(), "按键没有执行");
}

#[test]
fn 场景_改过之后连发按键点击查找都立刻退回_读一次状态后正常执行() {
    let desk = desk(TEXTEDIT, quiet_limits());
    let at = desk.read();
    desk.hands.input(InputKind::Key, ON_EDITOR, false);
    std::thread::sleep(PAST_QUIET);

    for (name, reply) in [
        ("按键", timed(|| desk.press("return"))),
        ("点击", timed(|| desk.click_save(&at))),
        ("查找", timed(|| desk.find())),
        ("按键", timed(|| desk.press("return"))),
    ] {
        let (reply, elapsed) = reply;
        assert_eq!(business_code(&reply), "user_changed", "{name}：{reply}");
        assert!(elapsed < PROMPT, "{name}：立刻退回：{elapsed:?}");
    }
    desk.assert_nothing_done("改过之后");

    let _ = desk.read();
    // 写动作之后编号表作废，查找排在前面、点击之前重读一次。
    assert_ok(&desk.find(), "重读之后查找");
    assert_ok(&desk.press("return"), "重读之后按键");
    let at = desk.read();
    assert_ok(&desk.click_save(&at), "重读之后点击");
}

#[test]
fn 场景_用户停手才一部分时间时发动作_再等剩下的部分_然后退回改过() {
    // 「停手 3 秒、要 5 秒」按比例缩到 300 / 500 毫秒。
    let limits = Limits {
        user_quiet: Duration::from_millis(500),
        ..test_limits()
    };
    let desk = desk(TEXTEDIT, limits);
    let at = desk.read();
    desk.hands.input(InputKind::Key, ON_EDITOR, false);
    std::thread::sleep(Duration::from_millis(300));

    let retry = retry_after_ms(&desk.click_save(&at));
    assert!(
        (120..=200).contains(&retry),
        "停手 300 毫秒、要 500 毫秒：还差约 200，实际 {retry}"
    );
    std::thread::sleep(Duration::from_millis(retry + 100));
    assert_eq!(business_code(&desk.click_save(&at)), "user_changed");
    assert!(desk.save.performed_actions().is_empty());
}

#[test]
fn 场景_没读过状态_用户刚操作过_等停手后照常执行_不退回改过() {
    let desk = desk(NOTES, quiet_limits());
    desk.hands.input(InputKind::Scroll, ON_EDITOR, false);

    let _ = retry_after_ms(&desk.press("escape"));
    assert!(desk.posted_keys.lock().unwrap().is_empty());
    std::thread::sleep(PAST_QUIET);
    let reply = desk.press("escape");
    assert_ok(&reply, "停手之后");
    assert_eq!(desk.posted_keys.lock().unwrap().len(), 1, "照常执行");
}

#[test]
fn 场景_只在被操作应用的窗口上晃鼠标_不影响() {
    for front in [TEXTEDIT, NOTES] {
        let desk = desk(front, quiet_limits());
        let at = desk.read();
        for _ in 0..5 {
            desk.hands.input(InputKind::Other, ON_EDITOR, false);
        }

        let (state, elapsed) = timed(|| desk.state());
        assert_ok(&state, front);
        assert!(elapsed < Duration::from_secs(1), "{front}：{elapsed:?}");
        // AX 按下之后要等 500 毫秒回读核对，不套 PROMPT；按键不回读，套。
        assert_ok(&desk.click_save(&at), front);
        let (key, elapsed) = timed(|| desk.press("escape"));
        assert_ok(&key, front);
        assert!(elapsed < PROMPT, "{front}：{elapsed:?}");
    }
}

#[test]
fn 场景_用户点别的应用并在别的应用里打字_后台按键打字按菜单照常执行_不等全局安静() {
    // 光标在不在被操作应用的窗口上都一样：键盘输入进的是前台的备忘录。
    for cursor in [ON_NOTES, ON_EDITOR] {
        let desk = desk(NOTES, quiet_limits());
        let at = desk.read();
        desk.hands.input(InputKind::MouseDown, ON_NOTES, false);
        for _ in 0..5 {
            desk.hands.input(InputKind::Key, cursor, false);
        }

        // 打字按编号，排在最前（写动作之后编号表作废）。AX 写不进去时这条路本来就要等约 800 毫秒：
        // 换路前回读等 300 毫秒，定向发键之后回读核对再等 500 毫秒，实测 806～814 毫秒；上限给 1100 毫秒。
        // 以前的实现先等满 `user_wait` 再报 `user_active`，上面的 `assert_ok` 会挡住它。
        let (typed, elapsed) = timed(|| desk.type_in(&at));
        assert_ok(&typed, "后台打字");
        assert!(
            elapsed < Duration::from_millis(1100),
            "不再等全局安静：{elapsed:?}"
        );
        assert!(typed["result"].get("waited_ms").is_none(), "{typed}");
        assert_eq!(
            *desk.posted_texts.lock().unwrap(),
            vec![(TEXTEDIT_PID, "你好".to_string())],
            "文字定向投给文本编辑"
        );
        let (key, elapsed) = timed(|| desk.press("escape"));
        assert_ok(&key, "后台按键");
        assert!(elapsed < PROMPT, "不再等全局安静：{elapsed:?}");
        assert!(key["result"].get("waited_ms").is_none(), "{key}");
        let (menu, elapsed) = timed(|| desk.menu());
        assert_ok(&menu, "按菜单");
        assert!(elapsed < PROMPT, "不再等全局安静：{elapsed:?}");
        assert_eq!(desk.bold.performed_actions(), ["AXPress"]);
        assert_eq!(desk.posted_keys.lock().unwrap().len(), 1);
    }
}

#[test]
fn 场景_只按修饰键或点程序坞里被操作应用的图标_不影响() {
    let desk = desk(TEXTEDIT, quiet_limits());
    let at = desk.read();
    desk.hands.input(InputKind::Other, ON_EDITOR, false);
    desk.hands.input(InputKind::MouseDown, ON_DOCK_ICON, false);

    let (state, elapsed) = timed(|| desk.state());
    assert_ok(&state, "读状态");
    assert!(elapsed < Duration::from_secs(1), "{elapsed:?}");
    assert_ok(&desk.click_save(&at), "点击");
    let (key, elapsed) = timed(|| desk.press("escape"));
    assert_ok(&key, "按键");
    assert!(elapsed < PROMPT, "{elapsed:?}");
}

#[test]
fn 场景_被操作应用在前台时用户点它的菜单栏_算在操作() {
    let desk = desk(TEXTEDIT, quiet_limits());
    let _ = desk.read();
    desk.hands.input(InputKind::MouseDown, ON_MENU_BAR, true);

    let _ = retry_after_ms(&desk.state());
    let _ = retry_after_ms(&desk.press("escape"));
    assert!(desk.posted_keys.lock().unwrap().is_empty());
}

#[test]
fn 场景_要短抢前台而用户在别的应用里打字_照旧等全局安静_超时报_user_active() {
    // Cmd+A 只能短抢前台全局投递；用户在前台的备忘录里一直打字（被操作的应用没被碰过）。
    let desk = desk(NOTES, test_limits());
    let _ = desk.read();
    desk.hands.input(InputKind::Key, ON_NOTES, false);

    let (reply, elapsed) = timed(|| {
        desk.call(
            "app.pressKey",
            json!({ "key": "a", "modifiers": ["cmd"], "foreground": "auto" }),
        )
    });

    assert_eq!(business_code(&reply), "user_active", "{reply}");
    assert!(
        elapsed >= Duration::from_millis(250),
        "等到上限（测试限额 300 毫秒）再报：{elapsed:?}"
    );
    assert!(desk.activated.lock().unwrap().is_empty(), "不抢");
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

/// 全部写动作立刻回 `user_interacting`、`retry_after_ms` 为 1000，什么都没做。
fn assert_writes_wait_for_menu(desk: &Desk, at: &Indices, situation: &str) {
    for (method, extra) in desk.writes(at) {
        let (reply, elapsed) = timed(|| desk.call(method, extra.clone()));
        assert_eq!(
            retry_after_ms(&reply),
            MENU_RETRY_MS,
            "{situation}：{method}：{reply}"
        );
        assert!(
            elapsed < PROMPT,
            "{situation}：{method}：立刻回：{elapsed:?}"
        );
    }
    desk.assert_nothing_done(situation);
}

#[test]
fn 菜单_被操作应用在前台开着菜单_停手满_5_秒后写动作回_user_interacting_什么都不做() {
    let desk = desk(TEXTEDIT, test_limits());
    let at = desk.read();
    desk.touch_editor(LONG_AGO);
    desk.editor_menu(true);

    assert_writes_wait_for_menu(&desk, &at, "前台的被操作应用开着菜单");
}

#[test]
fn 菜单_被操作应用在后台而它的进程开着菜单_写动作同样回_user_interacting() {
    // 如后台窗口上的右键菜单：前台是备忘录。
    let desk = desk(NOTES, test_limits());
    let at = desk.read();
    desk.touch_editor(LONG_AGO);
    desk.editor_menu(true);

    assert_writes_wait_for_menu(&desk, &at, "后台的被操作应用开着菜单");
}

#[test]
fn 菜单_从没记到用户操作过而被操作应用开着菜单_写动作同样回_user_interacting_读状态照常() {
    // 判据只看第 101 层菜单窗口，与有没有操作记录无关：菜单可能是应用
    // 自己弹的，或在输入监视起来之前就开着。
    for front in [TEXTEDIT, NOTES] {
        let desk = desk(front, test_limits());
        let at = desk.read();
        desk.editor_menu(true);
        assert!(
            desk.interactions.lock().unwrap().is_empty(),
            "{front}：前提是没有任何操作记录"
        );

        assert_writes_wait_for_menu(&desk, &at, front);
        assert_ok(&desk.state(), front);
    }
}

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

#[test]
fn 菜单_被操作应用开着菜单而用户_3_秒前刚操作过_按_5_秒安静的原规则回剩余毫秒() {
    let desk = desk(TEXTEDIT, test_limits());
    let at = desk.read();
    desk.touch_editor(Duration::from_secs(3));
    desk.editor_menu(true);

    for (name, reply) in [
        ("按键", desk.press("escape")),
        ("点击", desk.click_save(&at)),
    ] {
        let retry = retry_after_ms(&reply);
        assert!(
            (1900..=2000).contains(&retry),
            "{name}：先看 5 秒安静，停手 3 秒还差约 2000 毫秒，不是菜单的 1000：{reply}"
        );
    }
    // 停手满 5 秒之后菜单还开着：回固定的 1000 毫秒。
    desk.touch_editor(LONG_AGO);
    assert_eq!(retry_after_ms(&desk.press("escape")), MENU_RETRY_MS);
    desk.assert_nothing_done("菜单开着");
}

#[test]
fn 菜单_读过状态后用户操作过且菜单开着_停手后先回_user_interacting_菜单关了再回_user_changed() {
    let desk = desk(TEXTEDIT, quiet_limits());
    let at = desk.read();
    desk.touch_editor(Duration::ZERO);
    desk.editor_menu(true);
    std::thread::sleep(PAST_QUIET);

    assert_eq!(
        retry_after_ms(&desk.click_save(&at)),
        MENU_RETRY_MS,
        "菜单排在「改过」前面"
    );
    assert_eq!(retry_after_ms(&desk.press("escape")), MENU_RETRY_MS);
    // 推论：菜单只挡写动作，查找跳过这一步，照「改过」退回。
    assert_eq!(business_code(&desk.find()), "user_changed");

    desk.editor_menu(false);
    assert_eq!(
        business_code(&desk.click_save(&at)),
        "user_changed",
        "菜单关了之后"
    );
    assert_eq!(business_code(&desk.press("escape")), "user_changed");
    desk.assert_nothing_done("菜单开着、之后又改过");
}

#[test]
fn 菜单_别的应用开着菜单而被操作的应用没有_照常执行() {
    // 缩短的 `user_quiet`：末尾的对照要等用户停手（见那里的说明）。
    let desk = desk(NOTES, quiet_limits());
    let at = desk.read();
    desk.menus_open.lock().unwrap().insert(NOTES_PID);

    // 写动作之后编号表作废，查找排在前面。AX 按下之后要等 500 毫秒回读核对，不套 PROMPT。
    assert_ok(&desk.find(), "查找");
    assert_ok(&desk.click_save(&at), "点击");
    assert_eq!(desk.save.performed_actions(), ["AXPress"]);
    let (key, elapsed) = timed(|| desk.press("escape"));
    assert_ok(&key, "按键");
    assert!(elapsed < PROMPT, "{elapsed:?}");
    assert_ok(&desk.menu(), "按菜单");
    assert_eq!(desk.bold.performed_actions(), ["AXPress"]);

    // 对照：被操作的应用自己开着菜单就要让路——上面放行不是因为菜单的判定没生效。
    // 上面几下是小程序写过它：之后用户没碰过的话，菜单算模型自己弹的、放行。所以先让
    // 用户在那之后操作过它、再停手满 `user_quiet`，菜单才算用户的。
    desk.touch_editor(Duration::ZERO);
    std::thread::sleep(PAST_QUIET);
    desk.editor_menu(true);
    assert_eq!(retry_after_ms(&desk.press("escape")), MENU_RETRY_MS);
    assert_eq!(desk.posted_keys.lock().unwrap().len(), 1, "这次没有发键");
}

#[test]
fn 菜单_被操作应用在前台_前台开着弹出框或在组字而它没有第_101_层菜单_写动作照常执行() {
    // 缩短的 `user_quiet`：末尾的对照要等用户停手（见那里的说明）。
    let desk = desk(TEXTEDIT, quiet_limits());
    let at = desk.read();
    *desk.front_busy.lock().unwrap() = true;

    assert_ok(&desk.find(), "查找");
    assert_ok(&desk.click_save(&at), "点击");
    assert_eq!(desk.save.performed_actions(), ["AXPress"]);
    let (key, elapsed) = timed(|| desk.press("escape"));
    assert_ok(&key, "按键");
    assert!(elapsed < PROMPT, "不看弹出框与组字：{elapsed:?}");
    assert!(key["result"].get("waited_ms").is_none(), "{key}");
    assert_ok(&desk.menu(), "按菜单");
    assert_eq!(desk.bold.performed_actions(), ["AXPress"]);

    // 对照：同一张桌面上被操作的应用开着第 101 层菜单就要让路。上面几下是小程序写过它，所以先让用户
    // 在那之后操作过它、再停手满 `user_quiet`，菜单才算用户的。
    desk.touch_editor(Duration::ZERO);
    std::thread::sleep(PAST_QUIET);
    desk.editor_menu(true);
    assert_eq!(retry_after_ms(&desk.press("escape")), MENU_RETRY_MS);
    assert_eq!(desk.posted_keys.lock().unwrap().len(), 1, "这次没有发键");
}

// ---------- 目标已在前台：只有动真实光标的动作还等全局安静 ----------

#[test]
fn 场景_目标在前台而用户在别的应用窗口上滚动_按键打字组合键照常_拖拽悬停等全局安静() {
    // 用户在后台备忘录的窗口上滚动：算在备忘录头上，被操作的文本编辑没被碰过，全局却一直有外部输入。
    let desk = desk(TEXTEDIT, test_limits());
    let at = desk.read();
    desk.hands.input(InputKind::Scroll, ON_NOTES, false);

    // 打字按编号，排在最前（写动作之后编号表作废）。AX 写不进去时这条路本来就要等约 800 毫秒
    // （换路前回读 300 毫秒，发键之后回读核对 500 毫秒），上限给 1100 毫秒。
    let (typed, elapsed) = timed(|| desk.type_in(&at));
    assert_ok(&typed, "打字");
    assert!(
        elapsed < Duration::from_millis(1100),
        "打字不等全局安静：{elapsed:?}"
    );
    assert!(typed["result"].get("waited_ms").is_none(), "{typed}");
    let (key, elapsed) = timed(|| desk.press("escape"));
    assert_ok(&key, "按键");
    assert!(elapsed < PROMPT, "按键不等全局安静：{elapsed:?}");
    assert!(key["result"].get("waited_ms").is_none(), "{key}");
    let (combo, elapsed) =
        timed(|| desk.call("app.pressKey", json!({ "key": "a", "modifiers": ["cmd"] })));
    assert_ok(&combo, "组合键");
    assert!(
        elapsed < PROMPT,
        "目标在前台的组合键不等全局安静：{elapsed:?}"
    );
    assert!(combo["result"].get("waited_ms").is_none(), "{combo}");

    // 要动真实光标的拖拽、悬停照旧先等全局 1 秒没有外部输入：一直有，等到上限（测试限额 300 毫秒）
    // 报 `user_active`，光标不动、不投递。先重读一次，免得编号表作废挡在等待前面。
    let _ = desk.read();
    for (method, extra) in [
        (
            "app.drag",
            json!({ "from": { "x": 60.0, "y": 220.0 }, "to": { "x": 300.0, "y": 400.0 } }),
        ),
        ("app.hover", json!({ "point": { "x": 100.0, "y": 250.0 } })),
    ] {
        let (reply, elapsed) = timed(|| desk.call(method, extra));
        assert_eq!(business_code(&reply), "user_active", "{method}：{reply}");
        assert!(
            elapsed >= Duration::from_millis(250),
            "{method}：等到上限再报：{elapsed:?}"
        );
    }
    assert!(
        desk.moved.lock().unwrap().is_empty(),
        "光标不动：{:?}",
        desk.moved.lock().unwrap()
    );
    assert!(desk.dragged.lock().unwrap().is_empty(), "不拖");
}

// ---------- 等过全局安静之后再按应用判一次 ----------
//
// 两条路径会在动作前等全局安静：目标在前台时动真实光标的动作（拖拽、悬停、全局滚轮），与短抢前台。
// 等待期间用户可能操作了被操作的应用、开了它的菜单，然后停手。真的等过时，等完、做任何事之前按调用
// 开始时的规则再判一次：`user_quiet` 内被操作过 → 写动作且开着菜单（1000）→ 读过之后改过。
// 没等过的不重判：那时与开头那次判定是同一时刻，外面看不出差别，不写用例。

/// 等用户停下的上限放宽到 3 秒：「等待期间用户做了什么」要在这段时间里演完，不能先到上限报 `user_active`。
const LONG_WAIT: Duration = Duration::from_secs(3);
/// 「停手多久算停」的默认值，判剩余毫秒时用。
const FULL_QUIET: Duration = Duration::from_secs(5);
/// 小程序开始等之后，过多久用户做「等待期间的那件事」。
const MEANWHILE_AFTER: Duration = Duration::from_millis(100);
/// 做完那件事之后很快停手。
const STOP_SOON: Duration = Duration::from_millis(50);
/// 做完那件事之后接着在别处动，动过缩短的 `user_quiet`（`QUIET`）才停：等完时那次操作已不在 `user_quiet` 内。
const STOP_PAST_QUIET: Duration = Duration::from_millis(450);

/// 等待期间要演的事。
#[derive(Clone, Copy)]
enum Meanwhile {
    /// 用户点了被操作的应用（文本编辑）的窗口。
    ClickTarget,
    /// 被操作的应用的进程开了第 101 层菜单。
    TargetMenu,
    /// 用户点了备忘录的窗口：只在别的应用里操作。
    ClickElsewhere,
    /// 用户点了被操作的应用的窗口，同时它开了第 101 层菜单（用户自己点开的菜单）。
    ClickTargetOpeningMenu,
}

/// 等用户停下最多 `LONG_WAIT`；关掉后台滚轮，滚动落到全局滚轮（真实光标）上。
fn waiting_limits(user_quiet: Duration) -> Limits {
    Limits {
        user_wait: LONG_WAIT,
        user_quiet,
        background_raw: false,
        ..test_limits()
    }
}

/// 目标在前台时动真实光标的三种动作（`waiting_limits` 关了后台滚轮，滚动走全局滚轮）。
const CURSOR_ACTIONS: [&str; 3] = ["app.drag", "app.hover", "app.scroll"];

fn cursor_action(method: &str, at: &Indices) -> Value {
    match method {
        "app.drag" => {
            json!({ "from": { "x": 60.0, "y": 220.0 }, "to": { "x": 300.0, "y": 400.0 } })
        }
        "app.hover" => json!({ "point": { "x": 100.0, "y": 250.0 }, "dwell_ms": 100 }),
        "app.scroll" => json!({ "element": at.area, "direction": "down" }),
        _ => unreachable!("{method}"),
    }
}

/// 目标在后台、要短抢前台的动作：拖拽（真实光标）与组合键（只能全局投递）。
const GRAB_ACTIONS: [&str; 2] = ["app.drag", "app.pressKey"];

fn grab_action(method: &str) -> Value {
    match method {
        "app.drag" => json!({
            "from": { "x": 60.0, "y": 220.0 },
            "to": { "x": 300.0, "y": 400.0 },
            "foreground": "auto"
        }),
        "app.pressKey" => json!({ "key": "a", "modifiers": ["cmd"], "foreground": "auto" }),
        _ => unreachable!("{method}"),
    }
}

impl Desk {
    /// 演一段「小程序在等全局安静」期间的用户，在调用之前起，调用回来之后 `join`：
    /// 1. 一上来就在备忘录的窗口上晃鼠标：移动不算操作任何应用，全局却有外部输入，小程序开始等；
    /// 2. 过 `MEANWHILE_AFTER` 做 `meanwhile`；
    /// 3. 再接着动 `then_stop_after`，然后停手（全局安静）。
    ///
    /// 线程返回做 `meanwhile` 的时刻。假系统里点击不换前台（相当于用户 Cmd 点了后台窗口）。
    fn user_during_wait(
        &self,
        meanwhile: Meanwhile,
        then_stop_after: Duration,
    ) -> std::thread::JoinHandle<Instant> {
        user_during_wait_on(
            &self.hands,
            &self.menus_open,
            InputKind::Other,
            meanwhile,
            MEANWHILE_AFTER,
            then_stop_after,
        )
    }
}

/// `Desk::user_during_wait` 的本体，给不用 `Desk` 的桌面用：`meanwhile_after` 是起线程之后多久做
/// `meanwhile`（动作在等全局安静之前还要先做一段事时，要把它挪到等待开始之后）。
///
/// `opening` 是用户一上来在备忘录上做的那种输入：`Other` 是晃鼠标，`Key` 是打字（备忘录是前台时算在它头上）。
/// 原始点击瞬移光标前要等鼠标停手，「先带 Cmd 投过一下、短抢时才等」的用例要用 `Key`：
/// 一上来就晃鼠标的话，带 Cmd 那一下之前就会先等，投过一下的局面出不来。
fn user_during_wait_on(
    hands: &UserHands,
    menus_open: &Arc<Mutex<HashSet<i32>>>,
    opening: InputKind,
    meanwhile: Meanwhile,
    meanwhile_after: Duration,
    then_stop_after: Duration,
) -> std::thread::JoinHandle<Instant> {
    hands.input(opening, ON_NOTES, false);
    let hands = hands.clone();
    let menus = menus_open.clone();
    std::thread::spawn(move || {
        std::thread::sleep(meanwhile_after);
        match meanwhile {
            Meanwhile::ClickTarget => hands.input(InputKind::MouseDown, ON_EDITOR, false),
            Meanwhile::TargetMenu => {
                menus.lock().unwrap().insert(TEXTEDIT_PID);
            }
            Meanwhile::ClickElsewhere => hands.input(InputKind::MouseDown, ON_NOTES, false),
            Meanwhile::ClickTargetOpeningMenu => {
                hands.input(InputKind::MouseDown, ON_EDITOR, false);
                menus.lock().unwrap().insert(TEXTEDIT_PID);
            }
        }
        let happened = Instant::now();
        std::thread::sleep(then_stop_after);
        hands.stop();
        happened
    })
}

/// 真的等过、等到用户停手才回：不是一上来就回，也没等到上限。
fn assert_answered_after_stop(elapsed: Duration, situation: &str) {
    assert!(
        elapsed >= MEANWHILE_AFTER,
        "{situation}：要等到用户停手：{elapsed:?}"
    );
    assert!(
        elapsed < LONG_WAIT,
        "{situation}：用户停手后就回，不等到上限：{elapsed:?}"
    );
}

/// 用户在 `clicked` 那一刻操作过被操作的应用，回的应是「离满 5 秒还差多少」。判定在用户停手之后、
/// 回复之前，所以落在 [5000 − 操作到回复的间隔, 5000 − `STOP_SOON`] 里，两头各放 5 毫秒取整的余量。
fn assert_remaining_quiet(reply: &Value, clicked: Instant, answered: Instant, situation: &str) {
    let retry = retry_after_ms(reply);
    let full = FULL_QUIET.as_millis() as u64;
    let since = answered.duration_since(clicked).as_millis() as u64;
    let low = full.saturating_sub(since).saturating_sub(5);
    let high = full - STOP_SOON.as_millis() as u64 + 5;
    assert!(
        (low..=high).contains(&retry),
        "{situation}：retry_after_ms 应在 {low}..={high}，实际 {retry}：{reply}"
    );
}

#[test]
fn 重判_目标在前台_等待中用户点了它_拖拽悬停滚轮等完回_user_interacting_带剩余毫秒() {
    for method in CURSOR_ACTIONS {
        let desk = desk(TEXTEDIT, waiting_limits(FULL_QUIET));
        let at = desk.read();
        let user = desk.user_during_wait(Meanwhile::ClickTarget, STOP_SOON);
        let (reply, elapsed) = timed(|| desk.call(method, cursor_action(method, &at)));
        let answered = Instant::now();
        let clicked = user.join().unwrap();

        assert_remaining_quiet(&reply, clicked, answered, method);
        assert_answered_after_stop(elapsed, method);
        desk.assert_nothing_done(method);
    }
}

#[test]
fn 重判_目标在前台_等待中它开了菜单_拖拽悬停滚轮等完回_user_interacting_1000() {
    for method in CURSOR_ACTIONS {
        let desk = desk(TEXTEDIT, waiting_limits(FULL_QUIET));
        let at = desk.read();
        let user = desk.user_during_wait(Meanwhile::TargetMenu, STOP_SOON);
        let (reply, elapsed) = timed(|| desk.call(method, cursor_action(method, &at)));
        user.join().unwrap();

        assert_eq!(retry_after_ms(&reply), MENU_RETRY_MS, "{method}：{reply}");
        assert_answered_after_stop(elapsed, method);
        desk.assert_nothing_done(method);
    }
}

#[test]
fn 重判_目标在前台_读过后等待中用户操作过它_等完已满_user_quiet_回_user_changed() {
    for method in CURSOR_ACTIONS {
        let desk = desk(TEXTEDIT, waiting_limits(QUIET));
        let at = desk.read();
        let user = desk.user_during_wait(Meanwhile::ClickTarget, STOP_PAST_QUIET);
        let (reply, elapsed) = timed(|| desk.call(method, cursor_action(method, &at)));
        user.join().unwrap();

        assert_eq!(business_code(&reply), "user_changed", "{method}：{reply}");
        assert_answered_after_stop(elapsed, method);
        desk.assert_nothing_done(method);
    }
}

#[test]
fn 重判_短抢前台_等待中用户点了目标_等完回_user_interacting_没暂扣没激活没投递() {
    for method in GRAB_ACTIONS {
        let desk = desk(NOTES, waiting_limits(FULL_QUIET));
        let _ = desk.read();
        let user = desk.user_during_wait(Meanwhile::ClickTarget, STOP_SOON);
        let (reply, elapsed) = timed(|| desk.call(method, grab_action(method)));
        let answered = Instant::now();
        let clicked = user.join().unwrap();

        assert_remaining_quiet(&reply, clicked, answered, method);
        assert_answered_after_stop(elapsed, method);
        // 暂扣、激活、投递都记在事件里，激活另记进程号（见 `assert_nothing_done`）。
        desk.assert_nothing_done(method);
    }
}

#[test]
fn 重判_短抢前台_等待中目标开了菜单_等完回_user_interacting_1000_什么都没做() {
    for method in GRAB_ACTIONS {
        let desk = desk(NOTES, waiting_limits(FULL_QUIET));
        let _ = desk.read();
        let user = desk.user_during_wait(Meanwhile::TargetMenu, STOP_SOON);
        let (reply, elapsed) = timed(|| desk.call(method, grab_action(method)));
        user.join().unwrap();

        assert_eq!(retry_after_ms(&reply), MENU_RETRY_MS, "{method}：{reply}");
        assert_answered_after_stop(elapsed, method);
        desk.assert_nothing_done(method);
    }
}

#[test]
fn 重判_短抢前台_读过后等待中用户操作过目标_等完已满_user_quiet_回_user_changed() {
    for method in GRAB_ACTIONS {
        let desk = desk(NOTES, waiting_limits(QUIET));
        let _ = desk.read();
        let user = desk.user_during_wait(Meanwhile::ClickTarget, STOP_PAST_QUIET);
        let (reply, elapsed) = timed(|| desk.call(method, grab_action(method)));
        user.join().unwrap();

        assert_eq!(business_code(&reply), "user_changed", "{method}：{reply}");
        assert_answered_after_stop(elapsed, method);
        desk.assert_nothing_done(method);
    }
}

#[test]
fn 重判_等全局安静期间用户只在别的应用里操作_两条路径等完都照常做_回报带_waited_ms() {
    // 读过状态：别的应用上的操作若被错算到被操作的应用头上，这里会回 user_interacting 或 user_changed。
    let waited = |reply: &Value, situation: &str| {
        let ms = wire(reply)["waited_ms"]
            .as_u64()
            .unwrap_or_else(|| panic!("{situation}：真的等过，回报要带 waited_ms：{reply}"));
        assert!(
            ms >= MEANWHILE_AFTER.as_millis() as u64,
            "{situation}：等到用户停手：{reply}"
        );
    };

    for method in CURSOR_ACTIONS {
        let situation = format!("目标在前台 {method}");
        let desk = desk(TEXTEDIT, waiting_limits(FULL_QUIET));
        let at = desk.read();
        let user = desk.user_during_wait(Meanwhile::ClickElsewhere, STOP_SOON);
        let reply = desk.call(method, cursor_action(method, &at));
        user.join().unwrap();

        waited(&reply, &situation);
        assert!(
            wire(&reply).get("foreground_held_ms").is_none(),
            "{situation}：目标本来就在前台，没抢：{reply}"
        );
    }

    for method in GRAB_ACTIONS {
        let situation = format!("短抢前台 {method}");
        let desk = desk(NOTES, waiting_limits(FULL_QUIET));
        let _ = desk.read();
        let user = desk.user_during_wait(Meanwhile::ClickElsewhere, STOP_SOON);
        let reply = desk.call(method, grab_action(method));
        user.join().unwrap();

        waited(&reply, &situation);
        assert!(
            wire(&reply)["foreground_held_ms"].as_u64().is_some(),
            "{situation}：抢过前台：{reply}"
        );
        assert_eq!(
            desk.activated.lock().unwrap().first(),
            Some(&TEXTEDIT_PID),
            "{situation}：激活的是被操作的应用"
        );
    }
}

// ---------- 菜单是模型自己弹的：不挡 ----------
//
// 模型能用执行无障碍动作（`AXShowMenu`）自己弹出菜单，菜单留在屏上；只按「开着菜单就挡」的话，它接着点菜单项、按 Esc
// 都会被挡满 60 秒。小程序按应用记最后一次对它执行写动作的时刻（通过让路、开始执行时记；被让路挡回的
// 不算）。菜单开着时只在两种情况下挡写动作：这个应用从没被小程序写过；或用户最后一次操作它晚于小程序
// 最后一次写它。其余放行。调用开始时的判定与等完全局安静后的重判用同一条规则。
//
// 「从没写过、开着菜单照旧挡」由被操作的应用开着菜单那几条（`菜单_被操作应用在前台开着菜单_…` 等）锁着。
// 假系统不会因为执行无障碍动作就弹菜单：用例在那次写动作之后把目标进程放进 `menus_open`。

impl Desk {
    /// 模型对被操作的应用做一次写动作：执行无障碍动作（按下「保存」），必须成功。
    /// 之后编号表作废，要用编号的调用先重读。
    fn model_acts_on_editor(&self, at: &Indices) {
        let reply = self.call(
            "app.performAction",
            json!({ "element": at.save, "action": "AXPress" }),
        );
        assert_ok(&reply, "模型对被操作的应用执行无障碍动作");
    }

    /// 发给被操作的应用（文本编辑）的 Esc 有几次。
    fn escapes_to_editor(&self) -> usize {
        escapes_to_editor_in(&self.posted_keys)
    }
}

#[test]
fn 菜单_模型写过目标之后它开着菜单而用户没碰过_下一个写动作照常执行() {
    for front in [TEXTEDIT, NOTES] {
        let desk = desk(front, test_limits());
        let at = desk.read();
        desk.model_acts_on_editor(&at);
        // 相当于那次动作弹出了右键菜单。
        desk.editor_menu(true);

        // 写动作之后编号表作废：重读一次。读状态不算写。
        let at = desk.read();
        assert_ok(&desk.click_save(&at), &format!("{front}：点菜单项"));
        assert_eq!(
            desk.save.performed_actions(),
            ["AXPress", "AXPress"],
            "{front}：模型那一次加这一次"
        );
        let (key, elapsed) = timed(|| desk.press("escape"));
        assert_ok(&key, &format!("{front}：按 Esc 关菜单"));
        assert!(elapsed < PROMPT, "{front}：不让路：{elapsed:?}");
        assert_eq!(
            desk.escapes_to_editor(),
            1,
            "{front}：Esc 发给了被操作的应用"
        );
    }
}

#[test]
fn 菜单_模型写过目标之后用户又操作过它并已停手_它开着菜单_写动作回_user_interacting_1000() {
    for front in [TEXTEDIT, NOTES] {
        let desk = desk(front, quiet_limits());
        let at = desk.read();
        desk.model_acts_on_editor(&at);
        // 用户在那次写之后操作了它，再停手满 `user_quiet`：菜单算用户的。
        desk.touch_editor(Duration::ZERO);
        desk.editor_menu(true);
        std::thread::sleep(PAST_QUIET);

        assert_eq!(
            retry_after_ms(&desk.press("escape")),
            MENU_RETRY_MS,
            "{front}：按 Esc"
        );
        let at = desk.read();
        assert_eq!(
            retry_after_ms(&desk.click_save(&at)),
            MENU_RETRY_MS,
            "{front}：点击"
        );
        assert_eq!(desk.escapes_to_editor(), 0, "{front}：没发键");
        assert_eq!(
            desk.save.performed_actions(),
            ["AXPress"],
            "{front}：只有模型那一次"
        );
    }
}

#[test]
fn 菜单_被让路挡回的写动作不算写过_再发仍被挡() {
    // 目标从没被小程序写过。挡回的那几次若被记成「写过」，下一次就会被当成模型自己弹的菜单放行。
    let desk = desk(TEXTEDIT, quiet_limits());
    let at = desk.read();

    // 被菜单挡回之后再发。
    desk.editor_menu(true);
    assert_eq!(
        retry_after_ms(&desk.press("escape")),
        MENU_RETRY_MS,
        "第一次"
    );
    assert_eq!(
        retry_after_ms(&desk.press("escape")),
        MENU_RETRY_MS,
        "被菜单挡回之后再发"
    );

    // 被「用户在操作」挡回之后，用户停手再发。
    desk.touch_editor(Duration::ZERO);
    let interacting = desk.click_save(&at);
    assert!(
        retry_after_ms(&interacting) <= QUIET.as_millis() as u64,
        "先看停手，不是菜单的 1000：{interacting}"
    );
    std::thread::sleep(PAST_QUIET);
    assert_eq!(
        retry_after_ms(&desk.press("escape")),
        MENU_RETRY_MS,
        "被 user_interacting 挡回之后再发"
    );

    // 被「改过」挡回（菜单关着时），菜单再开着时再发。
    desk.editor_menu(false);
    assert_eq!(business_code(&desk.click_save(&at)), "user_changed");
    desk.editor_menu(true);
    assert_eq!(
        retry_after_ms(&desk.press("escape")),
        MENU_RETRY_MS,
        "被 user_changed 挡回之后再发"
    );
    desk.assert_nothing_done("挡回的都不算写过");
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

#[test]
fn 重判_模型自己弹的菜单开着_等待中用户只在别处操作_拖拽悬停滚轮等完照常做() {
    // 调用开始时与等完重判都按同一条规则：小程序写过目标、之后用户没碰过它，菜单算模型自己弹的。
    for method in CURSOR_ACTIONS {
        let desk = desk(TEXTEDIT, waiting_limits(FULL_QUIET));
        let at = desk.read();
        desk.model_acts_on_editor(&at);
        desk.editor_menu(true);
        let at = desk.read();
        let user = desk.user_during_wait(Meanwhile::ClickElsewhere, STOP_SOON);
        let reply = desk.call(method, cursor_action(method, &at));
        user.join().unwrap();

        let waited = wire(&reply)["waited_ms"].as_u64();
        assert!(
            waited.is_some_and(|ms| ms >= MEANWHILE_AFTER.as_millis() as u64),
            "{method}：等到用户停手再做，回报带 waited_ms：{reply}"
        );
    }
}

#[test]
fn 重判_模型自己弹的菜单开着_等待中用户操作过目标_等完已满_user_quiet_回_1000() {
    // 开始时放行（菜单算模型弹的）；等待期间用户操作了目标、晚于小程序最后一次写它，等完重判时
    // 已满 `user_quiet`：菜单算用户的，排在「改过」之前回 1000。
    for method in CURSOR_ACTIONS {
        let desk = desk(TEXTEDIT, waiting_limits(QUIET));
        let at = desk.read();
        desk.model_acts_on_editor(&at);
        desk.editor_menu(true);
        let at = desk.read();
        let events_before = desk.events.lock().unwrap().len();
        let user = desk.user_during_wait(Meanwhile::ClickTarget, STOP_PAST_QUIET);
        let (reply, elapsed) = timed(|| desk.call(method, cursor_action(method, &at)));
        user.join().unwrap();

        assert_eq!(retry_after_ms(&reply), MENU_RETRY_MS, "{method}：{reply}");
        assert_answered_after_stop(elapsed, method);
        assert_eq!(
            desk.events.lock().unwrap().len(),
            events_before,
            "{method}：没投递：{:?}",
            desk.events.lock().unwrap()
        );
        assert!(desk.moved.lock().unwrap().is_empty(), "{method}：光标没动");
        assert!(desk.dragged.lock().unwrap().is_empty(), "{method}：没拖");
    }
}

// ---------- 已经投递过的调用：等完重判不通过回 user_changed ----------
//
// 有两条路径在走到短抢前台的全局等待之前，已经向目标投递过东西（读 `service.rs` 确认）：
// - 点击：后台带 Cmd 的原始点击投出去了，插入点没动，改走短抢前台重点（`raw_click`）；
// - 打字：无障碍写入、定向发键两条路试过都没落下，改走第 3 条路短抢前台全局发键（`type_text`）。
// 这时重判不通过若回 `user_interacting`，插件会重发整个调用，已投过的点击、打字再来一遍。所以一律回
// `user_changed`（插件不重发，模型先重读状态）。直接走短抢、之前什么都没投的照旧，由「等过全局安静之后再按应用判一次」的
// `重判_短抢前台_…` 几条锁着。

/// 文本编辑在后台（前台是备忘录）、窗口里只有 `node` 的桌面。
fn editor_behind_notes(node: FakeNode) -> FakeSystem {
    FakeSystem::new()
        .with_app(app(
            TEXTEDIT,
            "文本编辑",
            TEXTEDIT_PID,
            vec![window(DOC_WINDOW, true, window_node().node(node).build())],
        ))
        .with_app(notes_with_window())
        .with_frontmost(NOTES)
}

/// 后台原始投递开着（默认），等用户停下最多 `LONG_WAIT`。
fn delivered_first_limits() -> Limits {
    Limits {
        user_wait: LONG_WAIT,
        ..test_limits()
    }
}

#[test]
fn 已投递_后台带_cmd_点过再短抢_等待中用户点了目标_等完回_user_changed() {
    // 旧版文本框：换算不了插入点（没配 `char_index`），带 Cmd 点了插入点不动，改走短抢前台重点
    // （`click_background.rs` 的 `原生文本框换算失败且带_cmd_点后插入点没动_自动短抢重点`）。
    let field = n("AXTextArea")
        .value("hello world")
        .focused()
        .settable()
        .frame(150.0, 260.0, 400.0, 120.0)
        .caret(0)
        .caret_on_click(6)
        .command_click_keeps_caret()
        .build();
    let system = editor_behind_notes(field.clone());
    let hands = system.hands();
    let menus = system.menus_open.clone();
    let clicks = system.raw_clicks.clone();
    let activated = system.activated_pids.clone();
    let events = system.events.clone();
    let service = service_with_limits(system, delivered_first_limits());

    let _ = read_state(&service);
    // 带 Cmd 点完先等 100 毫秒看插入点，之后才开始等全局安静：用户点目标放在 300 毫秒，等待开始之后。
    let user = user_during_wait_on(
        &hands,
        &menus,
        // 用户先在备忘录里打字：不挡原始点击（只等鼠标），带 Cmd 那一下照常先投出去。
        InputKind::Key,
        Meanwhile::ClickTarget,
        Duration::from_millis(300),
        STOP_SOON,
    );
    let reply = act(
        &service,
        "app.click",
        json!({ "point": { "x": 100.0, "y": 80.0 }, "foreground": "auto" }),
    );
    user.join().unwrap();

    assert_eq!(
        business_code(&reply),
        "user_changed",
        "带 Cmd 那一下已经投过，重判不通过不能让插件重发：{reply}"
    );
    assert_eq!(
        *clicks.lock().unwrap(),
        vec![(
            raw(DOC_WINDOW, 200.0, 280.0, 1, true),
            Some(NOTES.to_string())
        )],
        "后台带 Cmd 那一下只投过一次，没有不带 Cmd 再点"
    );
    assert!(activated.lock().unwrap().is_empty(), "没激活");
    assert!(
        !events.lock().unwrap().iter().any(|event| event == "hold"),
        "没暂扣：{:?}",
        events.lock().unwrap()
    );
    assert_eq!(
        field.selection_now(),
        Some(cu_helper::system::TextRange {
            location: 0,
            length: 0
        }),
        "插入点没动"
    );
}

#[test]
fn 已投递_打字前两条路试过再短抢_等待中用户点了目标_等完回_user_changed_没再打() {
    // 无障碍写不进去（选区文字报错、值不可写）；定向发键投出去了，字却没落下（`ignores_keyboard`）；
    // 改走第 3 条路短抢前台全局发键（`typing_routes.rs` 的 `ax_和定向都失败_短抢前台发键_字只进一遍`
    // 是投递被拒收的版本）。前两条路要先花约 1.1 秒（换路前回读 300 毫秒、发键后回读核对 500 毫秒、
    // 再回读 300 毫秒）才开始等全局安静：用户点目标放在 1.5 秒，之后再停手。
    let field = n("AXTextArea")
        .value("abc")
        .focused()
        .frame(150.0, 260.0, 400.0, 120.0)
        .selected_text_fails(cu_helper::system::AxError::Other(-25205))
        .ignores_keyboard()
        .build();
    let system = editor_behind_notes(field.clone());
    let hands = system.hands();
    let menus = system.menus_open.clone();
    let posted = system.posted_texts.clone();
    let globals = system.global_texts.clone();
    let activated = system.activated_pids.clone();
    let events = system.events.clone();
    let service = service_with_limits(system, delivered_first_limits());

    let index = index_by_role(&read_state(&service), "AXTextArea");
    let user = user_during_wait_on(
        &hands,
        &menus,
        InputKind::Other,
        Meanwhile::ClickTarget,
        Duration::from_millis(1500),
        Duration::from_millis(300),
    );
    let reply = act(
        &service,
        "app.typeText",
        json!({ "element": index, "text": "你好", "foreground": "auto" }),
    );
    user.join().unwrap();

    assert_eq!(
        business_code(&reply),
        "user_changed",
        "定向发键已经投过，重判不通过不能让插件重发：{reply}"
    );
    assert_eq!(
        *posted.lock().unwrap(),
        vec![(TEXTEDIT_PID, "你好".to_string())],
        "定向那一次投过，只投过一次"
    );
    assert!(globals.lock().unwrap().is_empty(), "没有短抢再打一遍");
    assert!(activated.lock().unwrap().is_empty(), "没激活");
    assert!(
        !events.lock().unwrap().iter().any(|event| event == "hold"),
        "没暂扣：{:?}",
        events.lock().unwrap()
    );
    assert_eq!(field.value_now().as_deref(), Some("abc"), "字一个都没进");
}

// ---------- 「写过」记在什么时候、哪些算（给实现的两处取舍补守卫） ----------

#[test]
fn 写过_记开头让路通过时_等待中用户碰过目标_做完后开着菜单_下一个写被挡() {
    // 实现的取舍：「写过」记的是调用开头让路通过的时刻，不是真正动手的时刻。等待期间用户碰过目标，
    // 那次操作就晚于记下的写时刻，之后开着的菜单算用户的。这是已知局限，锁住现状。
    let desk = desk(TEXTEDIT, waiting_limits(QUIET));
    // 从没读过状态：等完重判不会因「改过」挡回。用户点了目标之后接着在别处动，动过 `user_quiet` 才停。
    let user = desk.user_during_wait(Meanwhile::ClickTarget, STOP_PAST_QUIET);
    let drag = desk.call(
        "app.drag",
        json!({ "from": { "x": 60.0, "y": 220.0 }, "to": { "x": 300.0, "y": 400.0 } }),
    );
    user.join().unwrap();
    assert!(
        wire(&drag)["waited_ms"].is_u64(),
        "重判通过、照常拖了：{drag}"
    );
    assert_eq!(desk.dragged.lock().unwrap().len(), 1, "拖了一次");

    // 拖完目标开着菜单（假系统里放进去），用户之后没再碰过它。
    desk.editor_menu(true);
    assert_eq!(
        retry_after_ms(&desk.press("escape")),
        MENU_RETRY_MS,
        "用户那次操作晚于开头记下的写时刻：菜单算用户的"
    );
    assert_eq!(desk.escapes_to_editor(), 0, "没发键");
}

#[test]
fn 写过_执行失败的写动作也算_之后开着菜单而用户没碰过_下一个写照常执行() {
    // 实现的取舍：通过让路就记「写过」，之后执行失败（这里是等全局安静等到上限的 `user_active`）也算。
    let desk = desk(TEXTEDIT, test_limits());
    // 用户一直在备忘录的窗口上晃鼠标：移动不算操作任何应用，全局却一直有外部输入。
    desk.hands.input(InputKind::Other, ON_NOTES, false);
    let drag = desk.call(
        "app.drag",
        json!({ "from": { "x": 60.0, "y": 220.0 }, "to": { "x": 300.0, "y": 400.0 } }),
    );
    assert_eq!(business_code(&drag), "user_active", "{drag}");
    assert!(desk.dragged.lock().unwrap().is_empty(), "没拖");
    assert!(
        desk.interactions.lock().unwrap().is_empty(),
        "前提：用户没操作过任何应用"
    );

    *desk.idle.lock().unwrap() = f64::INFINITY;
    desk.editor_menu(true);
    let key = desk.press("escape");
    assert_ok(&key, "失败的那次也算写过，菜单算模型的");
    assert_eq!(desk.escapes_to_editor(), 1, "Esc 发给了被操作的应用");
}

// ---------- 已投递又被重判挡回的调用也算写过 ----------
//
// 已经向目标投递过东西、又在等完重判时被挡回的调用回 `user_changed`。它若不记「写过」，
// 模型的点击弹出的菜单，在目标从没被写过时会被重判当成用户的挡回，模型之后发 Esc 也会被挡满
// 60 秒。所以这种调用也记「写过」，时刻用调用开头让路通过的那一刻。没投递过就被挡回的照旧不记
// （见上面两组用例）。
//
// 带 Cmd 那一下当场弹出的菜单在短抢重点之前就关掉了（`popup_menu_cleanup.rs`），
// 这里改为菜单在等待期间才出现：模型那一下晚弹出的菜单（`TargetMenu`），或用户点目标时开的
// （`ClickTargetOpeningMenu`）。

/// 目标（文本编辑，在后台）从没被写过。模型按坐标点它的原生文本框：带 Cmd 那一下投出去，插入点没动，
/// 改走短抢；等全局安静期间做 `meanwhile`（其中目标开了第 101 层菜单），再过 `then_stop_after` 停手。
/// 重判时菜单开着，不通过。
///
/// 返回服务、这次点击的回复、定向发键的记录，以及此刻开着菜单的进程。
fn click_then_blocked_by_menu(
    limits: Limits,
    meanwhile: Meanwhile,
    then_stop_after: Duration,
) -> (
    Service<FakeSystem>,
    Value,
    PostedKeys,
    Arc<Mutex<HashSet<i32>>>,
) {
    // 夹具同「已投递」那条点击（`已投递_后台带_cmd_点过再短抢_…`）。
    let field = n("AXTextArea")
        .value("hello world")
        .focused()
        .settable()
        .frame(150.0, 260.0, 400.0, 120.0)
        .caret(0)
        .caret_on_click(6)
        .command_click_keeps_caret()
        .build();
    let system = editor_behind_notes(field);
    let hands = system.hands();
    let menus = system.menus_open.clone();
    let keys = system.posted_keys.clone();
    let service = service_with_limits(system, limits);

    let _ = read_state(&service);
    // 带 Cmd 点完先等 100 毫秒看插入点，之后才开始等全局安静：用户那一下放在 300 毫秒，等待开始之后。
    let user = user_during_wait_on(
        &hands,
        &menus,
        // 用户先在备忘录里打字：不挡原始点击（只等鼠标），带 Cmd 那一下照常先投出去。
        InputKind::Key,
        meanwhile,
        Duration::from_millis(300),
        then_stop_after,
    );
    let reply = act(
        &service,
        "app.click",
        json!({ "point": { "x": 100.0, "y": 80.0 }, "foreground": "auto" }),
    );
    user.join().unwrap();
    let menu_open = menus.lock().unwrap().contains(&TEXTEDIT_PID);
    assert!(
        menu_open,
        "等待期间开的菜单还开着：重点没投出去，这次调用不关它"
    );
    (service, reply, keys, menus)
}

/// 定向发给文本编辑的 Esc 有几次。
fn escapes_to_editor_in(keys: &PostedKeys) -> usize {
    keys.lock()
        .unwrap()
        .iter()
        .filter(|(pid, key, _)| *pid == TEXTEDIT_PID && *key == cu_helper::system::KeyName::Escape)
        .count()
}

fn press_escape(service: &Service<FakeSystem>) -> Value {
    act(
        service,
        "app.pressKey",
        json!({ "key": "escape", "modifiers": [] }),
    )
}

#[test]
fn 已投递又被挡回也算写过_菜单晚弹出_用户没碰过目标_下一个_esc_照常执行() {
    // 等待期间目标开了菜单（模型那一下晚弹出的），用户只在备忘录里操作过。
    let (service, reply, keys, _) =
        click_then_blocked_by_menu(delivered_first_limits(), Meanwhile::TargetMenu, STOP_SOON);
    assert_eq!(
        business_code(&reply),
        "user_changed",
        "重判因菜单开着不通过，带 Cmd 那一下已投过：{reply}"
    );
    assert_eq!(escapes_to_editor_in(&keys), 0, "点击这次没发 Esc");

    let escape = press_escape(&service);
    assert_ok(
        &escape,
        "这次点击已记写过、用户之后没碰过目标：菜单算模型自己弹的",
    );
    assert_eq!(escapes_to_editor_in(&keys), 1, "Esc 发给了被操作的应用");
}

#[test]
fn 已投递又被挡回也算写过_记开头时刻_等待中用户点目标开了菜单_不替他关_下一个_esc_仍被菜单挡() {
    // 等待期间用户点了目标、开了它的菜单，接着在别处动过缩短的 `user_quiet` 才停：之后的 Esc 不会先被
    // 「5 秒安静」挡下。
    let limits = Limits {
        user_quiet: QUIET,
        ..delivered_first_limits()
    };
    let (service, reply, keys, _) =
        click_then_blocked_by_menu(limits, Meanwhile::ClickTargetOpeningMenu, STOP_PAST_QUIET);
    assert_eq!(business_code(&reply), "user_changed", "{reply}");
    assert_eq!(escapes_to_editor_in(&keys), 0, "用户的菜单不替他关");

    assert_eq!(
        retry_after_ms(&press_escape(&service)),
        MENU_RETRY_MS,
        "记的写时刻是调用开头，早于用户那次操作：菜单算用户的"
    );
    assert_eq!(escapes_to_editor_in(&keys), 0, "没发键");
}

#[test]
fn 没投递就被重判挡回_不记写过_下一个写动作仍被菜单挡_什么都没做() {
    // 另一半：没向目标投递过东西就在重判时被挡回的调用，照旧不记「写过」。若误记，目标就成了
    // 「写过、之后用户没碰过」，下一个写动作会把这个菜单当成模型自己弹的放行。
    // 两条路径：目标在前台的拖拽（等全局安静）与短抢前台的拖拽，等待之前都什么都没投。
    let from_to = json!({ "x": 60.0, "y": 220.0 });
    for (front, extra) in [
        (
            TEXTEDIT,
            json!({ "from": from_to, "to": { "x": 300.0, "y": 400.0 } }),
        ),
        (
            NOTES,
            json!({ "from": from_to, "to": { "x": 300.0, "y": 400.0 }, "foreground": "auto" }),
        ),
    ] {
        // 目标从没被写过；等待期间它的进程开了菜单，然后用户停手。
        let desk = desk(front, waiting_limits(FULL_QUIET));
        let user = desk.user_during_wait(Meanwhile::TargetMenu, STOP_SOON);
        let (drag, elapsed) = timed(|| desk.call("app.drag", extra));
        user.join().unwrap();
        assert_eq!(
            retry_after_ms(&drag),
            MENU_RETRY_MS,
            "{front}：重判因菜单挡回，之前什么都没投过：{drag}"
        );
        assert_answered_after_stop(elapsed, front);

        assert_eq!(
            retry_after_ms(&desk.press("escape")),
            MENU_RETRY_MS,
            "{front}：被挡回的那次不算写过，菜单仍算用户的"
        );
        desk.assert_nothing_done(front);
    }
}

// ---------- 契约：小程序发出的线上形状 ----------

#[test]
fn 契约_小程序回的_user_interacting_与_user_changed_的线上形状() {
    // 插件按这些字符串与字段分支（`apps/rust-host/plugins/computer-use/tests/yield_user.rs` 用同样的字面量）。
    let desk = desk(NOTES, quiet_limits());
    let at = desk.read();
    desk.touch_editor(Duration::ZERO);

    let interacting = desk.click_save(&at);
    assert_eq!(interacting["error"]["code"], -32000, "{interacting}");
    assert_eq!(
        interacting["error"]["data"]["code"], "user_interacting",
        "{interacting}"
    );
    assert!(
        interacting["error"]["data"]["retry_after_ms"]
            .as_u64()
            .is_some_and(|ms| ms > 0 && ms <= QUIET.as_millis() as u64),
        "retry_after_ms 是不超过 user_quiet 的正整数毫秒：{interacting}"
    );

    std::thread::sleep(PAST_QUIET);
    let changed = desk.click_save(&at);
    assert_eq!(changed["error"]["code"], -32000, "{changed}");
    assert_eq!(
        changed["error"]["data"]["code"], "user_changed",
        "{changed}"
    );
    assert!(
        changed["error"]["data"].get("retry_after_ms").is_none(),
        "{changed}"
    );
}
