//! 压缩后的活动状态只供模型续做。调用方在会话锁外传入投影已完成的完整事件，
//! 把返回值作为普通表层消息落盘，不经过收件箱、Goal 排轮或工具执行。

use ftai_session::Event;
use serde_json::{Map, Value, json};

use crate::engine::{Engine, LiveSession};
use crate::{context, goal, jobs, orchestrator, prompt, subagent, todo};

const STATE: &str = "compact-state";
const SNAPSHOT: &str = "\n\nCurrent work at the time of this snapshot (supersedes earlier work snapshots). Treat this as status only. Follow the latest user instructions and current permissions. Do not restart completed or stopped work.\n";

/// Goal 的 active 阶段会随历史一起恢复，激活状态却只在本进程里有效。
/// 只读 Goals::get 同时核对两者，不能靠最近一次 goal/change 或待调度轮次推断。
fn active_goal(view: goal::View) -> Option<Value> {
    let g = view.goal;
    (view.activation == goal::Activation::Armed && g.phase == goal::Phase::Active).then(|| {
        json!({
            "id": g.id,
            "revision": g.revision,
            "objective": g.objective,
            "roundsStarted": view.rounds_started,
            "maxGoalRounds": g.max_goal_rounds,
        })
    })
}

/// 只取当前未闭合轮次；手动压缩时不能复活上轮待办，分叉也不继承运行态。
fn open_turn(events: &[Event]) -> &[Event] {
    events
        .iter()
        .rposition(|e| {
            matches!(
                e.kind.as_str(),
                "turn/start" | "turn/end" | "session/end-seed"
            )
        })
        .filter(|&i| events[i].kind == "turn/start")
        .map_or(&[], |i| &events[i..])
}

fn plan_message(e: &Event) -> bool {
    e.kind == "user/message"
        && e.data["source"]["kind"] == orchestrator::SOURCE_KIND
        && matches!(
            e.data["source"]["form"].as_str(),
            Some("handoff" | "plan-repeat")
        )
}

/// pre-step 通常已补过计划。只有同一步重试等路径没有可见交接时才从本阶段补，
/// 新交接尚未入日志时绝不取上一阶段的计划。
fn missing_plan(events: &[Event], visible: &[usize]) -> Option<String> {
    orchestrator::pair(events)?;
    let turn = open_turn(events);
    if orchestrator::phase(turn) != orchestrator::Phase::Executing {
        return None;
    }
    let latest = turn
        .iter()
        .rev()
        .take_while(|e| e.kind != orchestrator::PHASE_EVENT)
        .find(|e| plan_message(e))?;
    if visible.iter().any(|&i| events[i].seq == latest.seq) {
        return None;
    }
    let text = latest.data["content"].as_array()?.first()?["text"].as_str()?;
    orchestrator::protocol::plan_in(text).map(orchestrator::protocol::plan_repeat)
}

fn running_jobs(owner: &str, jobs: Vec<jobs::JobView>) -> Vec<Value> {
    // list 还返回无归属的任务。label 可能是整个命令，不复制它、输出、进度或文件位置。
    jobs.into_iter()
        .filter(|j| j.owner.as_deref() == Some(owner) && j.status == jobs::JobStatus::Running)
        .map(|j| json!({"id": j.id, "kind": j.kind, "startedAt": j.started_at}))
        .collect()
}

/// 仅当前运行中明确交给父会话的委派可见。继承段的运行记录和仅回调插件的工作均不可用。
fn reported_run(events: &[Event]) -> Option<&str> {
    let run = events
        .iter()
        .rev()
        .take_while(|e| !(e.kind == "session/end-seed" && e.data["inherited"] == true))
        .find(|e| e.kind == "plugin:ftai/subagent-run")?;
    if run.data["notifyParent"] != true {
        return None;
    }
    run.data["runId"].as_str().filter(|id| !id.is_empty())
}

fn running_children(engine: &Engine, parent: &str) -> Vec<Value> {
    // 与委派、转交保持同一锁序。先用常驻表验证直接父子关系，再读子会话的
    // 有效归属和驱动状态。普通分叉继承的目录没有授权，也不打开冷会话。
    let residents = engine.subagents.lock().unwrap();
    if !residents.holds(parent) {
        return Vec::new();
    }
    let mut children = Vec::new();
    for child in engine.live_sessions() {
        if residents.parent_of(&child.id) != Some(parent) || engine.is_deleting(&child.id) {
            continue;
        }
        let state = child.state.lock().unwrap();
        if !state.running
            || state.maintenance
            || state.discarded
            || state.cancel.as_ref().is_some_and(|c| *c.borrow())
            || state.header.origin.as_deref() != Some("subagent")
            || state.wake.blocked()
        {
            continue;
        }
        let header = subagent::ownership::effective_header(&state.header, &state.events);
        if header.parent_session.as_deref() == Some(parent)
            && let Some(run) = reported_run(&state.events)
        {
            children.push(json!({"id": child.id, "runId": run}));
        }
    }
    // 活会话表无稳定顺序，重试时不应仅因遍历顺序变化而追加消息。
    children.sort_by(|a, b| a["id"].as_str().cmp(&b["id"].as_str()));
    children
}

/// 计划单独一块，沿用原有 plan-repeat 来源，下一步的 Orchestrator 因而不会再发。
/// 快照以独立文本块比较，不比较每次新建消息时随机生成的 id。
fn message(events: &[Event], plan_enabled: bool, state: Map<String, Value>) -> Option<Value> {
    let visible = context::surface(events);
    let plan = plan_enabled
        .then(|| missing_plan(events, &visible))
        .flatten();
    let previous = visible.iter().rev().find_map(|&i| {
        let e = &events[i];
        if e.kind != "user/message" {
            return None;
        }
        let block: usize = if e.data["source"]["kind"] == STATE {
            0
        } else if plan_message(e) && e.data["source"]["form"] == "plan-repeat" {
            1
        } else {
            return None;
        };
        e.data["content"][block]["text"].as_str()
    });
    let mut blocks = Vec::new();
    let source = if let Some(text) = plan {
        blocks.push(json!({"type":"text", "text":text}));
        json!({"kind":orchestrator::SOURCE_KIND,"form":"plan-repeat"})
    } else {
        json!({"kind":STATE})
    };
    // 旧快照仍在而任务已全部结束时发一次空快照，使模型知道旧状态失效。
    if !state.is_empty() || previous.is_some() {
        let text = format!("{SNAPSHOT}{}", Value::Object(state));
        if previous != Some(text.as_str()) {
            blocks.push(json!({"type":"text", "text":text}));
        }
    }
    (!blocks.is_empty()).then(|| prompt::user_message_with(blocks, source))
}

pub(super) fn resume_state(
    engine: &Engine,
    session: &LiveSession,
    events: &[Event],
) -> Option<Value> {
    let id = session.id.as_str();
    let tools = engine.registry.view(id);
    let allows = |name: &str| tools.iter().any(|t| t.schema.name == name);
    let mut state = Map::new();
    if allows("get_goal")
        && let Some(goal) = engine
            .ctx
            .get(goal::GOALS)
            .and_then(|goals| goals.get(session).ok().flatten())
            .and_then(active_goal)
    {
        state.insert("activeGoal".into(), goal);
    }
    if allows(todo::NAME) {
        let todos = todo::todos(open_turn(events));
        if todos.as_array().is_some_and(|items| !items.is_empty()) {
            state.insert("turnTodos".into(), todos);
        }
    }
    if allows("job_list")
        && let Some(registry) = engine.ctx.get(jobs::JOBS)
    {
        let jobs = running_jobs(id, registry.list(Some(id)));
        if !jobs.is_empty() {
            state.insert("runningJobs".into(), Value::Array(jobs));
        }
    }
    if allows("list_agents") {
        let children = running_children(engine, id);
        if !children.is_empty() {
            state.insert("runningSubagents".into(), Value::Array(children));
        }
    }
    message(events, allows(orchestrator::protocol::ENTER_TOOL), state)
}

#[cfg(test)]
mod tests {
    use super::*;
    use ftai_session::SurfaceOp;

    fn append(events: &mut Vec<Event>, mut event: Event) {
        event.seq = events.len() as u64;
        events.push(event);
    }

    fn replace(events: &mut Vec<Event>, seq: u64) {
        let mut checkpoint = Event::new(
            "user/message",
            prompt::user_message(
                "summary",
                json!({"kind":"compact-checkpoint", "compactionId":"c"}),
            ),
        );
        checkpoint.surface_op = Some(SurfaceOp::Replace {
            start_seq: seq,
            end_seq: seq,
        });
        append(events, checkpoint);
    }

    #[test]
    fn only_armed_active_goals_survive_and_snapshots_do_not_count_as_rounds() {
        let mut view = goal::View {
            goal: goal::Snapshot {
                id: "g".into(),
                revision: 1,
                objective: "Review docs".into(),
                phase: goal::Phase::Active,
                max_goal_rounds: 5,
                blocked_reason: None,
            },
            rounds_started: 0,
            created_at: 1,
            updated_at: 1,
            activation: goal::Activation::Disarmed,
        };
        assert!(active_goal(view.clone()).is_none());
        view.activation = goal::Activation::Armed;
        let mut events = vec![Event::new(
            "goal/change",
            json!({"kind":"goal/change","version":1,"operation":"create","goal":view.goal,"roundsStarted":0,"createdAt":1,"updatedAt":1}),
        )];
        let mut state = Map::new();
        state.insert("activeGoal".into(), active_goal(view.clone()).unwrap());
        let snapshot = message(&events, false, state).unwrap();
        assert_eq!(snapshot["source"]["kind"], STATE);
        assert!(goal::round_of(std::slice::from_ref(&snapshot)).is_none());
        append(&mut events, Event::surface("user/message", snapshot));
        assert_eq!(goal::current(&events).unwrap().unwrap().rounds_started, 0);
        for phase in [
            goal::Phase::Blocked,
            goal::Phase::Complete,
            goal::Phase::Paused,
        ] {
            view.goal.phase = phase;
            assert!(active_goal(view.clone()).is_none());
        }
    }

    #[test]
    fn a_closed_or_inherited_turn_cannot_restore_todos() {
        let mut events = vec![
            Event::new("turn/start", json!({"turn":1})),
            Event::new(
                "todo/write",
                json!({"todos":[{"content":"review", "status":"in_progress"}]}),
            ),
        ];
        assert_eq!(todo::todos(open_turn(&events))[0]["status"], "in_progress");
        append(&mut events, Event::new("turn/end", json!({"turn":1})));
        assert!(todo::todos(open_turn(&events)).is_null());
        append(&mut events, Event::new("turn/start", json!({"turn":2})));
        assert!(todo::todos(open_turn(&events)).is_null());
        append(
            &mut events,
            Event::new("session/end-seed", json!({"inherited":true})),
        );
        assert!(open_turn(&events).is_empty());
    }

    #[test]
    fn plans_follow_the_visible_current_handoff_and_suppress_pre_step_repeats() {
        let role = json!({"provider":"p","model":"m"});
        let mut events = vec![Event::new(
            orchestrator::SELECTION_EVENT,
            json!({"pair":{"id":"p","planner":role,"executor":role}}),
        )];
        append(&mut events, Event::new("turn/start", json!({"turn":1})));
        append(
            &mut events,
            Event::new(orchestrator::PHASE_EVENT, json!({"phase":"executing"})),
        );
        let handoff = prompt::user_message(
            &orchestrator::protocol::handoff("step one"),
            json!({"kind":orchestrator::SOURCE_KIND,"form":"handoff"}),
        );
        append(&mut events, Event::surface("user/message", handoff));
        assert!(message(&events, true, Map::new()).is_none());
        replace(&mut events, 3);
        assert!(message(&events, false, Map::new()).is_none());
        let mut state = Map::new();
        state.insert("runningJobs".into(), json!([{"id":"j"}]));
        let repeated = message(&events, true, state.clone()).unwrap();
        assert_eq!(repeated["source"]["form"], "plan-repeat");
        assert_eq!(
            orchestrator::protocol::plan_in(repeated["content"][0]["text"].as_str().unwrap()),
            Some("step one")
        );
        append(&mut events, Event::surface("user/message", repeated));
        assert!(message(&events, true, state.clone()).is_none());
        replace(&mut events, 5);
        let pre_step = prompt::user_message(
            &orchestrator::protocol::plan_repeat("step one"),
            json!({"kind":orchestrator::SOURCE_KIND,"form":"plan-repeat"}),
        );
        append(&mut events, Event::surface("user/message", pre_step));
        assert_eq!(
            message(&events, true, state).unwrap()["source"]["kind"],
            STATE
        );
        replace(&mut events, 7);
        append(
            &mut events,
            Event::new(orchestrator::PHASE_EVENT, json!({"phase":"planning"})),
        );
        assert!(message(&events, true, Map::new()).is_none());
        append(
            &mut events,
            Event::new(orchestrator::PHASE_EVENT, json!({"phase":"executing"})),
        );
        assert!(message(&events, true, Map::new()).is_none());
    }

    #[test]
    fn only_owned_running_jobs_are_exposed() {
        let job = |id: &str, owner: Option<&str>, status| jobs::JobView {
            id: id.into(),
            kind: "shell".into(),
            label: "private command".into(),
            owner: owner.map(str::to_owned),
            status,
            started_at: 12,
            finished_at: None,
            output_limit_bytes: None,
            progress: None,
            detail: None,
            output: ftai_ext::JobOutputInfo {
                total: 0,
                earliest: 0,
                spill_paths: vec!["private path".into()],
            },
        };
        use jobs::JobStatus::*;
        let rows = running_jobs(
            "mine",
            vec![
                job("other", Some("other"), Running),
                job("unowned", None, Running),
                job("done", Some("mine"), Completed),
                job("closing", Some("mine"), Stopping),
                job("live", Some("mine"), Running),
            ],
        );
        assert_eq!(
            rows,
            vec![json!({"id":"live","kind":"shell","startedAt":12})]
        );
    }

    #[test]
    fn only_the_current_child_run_can_authorize_reporting() {
        let run = |notify| {
            Event::new(
                "plugin:ftai/subagent-run",
                json!({"runId":"r", "notifyParent":notify}),
            )
        };
        let mut events = vec![run(true)];
        assert_eq!(reported_run(&events), Some("r"));
        events.push(Event::new("session/end-seed", json!({"inherited":true})));
        assert_eq!(reported_run(&events), None);
        events.extend([run(true), run(false)]);
        assert_eq!(reported_run(&events), None);
    }

    #[test]
    fn visible_snapshots_are_deduplicated_and_cleared_once() {
        let mut events = Vec::new();
        let mut state = Map::new();
        state.insert("runningJobs".into(), json!([{"id":"j"}]));
        let first = message(&events, false, state.clone()).unwrap();
        append(&mut events, Event::surface("user/message", first));
        assert!(message(&events, false, state.clone()).is_none());
        replace(&mut events, 0);
        let next = message(&events, false, state).unwrap();
        append(&mut events, Event::surface("user/message", next));
        let cleared = message(&events, false, Map::new()).unwrap();
        append(&mut events, Event::surface("user/message", cleared));
        assert!(message(&events, false, Map::new()).is_none());
    }
}
