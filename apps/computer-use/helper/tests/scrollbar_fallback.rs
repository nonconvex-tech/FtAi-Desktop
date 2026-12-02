//! 滚动只写滚动条，不碰 AX 滚动动作。
//!
//! 真机上 `AXScrollDownByPage` 一类动作会「假失败」——回 `-25205`（属性不支持）而内容
//! 其实动了一点，副作用还会把这个方向的滚动条值重置成 0，之后再写条只能从 0 起算。
//! 所以滚动不调动作，直接写滚动条；没有滚动条就退到后台滚轮（以前报
//! `needs_foreground`）。Codex 与 Claude 也都是合成滚轮事件，不写条也不用 AX 动作。
//!
//! 滚动条的值是 `0.0`～`1.0` 的浮点数：测试锁的是「写的是数字」「方向对」「到边界不算错」，
//! 每步的具体增量不锁（`amount` 的语义是「步数」，每步为可滚范围的 1/10）。

mod common;

use common::*;
use cu_helper::service::Service;
use cu_helper::system::AxError;
use cu_protocol::{ActionMethod, ActionReport, AppStateResult};
use serde_json::{Value, json};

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

/// 一个竖直滚动区域，下面挂一根当前值 `bar_value` 的竖直滚动条。
/// 返回（滚动区域的构造器，滚动条句柄）：测试要在区域上配「动作被拒」，还要事后看滚动条写了什么。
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

fn scroll(service: &Service<FakeSystem>, element: u32, direction: &str) -> Value {
    call(
        service,
        "app.scroll",
        Some(json!({
            "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW,
            "element": element, "direction": direction
        })),
    )
}

#[test]
fn 滚动动作被拒_向上滚改走滚动条_值变小() {
    let (area, bar) = vertical_area("0.5");
    let area = area.action_fails(AxError::Other(-25205)).build();
    let service = service_of(window_node().node(area).build());
    let index = index_of(&state_of(&service), "AXScrollArea");

    let reply = scroll(&service, index, "up");
    assert!(reply.get("error").is_none(), "应当成功：{reply}");
    let written = bar.written_numbers();
    let last = written
        .last()
        .unwrap_or_else(|| panic!("应当写一次滚动条位置，实际一次都没写：{written:?}"));
    assert!(*last < 0.5, "向上滚，滚动条的值要变小：{written:?}");
    assert!(*last >= 0.0, "滚动条的值不能小于 0.0：{written:?}");
}

#[test]
fn 连滚三次_每次的起点是上一次回读到的值() {
    // 原来的故障：AX 滚动动作的副作用把条值重置成 0，于是第一次之后内容不再动，
    // 回报却是「核对通过」。这里连滚三次，每次都要从回读到的值接着往下写。
    //
    // 增量由实现决定，所以只断言「后一次 > 前一次」，不写死 0.3 / 0.4 这种具体数字。
    let (area, bar) = vertical_area("0.2");
    let service = service_of(window_node().node(area.build()).build());

    let mut previous = 0.2;
    for round in 1..=3 {
        // 动作成功会作废这个窗口的编号表，每次都要重读一遍再拿编号。
        let index = index_of(&state_of(&service), "AXScrollArea");

        let reply = scroll(&service, index, "down");
        assert!(
            reply.get("error").is_none(),
            "第 {round} 次滚动应当成功：{reply}"
        );
        let report: ActionReport = result_of(&reply);
        assert_eq!(
            report.method,
            ActionMethod::AxValue,
            "第 {round} 次滚动不调 AX 动作，实际是写 AXValue：{report:?}"
        );
        assert!(
            report.confirmed,
            "第 {round} 次滚动后回读到条值变了，核对应当为真：{report:?}"
        );

        let written = bar.written_numbers();
        let last = *written.last().unwrap_or_else(|| {
            panic!("第 {round} 次应当写一次滚动条位置，实际一次都没写：{written:?}")
        });
        assert!(
            last > previous,
            "第 {round} 次的起点必须是上一次回读到的 {previous}，不能被重置成 0：{written:?}"
        );
        assert!(last <= 1.0, "第 {round} 次不能把滚动条写过界：{written:?}");
        previous = last;
    }

    assert_eq!(
        bar.written_numbers().len(),
        3,
        "三次滚动各写一次：{:?}",
        bar.written_numbers()
    );
}
