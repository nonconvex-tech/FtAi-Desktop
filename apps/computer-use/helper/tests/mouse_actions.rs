//! `app.drag`、`app.hover` 与 `app.scroll` 的合成滚轮退路。
//!
//! 能测的是**服务层的决定**：目标在不在前台、用户是不是正在操作、端点出不出界、
//! 投给谁的哪个坐标、要不要读编号表、滚动走的是滚动条还是合成滚轮。
//!
//! **测不到的是「事件真的被目标应用收下并生效」**：合成鼠标事件落没落到正确窗口、
//! 悬停效果有没有真的触发、拖拽有没有真的移动内容，假系统给不出答案，只能实机看。
//! 拖拽的 10 步与每步 16ms、滚轮每次 3 行都在平台层，假系统看不到步数，这里只锁
//! 「调了哪次拖拽、起止是哪两个屏幕坐标」与「滚了多少行」。
//!
//! 坐标一律断言**屏幕坐标**（窗口 frame 的原点 + 窗口内坐标），窗口原点在测试夹具里
//! 故意不是零（100, 200）：直接透传窗口内坐标会被抓出来。

mod common;

use common::*;
use cu_helper::service::Service;
use cu_protocol::{ActionReport, AppStateResult, PeerCheck, Point};
use serde_json::{Value, json};

/// 系统前台当时是别的应用（访达）。用完不还原。
const FINDER: &str = "com.apple.finder";

/// 滚动区域的动作列表（真实系统按方向与一屏/一行给出这些名字）。
const SCROLL_ACTIONS: [&str; 8] = [
    "AXScrollUpByPage",
    "AXScrollDownByPage",
    "AXScrollLeftByPage",
    "AXScrollRightByPage",
    "AXScrollUpByLine",
    "AXScrollDownByLine",
    "AXScrollLeftByLine",
    "AXScrollRightByLine",
];

/// 一个按钮（`app.click` 用）与一个空的、值可写的文本框（`app.setValue` 用）。
/// 窗口取 `window_node()` 的位置：(100, 200) 起，800 × 600。
fn window_with_controls() -> FakeNode {
    window_node()
        .child(button("保存").frame(150.0, 260.0, 80.0, 30.0))
        .child(n("AXTextField").settable().frame(150.0, 320.0, 200.0, 24.0))
        .build()
}

/// 只有文本编辑一个应用、一个主窗口；系统前台是 `frontmost`。
fn textedit(root: FakeNode, frontmost: &str) -> FakeSystem {
    FakeSystem::new()
        .with_app(app(
            TEXTEDIT,
            "文本编辑",
            501,
            vec![window(DOC_WINDOW, true, root)],
        ))
        .with_frontmost(frontmost)
}

fn state_of(service: &Service<FakeSystem>) -> AppStateResult {
    result_of(&call(
        service,
        "app.state",
        Some(json!({ "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW })),
    ))
}

/// 编号表里指定角色的那个元素的编号。
fn index_of(state: &AppStateResult, role: &str) -> u32 {
    state
        .elements
        .iter()
        .find(|element| element.role == role)
        .unwrap_or_else(|| {
            panic!(
                "编号表里没有角色 {role}：{:?}",
                state
                    .elements
                    .iter()
                    .map(|element| &element.role)
                    .collect::<Vec<_>>()
            )
        })
        .index
}

fn drag(service: &Service<FakeSystem>, window_id: u32, from: (f64, f64), to: (f64, f64)) -> Value {
    call(
        service,
        "app.drag",
        Some(json!({
            "bundle_id": TEXTEDIT, "window_id": window_id,
            "from": { "x": from.0, "y": from.1 },
            "to": { "x": to.0, "y": to.1 }
        })),
    )
}

fn hover(service: &Service<FakeSystem>, params: Value) -> Value {
    call(service, "app.hover", Some(params))
}

fn hover_element(service: &Service<FakeSystem>, element: u32) -> Value {
    hover(
        service,
        json!({ "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW, "element": element }),
    )
}

fn hover_point(service: &Service<FakeSystem>, x: f64, y: f64) -> Value {
    hover(
        service,
        json!({
            "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW,
            "point": { "x": x, "y": y }
        }),
    )
}

fn scroll(
    service: &Service<FakeSystem>,
    element: u32,
    direction: &str,
    amount: Option<f64>,
) -> Value {
    let mut params = json!({
        "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW,
        "element": element, "direction": direction
    });
    if let Some(amount) = amount {
        params["amount"] = json!(amount);
    }
    call(service, "app.scroll", Some(params))
}

fn point(x: f64, y: f64) -> Point {
    Point { x, y }
}

// ---------- 拖拽 ----------

#[test]
fn 目标在后台且不许抢时拖拽报_foreground_not_allowed_且一个鼠标事件都不投() {
    // 场景 2：后台不动，不是「投了一半」。拖拽要短抢前台，没给 foreground=auto
    // 就报 foreground_not_allowed（由 needs_foreground 改名而来）。
    let system = textedit(window_with_controls(), FINDER);
    let dragged = system.dragged_mouse.clone();
    let moved = system.moved_mouse.clone();
    let wheeled = system.wheeled.clone();
    let events = system.events.clone();
    let activated = system.activated_pids.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let _ = state_of(&service);
    let reply = drag(&service, DOC_WINDOW, (10.0, 20.0), (300.0, 400.0));

    assert_eq!(business_code(&reply), "foreground_not_allowed", "{reply}");
    assert!(dragged.lock().unwrap().is_empty(), "一个拖拽事件都不该投");
    assert!(moved.lock().unwrap().is_empty(), "光标不该动");
    assert!(wheeled.lock().unwrap().is_empty(), "不该投滚轮");
    assert!(
        events.lock().unwrap().is_empty(),
        "不该有 raise 或激活：{:?}",
        events.lock().unwrap()
    );
    assert!(activated.lock().unwrap().is_empty(), "不替调用方抢前台");
}

#[test]
fn 拖拽端点出界报_element_not_actionable_闭区间上的端点仍可拖() {
    // 场景 3：两端都必须在闭区间 [0,width] × [0,height] 内。
    let system = textedit(window_with_controls(), TEXTEDIT);
    let dragged = system.dragged_mouse.clone();
    let moved = system.moved_mouse.clone();
    let events = system.events.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let _ = state_of(&service);
    let out_of_bounds = [
        ((10.0, 20.0), (800.5, 400.0)),
        ((10.0, 20.0), (300.0, 600.5)),
        ((-0.5, 20.0), (300.0, 400.0)),
        ((10.0, 700.0), (300.0, 400.0)),
    ];
    for (from, to) in out_of_bounds {
        let reply = drag(&service, DOC_WINDOW, from, to);
        assert_eq!(
            business_code(&reply),
            "element_not_actionable",
            "端点出界的拖拽（{from:?} → {to:?}）：{reply}"
        );
    }
    assert!(
        dragged.lock().unwrap().is_empty(),
        "出界的拖拽一个事件都不该投：{:?}",
        dragged.lock().unwrap()
    );
    assert!(moved.lock().unwrap().is_empty());
    assert!(
        events.lock().unwrap().is_empty(),
        "不该有 raise 或投递：{:?}",
        events.lock().unwrap()
    );

    // 闭区间：右、下边界上的端点仍然算窗口里。
    let reply = drag(&service, DOC_WINDOW, (0.0, 0.0), (800.0, 600.0));
    let report: ActionReport = result_of(&reply);
    assert_eq!(report.method.as_str(), "mouse", "{report:?}");
    assert_eq!(
        *dragged.lock().unwrap(),
        vec![(point(100.0, 200.0), point(900.0, 800.0))],
        "贴边的端点也要投出去"
    );
}

// ---------- 悬停 ----------

#[test]
fn 悬停的参数冲突与缺参都报_32602_且不产生任何事件() {
    // 场景 9：element 与 point 二选一，照 `app.click` 的口径。
    // 前台故意放在别的应用上：参数校验排在「前台检查」之前（前置检查的既定顺序），
    // 参数错时不该先报 foreground_not_allowed。
    let system = textedit(window_with_controls(), FINDER);
    let moved = system.moved_mouse.clone();
    let wheeled = system.wheeled.clone();
    let events = system.events.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let index = index_of(&state_of(&service), "AXButton");
    let both = hover(
        &service,
        json!({
            "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW,
            "element": index, "point": { "x": 30.0, "y": 40.0 }
        }),
    );
    assert_eq!(rpc_code(&both), -32602, "两个都给：{both}");

    let neither = hover(
        &service,
        json!({ "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW }),
    );
    assert_eq!(rpc_code(&neither), -32602, "一个都不给：{neither}");

    assert!(
        moved.lock().unwrap().is_empty(),
        "参数错时一次光标移动都不该投：{:?}",
        moved.lock().unwrap()
    );
    assert!(wheeled.lock().unwrap().is_empty());
    assert!(
        events.lock().unwrap().is_empty(),
        "不该有任何流水：{:?}",
        events.lock().unwrap()
    );
}

#[test]
fn 坐标悬停出界时报_element_not_actionable_哪怕目标在后台() {
    // 出界属于参数校验，排在所有系统状态检查之前：目标在后台，报的仍然是出界——
    // 调用方不用为了一个永远不可能成立的坐标先去切前台。窗口宽 800，900 在窗口外。
    let system = textedit(window_with_controls(), FINDER);
    let moved = system.moved_mouse.clone();
    let events = system.events.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let reply = hover_point(&service, 900.0, 40.0);

    assert_eq!(business_code(&reply), "element_not_actionable", "{reply}");
    assert!(
        moved.lock().unwrap().is_empty(),
        "光标不许动：{:?}",
        moved.lock().unwrap()
    );
    assert!(
        events.lock().unwrap().is_empty(),
        "不该有 raise 或投递：{:?}",
        events.lock().unwrap()
    );
}

#[test]
fn 目标在后台且不许抢时悬停报_foreground_not_allowed_且光标不动() {
    // 场景 10。悬停要短抢前台，没给 foreground=auto 就报 foreground_not_allowed。
    let system = textedit(window_with_controls(), FINDER);
    let moved = system.moved_mouse.clone();
    let events = system.events.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let index = index_of(&state_of(&service), "AXButton");
    let reply = hover_element(&service, index);

    assert_eq!(business_code(&reply), "foreground_not_allowed", "{reply}");
    assert!(
        moved.lock().unwrap().is_empty(),
        "光标不许动：{:?}",
        moved.lock().unwrap()
    );
    assert!(
        events.lock().unwrap().is_empty(),
        "不该有 raise 或投递：{:?}",
        events.lock().unwrap()
    );
}

#[test]
fn 悬停投递失败_报_action_unsupported() {
    // 平台层投递失败（`SystemError::Other`）要经 `post_error` 映射成 `action_unsupported`：
    // 报成内部错误会让调用方以为是自己参数不对、或者干脆重试。
    let system = textedit(window_with_controls(), TEXTEDIT).with_move_mouse_failure();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let index = index_of(&state_of(&service), "AXButton");
    let reply = hover_element(&service, index);

    assert_eq!(business_code(&reply), "action_unsupported", "{reply}");
}

// ---------- 滚动 ----------

/// 一个没有滚动条的滚动区域（网页里的滚动区就是这样）。
fn scroll_area_without_bar() -> FakeNode {
    n("AXScrollArea")
        .actions(&SCROLL_ACTIONS)
        .frame(150.0, 260.0, 400.0, 300.0)
        .build()
}

#[test]
fn 元素完全不在窗口里时滚轮退路报_element_not_actionable_且不投滚轮() {
    // 交不出可见部分就没有落点：硬投只会落到压在那儿的别的应用上，还回报成功。
    let off_screen = n("AXScrollArea")
        .actions(&SCROLL_ACTIONS)
        .frame(100.0, 1500.0, 400.0, 300.0)
        .build();
    let system = textedit(window_node().node(off_screen).build(), TEXTEDIT);
    let wheeled = system.wheeled.clone();
    let events = system.events.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let index = index_of(&state_of(&service), "AXScrollArea");
    let reply = scroll(&service, index, "down", None);

    assert_eq!(business_code(&reply), "element_not_actionable", "{reply}");
    assert!(
        wheeled.lock().unwrap().is_empty(),
        "不许投滚轮：{:?}",
        wheeled.lock().unwrap()
    );
    assert!(
        events.lock().unwrap().is_empty(),
        "不该有投递：{:?}",
        events.lock().unwrap()
    );
}

#[test]
fn 合成滚轮投递失败_报_action_unsupported() {
    // 与悬停同一条映射：滚轮投递失败（`SystemError::Other`）报 `action_unsupported`，
    // 不是内部错误。到这一步滚动条已经试过走不通了，调用方拿到这个码就知道几条路都没用。
    // 后台滚轮也失败、目标就在前台时直接投全局滚轮，它也失败才报这个码。
    let system = textedit(
        window_node().node(scroll_area_without_bar()).build(),
        TEXTEDIT,
    )
    .with_raw_wheel_failure()
    .with_scroll_wheel_failure();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let index = index_of(&state_of(&service), "AXScrollArea");
    let reply = scroll(&service, index, "down", None);

    assert_eq!(business_code(&reply), "action_unsupported", "{reply}");
}

#[test]
fn 坐标滚动不依赖_app_state_与无障碍滚动动作_直接按窗口坐标投递滚轮() {
    // 自绘应用（DirectUI / GPUI / Canvas）往往没有可滚的无障碍元素：
    // 传入窗口内 point 时应跳过编号表与 AXScroll 校验，直接换算为屏幕坐标投递滚轮并回传落点。
    let system = textedit(window_with_controls(), TEXTEDIT).with_raw_wheel_failure();
    let wheeled = system.wheeled.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let reply = call(
        &service,
        "app.scroll",
        Some(json!({
            "bundle_id": TEXTEDIT,
            "window_id": DOC_WINDOW,
            "point": { "x": 120.0, "y": 160.0 },
            "direction": "down",
            "amount": 2
        })),
    );

    assert!(reply.get("error").is_none(), "坐标滚动应成功：{reply}");
    assert_eq!(reply["result"]["method"], "mouse");
    assert_eq!(reply["result"]["landing"]["x"], 120.0);
    assert_eq!(reply["result"]["landing"]["y"], 160.0);
    let recorded = wheeled.lock().unwrap();
    assert_eq!(recorded.len(), 1, "应投递一次滚轮：{recorded:?}");
    // window_node 默认窗口原点为 (100, 200)，局部 (120, 160) 应换算成屏幕 (220, 360)。
    assert_eq!(recorded[0].0.x, 220.0);
    assert_eq!(recorded[0].0.y, 360.0);
    assert_eq!(recorded[0].1, 0);
    assert!(recorded[0].2 > 0, "down 方向 dy 应为正：{recorded:?}");
}

#[test]
fn 滚动参数_element_与_point_必须二选一且坐标不能越界() {
    let system = textedit(window_with_controls(), TEXTEDIT);
    let wheeled = system.wheeled.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    // 都不给 → -32602
    let neither = call(
        &service,
        "app.scroll",
        Some(json!({
            "bundle_id": TEXTEDIT,
            "window_id": DOC_WINDOW,
            "direction": "down"
        })),
    );
    assert_eq!(neither["error"]["code"], -32602, "{neither}");

    // 两个都给 → -32602
    let both = call(
        &service,
        "app.scroll",
        Some(json!({
            "bundle_id": TEXTEDIT,
            "window_id": DOC_WINDOW,
            "element": 1,
            "point": { "x": 10.0, "y": 10.0 },
            "direction": "down"
        })),
    );
    assert_eq!(both["error"]["code"], -32602, "{both}");

    // 坐标在窗口外 → element_not_actionable
    let outside = call(
        &service,
        "app.scroll",
        Some(json!({
            "bundle_id": TEXTEDIT,
            "window_id": DOC_WINDOW,
            "point": { "x": 9999.0, "y": 9999.0 },
            "direction": "down"
        })),
    );
    assert_eq!(
        business_code(&outside),
        "element_not_actionable",
        "{outside}"
    );
    assert!(
        wheeled.lock().unwrap().is_empty(),
        "非法参数与越界坐标均不许投滚轮"
    );
}

// ---------- 边界 ----------

#[test]
fn 窗口不在当前桌面上时三个合成动作都报_window_unavailable() {
    // 窗口还在窗口列表里，却不在用户眼前（别的「桌面」、被系统藏起来）：它那个位置压着的
    // 是别的应用的窗口，合成事件按坐标命中，投出去会落到别人身上，还回报成功。
    let mut system = textedit(window_with_controls(), TEXTEDIT);
    system.apps[0].windows[0].info.on_screen = false;
    let moved = system.moved_mouse.clone();
    let wheeled = system.wheeled.clone();
    let events = system.events.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    // 编号表照样读得到：`app.state` 不看窗口在不在眼前，这次挡路的是窗口状态。
    let index = index_of(&state_of(&service), "AXButton");

    let reply = drag(&service, DOC_WINDOW, (10.0, 20.0), (100.0, 200.0));
    assert_eq!(business_code(&reply), "window_unavailable", "拖拽：{reply}");

    let reply = hover_element(&service, index);
    assert_eq!(business_code(&reply), "window_unavailable", "悬停：{reply}");

    let reply = scroll(&service, index, "down", None);
    assert_eq!(business_code(&reply), "window_unavailable", "滚动：{reply}");

    assert!(
        moved.lock().unwrap().is_empty(),
        "光标不许动：{:?}",
        moved.lock().unwrap()
    );
    assert!(
        wheeled.lock().unwrap().is_empty(),
        "不许投滚轮：{:?}",
        wheeled.lock().unwrap()
    );
    assert!(
        events.lock().unwrap().is_empty(),
        "三个动作都不该投任何事件：{:?}",
        events.lock().unwrap()
    );
}
