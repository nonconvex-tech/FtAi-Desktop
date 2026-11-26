//! 宿主没有客户端时暂停投递（`runtime::run`、`Schedule::skip_missed`，宿主的分级见 `ftai_ext::presence`）：第一次有人连上之前
//! 不投；客户端都走了之后到期的不投；有人连上时，错过的重复任务不补投、从现在重新算下次，过点的一次性任务立即投递。
mod support;

use std::sync::Arc;

use ftai_ext::presence::{Presence, Tier};
use ftai_plugin_schedule::runtime;
use ftai_plugin_schedule::service::Schedule;
use ftai_plugin_schedule::store::Store;
use serde_json::json;
use support::{FakeSessions, RETENTION, TestClock, advance, settle, storages};

const START: &str = "2026-09-16T00:00:00.000Z";
const MINUTE: u64 = 60_000;

#[tokio::test(start_paused = true)]
async fn deliveries_wait_for_a_client_and_skip_missed_recurring_runs() {
    let home = tempfile::tempdir().unwrap();
    let sessions = FakeSessions::new();
    let presence = Arc::new(Presence::new());
    let store = Store::open(&storages(home.path())).unwrap();
    let schedule = Arc::new(Schedule::new(
        store,
        RETENTION,
        TestClock::at(START),
        sessions.clone(),
    ));
    tokio::spawn(runtime::run(
        Arc::downgrade(&schedule),
        presence.subscribe(),
    ));
    for request in [
        json!({ "prompt": "once", "after_seconds": 60, "title": "Once" }),
        json!({ "prompt": "every", "every_seconds": 600, "title": "Every" }),
    ] {
        schedule.create("s", &request).await.unwrap();
    }
    // 宿主刚起来、还没有客户端：一次性任务到期了也不投
    advance(2 * MINUTE).await;
    assert!(sessions.texts().is_empty());
    // 有人连上：投出到期的一次性任务；重复任务还没到期
    presence.set(Tier::Attended);
    settle().await;
    let texts = sessions.texts();
    assert_eq!(texts.len(), 1, "{texts:?}");
    assert!(texts[0].contains("once"), "{texts:?}");
    // 客户端都走了：重复任务到期了三次，一次都不投
    presence.set(Tier::Idle);
    settle().await;
    advance(30 * MINUTE).await;
    assert_eq!(sessions.texts().len(), 1);
    // 再有人连上：错过的不补投，下次从现在算起十分钟
    presence.set(Tier::Attended);
    settle().await;
    assert_eq!(sessions.texts().len(), 1);
    advance(9 * MINUTE).await;
    assert_eq!(sessions.texts().len(), 1);
    advance(MINUTE).await;
    let texts = sessions.texts();
    assert_eq!(texts.len(), 2, "{texts:?}");
    assert!(texts[1].contains("every"), "{texts:?}");
}

/// 客户端走了之后、再连上之前过点的一次性任务，连上时立即投递。
#[tokio::test(start_paused = true)]
async fn a_one_off_due_while_paused_is_delivered_on_resume() {
    let home = tempfile::tempdir().unwrap();
    let sessions = FakeSessions::new();
    let presence = Arc::new(Presence::new());
    presence.set(Tier::Attended);
    let store = Store::open(&storages(home.path())).unwrap();
    let schedule = Arc::new(Schedule::new(
        store,
        RETENTION,
        TestClock::at(START),
        sessions.clone(),
    ));
    tokio::spawn(runtime::run(
        Arc::downgrade(&schedule),
        presence.subscribe(),
    ));
    schedule
        .create(
            "s",
            &json!({ "prompt": "later", "after_seconds": 600, "title": "Later" }),
        )
        .await
        .unwrap();
    settle().await;
    presence.set(Tier::Draining);
    settle().await;
    advance(20 * MINUTE).await;
    assert!(sessions.texts().is_empty());
    presence.set(Tier::Attended);
    settle().await;
    let texts = sessions.texts();
    assert_eq!(texts.len(), 1, "{texts:?}");
    assert!(texts[0].contains("later"), "{texts:?}");
}
