//! `app.paste` 的服务层行为：写剪贴板 → 发一次 Cmd+V → 恢复原剪贴板。
//!
//! 这里能测的是**服务层的次序与善后**：剪贴板写了什么、按键走了哪条通道、什么时候恢复、
//! 失败路径会不会漏掉恢复、固定拒绝的应用与安全输入会不会一开始就不碰剪贴板。
//!
//! **测不到的是「粘贴真的落进了目标输入框」**：那要真实应用与真实剪贴板，假系统给不出答案，
//! 只能实机看。

mod common;

use std::sync::{Arc, Mutex};

use common::*;
use cu_helper::system::{KeyModifier, KeyName};
use cu_protocol::{ActionMethod, ActionReport};
use serde_json::{Value, json};

/// 系统前台当时是别的应用（访达）。
const FINDER: &str = "com.apple.finder";

/// 钥匙串：固定拒绝清单里的一行。
const KEYCHAIN: &str = "com.apple.keychainaccess";

/// 粘贴前后剪贴板里原有的内容。
const ORIGINAL: &str = "原来的剪贴板";

type Clipboard = Arc<Mutex<Option<String>>>;
type ClipboardWrites = Arc<Mutex<Vec<Option<String>>>>;
type GlobalKeys = Arc<Mutex<Vec<(KeyName, Vec<KeyModifier>)>>>;

fn text_field() -> FakeNode {
    n("AXTextArea")
        .value("")
        .focused()
        .settable()
        .frame(150.0, 260.0, 400.0, 120.0)
        .build()
}

fn textedit_with_field() -> FakeSystem {
    FakeSystem::new()
        .with_app(app(
            TEXTEDIT,
            "文本编辑",
            501,
            vec![window(
                DOC_WINDOW,
                true,
                window_node().node(text_field()).build(),
            )],
        ))
        .with_frontmost(FINDER)
}

/// 用一份预置了原剪贴板内容的假系统发起一次粘贴调用。
///
/// 返回留在外面的三个记录句柄：构造 service 后假系统被移进去了，只能靠这些 `Arc` 读回。
fn paste(
    system: FakeSystem,
    bundle_id: &str,
    window_id: u32,
    text: &str,
) -> (Clipboard, ClipboardWrites, GlobalKeys, Value) {
    let clipboard = system.clipboard.clone();
    let writes = system.clipboard_writes.clone();
    let keys = system.posted_global_keys.clone();
    *clipboard.lock().unwrap() = Some(ORIGINAL.to_string());
    let service = service(system);
    let reply = call(
        &service,
        "app.paste",
        Some(json!({
            "bundle_id": bundle_id, "window_id": window_id,
            "text": text, "foreground": "auto"
        })),
    );
    (clipboard, writes, keys, reply)
}

#[test]
fn 粘贴_先写剪贴板再发命令v再恢复原值() {
    let (clipboard, writes, keys, reply) =
        paste(textedit_with_field(), TEXTEDIT, DOC_WINDOW, "粘贴的内容");
    let report: ActionReport = result_of(&reply);

    // 走的是全局键盘投递：Cmd+V。
    assert_eq!(report.method, ActionMethod::Keyboard);
    assert_eq!(
        keys.lock().unwrap().clone(),
        vec![(KeyName::Char('v'), vec![KeyModifier::Cmd])]
    );
    // 剪贴板留下了两次写入：这次的文字，以及恢复的原值。
    assert_eq!(
        writes.lock().unwrap().clone(),
        vec![Some("粘贴的内容".to_string()), Some(ORIGINAL.to_string())]
    );
    assert_eq!(
        clipboard.lock().unwrap().clone(),
        Some(ORIGINAL.to_string()),
        "粘贴完剪贴板必须回到原样"
    );
}

#[test]
fn 按键失败也要恢复原剪贴板() {
    let mut system = textedit_with_field();
    system.post_key_fails = true;
    let (_clipboard, writes, _keys, reply) = paste(system, TEXTEDIT, DOC_WINDOW, "写不进去");
    assert!(reply.get("error").is_some(), "投递失败要报错：{reply}");
    assert_eq!(
        writes.lock().unwrap().last().cloned(),
        Some(Some(ORIGINAL.to_string())),
        "失败路径也要把剪贴板恢复回原值"
    );
}

#[test]
fn 写剪贴板失败时不发按键() {
    let mut system = textedit_with_field();
    system.set_clipboard_fails = true;
    let (_clipboard, _writes, keys, reply) = paste(system, TEXTEDIT, DOC_WINDOW, "写不进去");
    // 业务错误（-32000），不是「不认识这个方法」（-32601）：调用方据此区分失败原因。
    assert_eq!(
        reply["error"]["code"], -32000,
        "剪贴板写不进去是本次调用的业务失败：{reply}"
    );
    assert!(
        keys.lock().unwrap().is_empty(),
        "剪贴板没写进去就不能按 Cmd+V：会把旧内容粘进目标"
    );
}

#[test]
fn 固定拒绝的应用_不碰剪贴板也不发键() {
    let system = textedit_with_field().with_app(app(
        KEYCHAIN,
        "钥匙串访问",
        777,
        vec![window(9, true, window_node().node(text_field()).build())],
    ));
    let (_clipboard, writes, keys, reply) = paste(system, KEYCHAIN, 9, "不许粘");
    assert_eq!(business_code(&reply), "blocked_app");
    assert!(
        writes.lock().unwrap().is_empty(),
        "固定的拒绝要在动剪贴板之前"
    );
    assert!(keys.lock().unwrap().is_empty());
}

#[test]
fn 安全输入时不粘贴() {
    let mut system = textedit_with_field();
    system.secure_input = true;
    let (_clipboard, writes, _keys, reply) = paste(system, TEXTEDIT, DOC_WINDOW, "不许粘");
    assert_eq!(business_code(&reply), "secure_input");
    assert!(
        writes.lock().unwrap().is_empty(),
        "安全输入下连剪贴板都不能动"
    );
}

#[test]
fn 缺参数报参数错误() {
    let service = service(textedit_with_field());
    for params in [
        json!({ "window_id": DOC_WINDOW, "text": "x" }),
        json!({ "bundle_id": TEXTEDIT, "text": "x" }),
        json!({ "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW }),
        json!({ "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW, "text": 42 }),
    ] {
        let reply = call(&service, "app.paste", Some(params.clone()));
        assert_eq!(
            reply["error"]["code"], -32602,
            "参数不完整要报 -32602：{params} → {reply}"
        );
    }
}

#[test]
fn 方法名在协议里注册了() {
    // 方法名拼错时服务端回 -32601，调用方会以为小程序版本太旧；这里锁住线上写法。
    assert_eq!(
        cu_protocol::Method::parse("app.paste"),
        Some(cu_protocol::Method::AppPaste)
    );
}
