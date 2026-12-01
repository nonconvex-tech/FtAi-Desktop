//! 点击走哪条路。AX 动作 → 后台带 Cmd 的原始点击 → 需要时自动短抢前台。
//!
//! 能测的是服务层的决定：先试了什么、投了几次原始点击、每次带不带 Cmd、投递那一刻前台是谁、
//! 有没有暂扣与激活、回报写了什么。测不到的是「带 Cmd 与字段 51、58 真的点中且不换前台」
//! 「Cmd 的副作用有没有被三条保护挡住」，那些是实机项。
//!
//! 坐标约定同其他文件：窗口在屏幕 (100, 200) 起，800 × 600；断言里的点一律是屏幕坐标。
//! 用户的前台是备忘录（`NOTES`），文本编辑在后台，除非用例另说。

mod common;

use common::*;
use cu_helper::config::Limits;
use cu_helper::service::Service;
use cu_helper::system::{AxError, KeyName, TextRange};
use cu_protocol::{ActionMethod, ActionReport};
use serde_json::{Value, json};
use std::time::{Duration, Instant};

/// 一块没有任何 AX 动作的画布，占窗口内 (50, 60) 起 400 × 300（屏幕 (150, 260)）。
fn canvas() -> NodeBuilder {
    n("AXGroup")
        .description("画布")
        .frame(150.0, 260.0, 400.0, 300.0)
}

/// 画布上窗口内 (100, 100) 那一点，屏幕坐标 (200, 300)。
fn canvas_point() -> Value {
    json!({ "x": 100.0, "y": 100.0 })
}

fn click(service: &Service<FakeSystem>, extra: Value) -> Value {
    act(service, "app.click", extra)
}

fn click_canvas(service: &Service<FakeSystem>, extra: Value) -> Value {
    let mut params = json!({ "point": canvas_point() });
    if let (Some(params), Value::Object(extra)) = (params.as_object_mut(), extra) {
        params.extend(extra);
    }
    click(service, params)
}

/// 原生多行文本框，窗口内 (50, 60) 起 400 × 120（屏幕 (150, 260)），值 `value`，有焦点。
fn text_area(value: &str) -> NodeBuilder {
    n("AXTextArea")
        .value(value)
        .focused()
        .settable()
        .frame(150.0, 260.0, 400.0, 120.0)
}

/// 文本框里窗口内 (100, 80) 那一点，屏幕坐标 (200, 280)。
fn text_point() -> Value {
    json!({ "x": 100.0, "y": 80.0 })
}

fn caret(location: usize) -> TextRange {
    TextRange {
        location,
        length: 0,
    }
}

fn range(location: usize, length: usize) -> TextRange {
    TextRange { location, length }
}

// ---------- AX 动作与后台原始点击 ----------

#[test]
fn 守卫_点有_ax_动作的按钮_走_ax_不发原始事件_前台不动() {
    // 守现状：有 AX 动作的元素照旧走 AX，不能被改成原始点击。
    let save = button("保存").frame(150.0, 260.0, 80.0, 30.0).build();
    let system = textedit_behind_notes(window_node().node(save.clone()).build());
    let clicks = system.raw_clicks.clone();
    let activated = system.activated_pids.clone();
    let holds = system.hold_log.clone();
    let service = common::service(system);

    let index = index_by_role(&read_state(&service), "AXButton");
    let reply = click(&service, json!({ "element": index }));
    let report: ActionReport = result_of(&reply);

    assert_eq!(report.method, ActionMethod::AxAction, "{report:?}");
    assert!(!report.press_carried_command, "{report:?}");
    assert_eq!(save.performed_actions(), ["AXPress"]);
    assert!(clicks.lock().unwrap().is_empty(), "不发原始事件");
    assert!(activated.lock().unwrap().is_empty(), "前台不动");
    assert!(holds.lock().unwrap().is_empty(), "不暂扣");
}

#[test]
fn 点没有_ax_动作的位置_走后台带_cmd_的原始点击_前台不动() {
    let system = textedit_behind_notes(window_node().child(canvas()).build());
    let clicks = system.raw_clicks.clone();
    let activated = system.activated_pids.clone();
    let holds = system.hold_log.clone();
    let moved = system.moved_mouse.clone();
    let warped = system.warped_cursor.clone();
    let service = common::service(system);

    let _ = read_state(&service);
    let reply = click_canvas(&service, json!({}));

    let result = wire(&reply);
    assert_eq!(result["method"], "raw_event", "{reply}");
    assert_eq!(
        result["confirmed"], false,
        "原始点击的 confirmed 固定为 false：{reply}"
    );
    assert_eq!(result["press_carried_command"], true, "{reply}");
    assert!(
        result.get("foreground_held_ms").is_none(),
        "没抢过前台就不带这个字段：{reply}"
    );
    assert_eq!(
        *clicks.lock().unwrap(),
        vec![(
            raw(DOC_WINDOW, 200.0, 300.0, 1, true),
            Some(NOTES.to_string())
        )],
        "一次带 Cmd 的原始点击，落在屏幕坐标上，投递时前台仍是用户的应用"
    );
    assert!(activated.lock().unwrap().is_empty(), "前台不动");
    assert!(holds.lock().unwrap().is_empty(), "后台点击不暂扣");
    assert!(moved.lock().unwrap().is_empty(), "不发全局的光标移动");
    assert_eq!(
        *warped.lock().unwrap(),
        vec![cu_protocol::Point { x: 200.0, y: 300.0 }, CURSOR_HOME],
        "光标瞬移到落点，点完放回原位"
    );
}

#[test]
fn 按坐标点在窗口空白处_也走后台原始点击() {
    // 命中的是窗口自己（没有动作）：以前报 element_not_actionable，现在是画布同一类。
    let system = textedit_behind_notes(window_node().build());
    let clicks = system.raw_clicks.clone();
    let service = common::service(system);

    let _ = read_state(&service);
    let reply = click(&service, json!({ "point": { "x": 400.0, "y": 300.0 } }));

    assert_eq!(wire(&reply)["method"], "raw_event", "{reply}");
    assert_eq!(
        *clicks.lock().unwrap(),
        vec![(
            raw(DOC_WINDOW, 500.0, 500.0, 1, true),
            Some(NOTES.to_string())
        )]
    );
}

#[test]
fn ax_动作报错时_退到后台原始点击_落在元素中心() {
    let save = button("保存")
        .frame(150.0, 260.0, 80.0, 30.0)
        .action_fails(AxError::Other(-25206))
        .build();
    let system = textedit_behind_notes(window_node().node(save.clone()).build());
    let clicks = system.raw_clicks.clone();
    let service = common::service(system);

    let index = index_by_role(&read_state(&service), "AXButton");
    let reply = click(&service, json!({ "element": index }));

    assert_eq!(wire(&reply)["method"], "raw_event", "{reply}");
    assert_eq!(save.performed_actions(), ["AXPress"], "AX 先试过");
    assert_eq!(
        *clicks.lock().unwrap(),
        vec![(
            raw(DOC_WINDOW, 190.0, 275.0, 1, true),
            Some(NOTES.to_string())
        )],
        "按钮 (150, 260, 80, 30) 的中心"
    );
}

#[test]
fn via_raw_跳过_ax_直接后台原始点击() {
    // AX 报成功却没效果时，模型指定走原始点击：AX 动作一次都不许执行。
    let save = button("保存").frame(150.0, 260.0, 80.0, 30.0).build();
    let system = textedit_behind_notes(window_node().node(save.clone()).build());
    let clicks = system.raw_clicks.clone();
    let service = common::service(system);

    let index = index_by_role(&read_state(&service), "AXButton");
    let reply = click(&service, json!({ "element": index, "via": "raw" }));

    assert_eq!(wire(&reply)["method"], "raw_event", "{reply}");
    assert_eq!(wire(&reply)["press_carried_command"], true, "{reply}");
    assert!(
        save.performed_actions().is_empty(),
        "via=raw 不许先试 AX：{:?}",
        save.performed_actions()
    );
    assert_eq!(
        *clicks.lock().unwrap(),
        vec![(
            raw(DOC_WINDOW, 190.0, 275.0, 1, true),
            Some(NOTES.to_string())
        )]
    );
}

#[test]
fn via_foreground_直接短抢前台点击_定向不带_cmd() {
    let save = button("保存").frame(150.0, 260.0, 80.0, 30.0).build();
    let system = textedit_behind_notes(window_node().node(save.clone()).build());
    let clicks = system.raw_clicks.clone();
    let activated = system.activated_pids.clone();
    let holding = system.holding.clone();
    let service = common::service(system);

    let index = index_by_role(&read_state(&service), "AXButton");
    let reply = click(
        &service,
        json!({ "element": index, "via": "foreground", "foreground": "auto" }),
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
    assert!(save.performed_actions().is_empty(), "不先试 AX");
    assert_eq!(
        *clicks.lock().unwrap(),
        vec![(
            raw(DOC_WINDOW, 190.0, 275.0, 1, false),
            Some(TEXTEDIT.to_string())
        )],
        "点击时目标在前台，不带 Cmd"
    );
    assert_eq!(
        *activated.lock().unwrap(),
        vec![TEXTEDIT_PID, NOTES_PID],
        "先激活目标，做完还给用户的应用"
    );
    assert!(!*holding.lock().unwrap(), "暂扣已放开");
}

#[test]
fn via_foreground_但这一轮不许抢_报_foreground_not_allowed_什么都不做() {
    let save = button("保存").frame(150.0, 260.0, 80.0, 30.0).build();
    let system = textedit_behind_notes(window_node().node(save.clone()).build());
    let clicks = system.raw_clicks.clone();
    let activated = system.activated_pids.clone();
    let holds = system.hold_log.clone();
    let service = common::service(system);

    let index = index_by_role(&read_state(&service), "AXButton");
    let reply = click(&service, json!({ "element": index, "via": "foreground" }));

    assert_eq!(business_code(&reply), "foreground_not_allowed", "{reply}");
    assert!(save.performed_actions().is_empty());
    assert!(clicks.lock().unwrap().is_empty());
    assert!(activated.lock().unwrap().is_empty(), "前台不动");
    assert!(holds.lock().unwrap().is_empty());
}

#[test]
fn 没有可用的_ax_动作时_退到后台原始点击且不执行排除的动作() {
    // 只有分页滚动、只有 AXShowMenu 的元素：以前报 action_unsupported，现在退到原始点击。
    // 排除名单里的动作仍然一次都不许执行（点一下不能变成滚一屏、弹菜单）。
    for actions in [
        vec!["AXScrollUpByPage", "AXScrollDownByPage"],
        vec!["AXShowMenu"],
    ] {
        let target = n("AXOutline")
            .actions(&actions)
            .frame(150.0, 260.0, 200.0, 300.0)
            .build();
        let system = textedit_behind_notes(window_node().node(target.clone()).build());
        let clicks = system.raw_clicks.clone();
        let service = common::service(system);

        let index = index_by_role(&read_state(&service), "AXOutline");
        let reply = click(&service, json!({ "element": index }));

        assert_eq!(wire(&reply)["method"], "raw_event", "{actions:?}：{reply}");
        assert!(
            target.performed_actions().is_empty(),
            "{actions:?}：排除的动作不许执行"
        );
        assert_eq!(
            *clicks.lock().unwrap(),
            vec![(
                raw(DOC_WINDOW, 250.0, 410.0, 1, true),
                Some(NOTES.to_string())
            )],
            "{actions:?}：落在元素中心"
        );
    }
}

// ---------- 保护 1：文字定位 ----------

#[test]
fn 原生文本框点第_n_个字_用_ax_放插入点_不发鼠标事件() {
    let field = text_area("hello world").char_index(6).caret(0).build();
    let system = textedit_behind_notes(window_node().node(field.clone()).build());
    let clicks = system.raw_clicks.clone();
    let moved = system.moved_mouse.clone();
    let activated = system.activated_pids.clone();
    let service = common::service(system);

    let _ = read_state(&service);
    let reply = click(&service, json!({ "point": text_point() }));

    let result = wire(&reply);
    assert_eq!(result["method"], "ax_caret", "{reply}");
    assert_eq!(
        result["confirmed"], true,
        "回读到的插入点就是写进去的：{reply}"
    );
    assert_eq!(field.written_selections(), [caret(6)], "写一次选区");
    assert!(field.focus_writes() >= 1, "要设焦点");
    assert_eq!(field.selection_now(), Some(caret(6)));
    assert!(clicks.lock().unwrap().is_empty(), "一个原始点击都不发");
    assert!(moved.lock().unwrap().is_empty(), "光标不动");
    assert!(activated.lock().unwrap().is_empty(), "前台不动");
}

#[test]
fn 原生文本框回读不对_退到后台带_cmd_点_插入点动了就不再抢() {
    // 写选区报成功、回读没变：AX 这条路不可信，退到原始点击；点完插入点到位了，不用短抢。
    let field = text_area("hello world")
        .char_index(6)
        .caret(0)
        .selection_writes_ignored()
        .caret_on_click(6)
        .build();
    let system = textedit_behind_notes(window_node().node(field.clone()).build());
    let clicks = system.raw_clicks.clone();
    let activated = system.activated_pids.clone();
    let service = common::service(system);

    let _ = read_state(&service);
    let reply = click(
        &service,
        json!({ "point": text_point(), "foreground": "auto" }),
    );

    let result = wire(&reply);
    assert_eq!(result["method"], "raw_event", "{reply}");
    assert_eq!(result["press_carried_command"], true, "{reply}");
    assert!(
        result.get("foreground_held_ms").is_none(),
        "没抢前台：{reply}"
    );
    assert_eq!(field.written_selections(), [caret(6)], "AX 先试过");
    assert_eq!(
        *clicks.lock().unwrap(),
        vec![(
            raw(DOC_WINDOW, 200.0, 280.0, 1, true),
            Some(NOTES.to_string())
        )]
    );
    assert!(activated.lock().unwrap().is_empty());
}

#[test]
fn 原生文本框换算失败且带_cmd_点后插入点没动_自动短抢重点() {
    // 旧版文本框（TextKit 1）：Cmd 点击不动插入点，只有不带 Cmd 的点击才动。
    let field = text_area("hello world")
        .caret(0)
        .caret_on_click(6)
        .command_click_keeps_caret()
        .build();
    let system = textedit_behind_notes(window_node().node(field.clone()).build());
    let clicks = system.raw_clicks.clone();
    let activated = system.activated_pids.clone();
    let holding = system.holding.clone();
    let service = common::service(system);

    let _ = read_state(&service);
    let reply = click(
        &service,
        json!({ "point": text_point(), "foreground": "auto" }),
    );

    let result = wire(&reply);
    assert_eq!(result["method"], "raw_event", "{reply}");
    assert!(result["foreground_held_ms"].is_u64(), "{reply}");
    assert_eq!(
        result["press_carried_command"], true,
        "第一下带过 Cmd，副作用可能已经发生，照样提醒：{reply}"
    );
    assert_eq!(
        *clicks.lock().unwrap(),
        vec![
            (
                raw(DOC_WINDOW, 200.0, 280.0, 1, true),
                Some(NOTES.to_string())
            ),
            (
                raw(DOC_WINDOW, 200.0, 280.0, 1, false),
                Some(TEXTEDIT.to_string())
            ),
        ],
        "先后台带 Cmd 点；插入点没动，短抢前台不带 Cmd 重点"
    );
    assert_eq!(field.selection_now(), Some(caret(6)), "重点之后插入点到位");
    assert_eq!(*activated.lock().unwrap(), vec![TEXTEDIT_PID, NOTES_PID]);
    assert!(!*holding.lock().unwrap());
}

#[test]
fn 带_cmd_点后插入点没动但这一轮不许抢_报_foreground_not_allowed() {
    let field = text_area("hello world")
        .caret(0)
        .caret_on_click(6)
        .command_click_keeps_caret()
        .build();
    let system = textedit_behind_notes(window_node().node(field.clone()).build());
    let clicks = system.raw_clicks.clone();
    let activated = system.activated_pids.clone();
    let service = common::service(system);

    let _ = read_state(&service);
    let reply = click(&service, json!({ "point": text_point() }));

    assert_eq!(business_code(&reply), "foreground_not_allowed", "{reply}");
    // 先取出来再比：比较值里留着锁的话，断言失败时格式化消息再锁会自锁死锁。
    assert_eq!(
        {
            let n = clicks.lock().unwrap().len();
            n
        },
        1,
        "后台那一下已经点过，不再点：{:?}",
        clicks.lock().unwrap()
    );
    assert!(activated.lock().unwrap().is_empty(), "前台不动");
}

/// 网页里的输入框：窗口 → `AXWebArea` → 输入框（窗口内 (50, 60) 起 200 × 30）。
fn web_field() -> NodeBuilder {
    n("AXTextField")
        .value("abc")
        .settable()
        .frame(150.0, 260.0, 200.0, 30.0)
        // 能换算字符位置也不用：网页文字一律走原始点击。
        .char_index(2)
        .caret(0)
}

fn web_page(field: FakeNode) -> FakeNode {
    window_node()
        .child(n("AXWebArea").frame(100.0, 200.0, 800.0, 600.0).node(field))
        .build()
}

/// 网页输入框里窗口内 (100, 70)，屏幕 (200, 270)。
fn web_point() -> Value {
    json!({ "x": 100.0, "y": 70.0 })
}

#[test]
fn 网页文字直接后台带_cmd_点_不走_ax_定位() {
    let field = web_field().caret_on_click(2).build();
    let system = textedit_behind_notes(web_page(field.clone()));
    let clicks = system.raw_clicks.clone();
    let activated = system.activated_pids.clone();
    let service = common::service(system);

    let _ = read_state(&service);
    let reply = click(
        &service,
        json!({ "point": web_point(), "foreground": "auto" }),
    );

    assert_eq!(wire(&reply)["method"], "raw_event", "{reply}");
    assert!(
        field.written_selections().is_empty(),
        "上层有 AXWebArea 就不写选区"
    );
    assert_eq!(
        *clicks.lock().unwrap(),
        vec![(
            raw(DOC_WINDOW, 200.0, 270.0, 1, true),
            Some(NOTES.to_string())
        )]
    );
    assert!(activated.lock().unwrap().is_empty(), "插入点动了就不抢");
}

#[test]
fn chromium_内核的应用_文字也直接后台带_cmd_点() {
    // 上层没有 AXWebArea，但应用是 Chromium 内核（Electron 一类）。
    let field = text_area("hello")
        .char_index(2)
        .caret(0)
        .caret_on_click(2)
        .build();
    let system = textedit_behind_notes(window_node().node(field.clone()).build())
        .with_chromium(TEXTEDIT_PID);
    let clicks = system.raw_clicks.clone();
    let service = common::service(system);

    let _ = read_state(&service);
    let reply = click(&service, json!({ "point": text_point() }));

    assert_eq!(wire(&reply)["method"], "raw_event", "{reply}");
    assert!(
        field.written_selections().is_empty(),
        "Chromium 内核不走 AX 定位"
    );
    assert_eq!(clicks.lock().unwrap().len(), 1);
}

#[test]
fn 网页文字带_cmd_点后插入点没动_自动短抢重点() {
    let field = web_field()
        .caret_on_click(2)
        .command_click_keeps_caret()
        .build();
    let system = textedit_behind_notes(web_page(field.clone()));
    let clicks = system.raw_clicks.clone();
    let service = common::service(system);

    let _ = read_state(&service);
    let reply = click(
        &service,
        json!({ "point": web_point(), "foreground": "auto" }),
    );

    assert!(wire(&reply)["foreground_held_ms"].is_u64(), "{reply}");
    assert_eq!(
        *clicks.lock().unwrap(),
        vec![
            (
                raw(DOC_WINDOW, 200.0, 270.0, 1, true),
                Some(NOTES.to_string())
            ),
            (
                raw(DOC_WINDOW, 200.0, 270.0, 1, false),
                Some(TEXTEDIT.to_string())
            ),
        ]
    );
    assert_eq!(field.selection_now(), Some(caret(2)));
}

// ---------- 双击、三击 ----------

#[test]
fn 双击三击原生文字_用_ax_选词选段_不抢前台() {
    // 「hello world」里第 7 个字（o）在 world 上：双击选 world，三击选这一段。
    for (count, expected) in [
        (2, vec![range(6, 5)]),
        (3, vec![range(0, 11), range(0, 12)]),
    ] {
        let field = text_area("hello world\nsecond line")
            .char_index(7)
            .caret(0)
            .build();
        let system = textedit_behind_notes(window_node().node(field.clone()).build());
        let clicks = system.raw_clicks.clone();
        let activated = system.activated_pids.clone();
        let service = common::service(system);

        let _ = read_state(&service);
        let reply = click(
            &service,
            json!({ "point": text_point(), "count": count, "foreground": "auto" }),
        );

        assert_eq!(wire(&reply)["method"], "ax_caret", "count={count}：{reply}");
        let selected = field.selection_now();
        assert!(
            selected.is_some_and(|selected| expected.contains(&selected)),
            "count={count}：选区要是 {expected:?}，实际 {selected:?}"
        );
        assert!(
            clicks.lock().unwrap().is_empty(),
            "count={count}：不发原始点击"
        );
        assert!(
            activated.lock().unwrap().is_empty(),
            "count={count}：不抢前台"
        );
    }
}

#[test]
fn 双击三击网页文字_后台带_cmd_的原始点击_次数为_2_3_不抢前台() {
    for count in [2, 3] {
        let field = web_field().build();
        let system = textedit_behind_notes(web_page(field.clone()));
        let clicks = system.raw_clicks.clone();
        let activated = system.activated_pids.clone();
        let service = common::service(system);

        let _ = read_state(&service);
        let reply = click(
            &service,
            json!({ "point": web_point(), "count": count, "foreground": "auto" }),
        );

        assert_eq!(
            wire(&reply)["method"],
            "raw_event",
            "count={count}：{reply}"
        );
        assert_eq!(
            *clicks.lock().unwrap(),
            vec![(
                raw(DOC_WINDOW, 200.0, 270.0, count, true),
                Some(NOTES.to_string())
            )],
            "count={count}"
        );
        assert!(
            activated.lock().unwrap().is_empty(),
            "count={count}：不抢前台"
        );
    }
}

#[test]
fn 双击非文字元素_不执行_ax_动作_走原始点击() {
    // AXPress 是「按一下」，不是双击：双击列表行这类要真的连点两下。
    let row = n("AXRow")
        .actions(&["AXPress"])
        .frame(150.0, 260.0, 300.0, 20.0)
        .build();
    let system = textedit_behind_notes(window_node().node(row.clone()).build());
    let clicks = system.raw_clicks.clone();
    let service = common::service(system);

    let index = index_by_role(&read_state(&service), "AXRow");
    let reply = click(&service, json!({ "element": index, "count": 2 }));

    assert_eq!(wire(&reply)["method"], "raw_event", "{reply}");
    assert!(
        row.performed_actions().is_empty(),
        "{:?}",
        row.performed_actions()
    );
    assert_eq!(
        *clicks.lock().unwrap(),
        vec![(
            raw(DOC_WINDOW, 300.0, 270.0, 2, true),
            Some(NOTES.to_string())
        )]
    );
}

#[test]
fn count_不在_1_到_3_报参数错误_什么都不做() {
    let save = button("保存").frame(150.0, 260.0, 80.0, 30.0).build();
    let system = textedit_behind_notes(window_node().node(save.clone()).build());
    let clicks = system.raw_clicks.clone();
    let service = common::service(system);

    let index = index_by_role(&read_state(&service), "AXButton");
    for count in [0, 4] {
        let reply = click(&service, json!({ "element": index, "count": count }));
        assert_eq!(rpc_code(&reply), -32602, "count={count}：{reply}");
    }
    assert!(save.performed_actions().is_empty());
    assert!(clicks.lock().unwrap().is_empty());
}

// ---------- 非主窗口 ----------

const SECOND_WINDOW: u32 = 12;

fn two_windows(raise_makes_main: bool) -> FakeSystem {
    let system = FakeSystem::new()
        .with_app(app(
            TEXTEDIT,
            "文本编辑",
            TEXTEDIT_PID,
            vec![
                window(DOC_WINDOW, true, window_node().build()),
                window(SECOND_WINDOW, false, window_node().child(canvas()).build()),
            ],
        ))
        .with_app(notes())
        .with_frontmost(NOTES);
    if raise_makes_main {
        system.raising_makes_main()
    } else {
        system
    }
}

#[test]
fn 目标窗口不是主窗口_原始点击前先用_ax_设成主窗口() {
    let system = two_windows(true);
    let events = system.events.clone();
    let clicks = system.raw_clicks.clone();
    let activated = system.activated_pids.clone();
    let service = common::service(system);

    let _ = read_state_of(&service, SECOND_WINDOW);
    let reply = act_on(
        &service,
        "app.click",
        SECOND_WINDOW,
        json!({ "point": canvas_point() }),
    );

    assert_eq!(wire(&reply)["method"], "raw_event", "{reply}");
    let flow = events.lock().unwrap().clone();
    let raised_at = flow
        .iter()
        .position(|event| *event == raised(SECOND_WINDOW))
        .unwrap_or_else(|| panic!("要先 raise 目标窗口：{flow:?}"));
    let clicked = flow
        .iter()
        .position(|event| event.starts_with("raw_click:"))
        .unwrap_or_else(|| panic!("要有原始点击：{flow:?}"));
    assert!(raised_at < clicked, "raise 在点击之前：{flow:?}");
    assert_eq!(
        *clicks.lock().unwrap(),
        vec![(
            raw(SECOND_WINDOW, 200.0, 300.0, 1, true),
            Some(NOTES.to_string())
        )]
    );
    assert!(activated.lock().unwrap().is_empty());
}

#[test]
fn 设主窗口回读不对_走短抢前台() {
    // raise 不生效：后台点击会落到别的窗口，改走短抢前台。
    let system = two_windows(false);
    let clicks = system.raw_clicks.clone();
    let activated = system.activated_pids.clone();
    let service = common::service(system);

    let _ = read_state_of(&service, SECOND_WINDOW);
    let reply = act_on(
        &service,
        "app.click",
        SECOND_WINDOW,
        json!({ "point": canvas_point(), "foreground": "auto" }),
    );

    assert!(wire(&reply)["foreground_held_ms"].is_u64(), "{reply}");
    assert_eq!(
        *clicks.lock().unwrap(),
        vec![(
            raw(SECOND_WINDOW, 200.0, 300.0, 1, false),
            Some(TEXTEDIT.to_string())
        )],
        "只在前台点一下，不带 Cmd"
    );
    assert_eq!(*activated.lock().unwrap(), vec![TEXTEDIT_PID, NOTES_PID]);

    // 不许抢时如实报，不在错的窗口上硬点。
    let system = two_windows(false);
    let clicks = system.raw_clicks.clone();
    let service = common::service(system);
    let _ = read_state_of(&service, SECOND_WINDOW);
    let reply = act_on(
        &service,
        "app.click",
        SECOND_WINDOW,
        json!({ "point": canvas_point() }),
    );
    assert_eq!(business_code(&reply), "foreground_not_allowed", "{reply}");
    assert!(clicks.lock().unwrap().is_empty());
}

// ---------- 右键、中键与弹出菜单 ----------

#[test]
fn 右键报_menu_presenting_中键报_action_unsupported_都不发事件() {
    let save = button("保存").frame(150.0, 260.0, 80.0, 30.0).build();
    let system = textedit_behind_notes(window_node().node(save.clone()).build());
    let clicks = system.raw_clicks.clone();
    let moved = system.moved_mouse.clone();
    let service = common::service(system);

    let index = index_by_role(&read_state(&service), "AXButton");
    let right = click(
        &service,
        json!({ "element": index, "button": "right", "foreground": "auto" }),
    );
    assert_eq!(business_code(&right), "menu_presenting", "{right}");
    let middle = click(
        &service,
        json!({ "point": canvas_point(), "button": "middle", "foreground": "auto" }),
    );
    assert_eq!(business_code(&middle), "action_unsupported", "{middle}");

    assert!(save.performed_actions().is_empty());
    assert!(clicks.lock().unwrap().is_empty());
    assert!(moved.lock().unwrap().is_empty());
}

#[test]
fn 点下拉控件和菜单按钮_点前报_menu_presenting_不发事件() {
    let popup = n("AXPopUpButton")
        .title("字体")
        .actions(&["AXPress", "AXShowMenu"])
        .frame(150.0, 260.0, 120.0, 24.0)
        .build();
    let menu_button = n("AXMenuButton")
        .title("更多")
        .actions(&["AXPress"])
        .frame(300.0, 260.0, 60.0, 24.0)
        .build();
    let system = textedit_behind_notes(
        window_node()
            .node(popup.clone())
            .node(menu_button.clone())
            .build(),
    );
    let clicks = system.raw_clicks.clone();
    let service = common::service(system);

    let state = read_state(&service);
    let cases = [
        json!({ "element": index_by_role(&state, "AXPopUpButton") }),
        json!({ "element": index_by_role(&state, "AXMenuButton") }),
        json!({ "element": index_by_role(&state, "AXPopUpButton"), "via": "raw" }),
        // 按坐标点中下拉控件（窗口内 (60, 70) → 屏幕 (160, 270)）。
        json!({ "point": { "x": 60.0, "y": 70.0 } }),
    ];
    for params in cases {
        let reply = click(&service, params.clone());
        assert_eq!(
            business_code(&reply),
            "menu_presenting",
            "{params}：{reply}"
        );
    }
    assert!(
        popup.performed_actions().is_empty(),
        "{:?}",
        popup.performed_actions()
    );
    assert!(menu_button.performed_actions().is_empty());
    assert!(clicks.lock().unwrap().is_empty());
}

#[test]
fn 点完目标弹出第_101_层菜单_定向发_esc_关掉并回报_menu_closed() {
    let system =
        textedit_behind_notes(window_node().child(canvas()).build()).opening_menu_on_raw_click();
    let events = system.events.clone();
    let keys = system.posted_keys.clone();
    let menus = system.menus_open.clone();
    let service = common::service(system);

    let _ = read_state(&service);
    let reply = click_canvas(&service, json!({}));

    assert_eq!(wire(&reply)["menu_closed"], true, "{reply}");
    assert_eq!(
        *keys.lock().unwrap(),
        vec![(TEXTEDIT_PID, KeyName::Escape, Vec::new())],
        "定向给目标发一次 Esc"
    );
    assert!(menus.lock().unwrap().is_empty(), "菜单要关掉");
    let flow = events.lock().unwrap().clone();
    let clicked = flow.iter().position(|e| e.starts_with("raw_click:"));
    let escaped = flow
        .iter()
        .position(|e| e.starts_with("post_key:501:escape"));
    assert!(
        matches!((clicked, escaped), (Some(c), Some(e)) if c < e),
        "先点，看到菜单再发 Esc：{flow:?}"
    );
}

#[test]
fn 弹出的菜单关不掉_报_menu_presenting() {
    let system = textedit_behind_notes(window_node().child(canvas()).build())
        .opening_menu_on_raw_click()
        .with_stuck_menu();
    let keys = system.posted_keys.clone();
    let service = common::service(system);

    let _ = read_state(&service);
    let reply = click_canvas(&service, json!({}));

    assert_eq!(business_code(&reply), "menu_presenting", "{reply}");
    assert!(
        keys.lock()
            .unwrap()
            .iter()
            .any(|(pid, key, _)| *pid == TEXTEDIT_PID && *key == KeyName::Escape),
        "关之前要试过 Esc：{:?}",
        keys.lock().unwrap()
    );
}

// ---------- 版本与开关 ----------

#[test]
fn macos_低于_15_本该后台原始点击的改走短抢前台() {
    let system =
        textedit_behind_notes(window_node().child(canvas()).build()).with_os_version("14.7.1");
    let clicks = system.raw_clicks.clone();
    let activated = system.activated_pids.clone();
    let service = common::service(system);

    let _ = read_state(&service);
    let reply = click_canvas(&service, json!({ "foreground": "auto" }));

    let result = wire(&reply);
    assert_eq!(result["press_carried_command"], false, "{reply}");
    assert!(result["foreground_held_ms"].is_u64(), "{reply}");
    assert_eq!(
        *clicks.lock().unwrap(),
        vec![(
            raw(DOC_WINDOW, 200.0, 300.0, 1, false),
            Some(TEXTEDIT.to_string())
        )],
        "不发带 Cmd 的后台点击，只在短抢时点一下"
    );
    assert_eq!(*activated.lock().unwrap(), vec![TEXTEDIT_PID, NOTES_PID]);

    // 不许抢：如实报，一个点击都不发。
    let system =
        textedit_behind_notes(window_node().child(canvas()).build()).with_os_version("14.7.1");
    let clicks = system.raw_clicks.clone();
    let service = common::service(system);
    let _ = read_state(&service);
    let reply = click_canvas(&service, json!({}));
    assert_eq!(business_code(&reply), "foreground_not_allowed", "{reply}");
    assert!(clicks.lock().unwrap().is_empty());
}

#[test]
fn 开关_background_raw_关掉_同低于_15() {
    let system = textedit_behind_notes(window_node().child(canvas()).build());
    let clicks = system.raw_clicks.clone();
    let service = service_with_limits(
        system,
        Limits {
            background_raw: false,
            ..test_limits()
        },
    );

    let _ = read_state(&service);
    let reply = click_canvas(&service, json!({ "foreground": "auto" }));

    assert!(wire(&reply)["foreground_held_ms"].is_u64(), "{reply}");
    assert_eq!(
        *clicks.lock().unwrap(),
        vec![(
            raw(DOC_WINDOW, 200.0, 300.0, 1, false),
            Some(TEXTEDIT.to_string())
        )]
    );
}

// ---------- 目标就在前台 ----------

#[test]
fn 目标就在前台且用户没操作_直接点_不带_cmd_不抢不扣() {
    let system = textedit_in_front(window_node().child(canvas()).build());
    let clicks = system.raw_clicks.clone();
    let activated = system.activated_pids.clone();
    let holds = system.hold_log.clone();
    let service = common::service(system);

    let _ = read_state(&service);
    let reply = click_canvas(&service, json!({}));

    let result = wire(&reply);
    assert_eq!(result["method"], "raw_event", "{reply}");
    assert_eq!(result["press_carried_command"], false, "{reply}");
    assert!(result.get("foreground_held_ms").is_none(), "{reply}");
    assert_eq!(
        *clicks.lock().unwrap(),
        vec![(
            raw(DOC_WINDOW, 200.0, 300.0, 1, false),
            Some(TEXTEDIT.to_string())
        )]
    );
    assert!(activated.lock().unwrap().is_empty());
    assert!(holds.lock().unwrap().is_empty());
}

#[test]
fn 目标就在前台而用户只在别处有输入_直接点_不再等全局安静() {
    // 让路对齐 Codex：目标已在前台时的动作不再等全局安静，只按「用户在不在操作
    // 这个应用」判。这里只有全局的外部输入，文本编辑本身没被操作过（测试限额里等用户的上限是 300 毫秒）。
    let system = textedit_in_front(window_node().child(canvas()).build()).with_idle(0.2);
    let clicks = system.raw_clicks.clone();
    let service = common::service(system);

    let _ = read_state(&service);
    let started = Instant::now();
    let reply = click_canvas(&service, json!({}));
    let elapsed = started.elapsed();

    let result = wire(&reply);
    assert_eq!(result["method"], "raw_event", "{reply}");
    assert!(result.get("waited_ms").is_none(), "不等用户：{reply}");
    assert!(
        elapsed < Duration::from_millis(250),
        "不等全局安静：{elapsed:?}"
    );
    assert_eq!(clicks.lock().unwrap().len(), 1);
}

#[test]
fn 目标在后台时用户在操作_后台点击不等() {
    let system = textedit_behind_notes(window_node().child(canvas()).build()).with_idle(0.2);
    let clicks = system.raw_clicks.clone();
    let service = common::service(system);

    let _ = read_state(&service);
    let reply = click_canvas(&service, json!({}));

    assert!(
        wire(&reply).get("waited_ms").is_none(),
        "后台点击不等用户：{reply}"
    );
    assert_eq!(clicks.lock().unwrap().len(), 1);
}

// ── 带 Cmd 的那句提醒只在点中文本类或列表类元素时附 ──────────
// 小程序按点中元素自己的角色判断（取不到上级）：文本框、文本区、组合框、文字，以及列表、表格、大纲、行、
// 单元格、分栏浏览器算「可能改了选区」；画布、按钮、空处不算。

#[test]
fn 后台带_cmd_点画布_带了_cmd_但标明不会改选区() {
    let service = common::service(textedit_behind_notes(window_node().child(canvas()).build()));
    let _ = read_state(&service);
    let reply = click_canvas(&service, json!({}));
    let result = wire(&reply);
    assert_eq!(result["press_carried_command"], true, "{reply}");
    assert_eq!(
        result["command_may_change_selection"], false,
        "点画布不会改选区：{reply}"
    );
}

#[test]
fn 后台带_cmd_点文本框_标明可能改了选区() {
    let field = text_area("hello world")
        .char_index(6)
        .caret(0)
        .selection_writes_ignored()
        .caret_on_click(6)
        .build();
    let service = common::service(textedit_behind_notes(window_node().node(field).build()));
    let _ = read_state(&service);
    let reply = click(
        &service,
        json!({ "point": text_point(), "foreground": "auto" }),
    );
    let result = wire(&reply);
    assert_eq!(result["press_carried_command"], true, "{reply}");
    assert_eq!(
        result["command_may_change_selection"], true,
        "点文本框可能多一个插入点：{reply}"
    );
}

#[test]
fn 后台带_cmd_点列表行里的文字_标明可能改了选区() {
    // 列表行里点到的是一段文字（没有 AX 动作，走后台带 Cmd 的原始点击）：Cmd 点击会多选。
    let row = n("AXRow")
        .frame(150.0, 260.0, 400.0, 24.0)
        .node(
            n("AXStaticText")
                .value("报告.txt")
                .frame(150.0, 260.0, 200.0, 24.0)
                .build(),
        )
        .build();
    let list = n("AXList")
        .frame(150.0, 260.0, 400.0, 300.0)
        .node(row)
        .build();
    let service = common::service(textedit_behind_notes(window_node().node(list).build()));
    let _ = read_state(&service);
    // 窗口内 (60, 70) → 屏幕 (160, 270)，落在那段文字上
    let reply = click(&service, json!({ "point": { "x": 60.0, "y": 70.0 } }));
    let result = wire(&reply);
    assert_eq!(result["press_carried_command"], true, "{reply}");
    assert_eq!(
        result["command_may_change_selection"], true,
        "列表里 Cmd 点击会多选：{reply}"
    );
}

#[test]
fn 后台带_cmd_点在空处_标明不会改选区() {
    let service = common::service(textedit_behind_notes(window_node().child(canvas()).build()));
    let _ = read_state(&service);
    // 窗口内 (600, 500) 在画布之外，没点中任何元素
    let reply = click(&service, json!({ "point": { "x": 600.0, "y": 500.0 } }));
    let result = wire(&reply);
    assert_eq!(result["press_carried_command"], true, "{reply}");
    assert_eq!(
        result["command_may_change_selection"], false,
        "点在空处不会改选区：{reply}"
    );
}
