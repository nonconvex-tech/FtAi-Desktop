//! 会话模型不可用时的调度与立即运行行为：
//! - 重复任务到点跳过投递（不建运行会话、不写发送记录），保持 active 并推进到下一次触发时刻；
//! - 一次性任务到点跳过投递，保持 active 与原定时间不变，等模型恢复可用后被唤醒再投递；
//! - 手动立即运行返回 `model_unavailable` 拒绝投递。
mod support;

use serde_json::json;
use support::{FakeSessions, TestClock, advance, catalog_json, open, settle};

#[tokio::test(start_paused = true)]
async fn skips_due_delivery_and_rejects_manual_trigger_when_model_is_unavailable() {
    let home = tempfile::tempdir().unwrap();
    let clock = TestClock::at("2026-09-16T00:00:00.000Z");
    let sessions = FakeSessions::new();
    let schedule = open(home.path(), clock.clone(), sessions.clone());
    settle().await;

    let recurring = schedule
        .create(
            "s1",
            &json!({
                "title": "巡检",
                "prompt": "检查指标",
                "every_seconds": 60,
                "new_chat_per_run": true,
            }),
        )
        .await
        .unwrap();
    let once = schedule
        .create(
            "s2",
            &json!({
                "title": "单次提醒",
                "prompt": "发总结",
                "after_seconds": 30,
            }),
        )
        .await
        .unwrap();

    // 切换账号后两个会话的模型都不可用
    sessions.set_model_available("s1", false);
    sessions.set_model_available("s2", false);

    // 手动立即运行被拒绝（model_unavailable），不投递
    let triggered = json!(schedule.trigger("s1", &recurring.id).await.unwrap());
    assert_eq!(
        triggered,
        json!({ "id": recurring.id, "code": "model_unavailable" })
    );
    assert!(sessions.delivered().is_empty());

    // 推进 30 秒：一次性任务到期但模型不可用 -> 不投递，仍保持 active
    advance(30_000).await;
    assert!(sessions.delivered().is_empty());
    let rows = catalog_json(&schedule);
    let once_row = rows.iter().find(|r| r["id"] == once.id).unwrap();
    assert_eq!(once_row["status"], "active");
    assert!(once_row.get("lastDelivery").is_none());

    // 再推进 30 秒（共 60 秒）：重复任务到期但模型不可用 -> 不投递、不写发送记录，但推进到下一次（00:02:00）
    advance(30_000).await;
    assert!(sessions.delivered().is_empty());
    let rows = catalog_json(&schedule);
    let rec_row = rows.iter().find(|r| r["id"] == recurring.id).unwrap();
    assert_eq!(rec_row["status"], "active");
    assert_eq!(rec_row["scheduledAt"], "2026-09-16T00:02:00.000Z");
    assert!(rec_row.get("lastDelivery").is_none());

    // 用户切回原账号或更换为可用模型并唤醒调度器：过点的一次性任务立即补投并结束，重复任务到下一点正常投递
    sessions.set_model_available("s1", true);
    sessions.set_model_available("s2", true);
    schedule.wake_scheduler();
    settle().await;
    assert_eq!(sessions.delivered().len(), 1);
    assert_eq!(sessions.delivered()[0].session_id, "s2");
    let rows = catalog_json(&schedule);
    assert_eq!(
        rows.iter().find(|r| r["id"] == once.id).unwrap()["status"],
        "inactive"
    );

    // 手动立即运行恢复正常
    let ok = json!(schedule.trigger("s1", &recurring.id).await.unwrap());
    assert_eq!(ok, json!({ "id": recurring.id, "delivered": true }));
    assert_eq!(sessions.delivered().len(), 2);

    // 推进到 00:02:00，重复任务正常按时投递
    advance(60_000).await;
    assert_eq!(sessions.delivered().len(), 3);
}
