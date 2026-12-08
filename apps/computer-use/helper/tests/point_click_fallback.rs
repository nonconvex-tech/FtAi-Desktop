//! 按坐标点击时命中测试拿不到可用元素（企业微信会议卡片上的按钮不在 AX 树上，
//! 系统回 `kAXErrorNoValue`），照 Codex 在该坐标走现有的原始点击分层；点之前只核对目标应用自己的窗口
//! 有没有盖住这一点。
//!
//! 这里锁三件事：
//! - 命中测试结果的归类（纯函数 `classify_hit`）：只有超时、缺辅助功能权限是定论，其余都算「没有可用元素」；
//! - 窗口核对（纯函数 `topmost_own_window`）：这一点上目标应用自己层号小于 20 的最上面那个窗口；
//! - 服务层：没有可用元素时投的原始点击（坐标、窗口号、带不带 Cmd、次数、走哪条路），被自己的另一个窗口
//!   盖住时一个事件都不投，超时与缺权限时不投，让路照旧。
//!
//! 测不到的：企业微信真的认这一下（后台带 Cmd 的定向点击）、实机 AX 返回码与这里的归类对得上，都是实机项。
//!
//! 坐标约定同其他文件：窗口在屏幕 (100, 200) 起，800 × 600；断言里的点一律是屏幕坐标。
//! 用户的前台是备忘录（`NOTES`），文本编辑在后台，除非用例另说。

mod common;

use common::*;
use cu_helper::service::Service;
use cu_helper::system::{
    AxError, KeyModifier, KeyName, MENU_WINDOW_LAYER, POINTER_SKIP_MIN_LAYER, RawClick,
    WindowAtPoint, ax_code, classify_hit, topmost_own_window,
};
use cu_protocol::Point;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use std::time::Instant;

/// 文本编辑自己的另一个窗口（对话框、浮动面板），屏幕 (400, 400) 起 300 × 200，
/// 盖住 `click` 点的屏幕 (500, 500)。
const DIALOG: u32 = 12;
/// 文本编辑自己第 101 层的窗口（展开的菜单）。
const MENU: u32 = 50;

/// 别的应用：一个盖在文本编辑上面的窗口（只出现在这一点的窗口列表里）。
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

/// 文本编辑自己的另一个窗口，第 `layer` 层，盖住屏幕 (500, 500)。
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

/// 文本编辑在后台，窗口按给的顺序（同一层里排在前面的压在上面），用户在用备忘录。
fn behind(windows: Vec<FakeWindow>) -> FakeSystem {
    FakeSystem::new()
        .with_app(editor(windows))
        .with_app(notes())
        .with_frontmost(NOTES)
}

/// 按坐标点一下：`point` 是窗口内的点，`extra` 合进参数。
fn click_at(service: &Service<FakeSystem>, point: Value, extra: Value) -> Value {
    let mut params = json!({ "point": point });
    if let (Some(params), Value::Object(extra)) = (params.as_object_mut(), extra) {
        params.extend(extra);
    }
    act(service, "app.click", params)
}

/// 点窗口内 (400, 300)，即屏幕 (500, 500)：对话框、浮动面板都盖在这一点上。
fn click(service: &Service<FakeSystem>, extra: Value) -> Value {
    click_at(service, point_value(400.0, 300.0), extra)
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
}

impl Probe {
    fn of(system: &FakeSystem) -> Probe {
        Probe {
            clicks: system.raw_clicks.clone(),
            activated: system.activated_pids.clone(),
            holds: system.hold_log.clone(),
            keys: system.posted_keys.clone(),
            moved: system.moved_mouse.clone(),
        }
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

// ---------- 服务层：没有可用元素时退回原始点击 ----------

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

/// 文本编辑的第二个窗口，不是主窗口。放在屏幕 (1000, 100) 起 600 × 500，与文档窗口不重叠：
/// 这一点上目标应用最上面的窗口就是它，窗口核对放行。
const SECOND: u32 = 13;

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

// ---------- 请求的窗口在第 20 层以上、被盖住时不设主窗口 ----------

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

/// 小程序回的 `window_covered` 线上原样。
fn window_covered_error() -> Value {
    json!({ "code": -32000, "message": "window_covered", "data": { "code": "window_covered" } })
}

/// 本应用的对话框（第 `layer` 层），屏幕 (400, 400) 起 300 × 200，里面有个按钮盖住屏幕 (500, 500)；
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

#[test]
fn 真实光标原始点击_短抢先抬窗验落点并在结束后恢复光标() {
    use cu_helper::config::Limits;
    use std::time::Duration;

    // 1. 正常置前：目标窗口在后台且无遮挡，短抢激活并 raise 后投递点击，结束后放回光标。
    let mut system = behind(vec![doc_window()]);
    system.raw_click_real_cursor = true;
    let moved_mouse = system.moved_mouse.clone();
    let probe = Probe::of(&system);
    let service = service_with_limits(
        system,
        Limits {
            background_raw: false,
            ..test_limits()
        },
    );
    let _ = read_state(&service);
    let reply = click(&service, json!({ "foreground": "auto" }));
    assert_eq!(wire(&reply)["method"], "raw_event", "{reply}");
    assert_eq!(
        *probe.clicks.lock().unwrap(),
        vec![(
            RawClick {
                pid: TEXTEDIT_PID,
                window_id: DOC_WINDOW,
                point: Point { x: 500.0, y: 500.0 },
                count: 1,
                command: false,
            },
            Some(TEXTEDIT.to_string())
        )]
    );
    assert_eq!(
        moved_mouse.lock().unwrap().last().copied(),
        Some(common::CURSOR_HOME),
        "真实光标原始点击结束后应把光标放回原位"
    );

    // 2. 落点始终被其他置顶窗口盖住：不盲点，报 activation_denied。
    let mut blocked = behind(vec![doc_window()]);
    blocked.raw_click_real_cursor = true;
    *blocked.covering_window.lock().unwrap() = Some(common::USER_TOP_WINDOW);
    let probe = Probe::of(&blocked);
    let service = service_with_limits(
        blocked,
        Limits {
            background_raw: false,
            foreground_hold: Duration::from_millis(200),
            ..test_limits()
        },
    );
    let _ = read_state(&service);
    let reply = click(&service, json!({ "foreground": "auto" }));
    assert_eq!(business_code(&reply), "activation_denied", "{reply}");
    assert!(
        probe.clicks.lock().unwrap().is_empty(),
        "被遮挡时不能向错窗口投递点击"
    );
}

#[test]
fn 不支持定向输入且真实光标平台_即使开启background_raw也绝不绕过短抢前台() {
    use cu_helper::config::Limits;

    let make_windows_like = |root: FakeNode| {
        let mut system = behind(vec![window(DOC_WINDOW, true, root)]);
        system.raw_click_real_cursor = true;
        system.supports_directed_input = false;
        system
    };

    // 1. 原始点击（即使 Limits.background_raw = true）：foreground=never 必须拒绝且零投递；auto 走短抢前台。
    {
        let system = make_windows_like(window_node().build());
        let clicks = system.raw_clicks.clone();
        let service = service_with_limits(
            system,
            Limits {
                background_raw: true,
                ..test_limits()
            },
        );
        let _ = read_state(&service);
        let denied = click(&service, json!({ "foreground": "never" }));
        assert_eq!(business_code(&denied), "foreground_not_allowed", "{denied}");
        assert!(
            clicks.lock().unwrap().is_empty(),
            "不许抢前台时不得投递原始点击"
        );

        let ok = click(&service, json!({ "foreground": "auto" }));
        assert_eq!(wire(&ok)["method"], "raw_event", "{ok}");
        let recorded = clicks.lock().unwrap();
        assert_eq!(recorded.len(), 1);
        assert!(!recorded[0].0.command, "不得走带 Cmd 的后台原始点击");
        assert_eq!(recorded[0].1.as_deref(), Some(TEXTEDIT));
    }

    // 2. 滚轮（按坐标）：绝不调用后台 post_raw_wheel，foreground=never 拒绝，auto 经短抢走 scroll_wheel。
    {
        let system = make_windows_like(window_node().build());
        let raw_wheels = system.raw_wheels.clone();
        let wheeled = system.wheeled.clone();
        let service = service_with_limits(
            system,
            Limits {
                background_raw: true,
                ..test_limits()
            },
        );
        let denied = act(
            &service,
            "app.scroll",
            json!({
                "point": point_value(400.0, 300.0),
                "direction": "down",
                "amount": 2,
                "foreground": "never",
            }),
        );
        assert_eq!(business_code(&denied), "foreground_not_allowed", "{denied}");
        assert!(raw_wheels.lock().unwrap().is_empty());
        assert!(wheeled.lock().unwrap().is_empty());

        let ok = act(
            &service,
            "app.scroll",
            json!({
                "point": point_value(400.0, 300.0),
                "direction": "down",
                "amount": 2,
                "foreground": "auto",
            }),
        );
        assert_eq!(wire(&ok)["method"], "mouse", "{ok}");
        assert!(
            raw_wheels.lock().unwrap().is_empty(),
            "不得走后台 post_raw_wheel"
        );
        assert_eq!(
            wheeled.lock().unwrap().len(),
            1,
            "应经短抢前台走 scroll_wheel"
        );
    }

    // 3. 按键（无修饰普通字符）：绝不走定向 post_key，foreground=never 拒绝，auto 经短抢走 post_key_global。
    {
        let system = make_windows_like(window_node().build());
        let posted_keys = system.posted_keys.clone();
        let global_keys = system.posted_global_keys.clone();
        let service = service_with_limits(
            system,
            Limits {
                background_raw: true,
                ..test_limits()
            },
        );
        let denied = act(
            &service,
            "app.pressKey",
            json!({ "key": "a", "foreground": "never" }),
        );
        assert_eq!(business_code(&denied), "foreground_not_allowed", "{denied}");
        assert!(posted_keys.lock().unwrap().is_empty());
        assert!(global_keys.lock().unwrap().is_empty());

        let ok = act(
            &service,
            "app.pressKey",
            json!({ "key": "a", "foreground": "auto" }),
        );
        assert_eq!(wire(&ok)["method"], "keyboard", "{ok}");
        assert!(
            posted_keys.lock().unwrap().is_empty(),
            "不得走定向 post_key"
        );
        assert_eq!(
            *global_keys.lock().unwrap(),
            vec![(KeyName::Char('a'), Vec::new())]
        );
    }

    // 4. 打字（AX 不可写时）：跳过定向 post_text，foreground=never 拒绝，auto 经短抢走 post_text_global。
    {
        let field = n("AXTextField")
            .title("输入框")
            .value("")
            .focused()
            .selected_text_fails(AxError::Other(ax_code::ATTRIBUTE_UNSUPPORTED))
            .set_value_fails(AxError::Other(ax_code::ATTRIBUTE_UNSUPPORTED))
            .frame(150.0, 250.0, 300.0, 30.0)
            .build();
        let root = window_node().node(field.clone()).build();
        let system = make_windows_like(root);
        *system.focus.lock().unwrap() = Some(field);
        let text_attempts = system.text_attempts.clone();
        let posted_texts = system.posted_texts.clone();
        let global_texts = system.global_texts.clone();
        let service = service_with_limits(
            system,
            Limits {
                background_raw: true,
                ..test_limits()
            },
        );
        let _ = read_state(&service);
        let denied = act(
            &service,
            "app.typeText",
            json!({ "element": 1, "text": "hello", "foreground": "never" }),
        );
        assert_eq!(business_code(&denied), "foreground_not_allowed", "{denied}");
        assert!(text_attempts.lock().unwrap().is_empty());
        assert!(posted_texts.lock().unwrap().is_empty());
        assert!(global_texts.lock().unwrap().is_empty());

        let ok = act(
            &service,
            "app.typeText",
            json!({ "element": 1, "text": "hello", "foreground": "auto" }),
        );
        assert_eq!(wire(&ok)["method"], "keyboard", "{ok}");
        assert!(
            text_attempts.lock().unwrap().is_empty(),
            "不得尝试定向 post_text"
        );
        assert!(posted_texts.lock().unwrap().is_empty());
        assert_eq!(*global_texts.lock().unwrap(), vec!["hello".to_string()]);
    }
}
