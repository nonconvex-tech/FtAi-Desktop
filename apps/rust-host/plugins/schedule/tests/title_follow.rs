//! 界面新建时没起名的任务跟随会话标题：模型起的标题改任务名且只跟一次；用户改了会话名、或在编辑里改了任务名之后不再跟。
mod support;

use ftai_plugin_schedule::service::Schedule;
use ftai_plugin_schedule::types::ScheduleCreateTaskRequest;
use serde_json::{Value, json};
use support::{FakeSessions, TestClock, open};

async fn create(schedule: &Schedule, session: &str, follow: bool) -> Value {
    let request: ScheduleCreateTaskRequest = serde_json::from_value(json!({
        "sessionId": session, "title": "占位", "prompt": "Check", "every_seconds": 300,
        "titleFromChat": follow,
    }))
    .unwrap();
    json!(schedule.create_task(&request).await.unwrap())["record"].clone()
}

fn title(schedule: &Schedule, session: &str) -> String {
    schedule.list(session).unwrap()[0].title.clone()
}

#[tokio::test(start_paused = true)]
async fn untitled_tasks_take_the_first_model_title_once() {
    let home = tempfile::tempdir().unwrap();
    let schedule = open(
        home.path(),
        TestClock::at("2026-09-16T00:00:00.000Z"),
        FakeSessions::new(),
    );

    create(&schedule, "a", true).await;
    schedule
        .follow_chat_title("a", "查看 UTC 时间", true)
        .await
        .unwrap();
    assert_eq!(title(&schedule, "a"), "查看 UTC 时间");
    // 只跟一次
    schedule
        .follow_chat_title("a", "别的标题", true)
        .await
        .unwrap();
    assert_eq!(title(&schedule, "a"), "查看 UTC 时间");

    // 用户先改了会话名：不再跟
    create(&schedule, "b", true).await;
    schedule
        .follow_chat_title("b", "用户起的", false)
        .await
        .unwrap();
    schedule
        .follow_chat_title("b", "模型起的", true)
        .await
        .unwrap();
    assert_eq!(title(&schedule, "b"), "占位");

    // 没要求跟随的不动
    create(&schedule, "c", false).await;
    schedule
        .follow_chat_title("c", "模型起的", true)
        .await
        .unwrap();
    assert_eq!(title(&schedule, "c"), "占位");

    // 名字已经被改过（不是占位）的不动
    let record = create(&schedule, "d", true).await;
    let update = serde_json::from_value(json!({
        "sessionId": "d", "id": record["id"], "expected": record, "title": "我改的",
    }))
    .unwrap();
    schedule.update_task(&update).await.unwrap();
    schedule
        .follow_chat_title("d", "模型起的", true)
        .await
        .unwrap();
    assert_eq!(title(&schedule, "d"), "我改的");
}
