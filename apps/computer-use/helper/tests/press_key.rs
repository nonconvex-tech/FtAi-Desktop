//! `app.pressKey`。
//!
//! 能测的是**服务层的决定**：键名认不认、投给了哪个进程、带不带修饰键、
//! 用户正在操作时做不做、不碰焦点。
//!
//! **测不到的是「按键在目标应用里真的生效」**：系统会不会被应用收下、快捷键有没有触发，
//! 假系统给不出答案，只能实机看。对 Chromium 系的投递效果同样未验证——服务层在这里不按
//! 应用类型分叉，测试只验「投给了谁、带的什么键、走了哪条通道」，不代表投出去真的有效。
//!
//! 断言要分清两条通道：不带修饰键的与「shift + 字符」走进程投递（`posted_keys`，不要求前台），
//! 其余组合键走全局投递（`posted_global_keys`，要求应用在前台）。

mod common;

use common::*;
use cu_helper::service::Service;
use cu_helper::system::{KeyModifier, KeyName};
use cu_protocol::{
    ActionMethod, ActionReport, AppStateResult, MAX_VALUE_CHARS, PeerCheck, truncate_value,
};
use serde_json::{Value, json};

/// 系统前台当时是别的应用（访达）。全程不该变。
const FINDER: &str = "com.apple.finder";

/// 一个能接收键盘输入的输入框。
fn text_field() -> FakeNode {
    n("AXTextArea")
        .value("")
        .focused()
        .settable()
        .frame(150.0, 260.0, 400.0, 120.0)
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

fn press_key(
    service: &Service<FakeSystem>,
    bundle_id: &str,
    window_id: u32,
    key: &str,
    modifiers: &[&str],
) -> Value {
    call(
        service,
        "app.pressKey",
        Some(json!({
            "bundle_id": bundle_id, "window_id": window_id,
            "key": key, "modifiers": modifiers
        })),
    )
}

/// 只有文本编辑一个应用、一个主窗口。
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

// ---------- 投递 ----------

#[test]
fn 按回车_投递_return_键() {
    // 场景 4：`return` 是支持的键名之一，投递的是 KeyName::Return。
    let system = textedit_with_field();
    let keys = system.posted_keys.clone();
    let events = system.events.clone();
    let activated = system.activated_pids.clone();
    let front = system.frontmost.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    // 先读一次编号表：按键不需要编号，但实现若沿用动作的流程也不会因此失败。
    let _ = state_of(&service);
    let reply = press_key(&service, TEXTEDIT, DOC_WINDOW, "return", &[]);
    let report: ActionReport = result_of(&reply);

    assert_eq!(report.method, ActionMethod::Keyboard, "{report:?}");
    // 按键没法回读：照 Claude，投递成功也报未确认（原来投出去即算确认，
    // 「打开」面板上 Esc 没生效也报了已确认），value_after 不给。
    assert!(!report.confirmed, "按键没法核对，报未确认：{report:?}");
    assert_eq!(report.value_after, None, "按键没有可回读的值");
    assert_eq!(
        *keys.lock().unwrap(),
        vec![(501, KeyName::Return, Vec::new())],
        "应当投递给目标进程一次 return"
    );
    assert_eq!(
        *events.lock().unwrap(),
        vec!["post_key:501:return".to_string()],
        "不该有 raise 或 activate"
    );
    assert!(activated.lock().unwrap().is_empty(), "不该发激活请求");
    assert_eq!(
        front.lock().unwrap().as_deref(),
        Some(FINDER),
        "前台应用不该变"
    );
}

#[test]
fn 按_cmd_s_投递带修饰键的组合键() {
    // 场景 5：断言的是「投递了 cmd+s」；命令真的执行只能实机看。
    // 带修饰键的组合键只能走全局投递（进程投递读不到修饰键），全局投递只送给前台应用，
    // 所以目标应用得在前台。
    let system = textedit_with_field().with_frontmost(TEXTEDIT);
    let keys = system.posted_global_keys.clone();
    let events = system.events.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let _ = state_of(&service);
    let reply = press_key(&service, TEXTEDIT, DOC_WINDOW, "s", &["cmd"]);
    let report: ActionReport = result_of(&reply);

    assert_eq!(report.method, ActionMethod::Keyboard, "{report:?}");
    // 全局投递之后没有可回读的东西，如实报未确认。
    assert!(!report.confirmed, "{report:?}");
    assert_eq!(
        *keys.lock().unwrap(),
        vec![(KeyName::Char('s'), vec![KeyModifier::Cmd])],
        "组合键要把键与修饰键一起投递"
    );
    assert_eq!(
        *events.lock().unwrap(),
        vec!["post_key_global:s+cmd".to_string()],
        "不该有 raise 或 activate"
    );
}

#[test]
fn 应用不在前台时组合键报_foreground_not_allowed_且一个键都不投递() {
    // 全局投递只送给前台应用：目标在后台时不投，否则这一键会落到用户正在用的应用上。
    // 组合键要短抢前台，没给 foreground=auto 就报 foreground_not_allowed。
    // 前台在这里是访达。
    let system = textedit_with_field();
    let global_keys = system.posted_global_keys.clone();
    let keys = system.posted_keys.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let _ = state_of(&service);
    let reply = press_key(&service, TEXTEDIT, DOC_WINDOW, "s", &["cmd"]);

    assert_eq!(business_code(&reply), "foreground_not_allowed", "{reply}");
    assert!(global_keys.lock().unwrap().is_empty(), "不该全局投递");
    assert!(keys.lock().unwrap().is_empty(), "也不该退到进程投递");
}

#[test]
fn 支持的键名与单个字符都能投递() {
    // 支持的键名清单：单字符（可打印 ASCII）+ return/tab/escape/delete/space + 四个方向键。
    // 一次循环锁住每个名字对应哪个键，写错映射就会红。
    let system = textedit_with_field();
    let keys = system.posted_keys.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let cases = [
        ("return", KeyName::Return),
        ("tab", KeyName::Tab),
        ("escape", KeyName::Escape),
        ("delete", KeyName::Delete),
        ("space", KeyName::Space),
        ("left", KeyName::Left),
        ("right", KeyName::Right),
        ("up", KeyName::Up),
        ("down", KeyName::Down),
        ("a", KeyName::Char('a')),
        ("Z", KeyName::Char('Z')),
        ("1", KeyName::Char('1')),
    ];
    for (key, expected) in cases {
        // 每次动作成功都会作废编号表，重新读一次免得后面的按键被判过期。
        let _ = state_of(&service);
        let reply = press_key(&service, TEXTEDIT, DOC_WINDOW, key, &[]);
        assert!(reply.get("error").is_none(), "键名 {key} 应当被认：{reply}");
        assert_eq!(
            keys.lock().unwrap().last().cloned(),
            Some((501, expected, Vec::new())),
            "键名 {key} 应当投成 {expected:?}"
        );
    }

    let posted = keys.lock().unwrap().clone();
    let expected: Vec<(i32, KeyName, Vec<KeyModifier>)> = [
        KeyName::Return,
        KeyName::Tab,
        KeyName::Escape,
        KeyName::Delete,
        KeyName::Space,
        KeyName::Left,
        KeyName::Right,
        KeyName::Up,
        KeyName::Down,
        KeyName::Char('a'),
        KeyName::Char('Z'),
        KeyName::Char('1'),
    ]
    .into_iter()
    .map(|key| (501, key, Vec::new()))
    .collect();
    assert_eq!(posted, expected, "每个键名都要投成对应的那个键");
}

#[test]
fn 四种修饰键都能一起投递() {
    // 修饰键 cmd/shift/alt/ctrl。带这四种的组合键走全局投递，要求目标在前台。
    let system = textedit_with_field().with_frontmost(TEXTEDIT);
    let keys = system.posted_global_keys.clone();
    let events = system.events.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let _ = state_of(&service);
    let reply = press_key(
        &service,
        TEXTEDIT,
        DOC_WINDOW,
        "a",
        &["cmd", "shift", "alt", "ctrl"],
    );
    assert!(reply.get("error").is_none(), "{reply}");
    assert_eq!(
        *keys.lock().unwrap(),
        vec![(
            KeyName::Char('a'),
            vec![
                KeyModifier::Cmd,
                KeyModifier::Shift,
                KeyModifier::Alt,
                KeyModifier::Ctrl
            ]
        )],
        "四个修饰键都要随键投递"
    );
    assert_eq!(
        *events.lock().unwrap(),
        vec!["post_key_global:a+cmd+shift+alt+ctrl".to_string()],
        "修饰键的先后按调用方给的顺序"
    );
}

// ---------- 拒绝路径 ----------

/// 认不出的键名、修饰键报的说明里必须列出的写法。只断言清单在，不逐字断言整句。
const KEY_NAMES_IN_HINT: [&str; 12] = [
    "return",
    "tab",
    "escape",
    "delete",
    "space",
    "left",
    "right",
    "up",
    "down",
    "enter",
    "esc",
    "backspace",
];
const MODIFIER_NAMES_IN_HINT: [&str; 7] = [
    "cmd", "shift", "alt", "ctrl", "command", "option", "control",
];

/// 参数错误（-32602）的说明：不是 -32602 就让测试失败。
fn invalid_params_message(reply: &Value) -> String {
    assert_eq!(rpc_code(reply), -32602, "期望参数错误：{reply}");
    assert!(
        reply["error"].get("data").is_none() || reply["error"]["data"]["code"].is_null(),
        "参数错误不是业务错误，不带业务错误码：{reply}"
    );
    reply["error"]["message"]
        .as_str()
        .unwrap_or_else(|| panic!("参数错误要有说明：{reply}"))
        .to_string()
}

#[test]
fn 认不出的键名报参数错误_说明里列出能用的键名_且不投递() {
    // 改动前：一律报 action_unsupported、不说原因，模型给 `Enter` 被拒后只能乱猜。
    // 现在改报参数错误（-32602），说明里列出能用的写法；仍然不猜、不退成别的键。
    let system = textedit_with_field();
    let keys = system.posted_keys.clone();
    let events = system.events.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    for key in ["", "f13", "F5", "ab", "你", "enterr"] {
        let _ = state_of(&service);
        let reply = press_key(&service, TEXTEDIT, DOC_WINDOW, key, &[]);
        let message = invalid_params_message(&reply);
        if !key.is_empty() {
            assert!(
                message.contains(key),
                "键名 {key:?}：说明里要带上认不出的那个键名：{message}"
            );
        }
        for name in KEY_NAMES_IN_HINT {
            assert!(
                message.contains(name),
                "键名 {key:?}：说明里要列出 {name}：{message}"
            );
        }
    }
    assert!(
        keys.lock().unwrap().is_empty(),
        "认不出来的键名一个都不该投递：{:?}",
        keys.lock().unwrap()
    );
    assert!(
        events.lock().unwrap().is_empty(),
        "不该有任何流水：{:?}",
        events.lock().unwrap()
    );
}

#[test]
fn 键名不分大小写_认_enter_esc_backspace_三个别名_单个字符仍分大小写() {
    // 名字不分大小写；`enter`→`return`、`esc`→`escape`、`backspace`→`delete`。
    // 单个可打印字符除外：小写 `a` 与大写 `A`（即 Shift+A）是不同的键。
    let system = textedit_with_field();
    let keys = system.posted_keys.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let cases = [
        ("Enter", KeyName::Return),
        ("ENTER", KeyName::Return),
        ("enter", KeyName::Return),
        ("return", KeyName::Return),
        ("Return", KeyName::Return),
        ("esc", KeyName::Escape),
        ("Esc", KeyName::Escape),
        ("ESCAPE", KeyName::Escape),
        ("Backspace", KeyName::Delete),
        ("backspace", KeyName::Delete),
        ("Delete", KeyName::Delete),
        ("Tab", KeyName::Tab),
        ("SPACE", KeyName::Space),
        ("Left", KeyName::Left),
        ("RIGHT", KeyName::Right),
        ("Up", KeyName::Up),
        ("DOWN", KeyName::Down),
        ("A", KeyName::Char('A')),
        ("a", KeyName::Char('a')),
    ];
    for (key, expected) in cases {
        let _ = state_of(&service);
        let reply = press_key(&service, TEXTEDIT, DOC_WINDOW, key, &[]);
        assert!(
            reply.get("error").is_none(),
            "键名 {key:?} 应当被认：{reply}"
        );
        assert_eq!(
            keys.lock().unwrap().last().cloned(),
            Some((501, expected, Vec::new())),
            "键名 {key:?} 应当投成 {expected:?}"
        );
    }
    assert_eq!(keys.lock().unwrap().len(), cases.len(), "每个键名投一次");
}

#[test]
fn 修饰键不分大小写_认_command_option_control_三个别名() {
    // 修饰键不分大小写，`command`→`cmd`、`option`→`alt`、`control`→`ctrl`。
    // 带这些的组合键走全局投递，要求目标在前台。
    let system = textedit_with_field().with_frontmost(TEXTEDIT);
    let keys = system.posted_global_keys.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let cases: [(&[&str], Vec<KeyModifier>); 6] = [
        (&["Command"], vec![KeyModifier::Cmd]),
        (&["CMD"], vec![KeyModifier::Cmd]),
        (&["option"], vec![KeyModifier::Alt]),
        (&["control"], vec![KeyModifier::Ctrl]),
        (&["Alt", "Ctrl"], vec![KeyModifier::Alt, KeyModifier::Ctrl]),
        (
            &["COMMAND", "Shift", "Option", "CONTROL"],
            vec![
                KeyModifier::Cmd,
                KeyModifier::Shift,
                KeyModifier::Alt,
                KeyModifier::Ctrl,
            ],
        ),
    ];
    for (modifiers, expected) in &cases {
        let _ = state_of(&service);
        let reply = press_key(&service, TEXTEDIT, DOC_WINDOW, "s", modifiers);
        assert!(
            reply.get("error").is_none(),
            "修饰键 {modifiers:?} 应当被认：{reply}"
        );
        assert_eq!(
            keys.lock().unwrap().last().cloned(),
            Some((KeyName::Char('s'), expected.clone())),
            "修饰键 {modifiers:?}：顺序按调用方给的保留"
        );
    }
    assert_eq!(keys.lock().unwrap().len(), cases.len());
}

#[test]
fn 认不出的修饰键报参数错误_说明里列出能用的修饰键_且不投递() {
    let system = textedit_with_field().with_frontmost(TEXTEDIT);
    let keys = system.posted_keys.clone();
    let global_keys = system.posted_global_keys.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let cases: [&[&str]; 3] = [&["hyper"], &["super"], &["cmd", "hyper"]];
    for modifiers in cases {
        let _ = state_of(&service);
        let reply = press_key(&service, TEXTEDIT, DOC_WINDOW, "s", modifiers);
        let message = invalid_params_message(&reply);
        let unknown = modifiers.last().unwrap();
        assert!(
            message.contains(unknown),
            "修饰键 {modifiers:?}：说明里要带上认不出的那个：{message}"
        );
        for name in MODIFIER_NAMES_IN_HINT {
            assert!(
                message.contains(name),
                "修饰键 {modifiers:?}：说明里要列出 {name}：{message}"
            );
        }
    }
    assert!(
        global_keys.lock().unwrap().is_empty(),
        "一个组合键都不该投递"
    );
    assert!(keys.lock().unwrap().is_empty(), "也不该退到进程投递");
}

#[test]
fn 认不出的键名与修饰键很长时_说明里回显截断后的_不含完整原串() {
    // 回显照协议 `truncate_value`（前 `MAX_VALUE_CHARS` 个字符加省略标记），
    // 免得模型给的几 KB 原样回进上下文。
    let system = textedit_with_field().with_frontmost(TEXTEDIT);
    let keys = system.posted_keys.clone();
    let global_keys = system.posted_global_keys.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let long_key = "k".repeat(1000);
    let long_modifier = "m".repeat(1000);
    let cases: [(&str, &str, &[&str], &str); 2] = [
        ("键名", long_key.as_str(), &[], long_key.as_str()),
        (
            "修饰键",
            "s",
            &[long_modifier.as_str()],
            long_modifier.as_str(),
        ),
    ];
    for (what, key, modifiers, long) in cases {
        let _ = state_of(&service);
        let reply = press_key(&service, TEXTEDIT, DOC_WINDOW, key, modifiers);
        let message = invalid_params_message(&reply);
        let truncated = truncate_value(long);
        assert_eq!(
            truncated.chars().count(),
            MAX_VALUE_CHARS + 1,
            "前 {MAX_VALUE_CHARS} 个字符加一个省略标记"
        );
        assert!(
            message.contains(&truncated),
            "{what}：说明里回显截断后的：{message}"
        );
        let unit = long.chars().next().unwrap();
        let overflow = unit.to_string().repeat(MAX_VALUE_CHARS + 1);
        assert!(
            !message.contains(&overflow),
            "{what}：不含超过 {MAX_VALUE_CHARS} 个字符的原串（说明长 {} 个字符）",
            message.chars().count()
        );
    }
    assert!(keys.lock().unwrap().is_empty(), "一个键都不该投递");
    assert!(
        global_keys.lock().unwrap().is_empty(),
        "一个组合键都不该投递"
    );
}

#[test]
fn 用户刚在别处敲过键盘时按键_照常定向投递_不再等全局安静() {
    // 让路对齐 Codex：定向发键不再等全局安静，只按「用户在不在操作这个应用」判
    // （见 `tests/yield_user.rs`）。这里只有全局的外部输入，文本编辑本身没被操作过。
    let system = textedit_with_field().with_idle(0.5);
    let keys = system.posted_keys.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let _ = state_of(&service);
    let started = std::time::Instant::now();
    let reply = press_key(&service, TEXTEDIT, DOC_WINDOW, "return", &[]);
    let elapsed = started.elapsed();

    let report: ActionReport = result_of(&reply);
    assert_eq!(report.waited_ms, None, "不等用户：{report:?}");
    assert!(
        elapsed < std::time::Duration::from_millis(250),
        "不等全局安静：{elapsed:?}"
    );
    assert_eq!(
        *keys.lock().unwrap(),
        vec![(501, KeyName::Return, Vec::new())],
        "照常定向投给目标进程"
    );
}

#[test]
fn 系统处于安全输入状态时按键报_secure_input_且不投递() {
    // 场景 7 的按键侧：安全输入是系统级的键盘拦截，与哪个应用、哪个输入框无关。
    let system = textedit_with_field().with_secure_input();
    let keys = system.posted_keys.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let _ = state_of(&service);
    let reply = press_key(&service, TEXTEDIT, DOC_WINDOW, "return", &[]);
    assert_eq!(business_code(&reply), "secure_input", "{reply}");
    assert!(keys.lock().unwrap().is_empty(), "一个键都不该投递");
}

// ---------- 边界 ----------

#[test]
fn 应用没在运行时按键报_app_not_found_且不投递() {
    // 场景 11：没有这个应用就没有可投递的对象。
    let system = FakeSystem::new();
    let keys = system.posted_keys.clone();
    let events = system.events.clone();
    let activated = system.activated_pids.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let reply = press_key(&service, TEXTEDIT, DOC_WINDOW, "return", &[]);
    assert_eq!(business_code(&reply), "app_not_found", "{reply}");
    assert!(keys.lock().unwrap().is_empty(), "一个键都不该投递");
    assert!(
        events.lock().unwrap().is_empty(),
        "不该有 raise 或 activate"
    );
    assert!(activated.lock().unwrap().is_empty());
}

#[test]
fn 窗口不存在时按键报_window_unavailable_且不投递() {
    // 场景 11：窗口号对不上说明调用方拿的是过期状态，不能照样往应用里投键盘。
    let system = textedit_with_field();
    let keys = system.posted_keys.clone();
    let events = system.events.clone();
    let activated = system.activated_pids.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let reply = press_key(&service, TEXTEDIT, 9999, "return", &[]);
    assert_eq!(business_code(&reply), "window_unavailable", "{reply}");
    assert!(keys.lock().unwrap().is_empty(), "一个键都不该投递");
    assert!(
        events.lock().unwrap().is_empty(),
        "不该有 raise 或 activate"
    );
    assert!(activated.lock().unwrap().is_empty());
}

// ---------- 抬窗口之后回读焦点窗口 ----------
//
// 按键落在应用的焦点窗口上。面板窗口（提醒框、独立的打开/存储面板）能成为焦点窗口，却成不了主窗口，
// 所以按键前要求的是「目标成为焦点窗口」，不是主窗口。

const OTHER_WINDOW: u32 = 12;

/// 文本编辑两个窗口：`DOC_WINDOW` 是主窗口，`OTHER_WINDOW` 不是。
fn textedit_two_windows() -> FakeSystem {
    FakeSystem::new()
        .with_app(app(
            TEXTEDIT,
            "文本编辑",
            501,
            vec![
                window(DOC_WINDOW, true, window_node().node(text_field()).build()),
                window(
                    OTHER_WINDOW,
                    false,
                    window_node().node(text_field()).build(),
                ),
            ],
        ))
        .with_frontmost(FINDER)
}

#[test]
fn 目标不是焦点窗口_抬了也没成焦点窗口_一个键都不投_报_action_unsupported() {
    // 实机上文本编辑在后台时 `AXRaise` 把窗口排到最前，主窗口却没变，按键落进了原来的主窗口。
    let system = textedit_two_windows();
    let keys = system.posted_keys.clone();
    let events = system.events.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let reply = press_key(&service, TEXTEDIT, OTHER_WINDOW, "return", &[]);

    assert_eq!(business_code(&reply), "action_unsupported", "{reply}");
    assert!(keys.lock().unwrap().is_empty(), "明知会落进别的窗口就不投");
    assert_eq!(
        *events.lock().unwrap(),
        vec![raised(OTHER_WINDOW)],
        "抬过一次，没投"
    );
}

#[test]
fn 目标不是焦点窗口_抬成了焦点窗口_照常投键() {
    let system = textedit_two_windows().raising_makes_main();
    let keys = system.posted_keys.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let reply = press_key(&service, TEXTEDIT, OTHER_WINDOW, "return", &[]);

    let report: ActionReport = result_of(&reply);
    assert_eq!(report.method, ActionMethod::Keyboard, "{report:?}");
    assert_eq!(
        {
            let posted = keys.lock().unwrap().clone();
            posted
                .into_iter()
                .map(|(pid, key, _)| (pid, key))
                .collect::<Vec<_>>()
        },
        vec![(501, KeyName::Return)]
    );
}

/// 文本编辑的文档窗口（主窗口）与一个面板。`panel_focused` 为真时面板已是焦点窗口（主窗口仍是文档窗口）。
fn textedit_with_panel(panel_focused: bool) -> FakeSystem {
    let mut doc = window(DOC_WINDOW, true, window_node().node(text_field()).build());
    let mut panel = window(
        OTHER_WINDOW,
        false,
        window_node().node(text_field()).build(),
    )
    .into_panel();
    if panel_focused {
        doc.info.focused = false;
        panel.info.focused = true;
    }
    FakeSystem::new()
        .with_app(app(TEXTEDIT, "文本编辑", 501, vec![doc, panel]))
        .with_frontmost(FINDER)
}

#[test]
fn 目标是面板_抬起来成了焦点窗口但成不了主窗口_照常投键() {
    let system = textedit_with_panel(false).raising_makes_main();
    let keys = system.posted_keys.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let reply = press_key(&service, TEXTEDIT, OTHER_WINDOW, "return", &[]);

    let report: ActionReport = result_of(&reply);
    assert_eq!(report.method, ActionMethod::Keyboard, "{report:?}");
    assert_eq!(
        {
            let posted = keys.lock().unwrap().clone();
            posted
                .into_iter()
                .map(|(pid, key, _)| (pid, key))
                .collect::<Vec<_>>()
        },
        vec![(501, KeyName::Return)]
    );
}

#[test]
fn 目标面板已是焦点窗口_不用抬_直接投键() {
    let system = textedit_with_panel(true);
    let keys = system.posted_keys.clone();
    let events = system.events.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let reply = press_key(&service, TEXTEDIT, OTHER_WINDOW, "escape", &[]);

    let report: ActionReport = result_of(&reply);
    assert_eq!(report.method, ActionMethod::Keyboard, "{report:?}");
    assert_eq!(keys.lock().unwrap().len(), 1, "投了一个键");
    assert!(
        !events
            .lock()
            .unwrap()
            .iter()
            .any(|event| event.starts_with("raise:")),
        "已是焦点窗口就不抬：{:?}",
        events.lock().unwrap()
    );
}
