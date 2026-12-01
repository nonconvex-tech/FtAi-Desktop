//! 编号表每个元素都附上它在截图里的框（照 Claude）。
//!
//! 起因：企业微信里一排没有名字的按钮，编号表只给出 11 行一模一样的「AXButton actions=AXPress」，模型对不上
//! 截图，按顺序猜了一个编号去执行动作，按到了聊天框上的「文档」。规则：
//! - 元素行在角色后面写 `[x,y 宽×高]`，单位是截图像素（与按坐标点同一套），四舍五入到整数；
//! - 倍数用这次读状态的截图；这次没截图时用调用方给的（这个窗口最近一次截图的）倍数；都没有就不写；
//! - 元素读不到位置的不写；
//! - 变化段里新增、变化的行与「Focused:」行同样写；消失的元素不写（那是上一次的位置）；
//! - 查找结果同样写，倍数由调用方给。

use cu_protocol::{
    AppFindResult, AppInfo, AppStateResult, Element, ElementChange, Rect, Screenshot, StateChanges,
    render_find, render_state, render_state_scaled,
};

fn element(index: u32, role: &str, title: Option<&str>, frame: Option<Rect>) -> Element {
    Element {
        index,
        role: role.to_string(),
        subrole: None,
        title: title.map(str::to_string),
        value: None,
        description: None,
        enabled: true,
        focused: false,
        selected: false,
        actions: vec!["AXPress".to_string()],
        value_settable: false,
        frame,
        depth: 0,
    }
}

fn rect(x: f64, y: f64, width: f64, height: f64) -> Option<Rect> {
    Some(Rect {
        x,
        y,
        width,
        height,
    })
}

fn shot(scale: f64) -> Screenshot {
    Screenshot {
        path: "/var/folders/x/T/ftai-cu-screenshots/window-11-0.jpg".to_string(),
        width: 1600,
        height: 1200,
        scale,
    }
}

fn state(elements: Vec<Element>, screenshot: Option<Screenshot>) -> AppStateResult {
    AppStateResult {
        app: AppInfo {
            bundle_id: "com.tencent.WeWorkMac".to_string(),
            name: "企业微信".to_string(),
            pid: 501,
        },
        window_id: 11,
        launched: false,
        launched_ms: None,
        focus_stolen: None,
        total_elements: elements.len(),
        focused: None,
        selected_text: None,
        truncated: None,
        hidden_items: 0,
        screenshot,
        screenshot_error: None,
        changes: None,
        settle: None,
        elements,
    }
}

fn line_starting<'a>(text: &'a str, prefix: &str) -> &'a str {
    text.lines()
        .find(|line| line.starts_with(prefix))
        .unwrap_or_else(|| panic!("没有以「{prefix}」开头的行：\n{text}"))
}

#[test]
fn 没名字的按钮_角色后面写截图像素的框() {
    let text = render_state(
        &state(
            vec![element(98, "AXButton", None, rect(18.0, 197.5, 16.0, 24.0))],
            Some(shot(2.0)),
        ),
        false,
    );
    assert_eq!(
        line_starting(&text, "[98]"),
        "[98] \"AXButton\" [36,395 32×48] actions=\"AXPress\"",
        "{text}"
    );
}

#[test]
fn 有名字的元素也写框() {
    let text = render_state(
        &state(
            vec![element(
                7,
                "AXButton",
                Some("保存"),
                rect(10.0, 20.0, 80.0, 30.0),
            )],
            Some(shot(2.0)),
        ),
        false,
    );
    assert_eq!(
        line_starting(&text, "[7]"),
        "[7] \"AXButton\" [20,40 160×60] title=\"保存\" actions=\"AXPress\"",
        "{text}"
    );
}

#[test]
fn 带子角色时框写在子角色后面() {
    let mut close = element(110, "AXButton", None, rect(8.0, 4.0, 14.0, 16.0));
    close.subrole = Some("AXCloseButton".to_string());
    let text = render_state(&state(vec![close], Some(shot(1.0))), false);
    assert_eq!(
        line_starting(&text, "[110]"),
        "[110] \"AXButton\":\"AXCloseButton\" [8,4 14×16] actions=\"AXPress\"",
        "{text}"
    );
}

#[test]
fn 非整数倍数按四舍五入换成整数像素() {
    let text = render_state(
        &state(
            vec![element(3, "AXCell", None, rect(0.0, 82.0, 60.0, 56.0))],
            Some(shot(1.6333333333333333)),
        ),
        false,
    );
    // 0×1.633=0，82×1.633=133.93，60×1.633=98，56×1.633=91.47。
    assert!(
        line_starting(&text, "[3]").contains(" [0,134 98×91] "),
        "{text}"
    );
}

#[test]
fn 这次没截图时按调用方给的最近倍数写() {
    let text = render_state_scaled(
        &state(
            vec![element(98, "AXButton", None, rect(18.0, 197.5, 16.0, 24.0))],
            None,
        ),
        false,
        Some(2.0),
    );
    assert!(
        line_starting(&text, "[98]").contains(" [36,395 32×48] "),
        "{text}"
    );
}

#[test]
fn 这次的截图优先于调用方给的倍数() {
    let text = render_state_scaled(
        &state(
            vec![element(98, "AXButton", None, rect(18.0, 197.5, 16.0, 24.0))],
            Some(shot(1.0)),
        ),
        false,
        Some(2.0),
    );
    assert!(
        line_starting(&text, "[98]").contains(" [18,198 16×24] "),
        "{text}"
    );
}

#[test]
fn 没截图也没给倍数_不写框() {
    let text = render_state(
        &state(
            vec![element(98, "AXButton", None, rect(18.0, 197.5, 16.0, 24.0))],
            None,
        ),
        false,
    );
    assert_eq!(
        line_starting(&text, "[98]"),
        "[98] \"AXButton\" actions=\"AXPress\"",
        "{text}"
    );
}

#[test]
fn 读不到位置的元素不写框() {
    let text = render_state(
        &state(
            vec![element(5, "AXGroup", Some("画布"), None)],
            Some(shot(2.0)),
        ),
        false,
    );
    assert_eq!(
        line_starting(&text, "[5]"),
        "[5] \"AXGroup\" title=\"画布\" actions=\"AXPress\"",
        "{text}"
    );
}

#[test]
fn 焦点行写框() {
    let mut field = element(96, "AXTextArea", None, rect(300.0, 500.0, 400.0, 60.0));
    field.focused = true;
    let mut read = state(vec![field.clone()], Some(shot(2.0)));
    read.focused = Some(field);
    let text = render_state(&read, false);
    assert!(
        line_starting(&text, "Focused:").contains(" [600,1000 800×120] "),
        "{text}"
    );
}

#[test]
fn 变化段_新增与变化的行写框_消失的不写_变化前的状态不写框() {
    let added = element(120, "AXButton", Some("取消"), rect(10.0, 10.0, 50.0, 20.0));
    let removed = element(0, "AXButton", Some("会议"), rect(0.0, 474.0, 60.0, 56.0));
    let mut before = element(7, "AXButton", Some("5"), rect(32.0, 138.0, 10.0, 18.0));
    let mut after = before.clone();
    before.enabled = false;
    after.enabled = true;
    let mut read = state(vec![added.clone(), after.clone()], Some(shot(2.0)));
    read.changes = Some(StateChanges {
        added_count: 1,
        removed_count: 1,
        changed_count: 1,
        added: vec![added],
        removed: vec![removed],
        changed: vec![ElementChange { before, after }],
    });
    let text = render_state(&read, false);

    assert!(
        line_starting(&text, "+ [120]").contains(" [20,20 100×40] "),
        "{text}"
    );
    let gone = line_starting(&text, "- ");
    assert!(!gone.contains('×'), "消失的元素不写上一次的位置：{gone}");
    let changed = line_starting(&text, "~ [7]");
    assert!(changed.contains(" [64,276 20×36] "), "{changed}");
    let (_, before_note) = changed
        .split_once("(before:")
        .unwrap_or_else(|| panic!("变化行要写变化前的状态：{changed}"));
    assert!(!before_note.contains('×'), "变化前只写状态：{changed}");
}

#[test]
fn 查找结果按给的倍数写框_不给就不写() {
    let found = AppFindResult {
        elements: vec![element(98, "AXButton", None, rect(18.0, 197.5, 16.0, 24.0))],
        truncated: None,
        hidden_items: 0,
    };
    assert_eq!(
        render_find(&found, Some(2.0)),
        "[98] AXButton [36,395 32×48]"
    );
    assert_eq!(render_find(&found, None), "[98] AXButton");
}
