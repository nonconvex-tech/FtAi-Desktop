//! 滚动条没有 subrole 时，靠几何判断方向。
//!
//! 真机上访达把滚动条报成 `role = "AXScrollBar"`、`subrole = null`（没有 `AXVerticalScrollBar`
//! 这个子角色），于是「滚动动作被拒 → 改写滚动条位置」的退路永远找不到滚动条。修法是：
//! 没有 subrole 的 `AXScrollBar` 也认，方向按几何判断（`h > w` 竖直、`w > h` 水平），
//! 原有按子角色匹配的路径保留。
//!
//! 只锁语义：写进去的是数字、方向对（变大 / 变小）、落在 `[0.0, 1.0]`、选中的是对应那一根。
//! 每步的具体增量不锁（`amount` 的语义是「步数」，每步为可滚范围的 1/10）。
//!
//! 假树的 `NodeBuilder` 不调 `.subrole(...)` 时，`subrole` 就是 `null`：无子角色的场景不写那句。

mod common;

use common::*;
use cu_helper::service::Service;
use cu_helper::system::AxError;
use cu_protocol::{ActionReport, AppStateResult};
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

/// 真机上滚动条的报法：`role = "AXScrollBar"`、`subrole = null`，只有几何能看出方向。
/// `width`/`height` 与屏幕坐标系无关，判方向只看宽高。
fn bar_without_subrole(value: &str, width: f64, height: f64) -> FakeNode {
    n("AXScrollBar")
        .value(value)
        .settable()
        .frame(903.0, 260.0, width, height)
        .build()
}

/// 竖直滚动条（访达真机的 `18 × 358`），没有 subrole。
fn vertical_bar_without_subrole(value: &str) -> FakeNode {
    bar_without_subrole(value, 18.0, 358.0)
}

/// 水平滚动条（`358 × 18`，宽大于高），没有 subrole。
fn horizontal_bar_without_subrole(value: &str) -> FakeNode {
    bar_without_subrole(value, 358.0, 18.0)
}

/// 一个滚动区域，下面挂 `bar`。区域的动作一律被拒（`-25205`）：真机上就是这样。
fn area_with_rejected_action(bar: FakeNode) -> FakeNode {
    n("AXScrollArea")
        .actions(&SCROLL_ACTIONS)
        .frame(150.0, 260.0, 776.0, 384.0)
        .node(bar)
        .action_fails(AxError::Other(-25205))
        .build()
}

fn service_of(tree: FakeNode) -> Service<FakeSystem> {
    service(FakeSystem::new().with_app(app(
        TEXTEDIT,
        "文本编辑",
        501,
        vec![window(DOC_WINDOW, true, tree)],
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

/// 最后一次写进滚动条的数字；一次都没写就让测试失败。
fn last_written(bar: &FakeNode) -> f64 {
    let written = bar.written_numbers();
    *written
        .last()
        .unwrap_or_else(|| panic!("应当写一次滚动条位置（数字），实际一次都没写：{written:?}"))
}

#[test]
fn 无子角色的竖直滚动条_向下滚_成功且值变大() {
    let bar = vertical_bar_without_subrole("0.2");
    let service = service_of(
        window_node()
            .node(area_with_rejected_action(bar.clone()))
            .build(),
    );
    let area = index_of(&state_of(&service), "AXScrollArea");

    let reply = scroll(&service, area, "down");
    assert!(
        reply.get("error").is_none(),
        "访达的滚动条没有 subrole，按几何认出是竖直条后这条路应当成功：{reply}"
    );
    let report: ActionReport = result_of(&reply);
    assert!(
        report.confirmed,
        "滚动条的值确实变大了，核对应当为真：{report:?}"
    );

    let last = last_written(&bar);
    assert!(last > 0.2, "向下滚，滚动条的值要变大：{last}");
    assert!(last <= 1.0, "滚动条的值不能超过 1.0：{last}");
}

#[test]
fn 无子角色的竖直滚动条_向上滚_成功且值变小() {
    let bar = vertical_bar_without_subrole("0.5");
    let service = service_of(
        window_node()
            .node(area_with_rejected_action(bar.clone()))
            .build(),
    );
    let area = index_of(&state_of(&service), "AXScrollArea");

    let reply = scroll(&service, area, "up");
    assert!(reply.get("error").is_none(), "应当成功：{reply}");
    let report: ActionReport = result_of(&reply);
    assert!(report.confirmed, "值变小了，核对应当为真：{report:?}");

    let last = last_written(&bar);
    assert!(last < 0.5, "向上滚，滚动条的值要变小：{last}");
    assert!(last >= 0.0, "滚动条的值不能小于 0.0：{last}");
}

#[test]
fn 无子角色的水平滚动条_向右滚_成功且值变大() {
    // 宽大于高才是水平条：方向靠几何判，不靠有没有子角色。
    let bar = horizontal_bar_without_subrole("0.2");
    let service = service_of(
        window_node()
            .node(area_with_rejected_action(bar.clone()))
            .build(),
    );
    let area = index_of(&state_of(&service), "AXScrollArea");

    let reply = scroll(&service, area, "right");
    assert!(
        reply.get("error").is_none(),
        "几何是宽大于高，这是水平条，向右滚应当成功：{reply}"
    );
    let report: ActionReport = result_of(&reply);
    assert!(report.confirmed, "值变大了，核对应当为真：{report:?}");

    let last = last_written(&bar);
    assert!(last > 0.2, "向右滚，滚动条的值要变大：{last}");
    assert!(last <= 1.0, "滚动条的值不能超过 1.0：{last}");
}

#[test]
fn 守卫_无子角色的竖直条_方向不能认错() {
    // 只挂一根竖直条，向下滚。若实现把这根条当成水平条，就会「找不到竖直滚动条」而失败，
    // 所以「成功」这件事本身就在锁方向判断，不需要再去比对另一根条。
    let bar = vertical_bar_without_subrole("0.3");
    let service = service_of(
        window_node()
            .node(area_with_rejected_action(bar.clone()))
            .build(),
    );
    let area = index_of(&state_of(&service), "AXScrollArea");

    let reply = scroll(&service, area, "down");
    assert!(
        reply.get("error").is_none(),
        "竖向几何的条要能被当成竖直滚动条，不该因为「认不出方向」失败：{reply}"
    );
    let report: ActionReport = result_of(&reply);
    assert!(report.confirmed, "值变大了，核对应当为真：{report:?}");

    let last = last_written(&bar);
    assert!(
        (0.0..=1.0).contains(&last) && last > 0.3,
        "写进去的是 [0, 1] 里的数字且比原来的大：{last}"
    );
}

#[test]
fn 守卫_竖直条与水平条并存_各写各的那一根() {
    // 两根条都没有 subrole，只能靠几何区分。串了就是写到了另一根上。
    let vertical = vertical_bar_without_subrole("0.2");
    let horizontal = horizontal_bar_without_subrole("0.4");
    let area = n("AXScrollArea")
        .actions(&SCROLL_ACTIONS)
        .frame(150.0, 260.0, 776.0, 384.0)
        .node(vertical.clone())
        .node(horizontal.clone())
        .action_fails(AxError::Other(-25205))
        .build();
    let service = service_of(window_node().node(area).build());
    let area_index = index_of(&state_of(&service), "AXScrollArea");

    // 向下滚：只许写竖的那根。
    let reply = scroll(&service, area_index, "down");
    assert!(reply.get("error").is_none(), "向下滚应当成功：{reply}");
    let vertical_writes = vertical.written_numbers();
    assert!(
        vertical_writes.last().is_some_and(|value| *value > 0.2),
        "向下滚要写竖直条：{vertical_writes:?}"
    );
    assert!(
        horizontal.written_numbers().is_empty(),
        "向下滚不许碰水平条：{:?}",
        horizontal.written_numbers()
    );
    let vertical_writes_after_down = vertical_writes.len();

    // 向右滚：只许写横的那根，竖直条不能再被写一次。
    // 动作成功会作废这个窗口的编号表（既有语义），所以先重读一遍再拿编号。
    let area_index = index_of(&state_of(&service), "AXScrollArea");
    let reply = scroll(&service, area_index, "right");
    assert!(reply.get("error").is_none(), "向右滚应当成功：{reply}");
    let horizontal_writes = horizontal.written_numbers();
    assert!(
        horizontal_writes.last().is_some_and(|value| *value > 0.4),
        "向右滚要写水平条：{horizontal_writes:?}"
    );
    assert_eq!(
        vertical.written_numbers().len(),
        vertical_writes_after_down,
        "向右滚不许再写竖直条：{:?}",
        vertical.written_numbers()
    );
}

#[test]
fn 守卫_无子角色的正方形滚动条_判不出方向按没有滚动条处理() {
    // 宽高相等时几何给不出方向。不许瞎猜成竖直或水平，按「没有可用的滚动条」处理：
    // 退到后台滚轮（以前报 needs_foreground）。
    let bar = bar_without_subrole("0.2", 18.0, 18.0);
    let service = service_of(
        window_node()
            .node(area_with_rejected_action(bar.clone()))
            .build(),
    );
    let area = index_of(&state_of(&service), "AXScrollArea");

    let reply = scroll(&service, area, "down");
    assert_eq!(
        reply["result"]["method"], "raw_event",
        "判不出方向就当没有滚动条，不许瞎猜：{reply}"
    );
    assert!(
        bar.written_numbers().is_empty(),
        "判不出方向时不许写这根条的任意方向：{:?}",
        bar.written_numbers()
    );
}
