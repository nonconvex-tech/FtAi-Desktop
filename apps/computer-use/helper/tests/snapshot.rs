//! 验收场景 12 的纯逻辑部分：裁剪、编号、截断，以及在编号表里搜索。
//! 全部用假的 AX 树，不碰系统。

mod common;

use common::*;
use cu_helper::snapshot::{ElementTable, TraversalLimits, build_table};
use cu_protocol::{Element, Truncation};
use std::collections::BTreeSet;
use std::time::{Duration, Instant};

fn generous() -> TraversalLimits {
    TraversalLimits {
        max_nodes: 3_000,
        max_duration: Duration::from_secs(3),
    }
}

fn table_of(window: &FakeNode) -> ElementTable {
    build_table(window, &generous()).expect("窗口节点读得到")
}

/// 元素上能看到的文字：标题、值、说明里第一个非空的。
fn label(element: &Element) -> &str {
    [&element.title, &element.value, &element.description]
        .into_iter()
        .find_map(|text| text.as_deref())
        .unwrap_or("")
}

fn by_label<'a>(table: &'a ElementTable, text: &str) -> &'a Element {
    table
        .elements
        .iter()
        .find(|e| label(e) == text)
        .unwrap_or_else(|| panic!("编号表里没有「{text}」：{:#?}", table.elements))
}

fn indices(elements: &[Element]) -> Vec<u32> {
    elements.iter().map(|e| e.index).collect()
}

// ---------- 裁剪 ----------

#[test]
fn 没文字没动作的中间分组层被去掉() {
    let window = window_node()
        .child(n("AXGroup").child(n("AXGroup").child(button("确定"))))
        .child(n("AXImage"))
        .build();
    let table = table_of(&window);
    assert_eq!(table.elements.len(), 1, "只剩按钮：{:#?}", table.elements);
    let ok = &table.elements[0];
    assert_eq!(ok.role, "AXButton");
    assert_eq!(ok.title.as_deref(), Some("确定"));
    assert_eq!(ok.depth, 0, "两层空分组去掉后，按钮直接挂在窗口下");
    assert_eq!(table.truncated, None);
}

#[test]
fn 带文字或带动作的分组保留且下层深度加一() {
    let window = window_node()
        .child(
            n("AXGroup")
                .title("侧栏")
                .child(n("AXStaticText").value("下载")),
        )
        .child(n("AXGroup").actions(&["AXShowMenu"]).child(button("更多")))
        .child(
            n("AXGroup")
                .description("工具栏")
                .child(n("AXGroup").child(button("前进"))),
        )
        .build();
    let table = table_of(&window);
    assert_eq!(table.elements.len(), 6, "{:#?}", table.elements);

    assert_eq!(by_label(&table, "侧栏").depth, 0);
    assert_eq!(by_label(&table, "下载").depth, 1);
    assert_eq!(by_label(&table, "更多").depth, 1);
    assert_eq!(by_label(&table, "工具栏").depth, 0);
    assert_eq!(
        by_label(&table, "前进").depth,
        1,
        "「工具栏」与「前进」之间的空分组被去掉"
    );

    let menu_group = table
        .elements
        .iter()
        .find(|e| e.role == "AXGroup" && e.actions == ["AXShowMenu"])
        .expect("带动作的分组要保留");
    assert_eq!(menu_group.depth, 0);
}

#[test]
fn 编号从一起连续覆盖整个窗口() {
    let table = table_of(&document_tree());
    let mut numbers = indices(&table.elements);
    numbers.sort_unstable();
    assert_eq!(
        numbers,
        (1..=6).collect::<Vec<u32>>(),
        "{:#?}",
        table.elements
    );

    let labels: BTreeSet<&str> = table.elements.iter().map(label).collect();
    let expected: BTreeSet<&str> = ["保存", "取消", "侧栏", "下载", "文稿", "正文内容"]
        .into_iter()
        .collect();
    assert_eq!(labels, expected);
}

#[test]
fn 元素字段照搬节点属性且位置换算成窗口内的点() {
    // 窗口在屏幕 (100, 200)；按钮在屏幕 (150, 260)，窗口内应为 (50, 60)。
    let window = window_node()
        .child(
            n("AXButton")
                .title("保存")
                .subrole("AXCloseButton")
                .description("保存文稿")
                .actions(&["AXPress", "AXShowMenu"])
                .frame(150.0, 260.0, 80.0, 30.0)
                .disabled()
                .selected(),
        )
        .build();
    let table = table_of(&window);
    let save = by_label(&table, "保存");
    assert_eq!(save.role, "AXButton");
    assert_eq!(save.subrole.as_deref(), Some("AXCloseButton"));
    assert_eq!(save.description.as_deref(), Some("保存文稿"));
    assert_eq!(save.actions, ["AXPress", "AXShowMenu"]);
    assert!(!save.enabled);
    assert!(save.selected);
    assert!(!save.focused);
    assert_eq!(save.frame, Some(rect(50.0, 60.0, 80.0, 30.0)));
}

#[test]
fn 超长值截断到_200_字() {
    let window = window_node()
        .child(n("AXTextArea").value(&format!("{}{}", "甲".repeat(200), "乙".repeat(100))))
        .build();
    let table = table_of(&window);
    let value = table.elements[0].value.as_deref().expect("值要保留");
    assert!(value.starts_with(&"甲".repeat(200)), "前 200 个字保留");
    assert!(!value.contains('乙'), "第 201 个字起去掉");
    assert!(value.chars().count() <= 201, "最多再带一个省略标记");
}

#[test]
fn 焦点元素与选中文字() {
    let table = table_of(&document_tree());
    let body = by_label(&table, "正文内容");
    assert!(body.focused);
    assert_eq!(table.focused, Some(body.index));
    assert_eq!(table.selected_text.as_deref(), Some("内容"));
}

// ---------- 可操作扩大到值可写，焦点元素保留 ----------

#[test]
fn 值可写的空文本框被编号() {
    // 空文本框没有文字，通常也没有 AX 动作；值可写就算可操作，要编号。
    let window = window_node()
        .child(n("AXGroup").child(n("AXTextField").settable()))
        .build();
    let table = table_of(&window);
    assert_eq!(table.elements.len(), 1, "{:#?}", table.elements);
    let field = &table.elements[0];
    assert_eq!(field.role, "AXTextField");
    assert!(field.value_settable, "元素要标出值可写");
    assert_eq!(field.depth, 0, "外面的空分组照常去掉");
}

#[test]
fn 值可写的标记照搬到元素() {
    let window = window_node()
        .child(n("AXTextField").title("收件人").settable())
        .child(button("发送"))
        .build();
    let table = table_of(&window);
    assert!(by_label(&table, "收件人").value_settable);
    assert!(!by_label(&table, "发送").value_settable);
}

#[test]
fn 有焦点但什么都没有的节点被编号且_focused_指向它() {
    let window = window_node()
        .child(button("发送"))
        .child(n("AXGroup").child(n("AXUnknown").focused()))
        .build();
    let table = table_of(&window);
    assert_eq!(table.elements.len(), 2, "{:#?}", table.elements);
    let focused = table
        .elements
        .iter()
        .find(|e| e.role == "AXUnknown")
        .expect("有焦点的节点无论如何都要保留");
    assert!(focused.focused);
    assert!(
        focused.actions.is_empty() && !focused.value_settable,
        "它没有动作、值也不可写，只因为有焦点才保留"
    );
    assert_eq!(focused.depth, 0, "外面的空分组照常去掉");
    assert_eq!(table.focused, Some(focused.index));
}

#[test]
fn 值可写但没文字的非分组容器不当空分组去掉() {
    // 用 AXScrollArea：AXGroup 的「值可写」按 F7 不算数，见下面「AXGroup 例外」一节。
    let window = window_node()
        .child(n("AXScrollArea").settable().child(button("确定")))
        .build();
    let table = table_of(&window);
    assert_eq!(table.elements.len(), 2, "{:#?}", table.elements);
    let container = table
        .elements
        .iter()
        .find(|e| e.role == "AXScrollArea")
        .expect("值可写的非分组容器要保留");
    assert!(container.value_settable);
    assert_eq!(container.depth, 0);
    assert_eq!(
        by_label(&table, "确定").depth,
        1,
        "容器保留，按钮在它下面一层"
    );
}

#[test]
fn 值可写的滚动条照旧编号并标出值可写() {
    // F7 的对照：AXGroup 以外的角色，值可写照旧算可操作。
    let window = window_node()
        .child(n("AXGroup").child(n("AXScrollBar").settable()))
        .build();
    let table = table_of(&window);
    assert_eq!(table.elements.len(), 1, "{:#?}", table.elements);
    let bar = &table.elements[0];
    assert_eq!(bar.role, "AXScrollBar");
    assert!(bar.value_settable);
    assert_eq!(bar.depth, 0);
}

// ---------- AXGroup 例外：分组的「值可写」不算数 ----------
// 背景：Chromium 应用把所有 AXGroup 都报成值可写，按「值可写就算可操作」会让空分组全被保留并标成可写。

#[test]
fn 值可写的_axgroup_中间分组仍当空分组去掉() {
    let window = window_node()
        .child(
            n("AXGroup")
                .settable()
                .child(n("AXGroup").settable().child(button("确定"))),
        )
        .build();
    let table = table_of(&window);
    assert_eq!(table.elements.len(), 1, "只剩按钮：{:#?}", table.elements);
    assert_eq!(by_label(&table, "确定").depth, 0, "两层分组去掉，按钮上提");
}

#[test]
fn 值可写的_axgroup_叶子不编号() {
    let window = window_node()
        .child(n("AXGroup").settable())
        .child(button("发送"))
        .build();
    let table = table_of(&window);
    assert_eq!(table.elements.len(), 1, "只剩按钮：{:#?}", table.elements);
    assert_eq!(table.elements[0].role, "AXButton");
}

#[test]
fn 带文字的_axgroup_照常保留但不标值可写() {
    let window = window_node()
        .child(
            n("AXGroup")
                .title("消息列表")
                .settable()
                .child(n("AXStaticText").value("你好")),
        )
        .build();
    let table = table_of(&window);
    assert_eq!(table.elements.len(), 2, "{:#?}", table.elements);
    let group = by_label(&table, "消息列表");
    assert_eq!(group.role, "AXGroup");
    assert!(!group.value_settable, "分组的值可写不算数，元素上为 false");
    assert_eq!(group.depth, 0);
    assert_eq!(by_label(&table, "你好").depth, 1);
}

// ---------- 截断 ----------

#[test]
fn 节点数到上限就截断并写明原因() {
    let window = flat_window("按钮", 50, Duration::ZERO);
    let limits = TraversalLimits {
        max_nodes: 10,
        max_duration: Duration::from_secs(3),
    };
    let table = build_table(&window, &limits).expect("窗口节点读得到");
    assert_eq!(table.truncated, Some(Truncation::NodeLimit));
    assert!(
        !table.elements.is_empty() && table.elements.len() <= 10,
        "截断前读到的保留，且不超过节点上限：{}",
        table.elements.len()
    );
}

#[test]
fn 节点数没到上限不截断() {
    let table = table_of(&flat_window("按钮", 50, Duration::ZERO));
    assert_eq!(table.truncated, None);
    assert_eq!(table.elements.len(), 50);
}

#[test]
fn 遍历超时就截断并写明原因() {
    // 300 个节点、每个读两次各睡 10 毫秒，读完要 6 秒；上限 200 毫秒。
    let window = flat_window("慢按钮", 300, Duration::from_millis(10));
    let limits = TraversalLimits {
        max_nodes: 3_000,
        max_duration: Duration::from_millis(200),
    };
    let started = Instant::now();
    let table = build_table(&window, &limits).expect("窗口节点读得到");
    let elapsed = started.elapsed();
    assert_eq!(table.truncated, Some(Truncation::TimeLimit));
    assert!(table.elements.len() < 300);
    assert!(
        elapsed < Duration::from_secs(2),
        "到时间上限就停：{elapsed:?}"
    );
}

// ---------- 在编号表里搜索 ----------

fn search_tree() -> FakeNode {
    window_node()
        .child(button("下载"))
        .child(n("AXStaticText").value("下载项目"))
        .child(
            n("AXButton")
                .description("打开下载文件夹")
                .actions(&["AXPress"]),
        )
        .child(button("上传"))
        .child(n("AXCheckBox").title("隐藏扩展名").actions(&["AXPress"]))
        .build()
}

/// 按编号排好的、满足条件的表内元素。
fn expected_matches(table: &ElementTable, keep: impl Fn(&Element) -> bool) -> Vec<Element> {
    let mut matched: Vec<Element> = table.elements.iter().filter(|e| keep(e)).cloned().collect();
    matched.sort_by_key(|e| e.index);
    matched
}

fn sorted(mut elements: Vec<Element>) -> Vec<Element> {
    elements.sort_by_key(|e| e.index);
    elements
}

#[test]
fn 按角色搜返回表里已有的编号() {
    let table = table_of(&search_tree());
    let found = table.find(Some("AXButton"), None, 20);
    assert_eq!(found.len(), 3, "{found:#?}");
    assert_eq!(
        sorted(found),
        expected_matches(&table, |e| e.role == "AXButton")
    );
}

#[test]
fn 按文字搜标题值说明都算() {
    let table = table_of(&search_tree());
    let found = table.find(None, Some("下载"), 20);
    let mut labels: Vec<&str> = found.iter().map(label).collect();
    labels.sort_unstable();
    assert_eq!(labels, ["下载", "下载项目", "打开下载文件夹"]);
    assert_eq!(
        sorted(found.clone()),
        expected_matches(&table, |e| label(e).contains("下载"))
    );
}

#[test]
fn 角色与文字都给时都要满足() {
    let table = table_of(&search_tree());
    let found = table.find(Some("AXButton"), Some("下载"), 20);
    let mut labels: Vec<&str> = found.iter().map(label).collect();
    labels.sort_unstable();
    assert_eq!(labels, ["下载", "打开下载文件夹"]);
}

#[test]
fn 按文字搜不区分大小写() {
    let window = window_node()
        .child(button("Downloads"))
        .child(n("AXStaticText").value("DOWNLOADS FOLDER"))
        .child(
            n("AXButton")
                .description("Open downloads")
                .actions(&["AXPress"]),
        )
        .child(button("Desktop"))
        .build();
    let table = table_of(&window);

    let mut labels: Vec<&str> = Vec::new();
    let found = table.find(None, Some("downloads"), 20);
    labels.extend(found.iter().map(label));
    labels.sort_unstable();
    assert_eq!(labels, ["DOWNLOADS FOLDER", "Downloads", "Open downloads"]);

    let found = table.find(None, Some("DESKTOP"), 20);
    assert_eq!(found.len(), 1);
    assert_eq!(label(&found[0]), "Desktop");
}

#[test]
fn 搜不到返回空列表() {
    let table = table_of(&search_tree());
    assert!(table.find(None, Some("不存在的文字"), 20).is_empty());
    assert!(table.find(Some("AXSlider"), None, 20).is_empty());
}

#[test]
fn 搜索结果不超过上限且编号都在表里() {
    let table = table_of(&flat_window("项", 30, Duration::ZERO));
    let found = table.find(None, Some("项"), 5);
    assert_eq!(found.len(), 5);
    for element in &found {
        assert!(
            table.elements.contains(element),
            "搜到的元素必须原样来自编号表：{element:#?}"
        );
    }
}

// ---------- 非有限的位置：整个 frame 丢掉 ----------
//
// 实测系统「天气」的 AX 树里有 0×0 的 AXGroup，位置是 NaN 或 ±inf。原样装进 `Rect` 后
// `serde_json` 会把非有限浮点写成 `null`，插件反序列化整条 `app.state` 就失败了。
// 判定放在 `element_of`：它是真实 AX 树与测试替身共用的那一层，位置减窗口原点之后的值也在这里定稿。

/// 位置或尺寸含 NaN 的元素：frame 为 None，不能把 NaN 传给序列化。
#[test]
fn 位置含_nan_的元素不给_frame() {
    for (x, y, width, height) in [
        (f64::NAN, 260.0, 80.0, 30.0),
        (150.0, f64::NAN, 80.0, 30.0),
        (150.0, 260.0, f64::NAN, 30.0),
        (150.0, 260.0, 80.0, f64::NAN),
    ] {
        let window = window_node()
            .child(button("天气").frame(x, y, width, height))
            .build();
        let table = table_of(&window);
        assert_eq!(
            table.elements[0].frame, None,
            "非有限的位置或尺寸要把整个 frame 丢掉：({x}, {y}, {width}, {height})"
        );
    }
}

/// 位置或尺寸含 ±inf 的元素：同样丢掉 frame。
#[test]
fn 位置含无穷的元素不给_frame() {
    for (x, y, width, height) in [
        (f64::INFINITY, 260.0, 80.0, 30.0),
        (f64::NEG_INFINITY, 260.0, 80.0, 30.0),
        (150.0, f64::INFINITY, 80.0, 30.0),
        (150.0, 260.0, f64::NEG_INFINITY, 30.0),
        (150.0, 260.0, 80.0, f64::INFINITY),
    ] {
        let window = window_node()
            .child(button("天气").frame(x, y, width, height))
            .build();
        let table = table_of(&window);
        assert_eq!(
            table.elements[0].frame, None,
            "非有限的位置或尺寸要把整个 frame 丢掉：({x}, {y}, {width}, {height})"
        );
    }
}

/// 0×0 是合法矩形：位置与尺寸都有限时照常保留，不能被上面的规则误杀。
#[test]
fn 零尺寸但四个值都有限的元素保留_frame() {
    let window = window_node()
        .child(button("天气").frame(150.0, 260.0, 0.0, 0.0))
        .build();
    let table = table_of(&window);
    assert_eq!(
        table.elements[0].frame,
        Some(rect(50.0, 60.0, 0.0, 0.0)),
        "0×0 的元素照样有位置，不能当成取不到"
    );
}

/// 四个值都有限：frame 原样（位置换算成窗口内的点，数值不变）。
#[test]
fn 四个值都有限时_frame_原样保留() {
    let window = window_node()
        .child(button("天气").frame(150.0, 260.0, 80.0, 30.0))
        .build();
    let table = table_of(&window);
    assert_eq!(
        table.elements[0].frame,
        Some(rect(50.0, 60.0, 80.0, 30.0)),
        "有限的 frame 不该被改动"
    );
}
