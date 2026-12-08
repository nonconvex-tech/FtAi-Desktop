//! 停止之后，已经在等待里的那一步不再落下。
//!
//! 现场：用户点托盘「停止使用」时，某个动作正在短抢前台前等用户停手；宿主丢掉这次调用、连接随之关闭，
//! 小程序等完仍切前台把这一步做完（实测停止后约 1 秒补按了一次 cmd+a）。
//!
//! 期望：在等待里、以及动手前最后一刻，调用方已经离开、这一步还没向目标投递任何东西时，放弃这一步：
//! 不切前台、不投递、`handle_line_while` 不回（返回 `None`），记账当作没做；已经投递过一部分的照旧做完。
//!
//! 断开怎么注入：`handle_line_while` 的「调用方还连着吗」读一个共享标志（`Caller`），标志什么时候翻转由假系统
//! 的状态驱动，不按那个判断被问了几次：
//! - 假系统第一次被问「用户最近有没有操作」时置位：开始等之后断开；
//! - 「用户忙」结束的那一次回答时置位：等完的那一刻断开；
//! - 目标窗口收到 `AXRaise`（按键前的准备）时置位：准备之后、动手之前断开。
//!
//! 「必须短抢」的那一步用组合键 `cmd+a`（只能全局投递）：用户的前台是备忘录，文本编辑在后台。
//! FtAi 用正式包名 `tech.ft.ftai-desktop`：带不带 `--all-features` 结果都一样。
//!
//! 没断开时照常做、照常回，由现有的全部用例覆盖，这里不重复。
//! 测不到的：真实的停止链路（托盘 → 宿主丢掉调用 → 连接关闭 → 小程序看到断开）靠两侧的契约用例
//! （`hangup.rs`、宿主的 `hangup_contract.rs`）与实机。

mod common;

use common::*;
use cu_helper::service::Service;
use cu_helper::system::AxError;
use serde_json::{Value, json};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

/// FtAi 正式版。
const FTAI: &str = "tech.ft.ftai-desktop";
const FTAI_PID: i32 = 4100;

/// 两个对话：请求里 `caller.conversation` 的取值。
const ALPHA: &str = "conversation-alpha";
const BETA: &str = "conversation-beta";

/// 调用方还连着吗。测试按假系统的状态把它置为断开。
#[derive(Clone)]
struct Caller(Arc<AtomicBool>);

impl Caller {
    fn new() -> Self {
        Caller(Arc::new(AtomicBool::new(true)))
    }

    fn hang_up(&self) {
        self.0.store(false, Ordering::SeqCst);
    }

    fn connected(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }
}

/// 对文本编辑的 `DOC_WINDOW` 的一个请求行：`extra` 合进 `bundle_id` 与 `window_id`；
/// `conversation` 为 `Some` 时带上 `caller`，写明是哪个对话发的，`None` 是不带 `caller` 的匿名对话。
fn line_from(conversation: Option<&str>, method: &str, extra: Value) -> String {
    let mut params = json!({ "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW });
    if let (Some(params), Value::Object(extra)) = (params.as_object_mut(), extra) {
        params.extend(extra);
    }
    let mut request: Value =
        serde_json::from_str(&request_line(json!(1), method, Some(params))).unwrap();
    if let Some(conversation) = conversation {
        request["caller"] = json!({ "conversation": conversation });
    }
    request.to_string()
}

/// 以 `caller` 的连接状态对文本编辑的 `DOC_WINDOW` 发一个请求，返回原样的回复行（`None` = 不回）。
fn send_while(
    service: &Service<FakeSystem>,
    caller: &Caller,
    method: &str,
    extra: Value,
) -> Option<String> {
    send_from_while(service, caller, None, method, extra)
}

/// 同 `send_while`，请求以对话 `conversation` 的名义发。
fn send_from_while(
    service: &Service<FakeSystem>,
    caller: &Caller,
    conversation: Option<&str>,
    method: &str,
    extra: Value,
) -> Option<String> {
    let line = line_from(conversation, method, extra);
    let caller = caller.clone();
    service.handle_line_while(&line, PEER, &move || caller.connected())
}

/// 对文本编辑按 `cmd+a`：只能全局投递，必须短抢前台。
fn select_all() -> Value {
    json!({ "key": "a", "modifiers": ["cmd"], "foreground": "auto" })
}

/// 文本编辑在后台（窗口内容是 `root`），用户在用备忘录，FtAi 在运行（没有窗口，只为让假系统认得它的进程号）。
fn desk(root: FakeNode) -> FakeSystem {
    textedit_behind_notes(root).with_app(app(FTAI, "FtAi", FTAI_PID, Vec::new()))
}

/// 用户从 FtAi 的托盘菜单点「停止使用」的样子：动作开始时托盘菜单开着（短抢要等它关上）；
/// 短抢前一问用户有没有在操作，调用方就断开、菜单随之关上；点菜单那一下算刚动过键鼠，再忙两轮才停手。
fn stopped_from_tray(system: FakeSystem, caller: &Caller) -> FakeSystem {
    system.menus_open.lock().unwrap().insert(FTAI_PID);
    let menus = system.menus_open.clone();
    let caller = caller.clone();
    system.busy_for_rounds(2).when_input_queried(move |_| {
        caller.hang_up();
        menus.lock().unwrap().remove(&FTAI_PID);
    })
}

// ---------- 要短抢、还没投递过东西，调用方离开 → 不做、不回 ----------

#[test]
fn 短抢前在等时从托盘停止_菜单关上用户停手之后也不切前台不发键不回() {
    let caller = Caller::new();
    let system = stopped_from_tray(desk(window_node().build()), &caller);
    let activated = system.activated_pids.clone();
    let globals = system.posted_global_keys.clone();
    let service = common::service(system);

    let reply = send_while(&service, &caller, "app.pressKey", select_all());

    assert_eq!(reply, None, "调用方已经走了：不回");
    assert!(
        activated.lock().unwrap().is_empty(),
        "前台一次都没切：{:?}",
        activated.lock().unwrap()
    );
    assert!(
        globals.lock().unwrap().is_empty(),
        "一个键都没发：{:?}",
        globals.lock().unwrap()
    );
}

#[test]
fn ftai菜单一直开着时调用方断开_不等满上限报_user_active_而是不回() {
    // 菜单一直不关：等待只能靠每一轮查连接结束，等满上限再回 user_active 也是错的（调用方已经不收了）。
    let caller = Caller::new();
    let system = desk(window_node().build());
    system.menus_open.lock().unwrap().insert(FTAI_PID);
    let hang = caller.clone();
    let system = system.when_input_queried(move |_| hang.hang_up());
    let activated = system.activated_pids.clone();
    let globals = system.posted_global_keys.clone();
    let service = common::service(system);

    let reply = send_while(&service, &caller, "app.pressKey", select_all());

    assert_eq!(reply, None, "调用方已经走了：不回");
    assert!(activated.lock().unwrap().is_empty(), "前台一次都没切");
    assert!(globals.lock().unwrap().is_empty(), "一个键都没发");
}

#[test]
fn 用户停手的那一刻调用方断开_不切前台不发键不回() {
    // 忙两轮，第三次回「没在操作」的同时调用方离开：等待循环自己看不到这次断开，只能靠动手前最后一刻那次。
    let caller = Caller::new();
    let hang = caller.clone();
    let system = desk(window_node().build())
        .busy_for_rounds(2)
        .when_input_queried(move |busy| {
            if !busy {
                hang.hang_up();
            }
        });
    let activated = system.activated_pids.clone();
    let globals = system.posted_global_keys.clone();
    let service = common::service(system);

    let reply = send_while(&service, &caller, "app.pressKey", select_all());

    assert_eq!(reply, None, "调用方已经走了：不回");
    assert!(
        activated.lock().unwrap().is_empty(),
        "前台一次都没切：{:?}",
        activated.lock().unwrap()
    );
    assert!(
        globals.lock().unwrap().is_empty(),
        "一个键都没发：{:?}",
        globals.lock().unwrap()
    );
}

#[test]
fn 目标在后台_没等过_提起目标窗口之后动手之前调用方断开_不切前台不发键不回() {
    // 用户一直没在操作（一上来就不忙）。目标窗口不是焦点窗口，按键前要先提起它（准备工作）；
    // 窗口收到 AXRaise 的那一刻调用方离开。
    let caller = Caller::new();
    let root = window_node().build();
    let hang = caller.clone();
    root.on_action(move |action| {
        if action == "AXRaise" {
            hang.hang_up();
        }
    });
    let mut system = desk(root).raising_makes_main();
    system.apps[0].windows[0].info.focused = false;
    let activated = system.activated_pids.clone();
    let globals = system.posted_global_keys.clone();
    let service = common::service(system);

    let reply = send_while(&service, &caller, "app.pressKey", select_all());

    assert_eq!(reply, None, "调用方已经走了：不回");
    assert!(
        activated.lock().unwrap().is_empty(),
        "前台一次都没切：{:?}",
        activated.lock().unwrap()
    );
    assert!(
        globals.lock().unwrap().is_empty(),
        "一个键都没发：{:?}",
        globals.lock().unwrap()
    );
}

// ---------- 目标已在前台、还没投递过东西，调用方离开 → 不做、不回 ----------

#[test]
fn 目标在前台的拖拽_等用户停手时调用方断开_光标不动不拖不回() {
    let caller = Caller::new();
    let hang = caller.clone();
    let system = textedit_in_front(window_node().build())
        .busy_for_rounds(2)
        .when_input_queried(move |_| hang.hang_up());
    let dragged = system.dragged_mouse.clone();
    let moved = system.moved_mouse.clone();
    let service = common::service(system);

    let reply = send_while(
        &service,
        &caller,
        "app.drag",
        json!({ "from": { "x": 10.0, "y": 20.0 }, "to": { "x": 300.0, "y": 400.0 } }),
    );

    assert_eq!(reply, None, "调用方已经走了：不回");
    assert!(
        dragged.lock().unwrap().is_empty(),
        "不拖：{:?}",
        dragged.lock().unwrap()
    );
    assert!(
        moved.lock().unwrap().is_empty(),
        "真实光标没动：{:?}",
        moved.lock().unwrap()
    );
}

#[test]
fn 目标在前台_没等过_提起目标窗口之后直接投递之前调用方断开_不发键不回() {
    // 文本编辑本来就在前台，`cmd+a` 不动光标、不等用户，直接全局投递；用户一直没在操作。
    // 目标窗口不是焦点窗口，投递前要先提起它（准备工作）；窗口收到 AXRaise 的那一刻调用方离开。
    let caller = Caller::new();
    let root = window_node().build();
    let hang = caller.clone();
    root.on_action(move |action| {
        if action == "AXRaise" {
            hang.hang_up();
        }
    });
    let mut system = textedit_in_front(root).raising_makes_main();
    system.apps[0].windows[0].info.focused = false;
    let globals = system.posted_global_keys.clone();
    let keys = system.posted_keys.clone();
    let clicks = system.raw_clicks.clone();
    let moved = system.moved_mouse.clone();
    let service = common::service(system);

    let reply = send_while(&service, &caller, "app.pressKey", select_all());

    assert_eq!(reply, None, "调用方已经走了：不回");
    assert!(
        globals.lock().unwrap().is_empty(),
        "一个全局键都没发：{:?}",
        globals.lock().unwrap()
    );
    assert!(
        keys.lock().unwrap().is_empty(),
        "一个定向键都没发：{:?}",
        keys.lock().unwrap()
    );
    assert!(clicks.lock().unwrap().is_empty(), "没点");
    assert!(
        moved.lock().unwrap().is_empty(),
        "真实光标没动：{:?}",
        moved.lock().unwrap()
    );
}

// ---------- 已经投递过一部分 → 照旧做完 ----------

#[test]
fn 定向发过字之后改走短抢_等待中调用方断开_照旧做完并回复() {
    // AX 两条写路径都不通，定向发的字落不进去（读得到值、键盘打不进去），于是改走短抢全局发字。
    // 定向那一下已经投进目标：做到一半停下来比做完更难收拾，照旧做完。
    let field = n("AXTextField")
        .value("")
        .focused()
        .selected_text_fails(AxError::Other(-25205))
        .ignores_keyboard()
        .frame(150.0, 260.0, 200.0, 30.0)
        .build();
    let caller = Caller::new();
    let hang = caller.clone();
    let system = desk(window_node().node(field).build())
        .busy_for_rounds(2)
        .when_input_queried(move |_| hang.hang_up());
    let posted = system.posted_texts.clone();
    let activated = system.activated_pids.clone();
    let globals = system.global_texts.clone();
    let service = common::service(system);
    let index = index_by_role(&read_state(&service), "AXTextField");

    let reply = send_while(
        &service,
        &caller,
        "app.typeText",
        json!({ "element": index, "text": "你好", "foreground": "auto" }),
    );

    assert!(
        !posted.lock().unwrap().is_empty(),
        "前提：改走短抢之前已经定向投递过"
    );
    let reply = reply.expect("已经投递过一部分：照旧做完，要回复");
    let reply = parse_reply(&reply);
    assert!(reply.get("error").is_none(), "照旧做完：{reply}");
    assert!(
        activated.lock().unwrap().contains(&TEXTEDIT_PID),
        "目标被短暂切到前台：{:?}",
        activated.lock().unwrap()
    );
    assert_eq!(
        *globals.lock().unwrap(),
        vec!["你好".to_string()],
        "短抢那一步照旧发了字"
    );
}

// ---------- 拿锁时已断开的写方法 ----------

#[test]
fn 轮到写方法时调用方已经断开_不执行不回() {
    let system = desk(window_node().build());
    let activated = system.activated_pids.clone();
    let globals = system.posted_global_keys.clone();
    let keys = system.posted_keys.clone();
    let service = common::service(system);
    let caller = Caller::new();
    caller.hang_up();

    let reply = send_while(&service, &caller, "app.pressKey", select_all());

    assert_eq!(reply, None, "调用方已经走了：不回");
    assert!(activated.lock().unwrap().is_empty(), "前台不动");
    assert!(globals.lock().unwrap().is_empty(), "不发全局键");
    assert!(keys.lock().unwrap().is_empty(), "不发定向键");
}

// ---------- 放弃的那一步不算写过、不算用过这个窗口 ----------

#[test]
fn 放弃一步之后_同一对话用原来读到的编号接着点_照常成功() {
    let save = button("保存").frame(150.0, 260.0, 80.0, 30.0).build();
    let caller = Caller::new();
    let system = stopped_from_tray(desk(window_node().node(save.clone()).build()), &caller);
    let service = common::service(system);
    let index = index_by_role(&read_state(&service), "AXButton");

    // 像从托盘停止那样被放弃的一步（它自己的结果由上面的用例管，这里不看）。
    let _ = send_while(&service, &caller, "app.pressKey", select_all());
    let reply = act(&service, "app.click", json!({ "element": index }));

    assert!(
        reply.get("error").is_none(),
        "放弃的那一步不算写过：编号表照旧可用，期望照常成功，实际：{reply}"
    );
    assert!(
        save.performed_actions().contains(&"AXPress".to_string()),
        "点到了原来那个按钮：{:?}",
        save.performed_actions()
    );
}

#[test]
fn 一个对话放弃的那一步不算它用过这个窗口_之后别的对话对这个窗口按键照常() {
    // 甲此前没用过这个窗口，它要短抢的一步在等待里被放弃（从托盘停止）；之后乙对同一个窗口按 Esc（定向投递，不用等）。
    // 窗口最近一次是别的对话用的，按键会被挡回 conversation_changed：那一步若被记成「甲用过」，乙就会被挡。
    let caller = Caller::new();
    let system = stopped_from_tray(desk(window_node().build()), &caller);
    let service = common::service(system);

    // 甲被放弃的那一步（它自己的结果由上面的用例管，这里不看）。
    let _ = send_from_while(&service, &caller, Some(ALPHA), "app.pressKey", select_all());
    let escape = line_from(
        Some(BETA),
        "app.pressKey",
        json!({ "key": "escape", "modifiers": [] }),
    );
    let reply = parse_reply(
        &service
            .handle_line(&escape, PEER)
            .expect("带 id 的请求必须有回复"),
    );

    assert!(
        reply.get("error").is_none(),
        "放弃的那一步不算甲用过这个窗口：乙期望照常成功，实际：{reply}"
    );
}
