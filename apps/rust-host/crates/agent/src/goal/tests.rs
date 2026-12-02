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
