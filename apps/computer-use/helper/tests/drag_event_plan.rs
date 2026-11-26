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
fn 拖拽计划_首条按下_末条抬起_中间十次移动() {
    // 条数写死成 12：首条按下 + 10 次中途移动 + 结尾抬起。不引用实现里的 DRAG_STEPS，
    // 实现改了步数这里就该红。
    //
    // 10 次移动不是随便定的：应用判断「这是拖拽而不是点击」靠的就是收到多少个 MouseDragged，
    // 少一次就多一分被当成点击的可能。
    let plan = drag_event_plan(point(110.0, 220.0), point(400.0, 600.0));

    assert_eq!(
        plan.len(),
        12,
        "首条按下 + 10 次移动 + 末条抬起，计划应为 12 条：{plan:?}"
    );
    // 首条：按下，落在起点。
    assert_eq!(plan[0].0, point(110.0, 220.0), "首条必须在起点：{plan:?}");
    assert!(plan[0].1, "首条必须是按下：{plan:?}");
    // 末条：抬起，落在终点。这是核心：少一条抬起就会在真机上留下按住。
    assert_eq!(
        plan[plan.len() - 1].0,
        point(400.0, 600.0),
        "末条必须在终点：{plan:?}"
    );
    assert!(
        !plan[plan.len() - 1].1,
        "末条必须是抬起（false 表示不按下）：{plan:?}"
    );
    // 中间不许再有按下：按住状态只该出现在第一条。
    assert!(
        plan[1..plan.len() - 1]
            .iter()
            .all(|(_, pressed, _)| !*pressed),
        "除了首条，其余都该是移动或抬起：{plan:?}"
    );
}

#[test]
fn 拖拽计划_时间偏移从零起_每步十六毫秒() {
    // 偏移单位是微秒：16ms = 16000。相邻差写死成 16000，不引用实现常量。
    let plan = drag_event_plan(point(0.0, 0.0), point(100.0, 200.0));

    let offsets: Vec<u64> = plan.iter().map(|(_, _, offset)| *offset).collect();
    assert_eq!(
        offsets,
        vec![
            0, 16_000, 32_000, 48_000, 64_000, 80_000, 96_000, 112_000, 128_000, 144_000, 160_000,
            176_000
        ],
        "时间偏移要从 0 起、每步 16ms 严格递增：{offsets:?}"
    );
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

#[test]
fn 拖拽计划_起止相同时仍然是按下到抬起() {
    // 原地拖拽：没有位移也要有按下与抬起，否则真机上会卡住按住状态。
    let at = point(130.0, 240.0);
    let plan = drag_event_plan(at, at);

    assert_eq!(plan.len(), 12, "原地拖拽的条数不变：{plan:?}");
    assert!(plan[0].1, "首条仍要按下：{plan:?}");
    assert!(!plan[plan.len() - 1].1, "末条仍要抬起：{plan:?}");
    assert!(
        plan.iter().all(|(position, _, _)| *position == at),
        "原地拖拽每一步都停在同一处：{plan:?}"
    );
}
