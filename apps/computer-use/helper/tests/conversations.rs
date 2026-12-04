//! 多个对话用同一台电脑：请求最外层的 `caller` 写明是哪个对话，小程序按对话分开读写记录与菜单归属，
//! 并挡住同一应用里别的对话占着的窗口。不带 `caller` 的请求算同一个匿名对话。
//!
//! 只断言回的错误码与 `data` 里的结构化字段。

mod common;

use common::*;
use cu_helper::config::Limits;
use cu_helper::service::Service;
use cu_protocol::{Caller, ErrorCode, ErrorData};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// 文本编辑的第二个窗口。
const SECOND_WINDOW: u32 = 12;

/// 哪个对话发来的；`None` 是不带 `caller` 的请求。
type Who = Option<&'static str>;
const ALPHA: Who = Some("conversation-alpha");
const BETA: Who = Some("conversation-beta");

fn line_from(who: Who, others: &[u32], method: &str, params: Value) -> String {
    let mut request: Value =
        serde_json::from_str(&request_line(json!(1), method, Some(params))).unwrap();
    if let Some(conversation) = who {
        request["caller"] = serde_json::to_value(Caller {
            conversation: conversation.to_string(),
            others: others.to_vec(),
        })
        .unwrap();
    }
    request.to_string()
}

fn data_of(reply: &Value) -> ErrorData {
    serde_json::from_value(reply["error"]["data"].clone())
        .unwrap_or_else(|e| panic!("不是业务错误（{e}）：{reply}"))
}

#[track_caller]
fn assert_code(reply: &Value, code: ErrorCode) {
    assert_eq!(data_of(reply).code, code, "{reply}");
}

#[track_caller]
fn assert_ok(reply: &Value) {
    assert!(reply.get("error").is_none(), "期望照常执行：{reply}");
}

/// 文本编辑开两个窗口（`DOC_WINDOW` 是主窗口），菜单栏有「格式 → 粗体」；用户在用备忘录。
struct Desk {
    service: Service<FakeSystem>,
    interactions: Arc<Mutex<HashMap<i32, Instant>>>,
    menus_open: Arc<Mutex<HashSet<i32>>>,
}

fn editor_window(window_id: u32, main: bool) -> FakeWindow {
    let root = window_node()
        .node(button("保存").frame(600.0, 220.0, 80.0, 30.0).build())
        .build();
    window(window_id, main, root)
}

fn desk_with(limits: Limits, raise_makes_main: bool) -> Desk {
    let bold = n("AXMenuItem").title("粗体").actions(&["AXPress"]).build();
    let menu_bar = n("AXMenuBar")
        .child(
            n("AXMenuBarItem")
                .title("格式")
                .child(n("AXMenu").node(bold)),
        )
        .build();
    let mut system = FakeSystem::new()
        .with_app(
            app(
                TEXTEDIT,
                "文本编辑",
                TEXTEDIT_PID,
                vec![
                    editor_window(DOC_WINDOW, true),
                    editor_window(SECOND_WINDOW, false),
                ],
            )
            .with_menu_bar(menu_bar),
        )
        .with_app(notes())
        .with_frontmost(NOTES)
        .raising_makes_main();
    system.raise_makes_main = raise_makes_main;
    Desk {
        interactions: system.app_interactions.clone(),
        menus_open: system.menus_open.clone(),
        service: service_with_limits(system, limits),
    }
}

fn desk() -> Desk {
    desk_with(test_limits(), true)
}

impl Desk {
    fn send(&self, who: Who, others: &[u32], method: &str, params: Value) -> Value {
        let reply = self
            .service
            .handle_line(&line_from(who, others, method, params), PEER)
            .expect("带 id 的请求必须有回复");
        parse_reply(&reply)
    }

    fn read(&self, who: Who, window: u32) -> Value {
        let reply = self.send(
            who,
            &[],
            "app.state",
            json!({ "bundle_id": TEXTEDIT, "window_id": window }),
        );
        assert_ok(&reply);
        reply
    }

    fn press(&self, who: Who, window: u32) -> Value {
        self.send(
            who,
            &[],
            "app.pressKey",
            json!({ "bundle_id": TEXTEDIT, "window_id": window, "key": "escape", "modifiers": [] }),
        )
    }

    fn find(&self, who: Who, window: u32) -> Value {
        self.send(
            who,
            &[],
            "app.find",
            json!({ "bundle_id": TEXTEDIT, "window_id": window, "text": "保存" }),
        )
    }

    fn editor_menu(&self, open: bool) {
        let mut menus = self.menus_open.lock().unwrap();
        if open {
            menus.insert(TEXTEDIT_PID);
        } else {
            menus.remove(&TEXTEDIT_PID);
        }
    }
}

// ---------- 谁用过这个窗口 ----------

#[test]
fn 另一个对话读过这个窗口之后_查找与写动作回_conversation_changed_重读后照常() {
    let desk = desk();
    desk.read(ALPHA, DOC_WINDOW);
    desk.read(BETA, DOC_WINDOW);

    assert_code(
        &desk.press(ALPHA, DOC_WINDOW),
        ErrorCode::ConversationChanged,
    );
    assert_code(
        &desk.find(ALPHA, DOC_WINDOW),
        ErrorCode::ConversationChanged,
    );
    // 被挡下的不算用过：对方照常。
    assert_ok(&desk.press(BETA, DOC_WINDOW));

    desk.read(ALPHA, DOC_WINDOW);
    assert_ok(&desk.press(ALPHA, DOC_WINDOW));
    assert_code(
        &desk.press(BETA, DOC_WINDOW),
        ErrorCode::ConversationChanged,
    );
}

#[test]
fn 别的对话用的是同一应用的另一个窗口_照常() {
    let desk = desk();
    desk.read(ALPHA, DOC_WINDOW);
    desk.read(BETA, SECOND_WINDOW);
    assert_ok(&desk.press(BETA, SECOND_WINDOW));
    assert_ok(&desk.press(ALPHA, DOC_WINDOW));
}

#[test]
fn 不带_caller_的请求是同一个匿名对话_与_id_为空串的对话不是同一个() {
    let desk = desk();
    desk.read(None, DOC_WINDOW);
    assert_ok(&desk.press(None, DOC_WINDOW));
    desk.read(Some(""), DOC_WINDOW);
    assert_code(
        &desk.press(None, DOC_WINDOW),
        ErrorCode::ConversationChanged,
    );
}

// ---------- 用户改过、菜单是谁开的 ----------

#[test]
fn 用户改过按对话记_改过之后才读的对话照常() {
    // 「停手多久算停」设成零：用户此刻操作过也已经算停手，不用真等。
    let desk = desk_with(
        Limits {
            user_quiet: Duration::ZERO,
            ..test_limits()
        },
        true,
    );
    desk.read(ALPHA, DOC_WINDOW);
    touch_app(&desk.interactions, TEXTEDIT_PID, Duration::ZERO);
    desk.read(BETA, SECOND_WINDOW);

    assert_code(&desk.press(ALPHA, DOC_WINDOW), ErrorCode::UserChanged);
    assert_ok(&desk.press(BETA, SECOND_WINDOW));
}

#[test]
fn 开着的菜单按最后写这个应用的对话判_挡住别的对话时标明_other_conversation() {
    let desk = desk();
    desk.editor_menu(true);
    let users = desk.press(ALPHA, DOC_WINDOW);
    assert_code(&users, ErrorCode::UserInteracting);
    assert!(
        !data_of(&users).other_conversation,
        "没有对话写过：算用户的菜单"
    );
    desk.editor_menu(false);

    desk.read(ALPHA, DOC_WINDOW);
    assert_ok(&desk.press(ALPHA, DOC_WINDOW));
    desk.editor_menu(true);
    desk.read(BETA, SECOND_WINDOW);
    assert_ok(&desk.find(BETA, SECOND_WINDOW));

    let blocked = desk.press(BETA, SECOND_WINDOW);
    assert_code(&blocked, ErrorCode::UserInteracting);
    assert!(data_of(&blocked).other_conversation);
    assert_ok(&desk.press(ALPHA, DOC_WINDOW));

    desk.editor_menu(false);
    assert_ok(&desk.press(BETA, SECOND_WINDOW));
}

// ---------- 别的对话占着的窗口 ----------

#[test]
fn 读状态碰到别的对话占着的窗口_回_window_busy_带挡住它的窗口号() {
    let desk = desk();
    for (others, window, blocked_by) in [
        (vec![DOC_WINDOW], None, Some(DOC_WINDOW)),
        (
            vec![SECOND_WINDOW],
            Some(SECOND_WINDOW),
            Some(SECOND_WINDOW),
        ),
        (vec![SECOND_WINDOW], None, None),
        (vec![DOC_WINDOW], Some(SECOND_WINDOW), None),
    ] {
        let mut params = json!({ "bundle_id": TEXTEDIT });
        if let Some(window) = window {
            params["window_id"] = json!(window);
        }
        let reply = desk.send(BETA, &others, "app.state", params);
        match blocked_by {
            Some(blocked_by) => {
                assert_code(&reply, ErrorCode::WindowBusy);
                assert_eq!(data_of(&reply).window_id, Some(blocked_by), "{reply}");
            }
            None => assert_ok(&reply),
        }
    }
}

#[test]
fn 按菜单_同一应用有窗口被别的对话占着_请求的窗口抬不成主窗口就回_window_busy() {
    let menu = |desk: &Desk| {
        desk.send(
            ALPHA,
            &[DOC_WINDOW],
            "app.menu",
            json!({
                "bundle_id": TEXTEDIT, "window_id": SECOND_WINDOW,
                "path": ["格式", "粗体"], "foreground": "auto"
            }),
        )
    };
    let reply = menu(&desk_with(test_limits(), false));
    assert_code(&reply, ErrorCode::WindowBusy);
    assert_eq!(data_of(&reply).window_id, Some(DOC_WINDOW));

    assert_ok(&menu(&desk_with(test_limits(), true)));
}

// ---------- 断开的客户端与形状不对的 caller ----------

#[test]
fn 轮到请求时客户端已经断开_不执行也不回() {
    let desk = desk();
    let line = line_from(
        ALPHA,
        &[],
        "app.state",
        json!({ "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW }),
    );
    assert_eq!(desk.service.handle_line_while(&line, PEER, &|| false), None);
    let reply = desk.service.handle_line_while(&line, PEER, &|| true);
    assert_ok(&parse_reply(&reply.expect("没断开的照常回")));
}

#[test]
fn caller_形状不对回_32602_为_null_等于不给() {
    let desk = desk();
    let params = json!({ "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW });
    let with_caller = |caller: Value| {
        let mut request: Value =
            serde_json::from_str(&request_line(json!(1), "app.state", Some(params.clone())))
                .unwrap();
        request["caller"] = caller;
        parse_reply(
            &desk
                .service
                .handle_line(&request.to_string(), PEER)
                .unwrap(),
        )
    };
    for broken in [
        json!("conversation-alpha"),
        json!({ "others": [] }),
        json!({ "conversation": 7 }),
        json!({ "conversation": "c", "others": null }),
        json!({ "conversation": "c", "others": [-1] }),
        json!({ "conversation": "c", "others": [4_294_967_296_u64] }),
    ] {
        assert_eq!(
            with_caller(broken.clone())["error"]["code"],
            -32602,
            "{broken}"
        );
    }
    assert_ok(&with_caller(Value::Null));
    assert_ok(&with_caller(json!({ "conversation": "c" })));
}
