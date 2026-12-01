//! `app.restoreWindow` 要等系统把窗口恢复完再判定。
//!
//! 真机上写完「取消最小化」后**立刻**回读，读到的还是「仍最小化」，但窗口其实在几十毫秒内
//! 就恢复了。现在的实现看了一眼就判定失败，调用方会以为恢复没做成。
//!
//! 假系统用 `restoring_after_reads` 模拟异步恢复：恢复之后的前 N 次回读仍然报「最小化」。

mod common;

use common::*;
use cu_helper::config::Limits;
use cu_helper::service::Service;
use cu_protocol::{AppStateResult, PeerCheck};
use serde_json::json;
use std::time::{Duration, Instant};

/// 一个最小化中的文本编辑窗口。
fn minimized_textedit() -> FakeSystem {
    let mut textedit = textedit();
    textedit.windows[0].info.minimized = true;
    FakeSystem::new().with_app(textedit)
}

fn restore(service: &Service<FakeSystem>) -> serde_json::Value {
    call(
        service,
        "app.restoreWindow",
        Some(json!({ "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW })),
    )
}

#[test]
fn 恢复是异步的_第一次回读仍最小化时不算失败() {
    // 恢复之后第一次回读还是最小化，第二次才是已恢复：真机就是这个节奏。
    let system = minimized_textedit().restoring_after_reads(1);
    let restored = system.restored_windows.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let reply = restore(&service);
    assert!(
        reply.get("error").is_none(),
        "窗口其实已经在恢复，不能报内部错误：{reply}"
    );
    assert_eq!(reply["result"], json!({}), "这个方法没有返回体");
    assert!(
        restored.lock().unwrap().contains(&DOC_WINDOW),
        "至少要真的去取消最小化"
    );
}

#[test]
fn 等恢复时每轮只问这个窗口_不反复枚举全部窗口() {
    // 为什么需要这条：恢复慢的时候 `wait_restored` 每 50 毫秒问一次。用 `windows(pid)`
    // 问一次就要枚举这个应用的全部窗口（真机上 CGWindowListCopyWindowInfo 扫的是整个系统），
    // 几十上百轮压在同一条串行队列上，别的连接的请求全排在后面。
    // 每轮只需要知道「这个窗口还最小化吗」，窗口列表不必反复读。
    let system = minimized_textedit().restoring_after_reads(3);
    let windows_calls = system.windows_calls.clone();
    let minimized_calls = system.window_minimized_calls.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let reply = restore(&service);
    assert!(
        reply.get("error").is_none(),
        "窗口会恢复，不能报失败：{reply}"
    );
    let minimized_count = *minimized_calls.lock().unwrap();
    let windows_count = *windows_calls.lock().unwrap();
    assert!(
        minimized_count >= 2,
        "每轮要问的是这个窗口的最小化状态，实际只问了 {minimized_count} 次"
    );
    assert!(
        windows_count <= 1,
        "等待期间不许反复枚举全部窗口，`windows` 被调了 {windows_count} 次"
    );
}

#[test]
fn 守卫_一直读不到已恢复_到请求截止时照常报错() {
    // 窗口永远恢复不了：不能无限等下去，也不能把「仍最小化」当成功。
    let system = minimized_textedit().restoring_after_reads(usize::MAX);
    let limits = Limits {
        request_timeout: Duration::from_secs(1),
        ..test_limits()
    };
    let service = Service::new(system, limits, PeerCheck::SameUser);

    let started = Instant::now();
    let reply = restore(&service);
    let elapsed = started.elapsed();

    // 锁死「到期按超时报」：任何错误都算通过的话，退化成内部错误或权限错误也发现不了。
    assert_eq!(
        business_code(&reply),
        "timeout",
        "一直是最小化就必须按超时报，不能报成功、也不能混成别的错误：{reply}"
    );
    assert!(
        elapsed < Duration::from_secs(5),
        "要围着请求截止回，不能一直等下去：{elapsed:?}"
    );
}

#[test]
fn 守卫_恢复超时也作废编号表_后续动作报_stale_element() {
    // 为什么需要这条：超时意味着窗口状态不可知（系统一直没把窗口恢复出来）。
    // 别的写动作都经 `tables.after_action` 作废表，
    // 只有 `restoreWindow` 成功时才作废、超时时漏了。漏了之后拿旧编号还能动作，失败却报成 window_unavailable，
    // 模型会以为「窗口没了」，而不是「编号过期了、重读 app.state」。
    let system = minimized_textedit().restoring_after_reads(usize::MAX);
    let limits = Limits {
        request_timeout: Duration::from_secs(1),
        ..test_limits()
    };
    let service = Service::new(system, limits, PeerCheck::SameUser);

    // 先读编号表：超时要作废的是这张表。
    let state: AppStateResult = result_of(&call(
        &service,
        "app.state",
        Some(json!({ "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW })),
    ));
    let index = state.elements[0].index;

    let reply = restore(&service);
    assert_eq!(business_code(&reply), "timeout", "{reply}");

    // 超时之后拿同一个编号发动作：表还在，但编号一律不可信。
    let reply = call(
        &service,
        "app.click",
        Some(json!({
            "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW, "element": index
        })),
    );
    assert_eq!(
        business_code(&reply),
        "stale_element",
        "恢复超时后编号不可信，要报过期而不是窗口不可用：{reply}"
    );
}

#[test]
fn 守卫_窗口不存在时照旧报_window_unavailable() {
    // 既有的行为：窗口号对不上时什么都不做。
    let system = FakeSystem::new().with_app(textedit());
    let restored = system.restored_windows.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let reply = call(
        &service,
        "app.restoreWindow",
        Some(json!({ "bundle_id": TEXTEDIT, "window_id": 99 })),
    );
    assert_eq!(business_code(&reply), "window_unavailable", "{reply}");
    assert!(
        restored.lock().unwrap().is_empty(),
        "不存在的窗口什么都没做"
    );
}

// ---------- 单查看不到最小化的窗口 ----------
//
// 实机上按窗口号只查一个窗口时，最小化的窗口拿不到（在 macOS 15.3.1 上一条都不回），
// 查全部窗口才有它。等恢复每轮先单查，单查为空要退回全量再判；不退回就会把「还在恢复」
// 「一直没恢复」都当成「窗口没了」。替身用 `blind_single_window` 模拟这个现象。

#[test]
fn 单查看不到最小化的窗口时退回全量_照样等到恢复完() {
    // 恢复之后前两次回读仍是最小化：第一轮单查看不到它，只有退回全量才知道它还在、还没恢复。
    let system = minimized_textedit()
        .restoring_after_reads(2)
        .blind_single_window();
    let windows_calls = system.windows_calls.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let reply = restore(&service);
    assert!(
        reply.get("error").is_none(),
        "单查看不到最小化的窗口时不能当成窗口没了：{reply}"
    );
    assert!(
        *windows_calls.lock().unwrap() > 0,
        "单查为空时必须真的退回全量"
    );
}

#[test]
fn 单查看不到且一直没恢复_到截止报超时而不是窗口没了() {
    let system = minimized_textedit()
        .restoring_after_reads(usize::MAX)
        .blind_single_window();
    let limits = Limits {
        request_timeout: Duration::from_secs(1),
        ..test_limits()
    };
    let service = Service::new(system, limits, PeerCheck::SameUser);

    let reply = restore(&service);
    assert_eq!(
        business_code(&reply),
        "timeout",
        "窗口还在、只是一直最小化，要按超时报：{reply}"
    );
}
