//! 无障碍动作回超时，动作其实已经送到应用。
//!
//! 实测：对窗口的最小化按钮 `AXPress` 要等最小化动画做完才返回（自建窗口约 560 毫秒）；消息超时比这短时
//! 回 `-25204`（`kAXErrorCannotComplete`，小程序归为 `AxError::Timeout`），窗口照样最小化。企业微信超过了
//! 1 秒上限，小程序报了 `timeout`，模型以为没点成。弹模态对话框的按钮、菜单项同理。
//!
//! 点击走无障碍按下、显式执行动作、按菜单项，这三处动作回超时按「已送到」处理：不报 `timeout`，
//! 点击与显式动作照常回读核对，菜单项照常回报按下成功；不退到原始点击，也不重试。

mod common;

use common::*;
use cu_helper::service::Service;
use cu_helper::system::AxError;
use cu_protocol::{ActionMethod, ActionReport, AppStateResult, PeerCheck};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

/// 假系统的原始点击记录：（点击，投递时的前台）。
type RawClicks = Arc<Mutex<Vec<(cu_helper::system::RawClick, Option<String>)>>>;

/// 窗口左上角的最小化按钮（窗口内 (30, 12) 一带，屏幕 (120, 205) 起 20 × 16）：按下要等最小化动画做完，
/// 消息超时先到，回超时；窗口标题照样变了，代表「动作已经生效」。
fn minimize_button(titles: Arc<Mutex<HashMap<u32, String>>>) -> FakeNode {
    n("AXButton")
        .subrole("AXMinimizeButton")
        .actions(&["AXPress"])
        .frame(120.0, 205.0, 20.0, 16.0)
        .action_fails(AxError::Timeout)
        .changes_window_title(titles, DOC_WINDOW, "已最小化")
        .build()
}

/// 文本编辑在后台，窗口里只有一个按下会超时的最小化按钮。返回服务、按钮、原始点击记录与激活记录。
fn service_with_slow_button() -> (
    Service<FakeSystem>,
    FakeNode,
    RawClicks,
    Arc<Mutex<Vec<i32>>>,
) {
    let system = FakeSystem::new();
    let button = minimize_button(system.window_titles.clone());
    let system = textedit_behind_notes_with(system, window_node().node(button.clone()).build());
    let clicks = system.raw_clicks.clone();
    let activated = system.activated_pids.clone();
    (common::service(system), button, clicks, activated)
}

/// `textedit_behind_notes` 的同款，但沿用已经建好的假系统（要和按钮共享窗口标题表）。
fn textedit_behind_notes_with(system: FakeSystem, root: FakeNode) -> FakeSystem {
    system
        .with_app(app(
            TEXTEDIT,
            "文本编辑",
            TEXTEDIT_PID,
            vec![window(DOC_WINDOW, true, root)],
        ))
        .with_app(notes())
        .with_frontmost(NOTES)
}

fn index_of(state: &AppStateResult, role: &str) -> u32 {
    state
        .elements
        .iter()
        .find(|element| element.role == role)
        .unwrap_or_else(|| panic!("没有 {role}：{state:?}"))
        .index
}

fn report_of(reply: &Value) -> ActionReport {
    serde_json::from_value(wire(reply).clone()).expect("动作回报的形状")
}

#[test]
fn 点最小化按钮_按下回超时但已送到_回报做成了_不报_timeout() {
    let (service, button, clicks, activated) = service_with_slow_button();

    let state = read_state(&service);
    let reply = act(
        &service,
        "app.click",
        json!({ "element": index_of(&state, "AXButton") }),
    );

    assert!(
        reply.get("error").is_none(),
        "动作已经送到应用，不该报超时：{reply}"
    );
    let report = report_of(&reply);
    assert_eq!(report.method, ActionMethod::AxAction, "{reply}");
    assert!(
        report.confirmed,
        "按钮事后还读得到、角色没变，按点击口径核对通过：{reply}"
    );
    assert_eq!(button.performed_actions(), ["AXPress"], "只按一次，不重试");
    assert!(clicks.lock().unwrap().is_empty(), "不退到原始点击");
    assert!(activated.lock().unwrap().is_empty(), "不抢前台");
}

#[test]
fn 按坐标点到最小化按钮_同样不报_timeout() {
    // 走查里模型是按坐标 (30, 12) 点到的：命中测试拿到按钮，走无障碍按下。
    let (service, button, clicks, _) = service_with_slow_button();

    let _ = read_state(&service);
    let reply = act(
        &service,
        "app.click",
        json!({ "point": { "x": 30.0, "y": 12.0 } }),
    );

    assert!(reply.get("error").is_none(), "{reply}");
    // 按坐标命中元素再按下，回报的方法是 `hit_test`。
    assert_eq!(report_of(&reply).method, ActionMethod::HitTest, "{reply}");
    assert_eq!(button.performed_actions(), ["AXPress"]);
    assert!(clicks.lock().unwrap().is_empty(), "不退到原始点击");
}

#[test]
fn 显式执行动作回超时_同样按已送到处理() {
    let (service, button, _, _) = service_with_slow_button();

    let state = read_state(&service);
    let reply = call(
        &service,
        "app.performAction",
        Some(json!({
            "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW,
            "element": index_of(&state, "AXButton"), "action": "AXPress"
        })),
    );

    assert!(reply.get("error").is_none(), "{reply}");
    assert_eq!(report_of(&reply).method, ActionMethod::AxAction, "{reply}");
    assert_eq!(button.performed_actions(), ["AXPress"], "只按一次");
}

#[test]
fn 按菜单项回超时_同样按已送到处理() {
    // 菜单项打开模态对话框时，应用在动作处理里进了模态循环，按下迟迟不返回。
    let about = n("AXMenuItem")
        .title("关于文本编辑")
        .actions(&["AXPress"])
        .action_fails(AxError::Timeout)
        .build();
    let bar = n("AXMenuBar")
        .child(
            n("AXMenuBarItem")
                .title("文本编辑")
                .child(n("AXMenu").node(about.clone())),
        )
        .build();
    let system = FakeSystem::new()
        .with_app(
            app(
                TEXTEDIT,
                "文本编辑",
                TEXTEDIT_PID,
                vec![window(DOC_WINDOW, true, window_node().build())],
            )
            .with_menu_bar(bar),
        )
        .with_app(notes())
        .with_frontmost(NOTES);
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let _ = read_state(&service);
    let reply = call(
        &service,
        "app.menu",
        Some(json!({
            "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW, "path": ["文本编辑", "关于文本编辑"]
        })),
    );

    assert!(reply.get("error").is_none(), "{reply}");
    assert_eq!(about.performed_actions(), ["AXPress"], "只按一次");
}

#[test]
fn 守卫_动作回元素失效照旧报_stale_element() {
    // 只有超时改口径：别的定论（元素失效）照旧。
    let button = n("AXButton")
        .title("保存")
        .actions(&["AXPress"])
        .frame(150.0, 260.0, 80.0, 30.0)
        .action_fails(AxError::Invalid)
        .build();
    let service = common::service(textedit_behind_notes(window_node().node(button).build()));

    let state = read_state(&service);
    let reply = act(
        &service,
        "app.click",
        json!({ "element": index_of(&state, "AXButton") }),
    );

    assert_eq!(business_code(&reply), "stale_element", "{reply}");
}
