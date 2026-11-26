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
use cu_helper::config::Limits;
use cu_helper::service::Service;
use cu_protocol::{ActionReport, AppStateResult, PeerCheck, Point};
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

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
fn 前台拖拽_起止坐标换成屏幕坐标_回报_mouse() {
    // 场景 1：前台能拖；事件流水是「按下 → 若干次拖拽移动 → 抬起」，起止与请求一致。
    // 平台层一次调用记成一条 `drag_mouse`，步数在那一层（假系统看不到）。
    let system = textedit(window_with_controls(), TEXTEDIT);
    let dragged = system.dragged_mouse.clone();
    let moved = system.moved_mouse.clone();
    let wheeled = system.wheeled.clone();
    let events = system.events.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    // 先读一次编号表：拖拽不需要编号，但实现若沿用动作的流程也不会因此失败。
    let _ = state_of(&service);
    let reply = drag(&service, DOC_WINDOW, (10.0, 20.0), (300.0, 400.0));
    let report: ActionReport = result_of(&reply);

    // "mouse" 是契约字面量，不走实现里的常量。
    assert_eq!(report.method.as_str(), "mouse", "{report:?}");
    // 拖拽的落点没法回读，如实报未确认。
    assert!(!report.confirmed, "拖拽没法回读：{report:?}");
    assert_eq!(report.value_after, None, "合成鼠标事件没有可回读的值");
    // 窗口原点 (100, 200)：投出去的必须是屏幕坐标。
    assert_eq!(
        *dragged.lock().unwrap(),
        vec![(point(110.0, 220.0), point(400.0, 600.0))],
        "拖拽的起止必须是换算后的屏幕坐标"
    );
    // 真实光标的动作做完把光标放回原位，这是拖拽之外唯一的一次光标移动。
    // 先取出来再比：比较值里留着锁的话，断言失败时格式化消息再锁会自锁死锁。
    assert_eq!(
        {
            let moves = moved.lock().unwrap().clone();
            moves
        },
        vec![CURSOR_HOME],
        "拖拽之外只许把光标放回原位：{:?}",
        moved.lock().unwrap()
    );
    assert!(wheeled.lock().unwrap().is_empty(), "拖拽不该投滚轮");
    assert_eq!(
        *events.lock().unwrap(),
        vec![
            "drag_mouse:(110,220)->(400,600)".to_string(),
            cursor_home_event()
        ],
        "拖拽不做 raise，流水只有这一次拖拽与放回光标"
    );
}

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

#[test]
fn 用户刚动过键鼠时拖拽报_user_active_且不投递() {
    // 场景 4：用户最近 1 秒内有键鼠输入，合成鼠标事件让路。
    // 前台放在目标应用上：这样挡住它的只能是用户活动，不是前台判定。
    let system = textedit(window_with_controls(), TEXTEDIT).with_idle(0.5);
    let dragged = system.dragged_mouse.clone();
    let moved = system.moved_mouse.clone();
    let events = system.events.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let _ = state_of(&service);
    let reply = drag(&service, DOC_WINDOW, (10.0, 20.0), (300.0, 400.0));

    assert_eq!(business_code(&reply), "user_active", "{reply}");
    assert!(dragged.lock().unwrap().is_empty(), "不该投拖拽事件");
    assert!(moved.lock().unwrap().is_empty(), "不该动光标");
    assert!(
        events.lock().unwrap().is_empty(),
        "不该有 raise 或投递：{:?}",
        events.lock().unwrap()
    );
}

#[test]
fn 拖拽中途失败_报错且不再投别的事件() {
    // 场景 5：投递途中出错（真机上是补发抬起之后回原错误的那条路）。
    //
    // 服务层能验的是：错误原样报出来，不吞成成功；拖拽只尝试了一次，失败之后不再补投
    // 任何别的鼠标事件。「抬起确实补发了」在平台层（`drag_mouse` 的契约里），假系统代替
    // 平台把整次调用记成一条流水，这里验不到抬起本身——那条只能实机验。
    let system = textedit(window_with_controls(), TEXTEDIT).with_drag_mouse_failure();
    let dragged = system.dragged_mouse.clone();
    let moved = system.moved_mouse.clone();
    let wheeled = system.wheeled.clone();
    let events = system.events.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let _ = state_of(&service);
    let reply = drag(&service, DOC_WINDOW, (10.0, 20.0), (300.0, 400.0));

    assert!(
        reply.get("error").is_some(),
        "投递失败必须报错，不能报成功：{reply}"
    );
    // 前台与用户活动都不是这次的原因：失败只来自投递。
    if let Some(code) = reply["error"]["data"]["code"].as_str() {
        assert_ne!(code, "foreground_not_allowed", "目标在前台：{reply}");
        assert_ne!(code, "user_active", "用户没在操作：{reply}");
    }
    assert_eq!(
        *dragged.lock().unwrap(),
        vec![(point(110.0, 220.0), point(400.0, 600.0))],
        "应当尝试过一次拖拽，坐标是换算后的屏幕坐标"
    );
    // 失败之后只许把光标放回原位，不许再投别的鼠标事件。
    assert!(
        moved
            .lock()
            .unwrap()
            .iter()
            .all(|point| *point == CURSOR_HOME),
        "失败之后只许把光标放回原位：{:?}",
        moved.lock().unwrap()
    );
    assert!(wheeled.lock().unwrap().is_empty(), "失败之后不该再投滚轮");
    // 失败那次不进投递流水（流水只记真的投出去的事件），只可能有放回光标那一条。
    assert!(
        events
            .lock()
            .unwrap()
            .iter()
            .all(|event| *event == cursor_home_event()),
        "失败的拖拽没有投出任何事件：{:?}",
        events.lock().unwrap()
    );
}

#[test]
fn 非主窗口也不_raise_直接投递_流水里没有_raise() {
    // 场景 6（口径已反转）：拖拽按坐标命中，与「进程内认的主窗口」无关，
    // 所以不论窗口是不是主窗口都不 raise —— raise 会改应用内记的主窗口，是多余的副作用。
    // 与键盘事件（非主窗口先 raise）的做法不同，这里刻意锁住「一条 raise 都没有」。
    let secondary: u32 = 12;
    let system = FakeSystem::new()
        .with_app(app(
            TEXTEDIT,
            "文本编辑",
            501,
            vec![
                window(DOC_WINDOW, true, window_with_controls()),
                window(secondary, false, window_with_controls()),
            ],
        ))
        .with_frontmost(TEXTEDIT);
    let dragged = system.dragged_mouse.clone();
    let events = system.events.clone();
    let activated = system.activated_pids.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let _ = state_of(&service);
    let reply = drag(&service, secondary, (10.0, 20.0), (300.0, 400.0));
    let report: ActionReport = result_of(&reply);

    assert_eq!(report.method.as_str(), "mouse", "{report:?}");
    assert_eq!(
        *events.lock().unwrap(),
        vec![
            "drag_mouse:(110,220)->(400,600)".to_string(),
            cursor_home_event()
        ],
        "非主窗口的拖拽也不许 raise：流水里只该有一次拖拽与放回光标"
    );
    assert_eq!(
        *dragged.lock().unwrap(),
        vec![(point(110.0, 220.0), point(400.0, 600.0))],
        "坐标是换算后的屏幕坐标，与窗口是不是主窗口无关"
    );
    assert!(activated.lock().unwrap().is_empty(), "拖拽不激活应用");
}

// ---------- 悬停 ----------

#[test]
fn 按元素悬停_光标落在该元素的中心点() {
    // 场景 7：按元素编号悬停；投出去的是元素中心（屏幕坐标）。
    // 按钮的屏幕位置是 (150, 260, 80, 30)，中心 (190, 275)。窗口内坐标的中心是 (90, 75)，
    // 没有加窗口原点的实现会在这里被抓住。
    let system = textedit(window_with_controls(), TEXTEDIT);
    let moved = system.moved_mouse.clone();
    let wheeled = system.wheeled.clone();
    let events = system.events.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let index = index_of(&state_of(&service), "AXButton");
    let reply = hover_element(&service, index);
    let report: ActionReport = result_of(&reply);

    assert_eq!(report.method.as_str(), "mouse", "{report:?}");
    assert!(report.confirmed, "投递成功即算确认：{report:?}");
    assert_eq!(report.value_after, None, "悬停没有可回读的值");
    // 悬停停留、截图之后把光标放回原位。
    assert_eq!(
        *moved.lock().unwrap(),
        vec![point(190.0, 275.0), CURSOR_HOME],
        "光标要落在元素中心的屏幕坐标上，做完放回原位"
    );
    assert!(wheeled.lock().unwrap().is_empty(), "悬停不该投滚轮");
    assert_eq!(
        *events.lock().unwrap(),
        vec!["move_mouse:(190,275)".to_string(), cursor_home_event()],
        "悬停只投去与回两次光标移动"
    );
}

#[test]
fn 按坐标悬停_光标落在换算后的屏幕坐标() {
    // 场景 8：窗口内坐标 (30, 40) → 屏幕 (130, 240)。
    let system = textedit(window_with_controls(), TEXTEDIT);
    let moved = system.moved_mouse.clone();
    let events = system.events.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let _ = state_of(&service);
    let reply = hover_point(&service, 30.0, 40.0);
    let report: ActionReport = result_of(&reply);

    assert_eq!(report.method.as_str(), "mouse", "{report:?}");
    assert_eq!(
        *moved.lock().unwrap(),
        vec![point(130.0, 240.0), CURSOR_HOME],
        "投出去的必须是窗口内坐标加窗口原点之后的屏幕坐标，做完放回原位"
    );
    assert_eq!(
        *events.lock().unwrap(),
        vec!["move_mouse:(130,240)".to_string(), cursor_home_event()],
        "不该有 raise 或别的投递"
    );
}

#[test]
fn 按坐标悬停不依赖编号表_没读过快照也能悬停() {
    // 场景 8 的补充：hover 的坐标路径**不要求**先 `app.state`，
    // 只有按元素编号的那条路才依赖编号表。
    // 这里一次都不调 `app.state`：服务层必须自己从窗口列表拿到窗口 frame 去换算屏幕坐标。
    let system = textedit(window_with_controls(), TEXTEDIT);
    let moved = system.moved_mouse.clone();
    let wheeled = system.wheeled.clone();
    let events = system.events.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let reply = hover_point(&service, 30.0, 40.0);
    let report: ActionReport = result_of(&reply);

    assert_eq!(report.method.as_str(), "mouse", "{report:?}");
    assert!(report.confirmed, "投递成功即算确认：{report:?}");
    assert_eq!(
        *moved.lock().unwrap(),
        vec![point(130.0, 240.0), CURSOR_HOME],
        "没读过编号表也要把窗口内坐标换成屏幕坐标（窗口原点 (100, 200)），做完放回原位"
    );
    assert!(wheeled.lock().unwrap().is_empty(), "悬停不该投滚轮");
    assert_eq!(
        *events.lock().unwrap(),
        vec!["move_mouse:(130,240)".to_string(), cursor_home_event()],
        "只投去与回两次光标移动，没有 raise"
    );
}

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
fn 用户刚动过键鼠时悬停报_user_active_且光标不动() {
    // 场景 11。前台在目标应用上，挡住它的只能是用户活动。
    let system = textedit(window_with_controls(), TEXTEDIT).with_idle(0.5);
    let moved = system.moved_mouse.clone();
    let events = system.events.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let _ = state_of(&service);
    let reply = hover_point(&service, 30.0, 40.0);

    assert_eq!(business_code(&reply), "user_active", "{reply}");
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

/// 一个竖直滚动区域，下面挂一根当前值 `bar_value` 的竖直滚动条。
fn vertical_area(bar_value: &str) -> (NodeBuilder, FakeNode) {
    let bar = n("AXScrollBar")
        .subrole("AXVerticalScrollBar")
        .value(bar_value)
        .settable()
        .frame(150.0, 260.0, 20.0, 300.0)
        .build();
    let area = n("AXScrollArea")
        .actions(&SCROLL_ACTIONS)
        .frame(150.0, 260.0, 400.0, 300.0)
        .node(bar.clone());
    (area, bar)
}

/// 一个没有滚动条的滚动区域（网页里的滚动区就是这样）。
fn scroll_area_without_bar() -> FakeNode {
    n("AXScrollArea")
        .actions(&SCROLL_ACTIONS)
        .frame(150.0, 260.0, 400.0, 300.0)
        .build()
}

#[test]
fn 元素不带滚动动作时滚轮退路报_element_not_actionable_且不投滚轮() {
    // 按钮本来就不是滚动区域：滚轮按坐标投过去照样会「成功」，改的却是它下面或旁边的
    // 别的东西，还会回报给调用方说滚好了。所以这里不硬投，按「这个元素操作不了」报。
    let system = textedit(window_with_controls(), TEXTEDIT);
    let wheeled = system.wheeled.clone();
    let events = system.events.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let index = index_of(&state_of(&service), "AXButton");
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
fn 滚轮落点取元素露在窗口里的部分_长内容元素的几何中心在屏幕外时也落在窗口内() {
    // 网页的 AXWebArea 这类元素，frame 是整个文档而不是可视区：实测高 7320 点、起点还在
    // 窗口上方 1206 点，几何中心算到屏幕外面去。滚轮按坐标投递，落到屏幕外就什么都没
    // 滚，却照样回报成功。落点要取「元素露在窗口里的那部分」的中心。
    // 没有滚动条走后台滚轮，落点规则不变。
    let web_area = n("AXWebArea")
        .actions(&SCROLL_ACTIONS)
        .frame(0.0, -1206.0, 1920.0, 7320.0)
        .build();
    let system = textedit(window_node().node(web_area).build(), TEXTEDIT);
    let raw_wheels = system.raw_wheels.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    // 窗口是 (100, 200, 800, 600)，交集是 (100, 200, 800, 600)，中点 (500, 500)。
    let index = index_of(&state_of(&service), "AXWebArea");
    let reply = scroll(&service, index, "down", Some(2.0));

    assert_eq!(reply["result"]["method"], "raw_event", "{reply}");
    let points: Vec<(Point, i32, i32)> = raw_wheels
        .lock()
        .unwrap()
        .iter()
        .map(|(wheel, _)| (wheel.point, wheel.dx, wheel.dy))
        .collect();
    assert_eq!(
        points,
        vec![(point(500.0, 500.0), 0, 6)],
        "落点是元素与窗口交集的中点，不是元素自己的几何中心"
    );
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
fn 滚动条可写时照旧走滚动条_后台也能滚_不产生鼠标事件() {
    // 场景 12：先试 AX 滚动条，行为完全不变；目标在后台也照样成功。
    let (area, bar) = vertical_area("0.2");
    let system = textedit(window_node().node(area.build()).build(), FINDER);
    let moved = system.moved_mouse.clone();
    let dragged = system.dragged_mouse.clone();
    let wheeled = system.wheeled.clone();
    let events = system.events.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let index = index_of(&state_of(&service), "AXScrollArea");
    let reply = scroll(&service, index, "down", None);
    let report: ActionReport = result_of(&reply);

    // 滚动条路径的线上取值是契约字面量。
    assert_eq!(report.method.as_str(), "ax_value", "{report:?}");
    assert!(report.confirmed, "滚动条的值变了，核对应当为真：{report:?}");
    assert!(
        !bar.written_numbers().is_empty(),
        "有滚动条时必须写条，实际一次都没写"
    );
    assert!(
        moved.lock().unwrap().is_empty(),
        "走滚动条时不该动光标：{:?}",
        moved.lock().unwrap()
    );
    assert!(dragged.lock().unwrap().is_empty(), "不该投拖拽");
    assert!(
        wheeled.lock().unwrap().is_empty(),
        "走滚动条时不该投滚轮：{:?}",
        wheeled.lock().unwrap()
    );
    assert!(
        events.lock().unwrap().is_empty(),
        "后台的滚动条路径不该 raise，也不该有鼠标流水：{:?}",
        events.lock().unwrap()
    );
}

#[test]
fn 滚动条走不通且在前台_走后台滚轮_落在元素中心() {
    // 场景 13：滚动条走不通 → 元素中心 → 滚轮。现在不论目标在不在前台都先走后台
    // 滚轮（定向投给目标、不移动光标），以前目标在前台时投的是移动光标的全局滚轮。
    //
    // 方向约定（Up / Left 为负；dy 正值向下、dx 正值向右）：
    //   down  → dy = +amount × 3，dx = 0
    //   up    → dy = -amount × 3，dx = 0
    // 行数写死成 6（amount = 2），不在测试里引用实现常量。
    let system = textedit(
        window_node().node(scroll_area_without_bar()).build(),
        TEXTEDIT,
    );
    let moved = system.moved_mouse.clone();
    let wheeled = system.wheeled.clone();
    let raw_wheels = system.raw_wheels.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);
    let center = point(350.0, 410.0);
    let wheels = || -> Vec<(Point, i32, i32)> {
        raw_wheels
            .lock()
            .unwrap()
            .iter()
            .map(|(wheel, _)| (wheel.point, wheel.dx, wheel.dy))
            .collect()
    };

    // 滚动区域的屏幕位置是 (150, 260, 400, 300)，中心 (350, 410)。
    let index = index_of(&state_of(&service), "AXScrollArea");
    let reply = scroll(&service, index, "down", Some(2.0));
    assert_eq!(reply["result"]["method"], "raw_event", "{reply}");
    assert_eq!(
        reply["result"].get("value_after"),
        None,
        "滚轮没有可回读的值"
    );
    assert_eq!(wheels(), vec![(center, 0, 6)], "向下滚 2 步是 +6 行");

    // 向上滚：方向必须相反。动作成功会作废编号表，重新读一次再拿编号。
    let index = index_of(&state_of(&service), "AXScrollArea");
    let reply = scroll(&service, index, "up", Some(2.0));
    assert_eq!(reply["result"]["method"], "raw_event", "{reply}");
    assert_eq!(
        wheels(),
        vec![(center, 0, 6), (center, 0, -6)],
        "向上滚是 -6 行，与向下相反"
    );
    assert!(wheeled.lock().unwrap().is_empty(), "不投移动光标的全局滚轮");
    assert!(moved.lock().unwrap().is_empty(), "光标不动");
}

#[test]
fn 滚动条走不通且不在前台_走后台滚轮_不动光标不抢前台() {
    // 场景 14：没有滚动条就走后台滚轮，目标不在前台也照样滚（以前报 needs_foreground）。
    let system = textedit(
        window_node().node(scroll_area_without_bar()).build(),
        FINDER,
    );
    let moved = system.moved_mouse.clone();
    let wheeled = system.wheeled.clone();
    let raw_wheels = system.raw_wheels.clone();
    let activated = system.activated_pids.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let index = index_of(&state_of(&service), "AXScrollArea");
    let reply = scroll(&service, index, "down", None);

    assert_eq!(reply["result"]["method"], "raw_event", "{reply}");
    assert_eq!(raw_wheels.lock().unwrap().len(), 1);
    assert!(
        moved.lock().unwrap().is_empty(),
        "光标不该动：{:?}",
        moved.lock().unwrap()
    );
    assert!(
        wheeled.lock().unwrap().is_empty(),
        "不该投全局滚轮：{:?}",
        wheeled.lock().unwrap()
    );
    assert!(activated.lock().unwrap().is_empty(), "不抢前台");
}

#[test]
fn 用户刚动过键鼠时_后台滚轮照常滚_不等() {
    // 场景 15：「点击、滚轮不等」，后台滚轮不让路给用户（以前报 user_active）。
    let system = textedit(
        window_node().node(scroll_area_without_bar()).build(),
        TEXTEDIT,
    )
    .with_idle(0.5);
    let moved = system.moved_mouse.clone();
    let raw_wheels = system.raw_wheels.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let index = index_of(&state_of(&service), "AXScrollArea");
    let reply = scroll(&service, index, "down", None);

    assert_eq!(reply["result"]["method"], "raw_event", "{reply}");
    assert!(
        reply["result"].get("waited_ms").is_none(),
        "不等用户：{reply}"
    );
    assert_eq!(raw_wheels.lock().unwrap().len(), 1);
    assert!(moved.lock().unwrap().is_empty(), "光标不该动");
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

// ---------- 目标已在前台时，动真实光标的动作照旧先等全局安静 ----------
//
// 拖拽、悬停、全局滚轮要动真实光标、有落点：目标已在前台时，动作前照旧等「全局 1 秒没有外部输入」
// （含鼠标移动，假系统的 `idle`），最多 `user_wait`，超时报 `user_active`、光标不动、不投递；
// 等到了就照常做，回报带 `waited_ms`。不看前台的菜单、弹出框、组字（`front_busy`）。
// 拖拽、悬停的超时见上面的「用户刚动过键鼠时拖拽 / 悬停报 user_active」。

/// 文本编辑在前台、只有一个没有滚动条的滚动区域，后台滚轮又用不了，滚动只能走全局滚轮：
/// 后台原始投递关着（老系统或开关关掉）、后台滚轮投递失败两种。
fn global_wheel_cases() -> Vec<(&'static str, FakeSystem, Limits)> {
    let front = || {
        textedit(
            window_node().node(scroll_area_without_bar()).build(),
            TEXTEDIT,
        )
    };
    vec![
        (
            "后台原始投递关着",
            front(),
            Limits {
                background_raw: false,
                ..test_limits()
            },
        ),
        (
            "后台滚轮投递失败",
            front().with_raw_wheel_failure(),
            test_limits(),
        ),
    ]
}

/// 过 `after` 之后用户停手：把「最近一次外部输入」挪回很久以前。
fn user_stops_after(idle: Arc<Mutex<f64>>, after: Duration) -> std::thread::JoinHandle<()> {
    std::thread::spawn(move || {
        std::thread::sleep(after);
        *idle.lock().unwrap() = f64::INFINITY;
    })
}

/// 悬停到窗口内 (30, 40)，停留 100 毫秒。
fn hover_briefly(service: &Service<FakeSystem>) -> Value {
    hover(
        service,
        json!({
            "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW,
            "point": { "x": 30.0, "y": 40.0 }, "dwell_ms": 100
        }),
    )
}

#[test]
fn 用户刚动过键鼠时_目标在前台走全局滚轮_照旧等全局安静_超时报_user_active_且不投() {
    for (situation, system, limits) in global_wheel_cases() {
        let system = system.with_idle(0.5);
        let wheeled = system.wheeled.clone();
        let moved = system.moved_mouse.clone();
        let service = Service::new(system, limits, PeerCheck::SameUser);

        let index = index_of(&state_of(&service), "AXScrollArea");
        let started = Instant::now();
        let reply = scroll(&service, index, "down", None);
        let elapsed = started.elapsed();

        assert_eq!(business_code(&reply), "user_active", "{situation}：{reply}");
        assert!(
            elapsed >= Duration::from_millis(250),
            "{situation}：等到上限（测试限额 300 毫秒）再报：{elapsed:?}"
        );
        assert!(
            wheeled.lock().unwrap().is_empty(),
            "{situation}：不投全局滚轮：{:?}",
            wheeled.lock().unwrap()
        );
        assert!(
            moved.lock().unwrap().is_empty(),
            "{situation}：光标不动：{:?}",
            moved.lock().unwrap()
        );
    }
}

#[test]
fn 目标在前台时用户停手了_拖拽悬停全局滚轮照常做_回报等了多久() {
    // 用户先忙（最近一次外部输入在 0.2 秒前），300 毫秒后停手；等用户的上限放长到 3 秒。
    let patient = |limits: Limits| Limits {
        user_wait: Duration::from_secs(3),
        ..limits
    };

    let system = textedit(window_with_controls(), TEXTEDIT).with_idle(0.2);
    let idle = system.idle.clone();
    let dragged = system.dragged_mouse.clone();
    let service = Service::new(system, patient(test_limits()), PeerCheck::SameUser);
    let _ = state_of(&service);
    let stopper = user_stops_after(idle, Duration::from_millis(300));
    let reply = drag(&service, DOC_WINDOW, (10.0, 20.0), (300.0, 400.0));
    stopper.join().unwrap();
    let report: ActionReport = result_of(&reply);
    assert!(
        report.waited_ms.is_some_and(|ms| ms >= 200),
        "拖拽：{report:?}"
    );
    assert_eq!(
        *dragged.lock().unwrap(),
        vec![(point(110.0, 220.0), point(400.0, 600.0))]
    );

    let system = textedit(window_with_controls(), TEXTEDIT).with_idle(0.2);
    let idle = system.idle.clone();
    let moved = system.moved_mouse.clone();
    let service = Service::new(system, patient(test_limits()), PeerCheck::SameUser);
    let _ = state_of(&service);
    let stopper = user_stops_after(idle, Duration::from_millis(300));
    let reply = hover_briefly(&service);
    stopper.join().unwrap();
    assert!(
        reply["result"]["waited_ms"]
            .as_u64()
            .is_some_and(|ms| ms >= 200),
        "悬停：{reply}"
    );
    assert_eq!(
        *moved.lock().unwrap(),
        vec![point(130.0, 240.0), CURSOR_HOME],
        "移到悬停点，做完放回原位"
    );

    for (situation, system, limits) in global_wheel_cases() {
        let system = system.with_idle(0.2);
        let idle = system.idle.clone();
        let wheeled = system.wheeled.clone();
        let service = Service::new(system, patient(limits), PeerCheck::SameUser);
        let index = index_of(&state_of(&service), "AXScrollArea");
        let stopper = user_stops_after(idle, Duration::from_millis(300));
        let reply = scroll(&service, index, "down", None);
        stopper.join().unwrap();
        let report: ActionReport = result_of(&reply);
        assert_eq!(report.method.as_str(), "mouse", "{situation}：{report:?}");
        assert!(
            report.waited_ms.is_some_and(|ms| ms >= 200),
            "{situation}：{report:?}"
        );
        assert_eq!(wheeled.lock().unwrap().len(), 1, "{situation}");
    }
}

#[test]
fn 前台开着菜单弹出框或在组字而全局安静时_目标在前台的拖拽悬停全局滚轮照常做_不等() {
    // 只看全局有没有外部输入，不看前台的菜单、弹出框、组字（那是短抢前台才看的）。
    // 等用户的上限放长到 3 秒：看了 `front_busy` 的实现会等满 3 秒再报 `user_active`。
    let patient = |limits: Limits| Limits {
        user_wait: Duration::from_secs(3),
        ..limits
    };
    let busy_front = |system: FakeSystem| {
        *system.front_busy.lock().unwrap() = true;
        system
    };

    let system = busy_front(textedit(window_with_controls(), TEXTEDIT));
    let dragged = system.dragged_mouse.clone();
    let service = Service::new(system, patient(test_limits()), PeerCheck::SameUser);
    let _ = state_of(&service);
    let started = Instant::now();
    let reply = drag(&service, DOC_WINDOW, (10.0, 20.0), (300.0, 400.0));
    let elapsed = started.elapsed();
    let report: ActionReport = result_of(&reply);
    assert_eq!(report.waited_ms, None, "拖拽不等：{report:?}");
    assert!(elapsed < Duration::from_millis(250), "拖拽：{elapsed:?}");
    assert_eq!(dragged.lock().unwrap().len(), 1);

    let system = busy_front(textedit(window_with_controls(), TEXTEDIT));
    let moved = system.moved_mouse.clone();
    let service = Service::new(system, patient(test_limits()), PeerCheck::SameUser);
    let _ = state_of(&service);
    let started = Instant::now();
    let reply = hover_briefly(&service);
    let elapsed = started.elapsed();
    assert!(reply.get("error").is_none(), "悬停：{reply}");
    assert!(
        reply["result"].get("waited_ms").is_none(),
        "悬停不等：{reply}"
    );
    assert!(
        elapsed < Duration::from_secs(1),
        "悬停只停留 100 毫秒：{elapsed:?}"
    );
    assert_eq!(
        *moved.lock().unwrap(),
        vec![point(130.0, 240.0), CURSOR_HOME]
    );

    for (situation, system, limits) in global_wheel_cases() {
        let system = busy_front(system);
        let wheeled = system.wheeled.clone();
        let service = Service::new(system, patient(limits), PeerCheck::SameUser);
        let index = index_of(&state_of(&service), "AXScrollArea");
        let started = Instant::now();
        let reply = scroll(&service, index, "down", None);
        let elapsed = started.elapsed();
        let report: ActionReport = result_of(&reply);
        assert_eq!(report.waited_ms, None, "{situation}：不等：{report:?}");
        assert!(
            elapsed < Duration::from_millis(250),
            "{situation}：{elapsed:?}"
        );
        assert_eq!(wheeled.lock().unwrap().len(), 1, "{situation}");
    }

    // 对照：同样的前台、全局一直有外部输入，拖拽要等到上限报 `user_active`——上面不等不是因为
    // 根本没有等待这一步。
    let system = busy_front(textedit(window_with_controls(), TEXTEDIT)).with_idle(0.5);
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);
    let _ = state_of(&service);
    let reply = drag(&service, DOC_WINDOW, (10.0, 20.0), (300.0, 400.0));
    assert_eq!(business_code(&reply), "user_active", "{reply}");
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

#[test]
fn 用户正在操作时_ax_点击与写值照常成功() {
    // 场景 16 的反证：`user_active` 只拦合成事件，不许误伤不碰焦点的 AX 动作。
    // 前台放在别的应用上：这两个动作本来就不要求前台。
    let system = textedit(window_with_controls(), FINDER).with_idle(0.5);
    let moved = system.moved_mouse.clone();
    let wheeled = system.wheeled.clone();
    let events = system.events.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let index = index_of(&state_of(&service), "AXButton");
    let reply = call(
        &service,
        "app.click",
        Some(json!({
            "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW, "element": index
        })),
    );
    let report: ActionReport = result_of(&reply);
    assert_eq!(report.method.as_str(), "ax_action", "{report:?}");

    let index = index_of(&state_of(&service), "AXTextField");
    let reply = call(
        &service,
        "app.setValue",
        Some(json!({
            "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW,
            "element": index, "value": "新内容"
        })),
    );
    let report: ActionReport = result_of(&reply);
    assert_eq!(report.method.as_str(), "ax_value", "{report:?}");
    assert!(report.confirmed, "回读到的就是写进去的：{report:?}");

    assert!(
        moved.lock().unwrap().is_empty(),
        "AX 动作不该改走合成鼠标事件：{:?}",
        moved.lock().unwrap()
    );
    assert!(wheeled.lock().unwrap().is_empty(), "不该投滚轮");
    assert!(
        events.lock().unwrap().is_empty(),
        "AX 动作不该留下鼠标或 raise 流水：{:?}",
        events.lock().unwrap()
    );
}
