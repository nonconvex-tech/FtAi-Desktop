//! 会话的 Goal（0.12 的 `goal`、`goal-round-driver` 与 `tool-goal`）：一个会话至多一个当前的 Goal。持久的状态都在会话
//! 日志里：每次变更记一条 `goal/change`（变更后的完整快照，或清除时的标记）；Goal 的每一轮是一条来源为
//! `{kind: goal, goalId, revision, round}` 的 `user/message`，推进已开始的轮数。宿主重启后照日志折叠回来，规则同 0.12，
//! 遇到不合规则的记录时读写都拒绝（界面停在最后一个合规的状态）。
//!
//! 「是否在为它安排轮次」（armed）只在本进程里（0.12 的 activation）：读进来的会话一律未激活，创建与继续时激活，暂停、
//! 完成、受阻、清除以及一轮没有正常结束时解除；界面显示「未激活」，用户继续后才接着运行。写操作按 id 与修订号比较并
//! 交换，每次变更修订号加一，过期的修订被拒绝，错误码同 0.12 的 GoalErrorCode。
//!
//! 轮次的驱动见 `driver`，交给模型的三个工具见 [`tools`]，界面的方法见 `remote`。

mod driver;
mod remote;
mod service;
pub mod tools;

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, Weak};

pub use ftai_ext::{
    GoalActivation as Activation, GoalBlockReason as BlockReason, GoalPhase as Phase, GoalRef,
    GoalSnapshot as Snapshot, GoalView as View,
};
use ftai_ext::{
    GoalActivationChanged, GoalActivationChangedPoint, GoalActivationState, GoalChange,
    GoalChanged, GoalChangedPoint,
};
use ftai_framework::{Context, PluginSpec, ServiceKey};
use ftai_session::{Event, now_millis};
use serde_json::{Map, Value, json};
use tokio::sync::mpsc;

use crate::args::js_trim;
use crate::engine::{Engine, LiveSession};
use crate::remote::ENGINE;

pub(crate) use driver::{admitted, kick, round_of, round_refused, starts_series, turn_ended};

/// Goal 服务：读写会话的 Goal、本进程里的激活状态与排着的轮次。
pub const GOALS: ServiceKey<Goals> = ServiceKey::new("goals");

/// `goal/change` 的格式版本。
const CHANGE_VERSION: u64 = 1;
/// 创建时没给轮数上限时用的上限（0.12 的 `goal` 的 defaultMaxGoalRounds，组合包没有改）。
pub(super) const DEFAULT_MAX_ROUNDS: u64 = 256;
/// JS 的 `Number.MAX_SAFE_INTEGER`。
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

/// 当前的 Goal 与从日志推出的计数（0.12 的 goal 投影）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Current {
    pub goal: Snapshot,
    /// 已开始的轮数。
    pub rounds_started: u64,
    pub created_at: u64,
    pub updated_at: u64,
}

/// 读写被拒绝（0.12 的 GoalError，`code` 同 GoalErrorCode）。日志里的 Goal 记录不合规则、会话写不了时没有错误码（0.12 抛
/// 普通的 Error）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GoalError {
    pub code: Option<&'static str>,
    pub message: String,
}

impl GoalError {
    fn new(code: &'static str, message: impl Into<String>) -> GoalError {
        GoalError {
            code: Some(code),
            message: message.into(),
        }
    }

    fn plain(message: impl Into<String>) -> GoalError {
        GoalError {
            code: None,
            message: message.into(),
        }
    }
}

impl From<anyhow::Error> for GoalError {
    fn from(error: anyhow::Error) -> GoalError {
        GoalError::plain(format!("{error:#}"))
    }
}

impl std::fmt::Display for GoalError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Operation {
    Create,
    Edit,
    Pause,
    Resume,
    Complete,
    Block,
}

impl Operation {
    fn parse(text: &str) -> Option<Operation> {
        match text {
            "create" => Some(Operation::Create),
            "edit" => Some(Operation::Edit),
            "pause" => Some(Operation::Pause),
            "resume" => Some(Operation::Resume),
            "complete" => Some(Operation::Complete),
            "block" => Some(Operation::Block),
            _ => None,
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Operation::Create => "create",
            Operation::Edit => "edit",
            Operation::Pause => "pause",
            Operation::Resume => "resume",
            Operation::Complete => "complete",
            Operation::Block => "block",
        }
    }
}

/// 一条 `goal/change`：变更后的快照，或清除的标记（修订号比清除的那个快照大一）。
#[derive(Debug, Clone, PartialEq, Eq)]
enum Change {
    Snapshot {
        operation: Operation,
        goal: Snapshot,
        rounds_started: u64,
        created_at: u64,
        updated_at: u64,
    },
    Clear {
        cleared: GoalRef,
        cleared_at: u64,
    },
}

impl Change {
    /// 给 `goal/changed` 的操作名与修订（0.12 的 goalChangeRef）：清除时是清除的标记。
    fn described(&self) -> (&'static str, GoalRef) {
        match self {
            Change::Snapshot {
                operation, goal, ..
            } => (
                operation.as_str(),
                GoalRef {
                    id: goal.id.clone(),
                    revision: goal.revision,
                },
            ),
            Change::Clear { cleared, .. } => ("clear", cleared.clone()),
        }
    }

    fn data(&self) -> Value {
        match self {
            Change::Snapshot {
                operation,
                goal,
                rounds_started,
                created_at,
                updated_at,
            } => json!({
                "kind": "goal/change",
                "version": CHANGE_VERSION,
                "operation": operation.as_str(),
                "goal": goal,
                "roundsStarted": rounds_started,
                "createdAt": created_at,
                "updatedAt": updated_at,
            }),
            Change::Clear {
                cleared,
                cleared_at,
            } => json!({
                "kind": "goal/change",
                "version": CHANGE_VERSION,
                "operation": "clear",
                "cleared": cleared,
                "clearedAt": cleared_at,
            }),
        }
    }
}

/// 非负的安全整数（JS 的 `Number.isSafeInteger` 且不小于 0）。
fn safe_integer(value: &Value) -> Option<u64> {
    let Value::Number(number) = value else {
        return None;
    };
    number
        .as_u64()
        .or_else(|| {
            number
                .as_f64()
                .filter(|n| n.fract() == 0.0 && *n >= 0.0)
                .map(|n| n as u64)
        })
        .filter(|n| *n <= MAX_SAFE_INTEGER)
}

/// 对象的键排序后以逗号相连（同 0.12 的 `Object.keys(value).sort().join(',')`；serde_json 开了 preserve_order，键按插入的顺序）。
fn keys(record: &Map<String, Value>) -> String {
    let mut keys: Vec<&str> = record.keys().map(String::as_str).collect();
    keys.sort_unstable();
    keys.join(",")
}

/// 非空且没有首尾空白。
fn normalized(text: &str) -> bool {
    !text.is_empty() && js_trim(text) == text
}

/// 小写短横线（`/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/`）。
fn is_kebab(code: &str) -> bool {
    let word = |part: &str| {
        !part.is_empty()
            && part
                .chars()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
    };
    let mut parts = code.split('-');
    let first = parts.next().unwrap_or_default();
    first.starts_with(|c: char| c.is_ascii_lowercase()) && word(first) && parts.all(word)
}

/// 错误信息里的 JS `String(value)`（缺失为 undefined）。
fn js_string(value: Option<&Value>) -> String {
    match value {
        None => "undefined".into(),
        Some(Value::String(text)) => text.clone(),
        Some(Value::Object(_)) => "[object Object]".into(),
        Some(other) => other.to_string(),
    }
}

fn positive(value: &Value, field: &str) -> Result<u64, String> {
    safe_integer(value)
        .filter(|n| *n >= 1)
        .ok_or_else(|| format!("goal change {field} must be a positive safe integer"))
}

fn non_negative(value: &Value, field: &str) -> Result<u64, String> {
    safe_integer(value)
        .ok_or_else(|| format!("goal change {field} must be a non-negative safe integer"))
}

fn decode_block_reason(value: &Value) -> Result<BlockReason, String> {
    let Some(record) = value
        .as_object()
        .filter(|record| keys(record) == "code,message")
    else {
        return Err(
            "goal change goal.blockedReason must have exactly code and message fields".into(),
        );
    };
    let Some(code) = record["code"].as_str().filter(|code| is_kebab(code)) else {
        return Err("goal change goal.blockedReason.code must be lower-kebab-case".into());
    };
    let Some(message) = record["message"].as_str().filter(|text| normalized(text)) else {
        return Err(
            "goal change goal.blockedReason.message must be non-empty and normalized".into(),
        );
    };
    Ok(BlockReason {
        code: code.to_owned(),
        message: message.to_owned(),
    })
}

fn decode_snapshot(value: &Value) -> Result<Snapshot, String> {
    let Some(record) = value.as_object() else {
        return Err("goal change goal must be a record".into());
    };
    let Some(id) = record
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
    else {
        return Err("goal change goal.id must be a non-empty string".into());
    };
    let Some(objective) = record
        .get("objective")
        .and_then(Value::as_str)
        .filter(|text| normalized(text))
    else {
        return Err("goal change goal.objective must be non-empty and normalized".into());
    };
    let Some(phase) = record
        .get("phase")
        .and_then(Value::as_str)
        .and_then(Phase::parse)
    else {
        return Err("goal change goal.phase is invalid".into());
    };
    let expected = if phase == Phase::Blocked {
        "blockedReason,id,maxGoalRounds,objective,phase,revision"
    } else {
        "id,maxGoalRounds,objective,phase,revision"
    };
    if keys(record) != expected {
        return Err(format!(
            "goal change goal for phase {} must have exactly {expected} fields",
            phase.as_str()
        ));
    }
    Ok(Snapshot {
        id: id.to_owned(),
        revision: positive(&record["revision"], "goal.revision")?,
        objective: objective.to_owned(),
        phase,
        max_goal_rounds: positive(&record["maxGoalRounds"], "goal.maxGoalRounds")?,
        blocked_reason: match phase {
            Phase::Blocked => Some(decode_block_reason(&record["blockedReason"])?),
            _ => None,
        },
    })
}

fn decode_ref(value: &Value) -> Result<GoalRef, String> {
    let Some(record) = value
        .as_object()
        .filter(|record| keys(record) == "id,revision")
    else {
        return Err("goal clear tombstone must have exactly id and revision fields".into());
    };
    let Some(id) = record["id"].as_str().filter(|id| !id.is_empty()) else {
        return Err("goal clear tombstone id must be a non-empty string".into());
    };
    Ok(GoalRef {
        id: id.to_owned(),
        revision: positive(&record["revision"], "cleared.revision")?,
    })
}

/// 解出一条 `goal/change`（0.12 的 decodeGoalChange），格式不对时给出 0.12 的说明。
fn decode(record: &Map<String, Value>) -> Result<Change, String> {
    if record.get("version").and_then(safe_integer) != Some(CHANGE_VERSION) {
        return Err(format!(
            "unsupported goal change version {}",
            js_string(record.get("version"))
        ));
    }
    if record.get("operation").and_then(Value::as_str) == Some("clear") {
        const CLEAR_KEYS: &str = "cleared,clearedAt,kind,operation,version";
        if keys(record) != CLEAR_KEYS {
            return Err(format!(
                "goal clear change must have exactly {CLEAR_KEYS} fields"
            ));
        }
        return Ok(Change::Clear {
            cleared: decode_ref(&record["cleared"])?,
            cleared_at: non_negative(&record["clearedAt"], "clearedAt")?,
        });
    }
    let Some(operation) = record
        .get("operation")
        .and_then(Value::as_str)
        .and_then(Operation::parse)
    else {
        return Err("goal change operation is invalid".into());
    };
    const SNAPSHOT_KEYS: &str = "createdAt,goal,kind,operation,roundsStarted,updatedAt,version";
    if keys(record) != SNAPSHOT_KEYS {
        return Err(format!(
            "goal snapshot change must have exactly {SNAPSHOT_KEYS} fields"
        ));
    }
    let created_at = non_negative(&record["createdAt"], "createdAt")?;
    let updated_at = non_negative(&record["updatedAt"], "updatedAt")?;
    if updated_at < created_at {
        return Err("goal change updatedAt cannot precede createdAt".into());
    }
    Ok(Change::Snapshot {
        operation,
        goal: decode_snapshot(&record["goal"])?,
        rounds_started: non_negative(&record["roundsStarted"], "roundsStarted")?,
        created_at,
        updated_at,
    })
}

/// 下一个修订只能比当前的大一。
fn next_revision(current: &Snapshot, next: &GoalRef, operation: &str) -> Result<(), String> {
    if next.id != current.id || next.revision != current.revision + 1 {
        return Err(format!(
            "goal {operation} must advance the current goal by one revision"
        ));
    }
    Ok(())
}

/// 校验一次非创建的快照变更（0.12 的 validateSnapshotTransition）。
fn validate_transition(
    current: &Current,
    operation: Operation,
    next: &Snapshot,
    rounds_started: u64,
    created_at: u64,
    updated_at: u64,
) -> Result<(), String> {
    let name = operation.as_str();
    next_revision(
        &current.goal,
        &GoalRef {
            id: next.id.clone(),
            revision: next.revision,
        },
        name,
    )?;
    if created_at != current.created_at
        || updated_at < current.updated_at
        || rounds_started != current.rounds_started
    {
        return Err(format!(
            "goal {name} does not preserve the current counters and timestamps"
        ));
    }
    // 只有编辑能改目标与轮数上限
    let same_definition = || {
        if next.objective != current.goal.objective
            || next.max_goal_rounds != current.goal.max_goal_rounds
        {
            return Err(format!(
                "goal {name} cannot change objective or maxGoalRounds"
            ));
        }
        Ok(())
    };
    let from = current.goal.phase;
    let valid = match operation {
        Operation::Edit => {
            if next.phase != from || next.blocked_reason != current.goal.blocked_reason {
                return Err("goal edit cannot change phase or blocked reason".into());
            }
            return Ok(());
        }
        Operation::Pause => {
            same_definition()?;
            from == Phase::Active && next.phase == Phase::Paused
        }
        Operation::Resume => {
            same_definition()?;
            if from == Phase::Complete
                || next.phase != Phase::Active
                || current.rounds_started >= next.max_goal_rounds
            {
                return Err(
                    "goal resume has an invalid phase transition or exhausted round budget".into(),
                );
            }
            return Ok(());
        }
        Operation::Complete => {
            same_definition()?;
            from != Phase::Complete && next.phase == Phase::Complete
        }
        Operation::Block => {
            same_definition()?;
            from == Phase::Active && next.phase == Phase::Blocked
        }
        Operation::Create => unreachable!("create is not a transition of the current goal"),
    };
    if !valid {
        return Err(format!("goal {name} has an invalid phase transition"));
    }
    Ok(())
}

/// 严格的折叠（0.12 的 applyGoalEvent），见过的 Goal id 不能再用。
#[derive(Default)]
struct Fold {
    current: Option<Current>,
    seen: HashSet<String>,
}

impl Fold {
    fn apply(&mut self, event: &Event) -> Result<(), String> {
        match event.kind.as_str() {
            "goal/change" => {
                let Some(record) = event.data.as_object().filter(|record| {
                    record.get("kind").and_then(Value::as_str) == Some("goal/change")
                }) else {
                    return Err(format!(
                        "goal change at session event {} has an invalid kind",
                        event.seq
                    ));
                };
                self.change(decode(record)?)
            }
            "user/message" => self.round(event),
            _ => Ok(()),
        }
    }

    fn change(&mut self, change: Change) -> Result<(), String> {
        match change {
            Change::Clear {
                cleared,
                cleared_at,
            } => {
                let Some(current) = &self.current else {
                    return Err("goal clear requires a current goal".into());
                };
                next_revision(&current.goal, &cleared, "clear")?;
                if cleared_at < current.updated_at {
                    return Err(
                        "goal clear timestamp cannot precede the current goal update".into(),
                    );
                }
                self.current = None;
            }
            Change::Snapshot {
                operation,
                goal,
                rounds_started,
                created_at,
                updated_at,
            } => {
                if operation == Operation::Create {
                    if goal.revision != 1
                        || goal.phase != Phase::Active
                        || rounds_started != 0
                        || self
                            .current
                            .as_ref()
                            .is_some_and(|current| current.goal.phase != Phase::Complete)
                        || self.seen.contains(&goal.id)
                    {
                        return Err("goal create requires a fresh active revision-one goal with zero rounds".into());
                    }
                    self.seen.insert(goal.id.clone());
                } else {
                    let Some(current) = &self.current else {
                        return Err(format!(
                            "goal {} requires a current goal",
                            operation.as_str()
                        ));
                    };
                    validate_transition(
                        current,
                        operation,
                        &goal,
                        rounds_started,
                        created_at,
                        updated_at,
                    )?;
                }
                self.current = Some(Current {
                    goal,
                    rounds_started,
                    created_at,
                    updated_at,
                });
            }
        }
        Ok(())
    }

    /// Goal 的一轮：只能是进行中的这个修订的下一轮，且不超过上限。
    fn round(&mut self, event: &Event) -> Result<(), String> {
        let source = &event.data["source"];
        if source["kind"] != "goal" {
            return Ok(());
        }
        let goal_id = source["goalId"].as_str().filter(|id| !id.is_empty());
        let revision = safe_integer(&source["revision"]).filter(|n| *n >= 1);
        let round = safe_integer(&source["round"]).filter(|n| *n >= 1);
        let (Some(goal_id), Some(revision), Some(round)) = (goal_id, revision, round) else {
            return Err("goal message source is invalid".into());
        };
        match &mut self.current {
            Some(current)
                if current.goal.phase == Phase::Active
                    && current.goal.id == goal_id
                    && current.goal.revision == revision
                    && round == current.rounds_started + 1
                    && round <= current.goal.max_goal_rounds =>
            {
                current.rounds_started = round;
                Ok(())
            }
            _ => Err(format!(
                "goal round at session event {} is not the next admitted round of the active goal",
                event.seq
            )),
        }
    }
}

/// 从日志折叠出当前的 Goal（0.12 的 goal 投影）；还没有、或已经清除时为 None。遇到第一个不合规则的记录就失败。
pub fn current(events: &[Event]) -> Result<Option<Current>, String> {
    let mut fold = Fold::default();
    for event in events {
        fold.apply(event).map_err(|error| {
            format!("goal replay failed at session event {}: {error}", event.seq)
        })?;
    }
    Ok(fold.current)
}

/// 规整目标（去掉首尾空白，不能为空）。
fn objective_of(text: &str) -> Result<String, GoalError> {
    let objective = js_trim(text);
    if objective.is_empty() {
        return Err(GoalError::new(
            "GOAL_INVALID_OBJECTIVE",
            "goal objective must be a non-empty string",
        ));
    }
    Ok(objective.to_owned())
}

/// 轮数上限：正的安全整数。
fn max_rounds_of(value: &Value) -> Result<u64, GoalError> {
    safe_integer(value).filter(|n| *n >= 1).ok_or_else(|| {
        GoalError::new(
            "GOAL_INVALID_MAX_ROUNDS",
            "maxGoalRounds must be a positive safe integer",
        )
    })
}

/// 要求给出的修订就是当前的 Goal。
fn expect<'a>(current: Option<&'a Current>, at: &GoalRef) -> Result<&'a Current, GoalError> {
    let Some(current) = current else {
        return Err(GoalError::new("GOAL_NOT_FOUND", "no current goal"));
    };
    if at.id != current.goal.id || at.revision != current.goal.revision {
        return Err(GoalError::new(
            "GOAL_STALE_REVISION",
            format!(
                "stale goal ref \"{}\" revision {}; current is \"{}\" revision {}",
                at.id, at.revision, current.goal.id, current.goal.revision
            ),
        ));
    }
    Ok(current)
}

fn transition_error(current: &Snapshot, operation: &str, allowed: &[Phase]) -> GoalError {
    let allowed: Vec<&str> = allowed.iter().map(|phase| phase.as_str()).collect();
    GoalError::new(
        "GOAL_INVALID_TRANSITION",
        format!(
            "cannot {operation} goal \"{}\" from phase \"{}\"; expected {}",
            current.id,
            current.phase.as_str(),
            allowed.join(" or ")
        ),
    )
}

/// 换一个阶段的下一个修订（受阻的原因不带过去）。
fn with_phase(current: &Snapshot, phase: Phase) -> Snapshot {
    Snapshot {
        revision: current.revision + 1,
        phase,
        blocked_reason: None,
        ..current.clone()
    }
}

/// 保留当前的计数与创建时间的变更；更新时间不早于上一次（墙上时钟往回拨时）。
fn keep(current: &Current, operation: Operation, goal: Snapshot) -> Change {
    Change::Snapshot {
        operation,
        goal,
        rounds_started: current.rounds_started,
        created_at: current.created_at,
        updated_at: now_millis().max(current.updated_at),
    }
}

/// 本进程里一个会话的 Goal 运行状态（0.12 的 activation 与 goal-round-driver 的 attempt）。
#[derive(Debug, Default)]
struct Runtime {
    armed: bool,
    /// 排进队列、这一轮还没结束的那一轮。
    round: Option<Reserved>,
}

/// 排给模型的一轮：它的消息 id 与来源。
#[derive(Debug, Clone, PartialEq, Eq)]
struct Reserved {
    goal_id: String,
    revision: u64,
    round: u64,
    message_id: String,
}

pub struct Goals {
    engine: Weak<Engine>,
    /// 按会话 id。读写与轮次的排定都在这把锁里，再去取会话的锁（顺序固定，不会反过来）。
    runtime: Mutex<HashMap<String, Runtime>>,
    /// 激活状态变了的会话 id 的订阅者（界面的 `goals.changes` 与 `goals.watch`）。
    watchers: Mutex<Vec<mpsc::UnboundedSender<String>>>,
    /// 给插件的两个观察点：变更在同步的锁里，发事件要等，排进这里由一个任务按顺序发出。
    notices: mpsc::UnboundedSender<Notice>,
}

/// 等着发给 `goal/changed`、`goal/activation-changed` 监听者的通知。
enum Notice {
    Changed(GoalChanged),
    Activation(GoalActivationChanged),
}

/// 按顺序发通知。没有插件监听时载荷都不准备（[`Goals::listened`]），这里也没有事可做。
async fn emit_notices(ctx: Context, mut notices: mpsc::UnboundedReceiver<Notice>) {
    while let Some(notice) = notices.recv().await {
        match notice {
            Notice::Changed(changed) => ctx.emit::<GoalChangedPoint>(changed).await,
            Notice::Activation(changed) => ctx.emit::<GoalActivationChangedPoint>(changed).await,
        }
    }
}

impl Goals {
    fn engine(&self) -> Result<Arc<Engine>, GoalError> {
        self.engine
            .upgrade()
            .ok_or_else(|| GoalError::plain("the agent core is gone"))
    }

    /// 会话的 Goal 激活着或排着一轮（会话据此不卸下：这两样只在本进程里，卸下就丢了）。
    pub(crate) fn armed(&self, session_id: &str) -> bool {
        self.runtime
            .lock()
            .unwrap()
            .get(session_id)
            .is_some_and(|entry| entry.armed || entry.round.is_some())
    }

    /// 订阅激活状态的变化：每次推一个会话 id。
    pub fn watch(&self) -> mpsc::UnboundedReceiver<String> {
        let (sender, receiver) = mpsc::unbounded_channel();
        self.watchers.lock().unwrap().push(sender);
        receiver
    }

    /// 这个扩展点现在有监听者。
    fn listened<P: 'static>(&self) -> bool {
        self.engine
            .upgrade()
            .is_some_and(|engine| engine.ctx.listened::<P>())
    }

    /// 激活状态变了：告诉界面的订阅者与插件。日志里的 Goal 记录不合规则时不告诉插件（同 0.12）。
    fn activation_changed(&self, runtime: &HashMap<String, Runtime>, session: &LiveSession) {
        self.watchers
            .lock()
            .unwrap()
            .retain(|watcher| watcher.send(session.id.clone()).is_ok());
        if !self.listened::<GoalActivationChangedPoint>() {
            return;
        }
        let Ok(current) = current(&session.state.lock().unwrap().events) else {
            return;
        };
        let goal = current.map(|current| {
            let view = self.view(runtime, &session.id, current);
            GoalActivationState {
                id: view.goal.id,
                revision: view.goal.revision,
                activation: view.activation,
            }
        });
        let _ = self.notices.send(Notice::Activation(GoalActivationChanged {
            session_id: session.id.clone(),
            goal,
        }));
    }

    fn view(&self, runtime: &HashMap<String, Runtime>, session_id: &str, current: Current) -> View {
        let armed = runtime.get(session_id).is_some_and(|entry| entry.armed);
        View {
            goal: current.goal,
            rounds_started: current.rounds_started,
            created_at: current.created_at,
            updated_at: current.updated_at,
            activation: if armed {
                Activation::Armed
            } else {
                Activation::Disarmed
            },
        }
    }

    /// 会话当前的 Goal；没有时为 None。
    pub fn get(&self, session: &LiveSession) -> Result<Option<View>, GoalError> {
        let runtime = self.runtime.lock().unwrap();
        let current = current(&session.state.lock().unwrap().events).map_err(GoalError::plain)?;
        Ok(current.map(|current| self.view(&runtime, &session.id, current)))
    }

    /// 记下一次变更：在会话锁里按此刻的日志校验并生成（`decide` 拿到当前的 Goal 与是否激活），之后更新激活状态
    /// （`armed` 为 None 时不变）。排着、还没被认领的那一轮随之撤下，由驱动按新的状态重新排。返回变更后的 Goal。
    fn commit(
        &self,
        runtime: &mut HashMap<String, Runtime>,
        session: &LiveSession,
        armed: Option<bool>,
        decide: impl FnOnce(Option<&Current>, bool) -> Result<Change, GoalError>,
    ) -> Result<Option<View>, GoalError> {
        self.engine()?.open_for_writing(session)?;
        let entry = runtime.entry(session.id.clone()).or_default();
        let was_armed = entry.armed;
        let (operation, at) = session.record_with(|events| {
            let current = current(events).map_err(GoalError::plain)?;
            let change = decide(current.as_ref(), was_armed)?;
            let event = Event::new("goal/change", change.data());
            Ok::<_, GoalError>((vec![event], change.described()))
        })?;
        if let Some(armed) = armed {
            entry.armed = armed;
        }
        let changed = entry.armed != was_armed;
        if let Some(reserved) = &entry.round
            && session.withdraw(&reserved.message_id)?
        {
            entry.round = None;
        }
        // 先后同 0.12：激活状态的通知在变更的通知之前
        if changed {
            self.activation_changed(runtime, session);
        }
        let current = current(&session.state.lock().unwrap().events).map_err(GoalError::plain)?;
        let view = current.map(|current| self.view(runtime, &session.id, current));
        if self.listened::<GoalChangedPoint>() {
            let _ = self.notices.send(Notice::Changed(GoalChanged {
                session_id: session.id.clone(),
                change: GoalChange {
                    operation: operation.to_owned(),
                    at,
                    goal: view.clone(),
                },
            }));
        }
        Ok(view)
    }

    /// 创建并激活（0.12 的 create）：已经完成的 Goal 可以被取代，其余阶段的要先清除或继续。`max_rounds` 没给时用默认上限。
    pub fn create(
        &self,
        session: &LiveSession,
        objective: &str,
        max_rounds: Option<&Value>,
    ) -> Result<View, GoalError> {
        let objective = objective_of(objective)?;
        let max_goal_rounds = max_rounds.map_or(Ok(DEFAULT_MAX_ROUNDS), max_rounds_of)?;
        let mut runtime = self.runtime.lock().unwrap();
        let view = self.commit(&mut runtime, session, Some(true), |current, _| {
            if let Some(current) = current
                && current.goal.phase != Phase::Complete
            {
                return Err(GoalError::new(
                    "GOAL_ALREADY_EXISTS",
                    format!(
                        "goal \"{}\" already exists with phase \"{}\"",
                        current.goal.id,
                        current.goal.phase.as_str()
                    ),
                ));
            }
            let now = now_millis();
            Ok(Change::Snapshot {
                operation: Operation::Create,
                goal: Snapshot {
                    id: format!("goal-{}", uuid::Uuid::new_v4()),
                    revision: 1,
                    objective,
                    phase: Phase::Active,
                    blocked_reason: None,
                    max_goal_rounds,
                },
                rounds_started: 0,
                created_at: now,
                updated_at: now,
            })
        })?;
        Ok(view.expect("a created goal is current"))
    }

    /// 改目标和（或）轮数上限，阶段与激活状态不变。
    pub fn edit(
        &self,
        session: &LiveSession,
        at: &GoalRef,
        objective: Option<&str>,
        max_rounds: Option<&Value>,
    ) -> Result<View, GoalError> {
        let mut runtime = self.runtime.lock().unwrap();
        let view = self.commit(&mut runtime, session, None, |current, _| {
            let current = expect(current, at)?;
            if objective.is_none() && max_rounds.is_none() {
                return Err(GoalError::new(
                    "GOAL_INVALID_EDIT",
                    "goal edit requires objective and/or maxGoalRounds",
                ));
            }
            let mut goal = current.goal.clone();
            goal.revision += 1;
            if let Some(objective) = objective {
                goal.objective = objective_of(objective)?;
            }
            if let Some(max_rounds) = max_rounds {
                goal.max_goal_rounds = max_rounds_of(max_rounds)?;
            }
            Ok(keep(current, Operation::Edit, goal))
        })?;
        Ok(view.expect("an edited goal is current"))
    }

    /// 换阶段的变更（暂停、完成）。
    fn transition(
        &self,
        runtime: &mut HashMap<String, Runtime>,
        session: &LiveSession,
        at: &GoalRef,
        operation: Operation,
        allowed: &[Phase],
        phase: Phase,
    ) -> Result<View, GoalError> {
        let view = self.commit(runtime, session, Some(false), |current, _| {
            let current = expect(current, at)?;
            if !allowed.contains(&current.goal.phase) {
                return Err(transition_error(&current.goal, operation.as_str(), allowed));
            }
            Ok(keep(current, operation, with_phase(&current.goal, phase)))
        })?;
        Ok(view.expect("a transitioned goal is current"))
    }

    /// 暂停进行中的 Goal 并解除激活。停下正在跑的一轮由调用方决定（界面暂停时停下，模型自己暂停时不停）。
    pub fn pause(&self, session: &LiveSession, at: &GoalRef) -> Result<View, GoalError> {
        let mut runtime = self.runtime.lock().unwrap();
        self.transition(
            &mut runtime,
            session,
            at,
            Operation::Pause,
            &[Phase::Active],
            Phase::Paused,
        )
    }

    /// 继续暂停或受阻的 Goal，或重新激活进行中但未激活的（宿主重启、出错之后），轮数还没用完时。
    pub fn resume(&self, session: &LiveSession, at: &GoalRef) -> Result<View, GoalError> {
        let mut runtime = self.runtime.lock().unwrap();
        let view = self.commit(&mut runtime, session, Some(true), |current, armed| {
            let current = expect(current, at)?;
            let goal = &current.goal;
            let resumable = [Phase::Active, Phase::Paused, Phase::Blocked];
            if !resumable.contains(&goal.phase) {
                return Err(transition_error(goal, "resume", &resumable));
            }
            if goal.phase == Phase::Active && armed {
                return Err(GoalError::new(
                    "GOAL_INVALID_TRANSITION",
                    format!("goal \"{}\" is already active and armed", goal.id),
                ));
            }
            if current.rounds_started >= goal.max_goal_rounds {
                return Err(GoalError::new(
                    "GOAL_INVALID_TRANSITION",
                    format!(
                        "goal \"{}\" exhausted {} goal rounds; increase maxGoalRounds before resuming",
                        goal.id, goal.max_goal_rounds
                    ),
                ));
            }
            Ok(keep(
                current,
                Operation::Resume,
                with_phase(goal, Phase::Active),
            ))
        })?;
        Ok(view.expect("a resumed goal is current"))
    }

    /// 标记完成并解除激活。
    pub fn complete(&self, session: &LiveSession, at: &GoalRef) -> Result<View, GoalError> {
        let mut runtime = self.runtime.lock().unwrap();
        self.transition(
            &mut runtime,
            session,
            at,
            Operation::Complete,
            &[Phase::Active, Phase::Paused, Phase::Blocked],
            Phase::Complete,
        )
    }

    /// 标记受阻并解除激活：`code` 是小写短横线的分类码，`message` 是给人和模型看的说明。
    pub fn block(
        &self,
        session: &LiveSession,
        at: &GoalRef,
        code: &str,
        message: &str,
    ) -> Result<View, GoalError> {
        let mut runtime = self.runtime.lock().unwrap();
        self.block_locked(&mut runtime, session, at, code, message)
    }

    fn block_locked(
        &self,
        runtime: &mut HashMap<String, Runtime>,
        session: &LiveSession,
        at: &GoalRef,
        code: &str,
        message: &str,
    ) -> Result<View, GoalError> {
        let view = self.commit(runtime, session, Some(false), |current, _| {
            let current = expect(current, at)?;
            if current.goal.phase != Phase::Active {
                return Err(transition_error(&current.goal, "block", &[Phase::Active]));
            }
            let message = js_trim(message);
            if !is_kebab(code) || message.is_empty() {
                return Err(GoalError::new(
                    "GOAL_INVALID_BLOCK_REASON",
                    "goal block reason requires a lower-kebab-case code and a non-empty message",
                ));
            }
            let goal = Snapshot {
                blocked_reason: Some(BlockReason {
                    code: code.to_owned(),
                    message: message.to_owned(),
                }),
                ..with_phase(&current.goal, Phase::Blocked)
            };
            Ok(keep(current, Operation::Block, goal))
        })?;
        Ok(view.expect("a blocked goal is current"))
    }

    /// 清除当前的 Goal（留下清除标记与历史）并解除激活，返回清除的标记。
    pub fn clear(&self, session: &LiveSession, at: &GoalRef) -> Result<GoalRef, GoalError> {
        let mut runtime = self.runtime.lock().unwrap();
        self.commit(&mut runtime, session, Some(false), |current, _| {
            let current = expect(current, at)?;
            Ok(Change::Clear {
                cleared: GoalRef {
                    id: current.goal.id.clone(),
                    revision: current.goal.revision + 1,
                },
                cleared_at: now_millis().max(current.updated_at),
            })
        })?;
        // 变更已按 `at` 核对过它就是当前的 Goal
        Ok(GoalRef {
            id: at.id.clone(),
            revision: at.revision + 1,
        })
    }

    /// 解除激活，不改持久的阶段与修订（一轮没有正常结束时）。
    fn disarm(&self, runtime: &mut HashMap<String, Runtime>, session: &LiveSession) {
        if let Some(entry) = runtime.get_mut(&session.id)
            && std::mem::take(&mut entry.armed)
        {
            self.activation_changed(runtime, session);
        }
    }

    /// 从外面解除激活（0.12 的 disarm）：不改阶段与修订，排着、还没被认领的那一轮撤下。没有当前的 Goal 时为 None。
    pub fn disarm_now(&self, session: &LiveSession) -> Result<Option<View>, GoalError> {
        let mut runtime = self.runtime.lock().unwrap();
        if let Some(entry) = runtime.get_mut(&session.id)
            && let Some(reserved) = &entry.round
            && session.withdraw(&reserved.message_id)?
        {
            entry.round = None;
        }
        self.disarm(&mut runtime, session);
        let current = current(&session.state.lock().unwrap().events).map_err(GoalError::plain)?;
        Ok(current.map(|current| self.view(&runtime, &session.id, current)))
    }
}

/// 作为一个核心插件注册（同 0.12 组合里的 goal 与 goal-round-driver 两行）：提供 Goal 服务、驱动轮次与界面的方法。
/// 模型用的工具是另一个插件（[`tools::plugin`]）。
pub fn plugin() -> PluginSpec {
    PluginSpec::new("goal", |ctx: Context, (): ()| async move {
        let engine = ctx
            .get(ENGINE)
            .ok_or_else(|| anyhow::anyhow!("agent engine is gone"))?;
        let (notices, notified) = mpsc::unbounded_channel();
        let goals = Arc::new(Goals {
            engine: Arc::downgrade(&engine),
            runtime: Mutex::new(HashMap::new()),
            watchers: Mutex::new(Vec::new()),
            notices,
        });
        ctx.provide(GOALS, goals.clone())?;
        ctx.spawn(emit_notices(ctx.clone(), notified));
        // 会话卸下了：它的运行状态（这时一定未激活、没有排着的轮）不再留着
        let released = goals.clone();
        ctx.on::<ftai_ext::SessionDisposed, _, _>(move |session_id: String| {
            released.runtime.lock().unwrap().remove(&session_id);
            async {}
        });
        driver::register(&ctx, &engine, &goals);
        remote::register(&ctx, &engine, &goals)?;
        service::provide(&ctx, &engine, &goals)?;
        Ok(())
    })
    .inject(&[ENGINE.name(), ftai_remote::REMOTE.name()])
}

#[cfg(test)]
mod tests;
