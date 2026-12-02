//! `app.restoreWindow` 要等系统把窗口恢复完再判定。
//!
//! 真机上写完「取消最小化」后**立刻**回读，读到的还是「仍最小化」，但窗口其实在几十毫秒内
//! 就恢复了。现在的实现看了一眼就判定失败，调用方会以为恢复没做成。
//!
//! 假系统用 `restoring_after_reads` 模拟异步恢复：恢复之后的前 N 次回读仍然报「最小化」。

mod common;

use common::*;
use cu_helper::service::Service;
use cu_protocol::PeerCheck;
use serde_json::json;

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
