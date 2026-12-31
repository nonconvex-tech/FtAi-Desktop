//! 附着在窗口上的模态弹窗（macOS 的 sheet，如企业微信的选人弹窗）：事件归谁收、弹窗排在编号表最前。
//!
//! 只测与平台无关的规则。写着弹窗窗口号的点击、滚轮真的被应用收下，键盘真的进了弹窗，都是实机项。

mod common;

use common::*;
use cu_helper::snapshot::{TraversalLimits, build_snapshot};
use cu_helper::system::{EventReceiver, event_receiver, innermost_sheet};
use cu_protocol::{Point, Truncation};
use std::time::Duration;

const LIMITS: TraversalLimits = TraversalLimits {
    max_nodes: 3_000,
    max_duration: Duration::from_secs(3),
};

fn at(x: f64, y: f64) -> Point {
    Point { x, y }
}

/// 主窗口里先是两个被挡住的按钮，弹窗在 AX 树里排在最后。
fn window_with_sheet(sheet: FakeNode) -> FakeNode {
    window_node()
        .child(button("提交").frame(150.0, 260.0, 80.0, 30.0))
        .child(button("取消申请").frame(250.0, 260.0, 80.0, 30.0))
        .node(sheet)
        .build()
}

fn titles(window: &FakeNode, limits: &TraversalLimits) -> Vec<String> {
    let table = build_snapshot(window, limits)
        .expect("窗口节点读得到")
        .table;
    table
        .elements
        .into_iter()
        .filter_map(|element| element.title)
        .collect()
}

#[test]
fn 落点在弹窗里归弹窗_弹窗外归窗口_被弹窗盖住的元素不投() {
    let sheet = rect(210.0, 158.0, 640.0, 560.0);
    for (point, in_sheet, expected) in [
        (at(300.0, 200.0), Some(true), EventReceiver::Sheet),
        // 按坐标点、没有元素：只看位置。
        (at(300.0, 200.0), None, EventReceiver::Sheet),
        (at(300.0, 200.0), Some(false), EventReceiver::Covered),
        (at(100.0, 100.0), None, EventReceiver::Window),
        (at(100.0, 100.0), Some(false), EventReceiver::Window),
    ] {
        assert_eq!(
            event_receiver(Some(&sheet), point, in_sheet),
            expected,
            "{point:?} {in_sheet:?}"
        );
    }
    assert_eq!(
        event_receiver(None, at(300.0, 200.0), Some(false)),
        EventReceiver::Window,
        "没有弹窗时一律归窗口"
    );
}

#[test]
fn 几层弹窗叠着时取最里层() {
    let inner = n("AXSheet").frame(300.0, 300.0, 200.0, 100.0).build();
    let outer = n("AXSheet")
        .frame(200.0, 250.0, 400.0, 300.0)
        .child(button("下一步"))
        .node(inner)
        .build();
    let (_, frame) = innermost_sheet(&window_with_sheet(outer)).expect("有弹窗");
    assert_eq!(frame, rect(300.0, 300.0, 200.0, 100.0));
    assert!(innermost_sheet(&window_node().child(button("提交")).build()).is_none());
}

#[test]
fn 弹窗的元素编在最前_窗口内容照旧跟在后面() {
    let sheet = n("AXSheet")
        .frame(200.0, 250.0, 400.0, 300.0)
        .child(button("搜索"))
        .child(button("确定"))
        .build();
    let window = window_with_sheet(sheet);
    assert_eq!(
        titles(&window, &LIMITS),
        ["搜索", "确定", "提交", "取消申请"]
    );
    // 读到上限时丢的是被挡住的内容，不是弹窗。
    let tight = TraversalLimits {
        max_nodes: 3,
        ..LIMITS
    };
    assert_eq!(titles(&window, &tight), ["搜索", "确定"]);
    assert_eq!(
        build_snapshot(&window, &tight).unwrap().table.truncated,
        Some(Truncation::NodeLimit)
    );
}

#[test]
fn 弹窗在编号表里占的那一段只含它自己的元素() {
    let sheet = n("AXSheet")
        .title("选择联系人")
        .frame(200.0, 250.0, 400.0, 300.0)
        .child(button("确定"))
        .build();
    let snapshot = build_snapshot(&window_with_sheet(sheet), &LIMITS).unwrap();
    let [range] = snapshot.sheets.as_slice() else {
        panic!("只有一个弹窗：{:?}", snapshot.sheets);
    };
    let inside: Vec<_> = snapshot.table.elements[range.clone()]
        .iter()
        .filter_map(|element| element.title.as_deref())
        .collect();
    assert_eq!(inside, ["选择联系人", "确定"]);
}
