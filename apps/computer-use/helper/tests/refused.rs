//! 写入动作的拒绝路径：不该做的动作要在动到界面之前就拒绝，并回对应的业务错误码。
//!
//! 这里每个用例都顺带核对「被拒绝的动作没有真的做过」（假节点上没有记录），
//! 因为「拒绝」与「做了但报错」是两回事。

mod common;

use common::*;
use cu_helper::service::Service;
use cu_helper::system::AxError;
use cu_protocol::{ActionMethod, ActionReport, AppStateResult, PeerCheck};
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
fn 点无动作无值的纯文字元素_退到后台原始点击() {
    // 没有可用的 AX 动作就后台带 Cmd 点（以前报 action_unsupported）。
    let text = n("AXStaticText")
        .value("下载")
        .frame(150.0, 260.0, 80.0, 20.0)
        .build();
    let service = service_of(window_node().node(text.clone()).build());
    let index = only_index(&state_of(&service));

    let reply = call(&service, "app.click", Some(element_params(index)));
    assert_eq!(reply["result"]["method"], "raw_event", "{reply}");
    assert!(text.performed_actions().is_empty());
}

#[test]
fn 动作列表只有分页滚动时_退到后台原始点击_滚动动作一次都不执行() {
    // 挑不出主动作就后台带 Cmd 点（以前报 action_unsupported），滚动动作照样不许执行。
    // 为什么需要这条：滚动区域在真机上的动作列表只有 AXScrollUpByPage 一类，没有 AXPress。
    // 按 `primary_action` 的规则，此时会退回「第一个不是排除项的动作」——只有滚动动作被排除，
    // 于是退回的动作是 `None`，报不支持。若把滚动动作从排除名单里拿掉，退回第一项就会让
    // 「点一下这个列表」变成「向上滚一屏」；而且这个动作在真机上假失败（回 -25205），
    // 副作用还会把这个方向的滚动条值重置成 0，之后按条滚就再也滚不动。
    let area = n("AXScrollArea")
        .actions(&["AXScrollUpByPage", "AXScrollDownByPage"])
        .frame(150.0, 260.0, 400.0, 300.0)
        .build();
    let service = service_of(window_node().node(area.clone()).build());
    let index = only_index(&state_of(&service));

    let reply = call(&service, "app.click", Some(element_params(index)));
    assert_eq!(reply["result"]["method"], "raw_event", "{reply}");
    assert_eq!(
        area.performed_actions(),
        Vec::<String>::new(),
        "没有 AXPress 就一个 AX 动作都不许执行：{:?}",
        area.performed_actions()
    );
}

#[test]
fn 只有_axshowmenu_的元素_退到后台原始点击_axshowmenu_一次都不执行() {
    // 挑不出主动作就后台带 Cmd 点（以前报 action_unsupported），弹菜单动作照样不许执行。
    // 为什么需要这条：访达侧栏的 AXOutline 真机上只报 ["AXShowMenu"]，没有 AXPress、
    // 也没有 AXOpen。若把 AXShowMenu 当成「可点的动作」退回它，点侧栏就会在侧栏上弹出
    // 一个上下文菜单——按编号点明确不做弹菜单。这类元素点不了，要如实报不支持，
    // 并且一个 AX 动作都不许执行。
    let outline = n("AXOutline")
        .actions(&["AXShowMenu"])
        .frame(150.0, 260.0, 200.0, 300.0)
        .build();
    let service = service_of(window_node().node(outline.clone()).build());
    let index = only_index(&state_of(&service));

    let reply = call(&service, "app.click", Some(element_params(index)));
    assert_eq!(reply["result"]["method"], "raw_event", "{reply}");
    assert_eq!(
        outline.performed_actions(),
        Vec::<String>::new(),
        "弹菜单不是「点一下」，AXShowMenu 一次都不许执行：{:?}",
        outline.performed_actions()
    );
}

#[test]
fn 动作列表全是排除项时_退到后台原始点击_排除项一次都不执行() {
    // 挑不出主动作就后台带 Cmd 点（以前报 action_unsupported），排除项照样一个都不许执行。
    // 为什么需要这条：排除名单是列举式的黑名单，漏一个动作就会被当成主动作选中。
    // 这里把名单里的 12 个动作全摆上，只要少写其中任何一个，下面就会真的执行它
    // （滚一屏、滚一行、弹菜单、把窗口提到最前、把元素滚进视野、提交值）而不是报不支持。
    // 这条堵的是「补了分页滚动，忘了逐行滚动或 AXShowMenu」这一类漏项：
    // 名单不全时，点击会做出别的事，而且回报里看不出。
    let area = n("AXScrollArea")
        .actions(&[
            "AXScrollUpByPage",
            "AXScrollDownByPage",
            "AXScrollLeftByPage",
            "AXScrollRightByPage",
            "AXScrollUpByLine",
            "AXScrollDownByLine",
            "AXScrollLeftByLine",
            "AXScrollRightByLine",
            "AXShowMenu",
            "AXRaise",
            "AXScrollToVisible",
            "AXConfirm",
        ])
        .frame(150.0, 260.0, 400.0, 300.0)
        .build();
    let service = service_of(window_node().node(area.clone()).build());
    let index = only_index(&state_of(&service));

    let reply = call(&service, "app.click", Some(element_params(index)));
    assert_eq!(reply["result"]["method"], "raw_event", "{reply}");
    assert_eq!(
        area.performed_actions(),
        Vec::<String>::new(),
        "挑不出「点一下」的主动作，排除项一个都不许执行：{:?}",
        area.performed_actions()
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
fn 打字时_ax_两条路都写不进去就退到键盘投递() {
    // 打字改成 AX 优先后，这条用例的期望跟着变了：AXSelectedText 写不进去、元素又不可写，
    // 不再报 action_unsupported——值不可写只说明「不能写 AXValue」，不等于「这个动作做不到」。
    // 键盘投递不需要元素可写，它是第 3 层退路（也是它相对 AX 的长处）。
    // 仍然要验的是：不许在不可写的元素上写 AXValue，且文字真的投了出去，不是只报个成功。
    let field = n("AXTextField")
        // 读不到值的目标直接短抢前台，这里要的是读得到值的空文本框（真机上读到的是空串）。
        .value("")
        .focused()
        .selected_text_fails(AxError::Other(-25205))
        .frame(150.0, 260.0, 200.0, 30.0)
        .build();
    let system = FakeSystem::new().with_app(app(
        TEXTEDIT,
        "文本编辑",
        501,
        vec![window(
            DOC_WINDOW,
            true,
            window_node().node(field.clone()).build(),
        )],
    ));
    let posted = system.posted_texts.clone();
    let service = service(system);
    let index = only_index(&state_of(&service));

    let reply = call(
        &service,
        "app.typeText",
        Some(json!({
            "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW,
            "element": index, "text": "你好"
        })),
    );
    let report: ActionReport = result_of(&reply);

    assert_eq!(
        report.method,
        ActionMethod::Keyboard,
        "AX 写不进去、元素也不可写 → 键盘投递：{report:?}"
    );
    assert!(
        field.written_values().is_empty(),
        "值不可写，AXValue 一次都不许写：{:?}",
        field.written_values()
    );
    assert_eq!(
        *posted.lock().unwrap(),
        vec![(501, "你好".to_string())],
        "文字要真的投给目标进程，而不是只报一个成功"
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

#[test]
fn 分组的值可写不算数() {
    // Chromium 系应用把所有分组都报成值可写；照单全收会让成片空分组被当成可写元素。
    let system = FakeSystem::new().with_app(app(
        TEXTEDIT,
        "文本编辑",
        501,
        vec![window(
            DOC_WINDOW,
            true,
            window_node()
                .child(n("AXGroup").title("分组").settable())
                .child(n("AXTextField").settable())
                .build(),
        )],
    ));
    let state = state_of(&Service::new(system, test_limits(), PeerCheck::SameUser));

    let editable: Vec<&str> = state
        .elements
        .iter()
        .filter(|element| element.value_settable)
        .map(|element| element.role.as_str())
        .collect();
    assert_eq!(
        editable,
        ["AXTextField"],
        "只有文本框算值可写，分组不算：{:?}",
        state.elements
    );
}
