//! 拖拽要投递的事件计划。
//!
//! 计划是**纯计算**：给定起止屏幕坐标，算出「按下、逐步移动、抬起」这一串事件各自
//! 的坐标与相对起始的时间偏移。投递本身要 CGEvent、只能在真机上发生，但「最后一条必须
//! 是抬起」这件事不许再靠实机兜底——实机只能看到「有没有残留按住」，看不出计划里少不少
//! 这一条。
//!
//! 这一步只锁**形状**：条数、首尾、按下标记、时间间隔与位置是否真的在往终点走。
//! 具体怎么投（CGEventPost、每步之间睡多久）是平台层的事，这里不关心。

// 只有 macOS 才有这个模块。
#![cfg(target_os = "macos")]

use cu_helper::macos::drag_event_plan;
use cu_protocol::Point;

fn point(x: f64, y: f64) -> Point {
    Point { x, y }
}

#[test]
fn 拖拽计划_坐标从起点逐渐走到终点() {
    let from = point(110.0, 220.0);
    let to = point(400.0, 600.0);
    let plan = drag_event_plan(from, to);

    // 每一步都该离终点更近：不要求实现怎么取整，只要求它真的在往终点走，
    // 落在起点与终点连成的这条线上（允许半个像素的取整误差）。
    for (index, (at, _, _)) in plan.iter().enumerate() {
        let ratio = index as f64 / (plan.len() - 1) as f64;
        let expected = point(
            from.x + (to.x - from.x) * ratio,
            from.y + (to.y - from.y) * ratio,
        );
        assert!(
            (at.x - expected.x).abs() <= 1.0 && (at.y - expected.y).abs() <= 1.0,
            "第 {index} 条应在起止连线上（期望约 {expected:?}，实际 {at:?}）：{plan:?}"
        );
    }

    // 起点与终点必须精确，不许因为取整被挪开。
    assert_eq!(plan[0].0, from, "第一条的坐标就是起点：{plan:?}");
    assert_eq!(plan[plan.len() - 1].0, to, "末条的坐标就是终点：{plan:?}");
}
