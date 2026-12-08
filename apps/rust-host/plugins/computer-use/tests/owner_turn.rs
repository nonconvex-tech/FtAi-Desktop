//! 取锁报忙时核对占用方那一轮：判定函数按占用方会话的事件与驱动的状况给出「还在跑 / 已经结束 / 用户已停止」；
//! 占用表按核对结果处置——已经结束按那一轮放掉，用户已停止照托盘「停止」处理，还在跑照常报忙；
//! 回收时按核对结果与事件决定要不要一并收起占用方那一轮在画中画里的卡片与操控光标。

use std::cell::Cell;

use ftai_plugin_computer_use::occupancy::{
    Busy, CallRefusal, Occupancy, OwnerRun, OwnerTurn, owner_turn_state, retires_views,
};
use serde_json::{Value, json};

const APP: &str = "com.apple.TextEdit";
const NAME: &str = "文本编辑";
/// 文本编辑的两个窗口。
const W1: u32 = 101;
const W2: u32 = 102;

const NOTES: &str = "com.apple.Notes";
const NOTES_NAME: &str = "备忘录";

/// 驱动在跑、没请求取消。
const RUNNING: OwnerRun = OwnerRun {
    running: true,
    cancel_requested: false,
};
/// 驱动在跑、已请求取消（用户点了停止，驱动还没退出）。
const CANCELLING: OwnerRun = OwnerRun {
    running: true,
    cancel_requested: true,
};
/// 会话在内存里、没有驱动在跑。
const IDLE: OwnerRun = OwnerRun {
    running: false,
    cancel_requested: false,
};

fn turn_start(turn: u64) -> Value {
    json!({ "type": "turn/start", "data": { "turn": turn } })
}

fn turn_end(turn: u64) -> Value {
    json!({ "type": "turn/end", "data": { "turn": turn, "reason": { "kind": "completed" } } })
}

/// 夹在一轮中间的别的事件。
fn step_start(turn: u64) -> Value {
    json!({ "type": "step/start", "data": { "turn": turn, "step": 1 } })
}

fn user_message() -> Value {
    json!({ "type": "user/message", "data": { "message": { "role": "user", "content": [] } } })
}

fn busy(session_id: &str, bundle_id: &str, app_name: &str, window_id: u32) -> Busy {
    Busy {
        session_id: session_id.to_string(),
        bundle_id: bundle_id.to_string(),
        app_name: app_name.to_string(),
        window_id,
    }
}

/// 托盘里这个会话下的应用（包名）；会话不在托盘里为 `None`。
fn apps_of(occupancy: &Occupancy, session_id: &str) -> Option<Vec<String>> {
    occupancy
        .in_use()
        .into_iter()
        .find(|entry| entry.session_id == session_id)
        .map(|entry| entry.apps.into_iter().map(|app| app.bundle_id).collect())
}

// ---------- 判定函数 ----------

#[test]
fn 占用的那一轮或更晚一轮已有_turn_end_算已结束_不论驱动状况() {
    let same_turn = [user_message(), turn_start(3), step_start(3), turn_end(3)];
    let later_turn = [
        turn_start(3),
        step_start(3),
        turn_start(4),
        step_start(4),
        turn_end(4),
    ];
    for events in [&same_turn[..], &later_turn[..]] {
        for run in [None, Some(IDLE), Some(RUNNING), Some(CANCELLING)] {
            assert_eq!(
                owner_turn_state(events, 3, run),
                OwnerTurn::Ended,
                "run = {run:?}, events = {events:?}"
            );
        }
    }
}

#[test]
fn 占用方会话不在宿主内存里_算已结束() {
    assert_eq!(owner_turn_state(&[], 3, None), OwnerTurn::Ended);
    let unfinished = [user_message(), turn_start(3), step_start(3)];
    assert_eq!(owner_turn_state(&unfinished, 3, None), OwnerTurn::Ended);
}

#[test]
fn 会话在内存里但没有驱动在跑_那一轮没有_turn_end_也算已结束() {
    let unfinished = [user_message(), turn_start(3), step_start(3)];
    assert_eq!(
        owner_turn_state(&unfinished, 3, Some(IDLE)),
        OwnerTurn::Ended
    );
}

#[test]
fn 驱动在跑的就是占用的那一轮_没请求取消_算还在跑() {
    let events = [user_message(), turn_start(3), step_start(3)];
    assert_eq!(
        owner_turn_state(&events, 3, Some(RUNNING)),
        OwnerTurn::Running
    );
}

#[test]
fn 驱动在跑的已是更晚一轮_占用那一轮没有_turn_end_算已结束() {
    // 占用的第 3 轮因落盘出错等原因没记下 turn/end，驱动已经在跑第 4 轮。
    let events = [
        turn_start(3),
        step_start(3),
        user_message(),
        turn_start(4),
        step_start(4),
    ];
    for run in [RUNNING, CANCELLING] {
        assert_eq!(
            owner_turn_state(&events, 3, Some(run)),
            OwnerTurn::Ended,
            "run = {run:?}"
        );
    }
}

#[test]
fn 驱动在跑的就是占用的那一轮_已请求取消_算已停止() {
    let events = [user_message(), turn_start(3), step_start(3)];
    assert_eq!(
        owner_turn_state(&events, 3, Some(CANCELLING)),
        OwnerTurn::Stopping
    );
}

#[test]
fn 更早一轮的_turn_end_不算占用的那一轮结束() {
    let events = [
        turn_start(2),
        step_start(2),
        turn_end(2),
        user_message(),
        turn_start(3),
        step_start(3),
    ];
    assert_eq!(
        owner_turn_state(&events, 3, Some(RUNNING)),
        OwnerTurn::Running
    );
    assert_eq!(
        owner_turn_state(&events, 3, Some(CANCELLING)),
        OwnerTurn::Stopping
    );
}

// ---------- 占用表按核对结果处置 ----------

#[test]
fn 取锁时核对为已结束_按占用的那一轮放掉_申请方取到_占用方更晚一轮的占用不受影响() {
    let occupancy = Occupancy::new();
    let _old = occupancy.acquire("s1", 1, W1, APP, NAME).unwrap();
    let _newer = occupancy.acquire("s1", 2, W2, APP, NAME).unwrap();

    let asked = Cell::new(None);
    let lease = occupancy
        .acquire_reclaiming("s2", 1, W1, APP, NAME, |owner, turn| {
            asked.set(Some((owner.to_string(), turn)));
            OwnerTurn::Ended
        })
        .expect("核对为已结束：申请方取到");
    assert_eq!(asked.take(), Some(("s1".to_string(), 1)));
    assert_eq!(lease.check(), Ok(()));

    assert_eq!(
        occupancy.acquire("s3", 1, W1, APP, NAME).err(),
        Some(busy("s2", APP, NAME, W1))
    );
    assert_eq!(
        occupancy.acquire("s3", 1, W2, APP, NAME).err(),
        Some(busy("s1", APP, NAME, W2)),
        "占用方第 2 轮的占用还在"
    );
    assert_eq!(occupancy.owner_turn("s1"), Some(2));
}

#[tokio::test]
async fn 取锁时核对为已停止_放掉并停掉占用方那一轮_之后那一轮的调用拿到停止的租约() {
    let occupancy = Occupancy::new();
    let owner_lease = occupancy.acquire("s1", 1, W1, APP, NAME).unwrap();
    let mut cancelled = owner_lease.cancelled();
    assert!(futures::poll!(&mut cancelled).is_pending());

    let lease = occupancy
        .acquire_reclaiming("s2", 1, W1, APP, NAME, |_, _| OwnerTurn::Stopping)
        .expect("核对为已停止：申请方取到");
    assert_eq!(lease.check(), Ok(()));
    assert_eq!(
        occupancy.acquire("s3", 1, W1, APP, NAME).err(),
        Some(busy("s2", APP, NAME, W1))
    );

    // 占用方那一轮进行中的调用收到停止。
    assert_eq!(owner_lease.check(), Err(CallRefusal::Stopped));
    assert!(futures::poll!(&mut cancelled).is_ready());

    // 占用方那一轮之后再来的调用：租约一上来就是停止的，占用表里不记。
    let late = [
        occupancy.begin("s1", 1, NOTES, NOTES_NAME),
        occupancy.acquire("s1", 1, W2, APP, NAME).unwrap(),
        occupancy
            .acquire_reclaiming("s1", 1, W1, APP, NAME, |_, _| OwnerTurn::Running)
            .unwrap(),
    ];
    for late in &late {
        assert_eq!(late.check(), Err(CallRefusal::Stopped));
    }
    assert_eq!(apps_of(&occupancy, "s1"), None);
}

#[tokio::test]
async fn 取锁时核对为还在跑_照常报忙_占用与租约都不变() {
    let occupancy = Occupancy::new();
    let owner_lease = occupancy.acquire("s1", 1, W1, APP, NAME).unwrap();
    let mut cancelled = owner_lease.cancelled();

    let refused = occupancy.acquire_reclaiming("s2", 1, W1, APP, NAME, |_, _| OwnerTurn::Running);
    assert_eq!(refused.err(), Some(busy("s1", APP, NAME, W1)));

    assert_eq!(owner_lease.check(), Ok(()));
    assert!(futures::poll!(&mut cancelled).is_pending());
    assert_eq!(apps_of(&occupancy, "s1"), Some(vec![APP.to_string()]));
    assert_eq!(occupancy.owner_turn("s1"), Some(1));
    assert_eq!(
        occupancy.acquire("s3", 1, W1, APP, NAME).err(),
        Some(busy("s1", APP, NAME, W1))
    );
}

#[tokio::test]
async fn reclaim_核对为已停止_返回真_放掉窗口并停掉占用方那一轮() {
    let occupancy = Occupancy::new();
    let owner_lease = occupancy.acquire("s1", 3, W1, APP, NAME).unwrap();
    let _other = occupancy.acquire("s3", 5, W2, APP, NAME).unwrap();
    let mut cancelled = owner_lease.cancelled();
    assert!(futures::poll!(&mut cancelled).is_pending());

    let asked = Cell::new(None);
    assert!(occupancy.reclaim(W1, |owner, turn| {
        asked.set(Some((owner.to_string(), turn)));
        OwnerTurn::Stopping
    }));
    assert_eq!(asked.take(), Some(("s1".to_string(), 3)));
    assert_eq!(occupancy.others("s2", APP), [W2], "只放被停掉的那个占用方");

    assert_eq!(owner_lease.check(), Err(CallRefusal::Stopped));
    assert!(futures::poll!(&mut cancelled).is_ready());
    let late = occupancy.begin("s1", 3, NOTES, NOTES_NAME);
    assert_eq!(late.check(), Err(CallRefusal::Stopped));
    assert_eq!(apps_of(&occupancy, "s1"), None);
}

#[tokio::test]
async fn reclaim_核对为还在跑_返回假_什么都不放() {
    let occupancy = Occupancy::new();
    let owner_lease = occupancy.acquire("s1", 3, W1, APP, NAME).unwrap();
    let mut cancelled = owner_lease.cancelled();

    assert!(!occupancy.reclaim(W1, |_, _| OwnerTurn::Running));

    assert_eq!(occupancy.others("s2", APP), [W1]);
    assert_eq!(owner_lease.check(), Ok(()));
    assert!(futures::poll!(&mut cancelled).is_pending());
    assert_eq!(apps_of(&occupancy, "s1"), Some(vec![APP.to_string()]));
}

// ---------- 核对在锁外：期间占用方下一轮被托盘停掉 ----------

/// 会话 `session_id` 的第 `turn` 轮已被停掉：之后再 `begin` 或取锁拿到的租约一上来就是停止的，托盘里没有这个会话。
fn assert_later_calls_stopped(occupancy: &Occupancy, session_id: &str, turn: u64) {
    let begun = occupancy.begin(session_id, turn, NOTES, NOTES_NAME);
    assert_eq!(begun.check(), Err(CallRefusal::Stopped), "begin");
    assert_eq!(
        occupancy
            .acquire(session_id, turn, W2, APP, NAME)
            .map(|lease| lease.check()),
        Ok(Err(CallRefusal::Stopped)),
        "acquire"
    );
    assert_eq!(
        occupancy
            .acquire_reclaiming(session_id, turn, W1, APP, NAME, |_, _| OwnerTurn::Running)
            .map(|lease| lease.check()),
        Ok(Err(CallRefusal::Stopped)),
        "acquire_reclaiming"
    );
    assert_eq!(apps_of(occupancy, session_id), None);
}

#[test]
fn 取锁核对期间占用方下一轮被托盘停掉_核对为已停止_申请方取到_下一轮仍是停止的() {
    let occupancy = Occupancy::new();
    let _owner_lease = occupancy.acquire("s1", 3, W1, APP, NAME).unwrap();

    let asked = Cell::new(None);
    let mut newer_lease = None;
    let lease = occupancy
        .acquire_reclaiming("s2", 1, W1, APP, NAME, |owner, turn| {
            asked.set(Some((owner.to_string(), turn)));
            // 核对在锁外做：这期间占用方第 3 轮已经结束、第 4 轮占了 W2，随后用户在托盘里停掉第 4 轮。
            newer_lease = Some(occupancy.acquire("s1", 4, W2, APP, NAME).unwrap());
            occupancy.stop("s1", 4);
            OwnerTurn::Stopping
        })
        .expect("核对为已停止：申请方取到");
    assert_eq!(asked.take(), Some(("s1".to_string(), 3)));
    assert_eq!(lease.check(), Ok(()));
    assert_eq!(
        occupancy.acquire("s3", 1, W1, APP, NAME).err(),
        Some(busy("s2", APP, NAME, W1))
    );

    // 按第 3 轮处置「已停止」不能把托盘对第 4 轮的停止改回去。
    let newer_lease = newer_lease.expect("核对期间占用方第 4 轮取到了 W2");
    assert_eq!(newer_lease.check(), Err(CallRefusal::Stopped));
    assert_later_calls_stopped(&occupancy, "s1", 4);
}

#[test]
fn reclaim_核对期间占用方下一轮被托盘停掉_核对为已停止_返回真_下一轮仍是停止的() {
    let occupancy = Occupancy::new();
    let _owner_lease = occupancy.acquire("s1", 3, W1, APP, NAME).unwrap();

    let asked = Cell::new(None);
    let mut newer_lease = None;
    assert!(occupancy.reclaim(W1, |owner, turn| {
        asked.set(Some((owner.to_string(), turn)));
        // 同上：核对期间占用方第 4 轮占了 W2，随后被托盘停掉。
        newer_lease = Some(occupancy.acquire("s1", 4, W2, APP, NAME).unwrap());
        occupancy.stop("s1", 4);
        OwnerTurn::Stopping
    }));
    assert_eq!(asked.take(), Some(("s1".to_string(), 3)));
    assert!(!occupancy.others("s2", APP).contains(&W1), "W1 已被放掉");

    let newer_lease = newer_lease.expect("核对期间占用方第 4 轮取到了 W2");
    assert_eq!(newer_lease.check(), Err(CallRefusal::Stopped));
    assert_later_calls_stopped(&occupancy, "s1", 4);
}

// ---------- 回收时要不要收起占用方那一轮在画中画里的卡片与操控光标 ----------

/// 占用的第 3 轮开始了、还没有 `turn/end`。
fn unfinished() -> Vec<Value> {
    vec![user_message(), turn_start(3), step_start(3)]
}

/// 第 2 轮已有 `turn/end`，占用的第 3 轮开始了、还没有。
fn earlier_ended() -> Vec<Value> {
    vec![
        turn_start(2),
        step_start(2),
        turn_end(2),
        user_message(),
        turn_start(3),
        step_start(3),
    ]
}

#[test]
fn 收起画中画_占用方那一轮还在跑_不收() {
    for events in [unfinished(), earlier_ended()] {
        assert!(
            !retires_views(&events, 3, OwnerTurn::Running),
            "events = {events:?}"
        );
    }
}

#[test]
fn 收起画中画_已结束且有占用那一轮或更晚一轮的_turn_end_不收() {
    // 卡片随 turn/end 按结束原因收尾，回收时不再收。
    let same_turn = vec![user_message(), turn_start(3), step_start(3), turn_end(3)];
    let later_turn = vec![
        turn_start(3),
        step_start(3),
        turn_start(4),
        step_start(4),
        turn_end(4),
    ];
    for events in [same_turn, later_turn] {
        assert!(
            !retires_views(&events, 3, OwnerTurn::Ended),
            "events = {events:?}"
        );
    }
}

#[test]
fn 收起画中画_已结束但没有占用那一轮或更晚一轮的_turn_end_要收() {
    let cases = [
        ("事件为空", vec![]),
        ("占用那一轮开始了、没有 turn/end", unfinished()),
        ("只有更早一轮的 turn/end", earlier_ended()),
        (
            "最后一个 turn/start 已是更晚一轮、都没有 turn/end",
            vec![
                turn_start(3),
                step_start(3),
                user_message(),
                turn_start(4),
                step_start(4),
            ],
        ),
    ];
    for (case, events) in &cases {
        assert!(retires_views(events, 3, OwnerTurn::Ended), "{case}");
    }
}

#[test]
fn 收起画中画_已停止_不论事件都要收() {
    let cases = [
        vec![],
        unfinished(),
        earlier_ended(),
        vec![user_message(), turn_start(3), step_start(3), turn_end(3)],
    ];
    for events in &cases {
        assert!(
            retires_views(events, 3, OwnerTurn::Stopping),
            "events = {events:?}"
        );
    }
}
