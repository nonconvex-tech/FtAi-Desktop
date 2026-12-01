//! 按坐标点击时命中测试拿不到可用元素（企业微信会议卡片上的按钮不在 AX 树上，
//! 系统回 `kAXErrorNoValue`），照 Codex 在该坐标走现有的原始点击分层；点之前只核对目标应用自己的窗口
//! 有没有盖住这一点。
//!
//! 这里锁三件事：
//! - 命中测试结果的归类（纯函数 `classify_hit`）：只有超时、缺辅助功能权限是定论，其余都算「没有可用元素」；
//! - 窗口核对（纯函数 `topmost_own_window` 与接线的默认方法 `System::own_window_on_top`）：这一点上
//!   目标应用自己层号小于 20 的最上面那个窗口；
//! - 服务层：没有可用元素时投的原始点击（坐标、窗口号、带不带 Cmd、次数、走哪条路），被自己的另一个窗口
//!   盖住时一个事件都不投，超时与缺权限时不投，让路照旧。
//!
//! 测不到的：企业微信真的认这一下（后台带 Cmd 的定向点击）、实机 AX 返回码与这里的归类对得上，都是实机项。
//!
//! 坐标约定同其他文件：窗口在屏幕 (100, 200) 起，800 × 600；断言里的点一律是屏幕坐标。
//! 用户的前台是备忘录（`NOTES`），文本编辑在后台，除非用例另说。

mod common;

use common::*;
use cu_helper::config::Limits;
use cu_helper::service::Service;
use cu_helper::system::{
    AxError, KeyModifier, KeyName, MENU_WINDOW_LAYER, POINTER_SKIP_MIN_LAYER, RawClick, System,
    WindowAtPoint, ax_code, classify_hit, topmost_own_window,
};
use cu_protocol::Point;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// 要点的那一点（窗口内 (400, 300)）的屏幕坐标。`click` 点的就是它。
const SCREEN: Point = Point { x: 500.0, y: 500.0 };

/// 文本编辑自己的另一个窗口（对话框、浮动面板），屏幕 (400, 400) 起 300 × 200，盖住 `SCREEN`。
const DIALOG: u32 = 12;
/// 文本编辑自己第 101 层的窗口（展开的菜单）。
const MENU: u32 = 50;

/// 别的应用：一个盖在文本编辑上面的窗口，屏幕 (300, 300) 起 600 × 600，盖住 `SCREEN`。
const OVERLAY: &str = "com.example.overlay";
const OVERLAY_PID: i32 = 888;
const OVERLAY_WINDOW: u32 = 3001;

/// 命中元素被报成属于这个进程（远程视图、网页内容）。
const OTHER_PID: i32 = 999;

/// 窗口内的点（线上形状）。
fn point_value(x: f64, y: f64) -> Value {
    json!({ "x": x, "y": y })
}

// ---------- 夹具 ----------

/// 文本编辑的文档窗口（主窗口）。
fn doc_window() -> FakeWindow {
    window(DOC_WINDOW, true, window_node().build())
}

/// 文本编辑自己的另一个窗口，第 `layer` 层，盖住 `SCREEN`、不盖 `UNCOVERED`。
fn own_window(window_id: u32, layer: i64) -> FakeWindow {
    let mut own = window(
        window_id,
        false,
        n("AXWindow")
            .title("对话框")
            .frame(400.0, 400.0, 300.0, 200.0)
            .build(),
    )
    .at_layer(layer);
    own.info.frame = rect(400.0, 400.0, 300.0, 200.0);
    own
}

fn editor(windows: Vec<FakeWindow>) -> FakeApp {
    app(TEXTEDIT, "文本编辑", TEXTEDIT_PID, windows)
}

/// 别的应用，一个第 `layer` 层的窗口盖在 `SCREEN` 上。
fn overlay(layer: i64) -> FakeApp {
    let mut cover = window(
        OVERLAY_WINDOW,
        true,
        n("AXWindow")
            .title("浮窗")
            .frame(300.0, 300.0, 600.0, 600.0)
            .build(),
    )
    .at_layer(layer);
    cover.info.frame = rect(300.0, 300.0, 600.0, 600.0);
    app(OVERLAY, "浮窗", OVERLAY_PID, vec![cover])
}

/// 文本编辑在后台，窗口按给的顺序（同一层里排在前面的压在上面），用户在用备忘录。
fn behind(windows: Vec<FakeWindow>) -> FakeSystem {
    FakeSystem::new()
        .with_app(editor(windows))
        .with_app(notes())
        .with_frontmost(NOTES)
}

/// 只有文档窗口、坐标处拿不到可用元素、目标在后台：本文件最常用的桌面。
fn blind_behind() -> FakeSystem {
    behind(vec![doc_window()]).with_nothing_hit()
}

/// 按坐标点一下：`point` 是窗口内的点，`extra` 合进参数。
fn click_at(service: &Service<FakeSystem>, point: Value, extra: Value) -> Value {
    let mut params = json!({ "point": point });
    if let (Some(params), Value::Object(extra)) = (params.as_object_mut(), extra) {
        params.extend(extra);
    }
    act(service, "app.click", params)
}

/// 点窗口内 (400, 300)，即屏幕 `SCREEN`：对话框、浮动面板、别的应用的浮窗都盖在这一点上。
fn click(service: &Service<FakeSystem>, extra: Value) -> Value {
    click_at(service, point_value(400.0, 300.0), extra)
}

/// 点同一窗口里没被对话框盖住的一点：窗口内 (100, 100)，屏幕 (200, 300)。
fn click_uncovered(service: &Service<FakeSystem>) -> Value {
    click_at(service, point_value(100.0, 100.0), json!({}))
}

/// 假系统记下的原始点击，连同投递那一刻的前台包名。
type RawClicks = Arc<Mutex<Vec<(RawClick, Option<String>)>>>;
/// 假系统记下的定向发键：进程号、键、修饰键。
type PostedKeys = Arc<Mutex<Vec<(i32, KeyName, Vec<KeyModifier>)>>>;

/// 投递一侧的记录：断言「一个事件都没投」时看这几样。
struct Probe {
    clicks: RawClicks,
    activated: Arc<Mutex<Vec<i32>>>,
    holds: Arc<Mutex<Vec<(&'static str, Instant)>>>,
    keys: PostedKeys,
    moved: Arc<Mutex<Vec<Point>>>,
    warped: Arc<Mutex<Vec<Point>>>,
}

impl Probe {
    fn of(system: &FakeSystem) -> Probe {
        Probe {
            clicks: system.raw_clicks.clone(),
            activated: system.activated_pids.clone(),
            holds: system.hold_log.clone(),
            keys: system.posted_keys.clone(),
            moved: system.moved_mouse.clone(),
            warped: system.warped_cursor.clone(),
        }
    }

    fn clicks(&self) -> Vec<(RawClick, Option<String>)> {
        self.clicks.lock().unwrap().clone()
    }

    /// 一个事件都没投：没有原始点击、没激活、没暂扣、没发键、光标没动。
    fn assert_nothing_delivered(&self, situation: &str) {
        assert!(
            self.clicks.lock().unwrap().is_empty(),
            "{situation}：不该投原始点击：{:?}",
            self.clicks.lock().unwrap()
        );
        assert!(
            self.activated.lock().unwrap().is_empty(),
            "{situation}：不该激活任何应用：{:?}",
            self.activated.lock().unwrap()
        );
        assert!(
            self.holds.lock().unwrap().is_empty(),
            "{situation}：不该暂扣用户输入"
        );
        assert!(
            self.keys.lock().unwrap().is_empty(),
            "{situation}：不该发键：{:?}",
            self.keys.lock().unwrap()
        );
        assert!(
            self.moved.lock().unwrap().is_empty(),
            "{situation}：光标不该动"
        );
    }
}

fn at(window_id: u32, pid: i32, layer: i64) -> WindowAtPoint {
    WindowAtPoint {
        window_id,
        pid,
        layer,
    }
}

// ---------- classify_hit：命中测试结果的归类 ----------

#[test]
fn 归类_命中测试超时是定论_报超时() {
    // `-25204`（kAXErrorCannotComplete）：对方应用在单次调用超时内没答上来。
    assert_eq!(
        classify_hit(ax_code::CANNOT_COMPLETE, None, TEXTEDIT_PID),
        Err(AxError::Timeout)
    );
    // 返回码说了算：即便带出了进程号，超时仍是超时。
    assert_eq!(
        classify_hit(ax_code::CANNOT_COMPLETE, Some(TEXTEDIT_PID), TEXTEDIT_PID),
        Err(AxError::Timeout)
    );
}

#[test]
fn 归类_api_未启用是定论_报缺辅助功能权限() {
    // `-25211`（kAXErrorAPIDisabled）：本进程没有辅助功能权限。
    assert_eq!(
        classify_hit(ax_code::API_DISABLED, None, TEXTEDIT_PID),
        Err(AxError::NotTrusted)
    );
}

#[test]
fn 归类_返回码成功且元素属于目标进程_用命中的元素() {
    assert_eq!(
        classify_hit(ax_code::SUCCESS, Some(TEXTEDIT_PID), TEXTEDIT_PID),
        Ok(true)
    );
}

#[test]
fn 归类_返回码成功但元素属于别的进程_没有可用元素() {
    // 远程视图、网页内容可能把元素报成另一个进程的：动作落到别的应用上比什么都不做更糟，
    // 不用它，改在坐标上原始点击（定向投给目标进程）。
    assert_eq!(
        classify_hit(ax_code::SUCCESS, Some(OTHER_PID), TEXTEDIT_PID),
        Ok(false)
    );
}

#[test]
fn 归类_返回码成功但没拿到元素或读不出进程号_没有可用元素() {
    assert_eq!(
        classify_hit(ax_code::SUCCESS, None, TEXTEDIT_PID),
        Ok(false)
    );
}

#[test]
fn 归类_no_value_元素无效与其他意外返回码_都是没有可用元素_不报错() {
    // `-25212` 就是企业微信会议卡片上的按钮回的码；以前归成「其他 AX 错误」报 window_unavailable。
    // `-25200`（kAXErrorFailure）、`-25201`（kAXErrorIllegalArgument）、属性/动作不支持等一律同样处理。
    let codes = [
        ax_code::NO_VALUE,
        ax_code::INVALID_UI_ELEMENT,
        -25200,
        -25201,
        ax_code::ATTRIBUTE_UNSUPPORTED,
        ax_code::ACTION_UNSUPPORTED,
        -25203,
        1,
        -1,
    ];
    for code in codes {
        assert_eq!(
            classify_hit(code, None, TEXTEDIT_PID),
            Ok(false),
            "返回码 {code}：没拿到元素"
        );
        // 返回码不是成功时，哪怕带出了目标进程的进程号也不用这个元素。
        assert_eq!(
            classify_hit(code, Some(TEXTEDIT_PID), TEXTEDIT_PID),
            Ok(false),
            "返回码 {code}：不是成功就不用命中的元素"
        );
    }
}

// ---------- topmost_own_window：这一点上目标应用自己最上面的窗口 ----------

#[test]
fn 窗口核对_别的应用的窗口在最前_返回自己的请求窗口() {
    // 程序坞那一层（第 20 层、别的进程）与别的应用的普通窗口都压在上面：都不是目标应用的，不看。
    let windows = [
        at(DOCK_WINDOW, DOCK_PID, DOCK_LAYER),
        at(OVERLAY_WINDOW, OVERLAY_PID, 0),
        at(DOC_WINDOW, TEXTEDIT_PID, 0),
    ];
    assert_eq!(
        topmost_own_window(&windows, TEXTEDIT_PID, DOC_WINDOW),
        Some(DOC_WINDOW)
    );
}

#[test]
fn 窗口核对_自己第_101_层的菜单在最前_跳过() {
    let windows = [
        at(MENU, TEXTEDIT_PID, MENU_WINDOW_LAYER),
        at(DOC_WINDOW, TEXTEDIT_PID, 0),
    ];
    assert_eq!(
        topmost_own_window(&windows, TEXTEDIT_PID, DOC_WINDOW),
        Some(DOC_WINDOW)
    );
}

#[test]
fn 窗口核对_自己第_3_层的浮动面板在最前_返回面板() {
    let windows = [at(DIALOG, TEXTEDIT_PID, 3), at(DOC_WINDOW, TEXTEDIT_PID, 0)];
    assert_eq!(
        topmost_own_window(&windows, TEXTEDIT_PID, DOC_WINDOW),
        Some(DIALOG)
    );
}

#[test]
fn 窗口核对_自己同一层的对话框压在上面_返回对话框() {
    let windows = [at(DIALOG, TEXTEDIT_PID, 0), at(DOC_WINDOW, TEXTEDIT_PID, 0)];
    assert_eq!(
        topmost_own_window(&windows, TEXTEDIT_PID, DOC_WINDOW),
        Some(DIALOG)
    );
}

#[test]
fn 窗口核对_层号界线_第_19_层算_第_20_层起跳过() {
    // 界线沿用让路输入判定的 `POINTER_SKIP_MIN_LAYER`（无新依据）。
    let skipped = [
        at(60, TEXTEDIT_PID, POINTER_SKIP_MIN_LAYER),
        at(DOC_WINDOW, TEXTEDIT_PID, 0),
    ];
    assert_eq!(
        topmost_own_window(&skipped, TEXTEDIT_PID, DOC_WINDOW),
        Some(DOC_WINDOW),
        "第 {POINTER_SKIP_MIN_LAYER} 层的窗口不算普通窗口"
    );
    let counted = [
        at(61, TEXTEDIT_PID, POINTER_SKIP_MIN_LAYER - 1),
        at(DOC_WINDOW, TEXTEDIT_PID, 0),
    ];
    assert_eq!(
        topmost_own_window(&counted, TEXTEDIT_PID, DOC_WINDOW),
        Some(61),
        "第 {} 层仍算普通窗口",
        POINTER_SKIP_MIN_LAYER - 1
    );
}

#[test]
fn 窗口核对_自己没有窗口在这一点上_为_none() {
    let windows = [
        at(DOCK_WINDOW, DOCK_PID, DOCK_LAYER),
        at(OVERLAY_WINDOW, OVERLAY_PID, 0),
        // 只有高层的自己的窗口（展开的菜单）也不算。
        at(MENU, TEXTEDIT_PID, MENU_WINDOW_LAYER),
    ];
    assert_eq!(topmost_own_window(&windows, TEXTEDIT_PID, DOC_WINDOW), None);
}

#[test]
fn 窗口核对_空列表_为_none() {
    assert_eq!(topmost_own_window(&[], TEXTEDIT_PID, DOC_WINDOW), None);
}

// 请求的窗口自己不受层号界线限制。从前往后，第一个属于目标应用、且「是请求的窗口或层号 < 20」
// 的窗口为准（请求的窗口可能本身就在第 20 层以上，如浮动工具窗口）。

/// 请求的窗口，在第 25 层（`kCGStatusWindowLevel`）。
const HIGH: u32 = 70;
const HIGH_LAYER: i64 = 25;

#[test]
fn 窗口核对_请求的窗口在第_25_层_压在本应用第_0_层窗口之上_返回请求的窗口() {
    let windows = [
        at(HIGH, TEXTEDIT_PID, HIGH_LAYER),
        at(DOC_WINDOW, TEXTEDIT_PID, 0),
    ];
    assert_eq!(
        topmost_own_window(&windows, TEXTEDIT_PID, HIGH),
        Some(HIGH),
        "请求的窗口在最上面就放行，不因层号被跳过"
    );
}

#[test]
fn 窗口核对_请求的窗口在第_25_层_上面还压着本应用第_3_层面板_返回面板() {
    let windows = [
        at(DIALOG, TEXTEDIT_PID, 3),
        at(HIGH, TEXTEDIT_PID, HIGH_LAYER),
        at(DOC_WINDOW, TEXTEDIT_PID, 0),
    ];
    assert_eq!(
        topmost_own_window(&windows, TEXTEDIT_PID, HIGH),
        Some(DIALOG),
        "压在请求窗口上面的本应用面板照样拦"
    );
}

#[test]
fn 窗口核对_本应用第_101_层菜单在请求的第_25_层窗口之上_跳过菜单返回请求的窗口() {
    let windows = [
        at(MENU, TEXTEDIT_PID, MENU_WINDOW_LAYER),
        at(HIGH, TEXTEDIT_PID, HIGH_LAYER),
        at(DOC_WINDOW, TEXTEDIT_PID, 0),
    ];
    assert_eq!(
        topmost_own_window(&windows, TEXTEDIT_PID, HIGH),
        Some(HIGH),
        "展开的菜单不算盖住；请求的窗口自己不按层号跳过"
    );
}

#[test]
fn 窗口核对_默认方法接在_windows_at_point_上() {
    // `System::own_window_on_top` 不由平台各写一份：默认实现把 `windows_at_point` 交给纯函数。
    // 假系统不覆写它，这里经假系统的窗口位置走一遍。
    let system = FakeSystem::new()
        .with_app(overlay(0))
        .with_app(editor(vec![own_window(DIALOG, 3), doc_window()]));

    assert_eq!(
        system.own_window_on_top(TEXTEDIT_PID, SCREEN, DOC_WINDOW),
        Some(DIALOG),
        "浮动面板盖住的点"
    );
    assert_eq!(
        system.own_window_on_top(TEXTEDIT_PID, Point { x: 200.0, y: 300.0 }, DOC_WINDOW),
        Some(DOC_WINDOW),
        "面板外、文档窗口里的点：别的应用的浮窗不在这里"
    );
    assert_eq!(
        system.own_window_on_top(
            TEXTEDIT_PID,
            Point {
                x: 1500.0,
                y: 900.0
            },
            DOC_WINDOW
        ),
        None,
        "哪个窗口都不在的点"
    );
    assert_eq!(
        system.own_window_on_top(OVERLAY_PID, SCREEN, OVERLAY_WINDOW),
        Some(OVERLAY_WINDOW),
        "按进程号挑：问的是浮窗所属的应用就回浮窗"
    );
}

// ---------- 服务层：没有可用元素时退回原始点击 ----------

#[test]
fn 坐标处拿不到元素_目标在后台_后台带_cmd_定向点这个坐标_回报原始点击() {
    // 场景 1：企业微信会议卡片上的按钮。以前报 window_unavailable，模型被引去列窗口。
    let system = blind_behind();
    let probe = Probe::of(&system);
    let hit_point = system.last_hit_point.clone();
    let service = service(system);

    let _ = read_state(&service);
    let reply = click(&service, json!({}));

    let result = wire(&reply);
    assert_eq!(result["method"], "raw_event", "{reply}");
    assert_eq!(
        result["confirmed"], false,
        "原始点击没法核对，固定 NOT confirmed：{reply}"
    );
    assert_eq!(result["press_carried_command"], true, "{reply}");
    assert!(
        result.get("foreground_held_ms").is_none(),
        "没抢过前台：{reply}"
    );
    assert_eq!(
        *hit_point.lock().unwrap(),
        Some(SCREEN),
        "先照常问过命中测试"
    );
    assert_eq!(
        probe.clicks(),
        vec![(
            raw(DOC_WINDOW, 500.0, 500.0, 1, true),
            Some(NOTES.to_string())
        )],
        "一次带 Cmd 的定向原始点击，落在这个坐标、写请求的窗口号，投递时前台仍是用户的应用"
    );
    assert!(probe.activated.lock().unwrap().is_empty(), "前台不动");
    assert!(probe.holds.lock().unwrap().is_empty(), "后台点击不暂扣");
    assert!(probe.moved.lock().unwrap().is_empty(), "不发全局的光标移动");
    assert_eq!(
        *probe.warped.lock().unwrap(),
        vec![SCREEN, CURSOR_HOME],
        "光标瞬移到落点，点完放回原位"
    );
}

#[test]
fn 坐标处拿不到元素_目标在前台_直接点_不带_cmd() {
    // 场景 2。
    let system = FakeSystem::new()
        .with_app(editor(vec![doc_window()]))
        .with_app(notes())
        .with_frontmost(TEXTEDIT)
        .with_nothing_hit();
    let probe = Probe::of(&system);
    let service = service(system);

    let _ = read_state(&service);
    let reply = click(&service, json!({}));

    let result = wire(&reply);
    assert_eq!(result["method"], "raw_event", "{reply}");
    assert_eq!(result["confirmed"], false, "{reply}");
    assert_eq!(result["press_carried_command"], false, "{reply}");
    assert!(result.get("foreground_held_ms").is_none(), "{reply}");
    assert_eq!(
        probe.clicks(),
        vec![(
            raw(DOC_WINDOW, 500.0, 500.0, 1, false),
            Some(TEXTEDIT.to_string())
        )]
    );
    assert!(probe.activated.lock().unwrap().is_empty(), "不抢前台");
    assert!(probe.holds.lock().unwrap().is_empty(), "不暂扣");
}

#[test]
fn 被自己的对话框或浮动面板盖住的点_不点_报_window_covered_没盖住的点照常点() {
    // 场景 3：只看目标应用自己的窗口。对话框在第 0 层排在文档窗口前面，浮动面板在第 3 层。
    // 报专门的 `window_covered`（以前是 `element_not_actionable`，模型看不出该怎么办）。
    for (layer, what) in [(0, "对话框"), (3, "浮动面板")] {
        let system = behind(vec![own_window(DIALOG, layer), doc_window()]).with_nothing_hit();
        let probe = Probe::of(&system);
        let service = service(system);

        let _ = read_state(&service);
        let reply = click(&service, json!({}));
        assert_eq!(
            business_code(&reply),
            "window_covered",
            "{what}盖住的点：{reply}"
        );
        probe.assert_nothing_delivered(&format!("{what}盖住的点"));

        // 对照：同一个窗口里没被盖住的点照常后台带 Cmd 点，说明上面是窗口核对挡住的。
        let _ = read_state(&service);
        let reply = click_uncovered(&service);
        assert_eq!(
            wire(&reply)["method"],
            "raw_event",
            "{what}之外的点：{reply}"
        );
        assert_eq!(
            probe.clicks(),
            vec![(
                raw(DOC_WINDOW, 200.0, 300.0, 1, true),
                Some(NOTES.to_string())
            )],
            "{what}之外的点"
        );
    }
}

#[test]
fn 自己第_101_层的菜单压在这一点上_不算盖住_照常点() {
    let system = behind(vec![own_window(MENU, MENU_WINDOW_LAYER), doc_window()]).with_nothing_hit();
    let probe = Probe::of(&system);
    let service = service(system);

    let _ = read_state(&service);
    let reply = click(&service, json!({}));

    assert_eq!(wire(&reply)["method"], "raw_event", "{reply}");
    assert_eq!(
        probe.clicks(),
        vec![(
            raw(DOC_WINDOW, 500.0, 500.0, 1, true),
            Some(NOTES.to_string())
        )]
    );
}

#[test]
fn 被别的应用的窗口盖住_照常后台定向点() {
    // 场景 4：定向投递带窗口号，后台点击本就是为被挡住的窗口设计的。
    for layer in [0, 3] {
        let system = FakeSystem::new()
            .with_app(overlay(layer))
            .with_app(editor(vec![doc_window()]))
            .with_app(notes())
            .with_frontmost(NOTES)
            .with_nothing_hit();
        let probe = Probe::of(&system);
        let service = service(system);

        let _ = read_state(&service);
        let reply = click(&service, json!({}));

        assert_eq!(
            wire(&reply)["method"],
            "raw_event",
            "第 {layer} 层的浮窗：{reply}"
        );
        assert_eq!(
            probe.clicks(),
            vec![(
                raw(DOC_WINDOW, 500.0, 500.0, 1, true),
                Some(NOTES.to_string())
            )],
            "第 {layer} 层的浮窗：投给文本编辑的文档窗口，不是浮窗"
        );
    }
}

#[test]
fn 请求的窗口在屏_只是这一点的窗口列表里没有它_放行照常点() {
    // 窗口在屏上（`on_screen` 为真），只是这一点含住的窗口里没有目标应用的（窗口列表与 AX 读到的
    // 位置对不上等）：窗口核对不拦。请求的窗口不在屏上另见下一条。
    for (windows, what) in [
        (Vec::new(), "什么窗口都没有"),
        (
            vec![at(OVERLAY_WINDOW, OVERLAY_PID, 0)],
            "只有别的应用的窗口",
        ),
    ] {
        let system = blind_behind().with_windows_at_point(windows);
        let probe = Probe::of(&system);
        let service = service(system);

        let _ = read_state(&service);
        let reply = click(&service, json!({}));

        assert_eq!(wire(&reply)["method"], "raw_event", "{what}：{reply}");
        assert_eq!(
            probe.clicks(),
            vec![(
                raw(DOC_WINDOW, 500.0, 500.0, 1, true),
                Some(NOTES.to_string())
            )],
            "{what}"
        );
    }
}

#[test]
fn 请求的窗口不在屏上_坐标处拿不到元素_报_window_unavailable_什么都不做() {
    // 在别的桌面空间等（`on_screen` 为假）。与悬停、拖拽一致：不投原始点击、不设主窗口、
    // 不激活。请求的窗口不是主窗口，好看出「没设主窗口」。
    let mut away = window(
        SECOND,
        false,
        n("AXWindow")
            .title("别的桌面上的窗口")
            .frame(1000.0, 100.0, 600.0, 500.0)
            .build(),
    );
    away.info.frame = rect(1000.0, 100.0, 600.0, 500.0);
    away.info.on_screen = false;
    let system = behind(vec![doc_window(), away])
        .with_nothing_hit()
        .raising_makes_main();
    let probe = Probe::of(&system);
    let events = system.events.clone();
    let service = service(system);

    let _ = read_state_of(&service, SECOND);
    let reply = click_second(&service, json!({ "foreground": "auto" }));

    assert_eq!(business_code(&reply), "window_unavailable", "{reply}");
    probe.assert_nothing_delivered("请求的窗口不在屏上");
    let flow = events.lock().unwrap().clone();
    assert!(
        first_event(&flow, "raise:").is_none(),
        "不设主窗口：{flow:?}"
    );
}

#[test]
fn 命中测试超时_报_timeout_不点() {
    // 场景 5。
    let system = behind(vec![doc_window()]).with_hit_code(ax_code::CANNOT_COMPLETE, None);
    let probe = Probe::of(&system);
    let service = service(system);

    let _ = read_state(&service);
    let reply = click(&service, json!({}));

    assert_eq!(business_code(&reply), "timeout", "{reply}");
    probe.assert_nothing_delivered("命中测试超时");
}

#[test]
fn 命中测试报缺辅助功能权限_报_permission_missing_不点() {
    // 场景 5。
    let system = behind(vec![doc_window()]).with_hit_code(ax_code::API_DISABLED, None);
    let probe = Probe::of(&system);
    let service = service(system);

    let _ = read_state(&service);
    let reply = click(&service, json!({}));

    assert_eq!(business_code(&reply), "permission_missing", "{reply}");
    assert_eq!(
        reply["error"]["data"]["permission"], "accessibility",
        "要说清缺的是辅助功能：{reply}"
    );
    probe.assert_nothing_delivered("缺辅助功能权限");
}

#[test]
fn 命中元素属于别的进程或系统回意外返回码_同第一条_后台带_cmd_点() {
    // 场景 6：经与实机同一条归类规则（`classify_hit`）。以前 `-25212` 这类码报 window_unavailable。
    let cases = [
        (ax_code::SUCCESS, Some(OTHER_PID), "成功但元素属于别的进程"),
        (ax_code::SUCCESS, None, "成功但元素为空"),
        (ax_code::NO_VALUE, None, "NoValue"),
        (ax_code::INVALID_UI_ELEMENT, None, "元素无效"),
        (-25200, None, "kAXErrorFailure"),
        (-25201, None, "kAXErrorIllegalArgument"),
    ];
    for (code, hit_pid, what) in cases {
        let system = behind(vec![doc_window()]).with_hit_code(code, hit_pid);
        let probe = Probe::of(&system);
        let service = service(system);

        let _ = read_state(&service);
        let reply = click(&service, json!({}));

        assert!(
            reply.get("error").is_none(),
            "{what}：不再报错（尤其不是 window_unavailable）：{reply}"
        );
        let result = wire(&reply);
        assert_eq!(result["method"], "raw_event", "{what}：{reply}");
        assert_eq!(result["press_carried_command"], true, "{what}：{reply}");
        assert_eq!(
            probe.clicks(),
            vec![(
                raw(DOC_WINDOW, 500.0, 500.0, 1, true),
                Some(NOTES.to_string())
            )],
            "{what}"
        );
    }
}

#[test]
fn 命中元素属于别的进程_而点被自己的对话框盖住_同样不点() {
    // 场景 6「先过窗口核对」。盖住报 `window_covered`。
    let system = behind(vec![own_window(DIALOG, 0), doc_window()])
        .with_hit_code(ax_code::SUCCESS, Some(OTHER_PID));
    let probe = Probe::of(&system);
    let service = service(system);

    let _ = read_state(&service);
    let reply = click(&service, json!({}));

    assert_eq!(business_code(&reply), "window_covered", "{reply}");
    probe.assert_nothing_delivered("对话框盖住的点");
}

#[test]
fn 返回码成功且元素属于目标进程_照现有分层走_按钮走_ax_主动作() {
    // 场景 7 的一例，经归类规则走到「用命中的元素」：行为与改动前一样（AX 主动作、不发原始事件）。
    let save = button("保存").frame(450.0, 480.0, 100.0, 40.0).build();
    let system = behind(vec![window(
        DOC_WINDOW,
        true,
        window_node().node(save.clone()).build(),
    )])
    .with_hit_code(ax_code::SUCCESS, Some(TEXTEDIT_PID));
    let probe = Probe::of(&system);
    let service = service(system);

    let _ = read_state(&service);
    let reply = click(&service, json!({}));

    assert_eq!(wire(&reply)["method"], "hit_test", "{reply}");
    assert_eq!(save.performed_actions(), ["AXPress"]);
    assert!(probe.clicks().is_empty(), "不发原始事件");
}

// ---------- 服务层：退回路径上的次数与路线 ----------

#[test]
fn 退回路径上双击三击_次数照_count() {
    // 场景 9。
    let system = blind_behind();
    let probe = Probe::of(&system);
    let service = service(system);

    for count in [2u32, 3] {
        let _ = read_state(&service);
        let reply = click(&service, json!({ "count": count }));
        assert_eq!(
            wire(&reply)["method"],
            "raw_event",
            "count={count}：{reply}"
        );
    }
    assert_eq!(
        probe.clicks(),
        vec![
            (
                raw(DOC_WINDOW, 500.0, 500.0, 2, true),
                Some(NOTES.to_string())
            ),
            (
                raw(DOC_WINDOW, 500.0, 500.0, 3, true),
                Some(NOTES.to_string())
            ),
        ],
        "一次投递里连点 count 下，不拆成几次投递"
    );
}

#[test]
fn 退回路径上_via_foreground_直接短抢前台点_不带_cmd() {
    // 场景 9。
    let system = blind_behind();
    let probe = Probe::of(&system);
    let holding = system.holding.clone();
    let service = service(system);

    let _ = read_state(&service);
    let reply = click(
        &service,
        json!({ "via": "foreground", "foreground": "auto" }),
    );

    let result = wire(&reply);
    assert_eq!(result["method"], "raw_event", "{reply}");
    assert_eq!(
        result["press_carried_command"], false,
        "短抢时不带 Cmd：{reply}"
    );
    assert!(
        result["foreground_held_ms"].is_u64(),
        "抢过前台要写时长：{reply}"
    );
    assert_eq!(
        probe.clicks(),
        vec![(
            raw(DOC_WINDOW, 500.0, 500.0, 1, false),
            Some(TEXTEDIT.to_string())
        )],
        "点击时目标在前台"
    );
    assert_eq!(
        *probe.activated.lock().unwrap(),
        vec![TEXTEDIT_PID, NOTES_PID],
        "先激活目标，做完还给用户的应用"
    );
    assert!(!*holding.lock().unwrap(), "暂扣已放开");
}

#[test]
fn 退回路径上_via_raw_后台带_cmd_点() {
    // 场景 9：`via=raw` 照现有含义（跳过 AX，走原始点击分层）。
    let system = blind_behind();
    let probe = Probe::of(&system);
    let service = service(system);

    let _ = read_state(&service);
    let reply = click(&service, json!({ "via": "raw" }));

    assert_eq!(wire(&reply)["method"], "raw_event", "{reply}");
    assert_eq!(wire(&reply)["press_carried_command"], true, "{reply}");
    assert_eq!(
        probe.clicks(),
        vec![(
            raw(DOC_WINDOW, 500.0, 500.0, 1, true),
            Some(NOTES.to_string())
        )]
    );
}

#[test]
fn 退回路径上后台原始投递不可用_照分层改走短抢前台() {
    // 走的是现有分层而不是写死一次带 Cmd 的点击：系统低于 15 时与命中元素的原始点击一样改走短抢。
    let system = blind_behind().with_os_version("14.7.1");
    let probe = Probe::of(&system);
    let service = service(system);

    let _ = read_state(&service);
    let reply = click(&service, json!({ "foreground": "auto" }));

    let result = wire(&reply);
    assert_eq!(result["press_carried_command"], false, "{reply}");
    assert!(result["foreground_held_ms"].is_u64(), "{reply}");
    assert_eq!(
        probe.clicks(),
        vec![(
            raw(DOC_WINDOW, 500.0, 500.0, 1, false),
            Some(TEXTEDIT.to_string())
        )]
    );

    // 开关关掉同理；不许抢时如实报，一个点击都不发。
    let system = blind_behind();
    let probe = Probe::of(&system);
    let service = service_with_limits(
        system,
        Limits {
            background_raw: false,
            ..test_limits()
        },
    );
    let _ = read_state(&service);
    let reply = click(&service, json!({}));
    assert_eq!(business_code(&reply), "foreground_not_allowed", "{reply}");
    probe.assert_nothing_delivered("不许抢前台");
}

#[test]
fn 退回路径上用户正在操作这个应用_照旧让路_什么都不点() {
    // 场景 9「让路照旧生效」。先对照：用户没碰过时同一次调用会点下去，说明下面是让路挡住的。
    let control = blind_behind();
    let control_probe = Probe::of(&control);
    let control = service(control);
    let _ = read_state(&control);
    let reply = click(&control, json!({}));
    assert_eq!(wire(&reply)["method"], "raw_event", "对照：{reply}");
    assert_eq!(control_probe.clicks().len(), 1, "对照：点了一下");

    let system = blind_behind();
    let probe = Probe::of(&system);
    let interactions = system.app_interactions.clone();
    let service = service(system);
    let _ = read_state(&service);
    touch_app(&interactions, TEXTEDIT_PID, Duration::ZERO);
    let reply = click(&service, json!({}));

    assert_eq!(business_code(&reply), "user_interacting", "{reply}");
    probe.assert_nothing_delivered("用户正在操作文本编辑");
}

#[test]
fn 退回路径上点完弹出第_101_层菜单_照旧定向发_esc_关掉() {
    // 原始点击的善后照旧：退回路径同样走 `raw_click` 的收尾。
    let system = blind_behind().opening_menu_on_raw_click();
    let probe = Probe::of(&system);
    let service = service(system);

    let _ = read_state(&service);
    let reply = click(&service, json!({}));

    assert_eq!(wire(&reply)["menu_closed"], true, "{reply}");
    assert_eq!(probe.clicks().len(), 1);
    assert_eq!(
        *probe.keys.lock().unwrap(),
        vec![(TEXTEDIT_PID, KeyName::Escape, Vec::new())]
    );
}

// ---------- 退回路径上请求的窗口不是主窗口 ----------

/// 文本编辑的第二个窗口，不是主窗口。放在屏幕 (1000, 100) 起 600 × 500，与文档窗口不重叠：
/// 这一点上目标应用最上面的窗口就是它，窗口核对放行。
const SECOND: u32 = 13;

/// 文档窗口（主窗口）加不是主窗口的 `SECOND`，坐标处拿不到可用元素，用户在用备忘录。
/// `raise_makes_main` 为真时设主窗口（AXRaise）之后 `SECOND` 真成了主窗口。
fn second_window_behind(raise_makes_main: bool) -> FakeSystem {
    let mut second = window(
        SECOND,
        false,
        n("AXWindow")
            .title("第二个窗口")
            .frame(1000.0, 100.0, 600.0, 500.0)
            .build(),
    );
    second.info.frame = rect(1000.0, 100.0, 600.0, 500.0);
    let system = behind(vec![doc_window(), second]).with_nothing_hit();
    if raise_makes_main {
        system.raising_makes_main()
    } else {
        system
    }
}

/// 点 `SECOND` 里窗口内 (400, 300)，即屏幕 (1400, 400)。
fn click_second(service: &Service<FakeSystem>, extra: Value) -> Value {
    let mut params = json!({ "point": point_value(400.0, 300.0) });
    if let (Some(params), Value::Object(extra)) = (params.as_object_mut(), extra) {
        params.extend(extra);
    }
    act_on(service, "app.click", SECOND, params)
}

/// 流水里第一个以 `prefix` 开头的事件的位置。
fn first_event(events: &[String], prefix: &str) -> Option<usize> {
    events.iter().position(|event| event.starts_with(prefix))
}

#[test]
fn 退回路径上请求的窗口不是主窗口_先设成主窗口_设成了照分层后台带_cmd_点() {
    // 与按编号点非主窗口同一个动作（AXRaise），在原始点击之前。
    let system = second_window_behind(true);
    let probe = Probe::of(&system);
    let events = system.events.clone();
    let service = service(system);

    let _ = read_state_of(&service, SECOND);
    let reply = click_second(&service, json!({}));

    let result = wire(&reply);
    assert_eq!(result["method"], "raw_event", "{reply}");
    assert_eq!(result["press_carried_command"], true, "{reply}");
    assert!(
        result.get("foreground_held_ms").is_none(),
        "没抢前台：{reply}"
    );
    let flow = events.lock().unwrap().clone();
    let raised_at = flow
        .iter()
        .position(|event| *event == raised(SECOND))
        .unwrap_or_else(|| panic!("原始点击前要先把请求的窗口设成主窗口：{flow:?}"));
    let clicked_at =
        first_event(&flow, "raw_click:").unwrap_or_else(|| panic!("要有原始点击：{flow:?}"));
    assert!(raised_at < clicked_at, "设主窗口在点击之前：{flow:?}");
    assert_eq!(
        probe.clicks(),
        vec![(raw(SECOND, 1400.0, 400.0, 1, true), Some(NOTES.to_string()))],
        "设成了：后台带 Cmd 定向点，写的是请求的窗口号"
    );
    assert!(probe.activated.lock().unwrap().is_empty(), "前台不动");
    assert!(probe.holds.lock().unwrap().is_empty(), "不暂扣");
}

#[test]
fn 退回路径上请求的窗口不是主窗口_设不成_照分层改走短抢前台() {
    // 设了也没成主窗口（回读不对），后台点击会落到应用认的主窗口上，照现有分层改走短抢前台。
    let system = second_window_behind(false);
    let probe = Probe::of(&system);
    let events = system.events.clone();
    let service = service(system);

    let _ = read_state_of(&service, SECOND);
    let reply = click_second(&service, json!({ "foreground": "auto" }));

    let result = wire(&reply);
    assert_eq!(result["method"], "raw_event", "{reply}");
    assert_eq!(
        result["press_carried_command"], false,
        "短抢时不带 Cmd：{reply}"
    );
    assert!(
        result["foreground_held_ms"].is_u64(),
        "抢过前台要写时长：{reply}"
    );
    let flow = events.lock().unwrap().clone();
    let raised_at = flow
        .iter()
        .position(|event| *event == raised(SECOND))
        .unwrap_or_else(|| panic!("先尽力设过主窗口：{flow:?}"));
    let clicked_at =
        first_event(&flow, "raw_click:").unwrap_or_else(|| panic!("要有原始点击：{flow:?}"));
    assert!(raised_at < clicked_at, "设主窗口在点击之前：{flow:?}");
    assert_eq!(
        probe.clicks(),
        vec![(
            raw(SECOND, 1400.0, 400.0, 1, false),
            Some(TEXTEDIT.to_string())
        )],
        "只在前台点一下，不带 Cmd"
    );
    assert_eq!(
        *probe.activated.lock().unwrap(),
        vec![TEXTEDIT_PID, NOTES_PID],
        "先激活目标，做完还给用户的应用"
    );

    // 不许抢时如实报，不在错的窗口上硬点。
    let system = second_window_behind(false);
    let probe = Probe::of(&system);
    let service = common::service(system);
    let _ = read_state_of(&service, SECOND);
    let reply = click_second(&service, json!({}));
    assert_eq!(business_code(&reply), "foreground_not_allowed", "{reply}");
    assert!(probe.clicks().is_empty(), "一个点击都不发");
    assert!(probe.activated.lock().unwrap().is_empty(), "前台不动");
}

// ---------- 请求的窗口在第 20 层以上、被盖住时不设主窗口 ----------

#[test]
fn 请求的是第_25_层的窗口_下面压着本应用主窗口_坐标处拿不到元素_照常点() {
    // 请求的窗口自己不按层号跳过；它在这一点的最上面，下面的主窗口不算盖住。
    // 请求的窗口不是主窗口，设主窗口能成，所以照分层后台带 Cmd 点。
    let system = behind(vec![own_window(HIGH, HIGH_LAYER), doc_window()])
        .with_nothing_hit()
        .raising_makes_main();
    let probe = Probe::of(&system);
    let service = service(system);

    let _ = read_state_of(&service, HIGH);
    // 窗口内 (100, 100)，屏幕 (500, 500)：文档窗口也含住这一点，压在请求的窗口下面。
    let reply = act_on(
        &service,
        "app.click",
        HIGH,
        json!({ "point": point_value(100.0, 100.0) }),
    );

    assert_eq!(wire(&reply)["method"], "raw_event", "{reply}");
    assert_eq!(
        probe.clicks(),
        vec![(raw(HIGH, 500.0, 500.0, 1, true), Some(NOTES.to_string()))],
        "投给请求的第 25 层窗口"
    );
}

/// 文本编辑的主窗口，放在与文档窗口不重叠的地方：这样文档窗口就不是主窗口。
const MAIN_ELSEWHERE: u32 = 14;

#[test]
fn 被本应用窗口盖住_且请求的窗口不是主窗口_不设主窗口() {
    // 核对在设主窗口之前；被盖住就报 `window_covered`，流水里没有 raise，什么都不投。
    let mut main = window(
        MAIN_ELSEWHERE,
        true,
        n("AXWindow")
            .title("主窗口")
            .frame(1000.0, 100.0, 600.0, 500.0)
            .build(),
    );
    main.info.frame = rect(1000.0, 100.0, 600.0, 500.0);
    let system = behind(vec![
        own_window(DIALOG, 3),
        window(DOC_WINDOW, false, window_node().build()),
        main,
    ])
    .with_nothing_hit()
    .raising_makes_main();
    let probe = Probe::of(&system);
    let events = system.events.clone();
    let service = service(system);

    let _ = read_state(&service);
    let reply = click(&service, json!({ "foreground": "auto" }));

    assert_eq!(business_code(&reply), "window_covered", "{reply}");
    probe.assert_nothing_delivered("被本应用的浮动面板盖住");
    let flow = events.lock().unwrap().clone();
    assert!(
        first_event(&flow, "raise:").is_none(),
        "被盖住时不设主窗口：{flow:?}"
    );
}

// ---------- 命中的元素不在请求的窗口里 ----------
//
// 命中测试拿到了本应用的元素，但它不在请求的窗口里（AX 树里的本应用对话框、浮动面板盖住了请求窗口，
// 或判不出它在哪个窗口）。这时再核对一次 `own_window_on_top(pid, 点, 请求窗口)`：是本应用的
// 另一个窗口就报 `window_covered`，否则照旧 `element_not_actionable`。只改报的码，两种都不点。

/// 小程序回的 `window_covered` 线上原样（与插件 `tests/point_click.rs` 的 `window_covered_wire` 同一段）。
fn window_covered_error() -> Value {
    json!({ "code": -32000, "message": "window_covered", "data": { "code": "window_covered" } })
}

/// 本应用的对话框（第 `layer` 层），屏幕 (400, 400) 起 300 × 200，里面有个按钮盖住 `SCREEN`；
/// 按钮判成不在请求的窗口里（实机问 AX 窗口祖先，得到的是对话框）。
fn dialog_with_button(layer: i64) -> (FakeWindow, FakeNode) {
    let ok = button("确定").frame(450.0, 480.0, 100.0, 40.0).build();
    ok.set_outside_window();
    let mut dialog = window(
        DIALOG,
        false,
        n("AXWindow")
            .title("对话框")
            .frame(400.0, 400.0, 300.0, 200.0)
            .node(ok.clone())
            .build(),
    )
    .at_layer(layer);
    dialog.info.frame = rect(400.0, 400.0, 300.0, 200.0);
    (dialog, ok)
}

/// 本应用的主窗口，放在与文档窗口不重叠的地方，好让文档窗口不是主窗口（看得出有没有设主窗口）。
fn main_elsewhere() -> FakeWindow {
    let mut main = window(
        MAIN_ELSEWHERE,
        true,
        n("AXWindow")
            .title("主窗口")
            .frame(1000.0, 100.0, 600.0, 500.0)
            .build(),
    );
    main.info.frame = rect(1000.0, 100.0, 600.0, 500.0);
    main
}

#[test]
fn 命中元素在本应用盖住请求窗口的另一个窗口里_报_window_covered_什么都不做() {
    // 第一种：AX 树里的对话框（第 0 层排在前面）、浮动面板（第 3 层）盖住请求的文档窗口，
    // 命中测试拿到的是它里面的按钮。文档窗口不是主窗口：被盖住时也不设主窗口。
    for (layer, what) in [(0, "对话框"), (3, "浮动面板")] {
        let (dialog, ok) = dialog_with_button(layer);
        let system = behind(vec![
            dialog,
            window(DOC_WINDOW, false, window_node().build()),
            main_elsewhere(),
        ]);
        let probe = Probe::of(&system);
        let events = system.events.clone();
        let service = service(system);

        let _ = read_state(&service);
        let reply = click(&service, json!({ "foreground": "auto" }));

        assert_eq!(business_code(&reply), "window_covered", "{what}：{reply}");
        assert_eq!(
            reply["error"],
            window_covered_error(),
            "{what}：线上回复与插件用例里的字面量是同一段"
        );
        probe.assert_nothing_delivered(&format!("{what}盖住"));
        assert!(
            ok.performed_actions().is_empty(),
            "{what}：命中的按钮上不执行任何动作：{:?}",
            ok.performed_actions()
        );
        let flow = events.lock().unwrap().clone();
        assert!(
            first_event(&flow, "raise:").is_none(),
            "{what}：被盖住时不设主窗口：{flow:?}"
        );
    }
}

#[test]
fn 命中元素不在请求窗口里_本应用没有别的窗口压着_照旧报_element_not_actionable() {
    // 第二种：判不出命中元素在哪个窗口、或几何对不上，而这一点上本应用最上面的（照上面的层号规则）
    // 就是请求的窗口或者没有：照旧 `element_not_actionable`，也不点。
    let cases: [(Option<Vec<WindowAtPoint>>, &str); 4] = [
        (None, "这一点上只有请求的窗口"),
        (Some(Vec::new()), "这一点的窗口列表里没有本应用的窗口"),
        (
            Some(vec![
                at(OVERLAY_WINDOW, OVERLAY_PID, 0),
                at(DOC_WINDOW, TEXTEDIT_PID, 0),
            ]),
            "压着的是别的应用的窗口",
        ),
        (
            Some(vec![
                at(MENU, TEXTEDIT_PID, MENU_WINDOW_LAYER),
                at(DOC_WINDOW, TEXTEDIT_PID, 0),
            ]),
            "压着的是本应用第 101 层的菜单",
        ),
    ];
    for (windows, what) in cases {
        let save = button("保存").frame(450.0, 480.0, 100.0, 40.0).build();
        save.set_outside_window();
        let mut system = behind(vec![window(
            DOC_WINDOW,
            true,
            window_node().node(save.clone()).build(),
        )]);
        if let Some(windows) = windows {
            system = system.with_windows_at_point(windows);
        }
        let probe = Probe::of(&system);
        let service = service(system);

        let _ = read_state(&service);
        let reply = click(&service, json!({}));

        assert_eq!(
            business_code(&reply),
            "element_not_actionable",
            "{what}：{reply}"
        );
        probe.assert_nothing_delivered(what);
        assert!(save.performed_actions().is_empty(), "{what}：不按");
    }

    // 对照：同样的元素，这一点上压着本应用的浮动面板（不在 AX 树里也一样）→ `window_covered`，
    // 说明上面是「没有别的窗口压着」才报 element_not_actionable。
    let save = button("保存").frame(450.0, 480.0, 100.0, 40.0).build();
    save.set_outside_window();
    let system = behind(vec![window(
        DOC_WINDOW,
        true,
        window_node().node(save.clone()).build(),
    )])
    .with_windows_at_point(vec![
        at(DIALOG, TEXTEDIT_PID, 3),
        at(DOC_WINDOW, TEXTEDIT_PID, 0),
    ]);
    let probe = Probe::of(&system);
    let service = service(system);
    let _ = read_state(&service);
    let reply = click(&service, json!({}));
    assert_eq!(business_code(&reply), "window_covered", "对照：{reply}");
    probe.assert_nothing_delivered("对照");
    assert!(save.performed_actions().is_empty(), "对照：不按");
}
