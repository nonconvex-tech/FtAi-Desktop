use super::*;

fn snapshot(revision: u64, phase: &str) -> Value {
    json!({ "id": "goal-a", "revision": revision, "objective": "Ship it", "phase": phase, "maxGoalRounds": 3 })
}

fn change(operation: &str, goal: Value, rounds: u64, created: u64, updated: u64) -> Event {
    Event::new(
        "goal/change",
        json!({ "kind": "goal/change", "version": 1, "operation": operation, "goal": goal, "roundsStarted": rounds, "createdAt": created, "updatedAt": updated }),
    )
}

fn round(goal: &str, revision: u64, round: u64) -> Event {
    Event::new(
        "user/message",
        json!({ "role": "user", "id": format!("m{round}"), "content": [], "source": { "kind": "goal", "goalId": goal, "revision": revision, "round": round } }),
    )
}

fn numbered(events: Vec<Event>) -> Vec<Event> {
    events
        .into_iter()
        .enumerate()
        .map(|(seq, mut event)| {
            event.seq = seq as u64;
            event
        })
        .collect()
}

#[test]
fn the_log_folds_into_the_current_goal() {
    let events = numbered(vec![
        change("create", snapshot(1, "active"), 0, 10, 10),
        round("goal-a", 1, 1),
        round("goal-a", 1, 2),
        change("pause", snapshot(2, "paused"), 2, 10, 20),
        change("resume", snapshot(3, "active"), 2, 10, 30),
        round("goal-a", 3, 3),
    ]);
    let current = super::current(&events).unwrap().unwrap();
    assert_eq!(current.goal.revision, 3);
    assert_eq!(current.goal.phase, Phase::Active);
    assert_eq!(current.rounds_started, 3);
    assert_eq!((current.created_at, current.updated_at), (10, 30));
    // 清除之后没有当前的 Goal；完成的可以被新的取代，用过的 id 不能再用
    let mut cleared = events.clone();
    cleared.push(Event::new(
        "goal/change",
        json!({ "kind": "goal/change", "version": 1, "operation": "clear", "cleared": { "id": "goal-a", "revision": 4 }, "clearedAt": 40 }),
    ));
    assert_eq!(super::current(&numbered(cleared.clone())).unwrap(), None);
    let mut reused = cleared;
    reused.push(change("create", snapshot(1, "active"), 0, 50, 50));
    assert_eq!(
        super::current(&numbered(reused)).unwrap_err(),
        "goal replay failed at session event 7: goal create requires a fresh active revision-one goal with zero rounds"
    );
}

#[test]
fn rules_are_strict_like_0_12() {
    let create = change("create", snapshot(1, "active"), 0, 10, 10);
    let failure = |events: Vec<Event>| super::current(&numbered(events)).unwrap_err();
    // 跳过的轮次、不是这个修订的轮次
    assert_eq!(
        failure(vec![create.clone(), round("goal-a", 1, 2)]),
        "goal replay failed at session event 1: goal round at session event 1 is not the next admitted round of the active goal"
    );
    // 暂停之后不能再有轮次
    assert_eq!(
        failure(vec![
            create.clone(),
            change("pause", snapshot(2, "paused"), 0, 10, 10),
            round("goal-a", 2, 1),
        ]),
        "goal replay failed at session event 2: goal round at session event 2 is not the next admitted round of the active goal"
    );
    // 修订号要加一，计数与创建时间照抄
    assert_eq!(
        failure(vec![
            create.clone(),
            change("pause", snapshot(3, "paused"), 0, 10, 10)
        ]),
        "goal replay failed at session event 1: goal pause must advance the current goal by one revision"
    );
    assert_eq!(
        failure(vec![
            create.clone(),
            change("pause", snapshot(2, "paused"), 1, 10, 10)
        ]),
        "goal replay failed at session event 1: goal pause does not preserve the current counters and timestamps"
    );
    // 受阻要带原因，别的阶段不能带
    assert_eq!(
        failure(vec![
            create.clone(),
            change("block", snapshot(2, "blocked"), 0, 10, 10)
        ]),
        "goal replay failed at session event 1: goal change goal for phase blocked must have exactly blockedReason,id,maxGoalRounds,objective,phase,revision fields"
    );
    let mut blocked = snapshot(2, "blocked");
    blocked["blockedReason"] = json!({ "code": "Round-Limit", "message": "x" });
    assert_eq!(
        failure(vec![create.clone(), change("block", blocked, 0, 10, 10)]),
        "goal replay failed at session event 1: goal change goal.blockedReason.code must be lower-kebab-case"
    );
    // 未知的版本、多出的字段
    let mut unknown = create.clone();
    unknown.data["version"] = json!(2);
    assert_eq!(
        failure(vec![unknown]),
        "goal replay failed at session event 0: unsupported goal change version 2"
    );
    let mut extra = create.clone();
    extra.data["note"] = json!("x");
    assert_eq!(
        failure(vec![extra]),
        "goal replay failed at session event 0: goal snapshot change must have exactly createdAt,goal,kind,operation,roundsStarted,updatedAt,version fields"
    );
    // 目标要去掉首尾空白（含 BOM）
    let mut padded = create;
    padded.data["goal"]["objective"] = json!("\u{feff}Ship it");
    assert_eq!(
        failure(vec![padded]),
        "goal replay failed at session event 0: goal change goal.objective must be non-empty and normalized"
    );
}

#[test]
fn changes_serialize_like_0_12() {
    let goal = Snapshot {
        id: "goal-a".into(),
        revision: 2,
        objective: "Ship it".into(),
        phase: Phase::Blocked,
        blocked_reason: Some(BlockReason {
            code: "round-limit".into(),
            message: "Goal reached its configured limit of 3 rounds.".into(),
        }),
        max_goal_rounds: 3,
    };
    let data = Change::Snapshot {
        operation: Operation::Block,
        goal,
        rounds_started: 3,
        created_at: 10,
        updated_at: 20,
    }
    .data();
    assert_eq!(
        data,
        json!({ "kind": "goal/change", "version": 1, "operation": "block", "roundsStarted": 3, "createdAt": 10, "updatedAt": 20,
            "goal": { "id": "goal-a", "revision": 2, "objective": "Ship it", "phase": "blocked", "maxGoalRounds": 3,
                "blockedReason": { "code": "round-limit", "message": "Goal reached its configured limit of 3 rounds." } } })
    );
    // 记下的变更折回来就是原样
    let events = numbered(vec![
        change("create", snapshot(1, "active"), 0, 10, 10),
        round("goal-a", 1, 1),
        round("goal-a", 1, 2),
        round("goal-a", 1, 3),
        Event::new("goal/change", data),
    ]);
    let current = super::current(&events).unwrap().unwrap();
    assert_eq!(current.goal.phase, Phase::Blocked);
    assert_eq!(current.goal.blocked_reason.unwrap().code, "round-limit");
    assert_eq!(current.rounds_started, 3);
}
