//! 写入动作的拒绝路径：不该做的动作要在动到界面之前就拒绝，并回对应的业务错误码。
//!
//! 这里每个用例都顺带核对「被拒绝的动作没有真的做过」（假节点上没有记录），
//! 因为「拒绝」与「做了但报错」是两回事。

mod common;

use common::*;
use cu_helper::service::Service;
use cu_protocol::{ActionMethod, AppStateResult, PeerCheck};
use serde_json::{Value, json};

fn service_of(root: FakeNode) -> Service<FakeSystem> {
    service(FakeSystem::new().with_app(app(
        TEXTEDIT,
        "文本编辑",
        501,
        vec![window(DOC_WINDOW, true, root)],
    )))
}

fn state_of(service: &Service<FakeSystem>) -> AppStateResult {
    result_of(&call(
        service,
        "app.state",
        Some(json!({ "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW })),
    ))
}

/// 只有一个编号元素时取它。
fn only_index(state: &AppStateResult) -> u32 {
    assert_eq!(
        state.elements.len(),
        1,
        "这棵树应当只有一个编号元素：{:?}",
        state.elements
    );
    state.elements[0].index
}

fn element_params(element: u32) -> Value {
    json!({ "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW, "element": element })
}

#[test]
fn 点已禁用的按钮报_action_unsupported() {
    let save = n("AXButton")
        .title("保存")
        .actions(&["AXPress"])
        .disabled()
        .frame(150.0, 260.0, 80.0, 30.0)
        .build();
    let service = service_of(window_node().node(save.clone()).build());
    let index = only_index(&state_of(&service));

    let reply = call(&service, "app.click", Some(element_params(index)));
    assert_eq!(business_code(&reply), "action_unsupported", "{reply}");

    // 指定动作也一样：禁用的元素上什么都不做。
    let reply = call(
        &service,
        "app.performAction",
        Some(json!({
            "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW,
            "element": index, "action": "AXPress"
        })),
    );
    assert_eq!(business_code(&reply), "action_unsupported", "{reply}");
    assert!(
        save.performed_actions().is_empty(),
        "禁用的元素上不得执行动作"
    );
}

#[test]
fn 指定不在动作列表里的动作报_action_unsupported() {
    let save = button("保存").frame(150.0, 260.0, 80.0, 30.0).build();
    let service = service_of(window_node().node(save.clone()).build());
    let index = only_index(&state_of(&service));

    let reply = call(
        &service,
        "app.performAction",
        Some(json!({
            "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW,
            "element": index, "action": "AXShowMenu"
        })),
    );
    assert_eq!(business_code(&reply), "action_unsupported", "{reply}");
    assert!(
        save.performed_actions().is_empty(),
        "不是这个元素的动作，一个都不该执行"
    );
}

#[test]
fn 坐标点中已禁用的按钮也报_action_unsupported() {
    // 为什么需要这条：同一件「元素被禁用」的事，按编号点报 action_unsupported，
    // 按坐标点却报 element_not_actionable。模型靠这两个码区分「控件现在不可用」与
    // 「这里点了也没东西」，两条路必须给同一个码。
    // 窗口在屏幕 (100, 200)、800×600；调用方给的是窗口内的点，按钮按屏幕坐标摆放。
    let save = button("保存")
        .disabled()
        .frame(350.0, 350.0, 200.0, 100.0)
        .build();
    let service = service_of(window_node().node(save.clone()).build());
    let _ = state_of(&service);

    // 窗口内的 (300, 200) 换算成屏幕 (400, 400)，落在禁用按钮上。
    let reply = call(
        &service,
        "app.click",
        Some(json!({
            "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW,
            "point": { "x": 300.0, "y": 200.0 }
        })),
    );
    assert_eq!(business_code(&reply), "action_unsupported", "{reply}");
    assert!(
        save.performed_actions().is_empty(),
        "禁用的元素上不得执行动作：{:?}",
        save.performed_actions()
    );
}

#[test]
fn 对安全输入框输入报_secure_input() {
    let secure = n("AXSecureTextField")
        .settable()
        .focused()
        .frame(150.0, 260.0, 200.0, 30.0)
        .build();
    let service = service_of(window_node().node(secure.clone()).build());
    let index = only_index(&state_of(&service));

    // 给编号：写到这个元素上。
    let reply = call(
        &service,
        "app.typeText",
        Some(json!({
            "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW,
            "element": index, "text": "密码"
        })),
    );
    assert_eq!(business_code(&reply), "secure_input", "{reply}");

    // 不给编号：焦点在它上面，同样不行。
    let reply = call(
        &service,
        "app.typeText",
        Some(json!({
            "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW, "text": "密码"
        })),
    );
    assert_eq!(business_code(&reply), "secure_input", "{reply}");

    // 写值也是输入。
    let reply = call(
        &service,
        "app.setValue",
        Some(json!({
            "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW,
            "element": index, "value": "密码", "allow_replace": true
        })),
    );
    assert_eq!(business_code(&reply), "secure_input", "{reply}");

    assert!(
        secure.written_values().is_empty() && secure.written_selected_texts().is_empty(),
        "安全输入框上一个字都不许写"
    );
}

#[test]
fn 系统处于安全输入状态时_set_value_也报_secure_input() {
    // 为什么需要这条：typeText 查了全局安全输入状态（用户正打着密码时任何键盘写都不做），
    // setValue 只查了目标元素自己是不是安全输入框。系统级安全输入打开时写 AXValue
    // 同样是往用户正在输入密码的地方写字，两条写路径必须一致拒绝。
    let field = n("AXTextField")
        .settable()
        .frame(150.0, 260.0, 200.0, 30.0)
        .build();
    let system = FakeSystem::new().with_secure_input().with_app(app(
        TEXTEDIT,
        "文本编辑",
        501,
        vec![window(
            DOC_WINDOW,
            true,
            window_node().node(field.clone()).build(),
        )],
    ));
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);
    let index = only_index(&state_of(&service));

    let reply = call(
        &service,
        "app.setValue",
        Some(json!({
            "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW,
            "element": index, "value": "密码"
        })),
    );
    assert_eq!(business_code(&reply), "secure_input", "{reply}");
    assert!(
        field.written_values().is_empty(),
        "安全输入状态下一个字都不许写：{:?}",
        field.written_values()
    );
}

#[test]
fn 打字不给元素又没有焦点元素_报_action_unsupported() {
    // 为什么需要这条：没有任何焦点元素时，没有东西能接收文字。这是「这个动作现在做不到」，
    // 与 element_not_actionable（坐标落在窗口外、点中的元素不在请求的窗口里这类「位置不对」）是
    // 两种情形：前者模型应当先点一下输入框把焦点放上去，后者说明要换个位置。原来报后者，会把模型
    // 引到改坐标上。（按坐标点在没有可用元素的地方现在不报错，直接在坐标上原始点击。）
    let save = button("保存").frame(150.0, 260.0, 80.0, 30.0).build();
    let service = service_of(window_node().node(save).build());
    let _ = state_of(&service);

    let reply = call(
        &service,
        "app.typeText",
        Some(json!({
            "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW, "text": "你好"
        })),
    );
    assert_eq!(business_code(&reply), "action_unsupported", "{reply}");
}

#[test]
fn 写已有内容的元素不给_allow_replace_报_would_replace_content() {
    let field = n("AXTextField")
        .value("旧内容")
        .settable()
        .frame(150.0, 260.0, 200.0, 30.0)
        .build();
    let service = service_of(window_node().node(field.clone()).build());
    let index = only_index(&state_of(&service));

    let reply = call(
        &service,
        "app.setValue",
        Some(json!({
            "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW,
            "element": index, "value": "新内容"
        })),
    );
    assert_eq!(business_code(&reply), "would_replace_content", "{reply}");
    assert!(field.written_values().is_empty(), "拒绝时一个字都不许写");

    // 明确允许覆盖才放行；被拒绝的请求不作废编号表，不必重读状态。
    let reply = call(
        &service,
        "app.setValue",
        Some(json!({
            "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW,
            "element": index, "value": "新内容", "allow_replace": true
        })),
    );
    let report: cu_protocol::ActionReport = result_of(&reply);
    assert_eq!(report.method, ActionMethod::AxValue);
    assert_eq!(field.written_values(), ["新内容"]);
}

#[test]
fn 不许抢前台时拖拽与悬停_一律_foreground_not_allowed() {
    // 拖拽与悬停要真实光标、按屏幕坐标落下，必须短抢前台；
    // 没给 foreground=auto 就报 foreground_not_allowed（由 needs_foreground 改名而来）。
    let service = service_of(window_node().node(button("保存").build()).build());
    let cases = [
        (
            "app.drag",
            json!({
                "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW,
                "from": { "x": 10.0, "y": 20.0 }, "to": { "x": 100.0, "y": 200.0 }
            }),
        ),
        (
            "app.hover",
            json!({ "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW, "element": 1 }),
        ),
    ];
    for (method, params) in cases {
        let reply = call(&service, method, Some(params));
        assert_eq!(
            business_code(&reply),
            "foreground_not_allowed",
            "{method}：{reply}"
        );
    }
}

#[test]
fn 对最小化的窗口动作报_window_unavailable() {
    let save = button("保存").frame(150.0, 260.0, 80.0, 30.0).build();
    let mut textedit = app(
        TEXTEDIT,
        "文本编辑",
        501,
        vec![window(
            DOC_WINDOW,
            true,
            window_node().node(save.clone()).build(),
        )],
    );
    textedit.windows[0].info.minimized = true;
    let service = service(FakeSystem::new().with_app(textedit));
    let index = only_index(&state_of(&service));

    let reply = call(&service, "app.click", Some(element_params(index)));
    assert_eq!(business_code(&reply), "window_unavailable", "{reply}");
    assert!(save.performed_actions().is_empty());
}
