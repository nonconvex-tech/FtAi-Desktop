//! 交给模型的 Goal 工具（0.12 的 `tool-goal`）：`get_goal` 读当前的 Goal，`create_goal` 在用户直接的请求里创建，`update_goal`
//! 改目标、暂停、继续、标记完成或受阻；说明、参数、用法段与结果的文本同 0.12。
//!
//! 权限按调用所在这一轮的输入判断（同 0.12）：创建、编辑、暂停、继续要这一轮里有用户直接发来的消息（顶层会话）；完成与
//! 受阻另外允许在这个 Goal 自动发起的这一轮里做，此时受阻要求至少跑过配置的轮数，完成或受阻之后随结果排一条收尾说明，
//! 让模型在这一轮结束前给用户写总结。模型不能继续用户暂停的 Goal。

use std::path::PathBuf;
use std::sync::{Arc, Weak};

use ftai_ext::{PromptSection, ToolExecution, ToolSchema};
use ftai_framework::{Context, PluginSpec};
use ftai_session::Event;
use futures::FutureExt;
use futures::future::BoxFuture;
use serde::Serialize;
use serde_json::{Value, json};

use super::{Activation, BlockReason, GOALS, GoalError, GoalRef, Goals, Phase, View, safe_integer};
use crate::args::{self, js_trim};
use crate::engine::{Engine, LiveSession};
use crate::registry::{TOOLS, Tool, ToolExecutor, ToolResult};
use crate::remote::ENGINE;

/// 用法段的顺序（0.12 系统提示段的 TOOL_GOAL）。
const SECTION_ORDER: i32 = 2400;
/// 自动的轮次里至少跑过几轮才能标记受阻（0.12 的 `tool-goal` 的 blockedAfterConsecutiveRounds 默认值，组合包没有改）。
pub(super) const BLOCKED_AFTER: u64 = 3;

const GET_DESCRIPTION: &str =
    "Read the current session goal, including the id and revision that update_goal requires.";
const CREATE_DESCRIPTION: &str = "Create a persisted goal that keeps this session working across automatic continuation rounds. Use it when the direct human request is a long-running objective, even if the user did not say \"goal\"; not for single-turn work.";
const UPDATE_DESCRIPTION: &str = "Update the current goal.";

/// 用法段（更新自 0.12 的 `tool-goal` guidance：去掉 disarmed/rearm 等内部术语，明确恢复/分叉后暂停及人工暂停不可由模型恢复）。
fn guidance() -> String {
    format!(
        "create_goal may infer goal intent from a direct human request in any language. An active goal is paused when the session is resumed or forked: when the user asks to continue or resume in any wording or language, use update_goal action resume to reactivate it (action resume cannot resume a goal paused by the user). Mark complete only when the objective is actually achieved. Mark blocked only after the same blocking condition persists for at least {BLOCKED_AFTER} consecutive goal rounds, and report that concrete condition in blocked_reason; difficulty, uncertainty, or useful remaining work is not blocked."
    )
}

fn get_parameters() -> Value {
    json!({ "type": "object", "properties": {} })
}

fn create_parameters() -> Value {
    json!({
        "type": "object",
        "properties": {
            "objective": { "type": "string", "description": "The concrete completion objective inferred from the direct human request." },
            "max_goal_rounds": { "type": "number", "description": format!("Optional positive safe-integer limit on automatic continuation rounds. Defaults to {}.", super::DEFAULT_MAX_ROUNDS) }
        },
        "required": ["objective"]
    })
}

fn update_parameters() -> Value {
    json!({
        "type": "object",
        "properties": {
            "goal_id": { "type": "string", "description": "Exact id returned by get_goal." },
            "revision": { "type": "number", "description": "Exact positive revision returned by get_goal." },
            "action": {
                "type": "string",
                "description": format!("edit, pause, and resume require a direct top-level human request; resume cannot resume a goal paused by the user. complete and blocked are also allowed during an automatic continuation of this goal; blocked is rejected before at least {BLOCKED_AFTER} consecutive goal rounds."),
                "enum": ["edit", "pause", "resume", "complete", "blocked"]
            },
            "objective": { "type": "string", "description": "Replacement objective; valid only with action edit." },
            "max_goal_rounds": { "type": "number", "description": "Replacement positive safe-integer cap; valid only with action edit." },
            "blocked_reason": { "type": "string", "description": "Required only with action blocked: the concrete condition that persisted across rounds and blocks progress." }
        },
        "required": ["goal_id", "revision", "action"]
    })
}

/// 三个工具：种类、名字、说明与参数。
fn definitions() -> [(Kind, &'static str, &'static str, Value); 3] {
    [
        (Kind::Get, "get_goal", GET_DESCRIPTION, get_parameters()),
        (
            Kind::Create,
            "create_goal",
            CREATE_DESCRIPTION,
            create_parameters(),
        ),
        (
            Kind::Update,
            "update_goal",
            UPDATE_DESCRIPTION,
            update_parameters(),
        ),
    ]
}

/// 完成或受阻之后要模型写的收尾说明（0.12 的 `tool-goal` 的 renderWrapupContext）。
fn wrapup(objective: &str, blocked_reason: Option<&str>) -> String {
    let quote = |text: &str| serde_json::to_string(text).expect("strings serialize");
    let heading = format!("Objective: {}\n", quote(objective));
    match blocked_reason {
        None => format!(
            "<goal_complete>\n{heading}The goal is marked complete and this autonomous run is ending. Write the closing message to the user now: state the outcome, summarize what was done and how it was verified, and point to the concrete results (files, commits, or other artifacts). Report only what earlier rounds and tool results in this session actually establish; when a detail is not in the session, say so instead of inventing it. Note anything the user should review or do next. Address the user directly. Do not call any more tools in this run; further work waits for the user's next instruction.\n</goal_complete>"
        ),
        Some(reason) => format!(
            "<goal_blocked>\n{heading}Blocked: {}\nThe goal is marked blocked and this autonomous run is ending. Write the closing message to the user now: state what has been completed so far, describe the concrete blocking condition and what you tried, and say exactly what you need from the user to continue. Report only what earlier rounds and tool results in this session actually establish; when a detail is not in the session, say so instead of inventing it. Address the user directly. Do not call any more tools in this run; further work waits for the user's next instruction.\n</goal_blocked>",
            quote(reason)
        ),
    }
}

/// 工具这一层拒绝的调用（0.12 的 `tool-goal` 抛的 HarnessError）。
struct Rejected {
    code: &'static str,
    message: String,
}

fn rejected(code: &'static str, message: impl Into<String>) -> Rejected {
    Rejected {
        code,
        message: message.into(),
    }
}

enum Failure {
    Tool(Rejected),
    Goal(GoalError),
}

impl From<Rejected> for Failure {
    fn from(rejected: Rejected) -> Failure {
        Failure::Tool(rejected)
    }
}

impl From<GoalError> for Failure {
    fn from(error: GoalError) -> Failure {
        Failure::Goal(error)
    }
}

impl Failure {
    /// 失败的结果：错误名同 0.12 的类名（工具层的 HarnessError、服务的 GoalError）；日志不合规则等普通错误不带错误名。
    fn result(self) -> ToolResult {
        match self {
            Failure::Tool(Rejected { code, message }) => {
                ToolResult::failed(&message, "HarnessError", code)
            }
            Failure::Goal(GoalError {
                code: Some(code),
                message,
            }) => ToolResult::failed(&message, "GoalError", code),
            Failure::Goal(GoalError {
                code: None,
                message,
            }) => ToolResult::error(&message),
        }
    }
}

/// 调用所在的会话与这一轮（0.12 的 goalToolExecution）：会话要在运行，这一轮还没结束；`turn` 是这一轮 `turn/start` 之后的事件。
struct Execution {
    session: Arc<LiveSession>,
    turn: Vec<Event>,
}

fn execution(engine: &Weak<Engine>, exec: &ToolExecution) -> Result<Execution, Rejected> {
    let not_live = || {
        rejected(
            "GOAL_TOOL_DRIVER_REQUIRED",
            "goal tools require the exact live calling agent inside its active driver",
        )
    };
    let session = engine
        .upgrade()
        .and_then(|engine| engine.session(&exec.agent.id).ok().flatten())
        .ok_or_else(not_live)?;
    if !session.running() {
        return Err(not_live());
    }
    let turn = {
        let state = session.state.lock().unwrap();
        let start = state
            .events
            .iter()
            .rposition(|event| event.kind == "turn/start" || event.kind == "turn/end")
            .filter(|index| state.events[*index].kind == "turn/start");
        let Some(start) = start else {
            return Err(rejected(
                "GOAL_TOOL_DRIVER_REQUIRED",
                "goal tools require an open model turn",
            ));
        };
        state.events[start + 1..].to_vec()
    };
    Ok(Execution { session, turn })
}

impl Execution {
    /// 这一轮里有用户直接发来的消息，且是顶层会话（子 agent 收到的都是父 agent 转来的）。
    fn direct_human(&self) -> bool {
        self.session.header().origin.is_none()
            && self
                .turn
                .iter()
                .any(|event| event.kind == "user/message" && event.data["source"]["kind"] == "user")
    }

    /// 这一轮就是当前这个 Goal 自动发起的、最近的那一轮。
    fn goal_round(&self, goal: &View) -> bool {
        self.turn.iter().any(|event| {
            let source = &event.data["source"];
            event.kind == "user/message"
                && source["kind"] == "goal"
                && source["goalId"] == goal.goal.id.as_str()
                && source["revision"] == goal.goal.revision
                && source["round"] == goal.rounds_started
        })
    }

    fn require_direct_human(&self) -> Result<(), Rejected> {
        if self.direct_human() {
            return Ok(());
        }
        Err(rejected(
            "GOAL_TOOL_AUTHORITY_REQUIRED",
            "this goal operation requires a direct human turn on a top-level agent",
        ))
    }
}

/// 交给模型的结果（0.12 的 goalValue）：键的顺序同 0.12 的 JSON。
#[derive(Serialize)]
struct Output<'a> {
    goal: Option<OutputGoal<'a>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    activation: Option<Activation>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct OutputGoal<'a> {
    id: &'a str,
    revision: u64,
    objective: &'a str,
    phase: Phase,
    rounds_started: u64,
    max_goal_rounds: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    blocked_reason: Option<&'a BlockReason>,
}

fn output(goal: Option<&View>) -> String {
    let value = Output {
        goal: goal.map(|view| OutputGoal {
            id: &view.goal.id,
            revision: view.goal.revision,
            objective: &view.goal.objective,
            phase: view.goal.phase,
            rounds_started: view.rounds_started,
            max_goal_rounds: view.goal.max_goal_rounds,
            blocked_reason: view.goal.blocked_reason.as_ref(),
        }),
        activation: goal.map(|view| view.activation),
    };
    serde_json::to_string(&value).expect("goal values serialize")
}

/// 可选文本是否有内容（严格 schema 下模型用空串填不需要的参数）。
fn text<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value
        .get(key)
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
}

/// 非 edit 动作下，可选轮数上限是否为真实传参（严格 schema 下模型会用 0 或 null 填不需要的数字参数）。
fn non_placeholder_round_cap<'a>(value: &'a Value, key: &str) -> Option<&'a Value> {
    value
        .get(key)
        .filter(|cap| !cap.is_null() && cap.as_f64().is_none_or(|n| n != 0.0))
}

#[derive(Clone, Copy)]
enum Kind {
    Get,
    Create,
    Update,
}

struct GoalTool {
    kind: Kind,
    engine: Weak<Engine>,
    goals: Arc<Goals>,
}

impl ToolExecutor for GoalTool {
    fn execute(&self, exec: ToolExecution, _cwd: PathBuf) -> BoxFuture<'static, ToolResult> {
        let (kind, engine, goals) = (self.kind, self.engine.clone(), self.goals.clone());
        async move {
            let parameters = match kind {
                Kind::Get => get_parameters(),
                Kind::Create => create_parameters(),
                Kind::Update => update_parameters(),
            };
            let value = args::parse(&exec.arguments);
            let violations = args::violations(&parameters, &value);
            if !violations.is_empty() {
                return ToolResult::failed(
                    &format!("invalid arguments: {}", violations.join("; ")),
                    "ToolArgsError",
                    "INVALID_ARGS",
                );
            }
            let outcome = match kind {
                Kind::Get => get(&engine, &goals, &exec),
                Kind::Create => create(&engine, &goals, &exec, &value),
                Kind::Update => update(&engine, &goals, &exec, &value),
            };
            outcome.unwrap_or_else(Failure::result)
        }
        .boxed()
    }
}

fn get(engine: &Weak<Engine>, goals: &Goals, exec: &ToolExecution) -> Result<ToolResult, Failure> {
    let execution = execution(engine, exec)?;
    let goal = goals.get(&execution.session)?;
    Ok(ToolResult::ok(output(goal.as_ref())))
}

fn create(
    engine: &Weak<Engine>,
    goals: &Goals,
    exec: &ToolExecution,
    value: &Value,
) -> Result<ToolResult, Failure> {
    let execution = execution(engine, exec)?;
    execution.require_direct_human()?;
    let objective = value["objective"].as_str().unwrap_or_default();
    let goal = goals.create(&execution.session, objective, value.get("max_goal_rounds"))?;
    Ok(ToolResult::ok(output(Some(&goal))))
}

fn update(
    engine: &Weak<Engine>,
    goals: &Goals,
    exec: &ToolExecution,
    value: &Value,
) -> Result<ToolResult, Failure> {
    let execution = execution(engine, exec)?;
    let goal_id = value["goal_id"].as_str().unwrap_or_default();
    let revision = safe_integer(&value["revision"]).filter(|revision| *revision >= 1);
    let (false, Some(revision)) = (goal_id.is_empty() || js_trim(goal_id) != goal_id, revision)
    else {
        return Err(rejected(
            "GOAL_TOOL_INVALID_UPDATE",
            "goal_id must be non-empty and revision must be a positive safe integer",
        )
        .into());
    };
    let at = GoalRef {
        id: goal_id.to_owned(),
        revision,
    };
    let objective = text(value, "objective");
    // edit 透传原始 max_goal_rounds 交给服务端校验，确保 <= 0 被明确拒绝；
    // 非 edit 动作忽略 0 / null 占位值，避免严格 schema 下模型无法完成 pause / resume / complete / blocked。
    let raw_max_rounds = value.get("max_goal_rounds");
    let non_edit_max_rounds = non_placeholder_round_cap(value, "max_goal_rounds");
    let blocked_reason = text(value, "blocked_reason");
    let session = &execution.session;
    let action = value["action"].as_str().unwrap_or_default();
    match action {
        "edit" => {
            execution.require_direct_human()?;
            if blocked_reason.is_some() {
                return Err(rejected(
                    "GOAL_TOOL_INVALID_UPDATE",
                    "blocked_reason is valid only with action blocked",
                )
                .into());
            }
            let goal = goals.edit(session, &at, objective, raw_max_rounds)?;
            Ok(ToolResult::ok(output(Some(&goal))))
        }
        "pause" | "resume" => {
            execution.require_direct_human()?;
            if objective.is_some() || non_edit_max_rounds.is_some() || blocked_reason.is_some() {
                return Err(rejected("GOAL_TOOL_INVALID_UPDATE", "objective and max_goal_rounds are valid only with action edit; blocked_reason is valid only with action blocked").into());
            }
            let current = goals.get(session)?;
            if action == "resume"
                && current.is_some_and(|current| {
                    current.goal.id == at.id
                        && current.goal.revision == at.revision
                        && current.goal.phase == Phase::Paused
                })
            {
                return Err(rejected(
                    "GOAL_TOOL_RESUME_PAUSED",
                    "the model cannot resume a paused goal; the user must resume it",
                )
                .into());
            }
            // 模型自己暂停时不停下这一轮（它正在这一轮里），同 0.12 只在调用方不是这个 agent 时取消
            let goal = match action {
                "pause" => goals.pause(session, &at)?,
                _ => goals.resume(session, &at)?,
            };
            Ok(ToolResult::ok(output(Some(&goal))))
        }
        _ => {
            // complete 或 blocked：用户直接要求的，或这个 Goal 自动发起的这一轮
            let round = if execution.direct_human() {
                None
            } else {
                match goals.get(session)? {
                    Some(goal) if execution.goal_round(&goal) => Some(goal),
                    _ => {
                        return Err(rejected(
                            "GOAL_TOOL_AUTHORITY_REQUIRED",
                            "complete and blocked require a direct human turn or the current goal round",
                        )
                        .into());
                    }
                }
            };
            if objective.is_some() || non_edit_max_rounds.is_some() {
                return Err(rejected(
                    "GOAL_TOOL_INVALID_UPDATE",
                    "objective and max_goal_rounds are valid only with action edit",
                )
                .into());
            }
            let blocked = action == "blocked";
            if !blocked && blocked_reason.is_some() {
                return Err(rejected(
                    "GOAL_TOOL_INVALID_UPDATE",
                    "blocked_reason is valid only with action blocked",
                )
                .into());
            }
            let reason = value["blocked_reason"].as_str().unwrap_or_default();
            if blocked && js_trim(reason).is_empty() {
                return Err(rejected(
                    "GOAL_TOOL_INVALID_UPDATE",
                    "blocked_reason is required with action blocked",
                )
                .into());
            }
            if blocked
                && let Some(goal) = &round
                && goal.rounds_started < BLOCKED_AFTER
            {
                return Err(rejected(
                    "GOAL_TOOL_BLOCK_THRESHOLD",
                    format!(
                        "blocked requires at least {BLOCKED_AFTER} consecutive goal rounds; current round is {}",
                        goal.rounds_started
                    ),
                )
                .into());
            }
            let goal = match blocked {
                false => goals.complete(session, &at)?,
                true => goals.block(session, &at, "model-reported", reason)?,
            };
            let mut result = ToolResult::ok(output(Some(&goal)));
            // 自动的这一轮里完成或受阻：这一轮不再接着跑，排一条收尾说明，让模型先给用户写总结
            if round.is_some() {
                let text = wrapup(&goal.goal.objective, blocked.then_some(reason));
                let summary =
                    crate::turn::bound_summary(&format!("{action}: {}", goal.goal.objective));
                result.contexts.push(crate::prompt::user_message(
                    &text,
                    json!({ "kind": "tool-goal", "form": "notice", "summary": summary }),
                ));
            }
            Ok(result)
        }
    }
}

/// 作为一个核心插件注册（同组合包 ftai 预设里的 tool-goal 一行）：三个工具与用法段，停用时随之撤销。
pub fn plugin() -> PluginSpec {
    PluginSpec::new("tool-goal", |ctx: Context, (): ()| async move {
        let registry = ctx
            .get(TOOLS)
            .ok_or_else(|| anyhow::anyhow!("tool registry is gone"))?;
        let engine = ctx
            .get(ENGINE)
            .ok_or_else(|| anyhow::anyhow!("agent engine is gone"))?;
        let goals = ctx
            .get(GOALS)
            .ok_or_else(|| anyhow::anyhow!("goal service is gone"))?;
        registry.section(
            &ctx,
            None,
            PromptSection {
                name: "tool:goal".into(),
                order: SECTION_ORDER,
                text: guidance(),
            },
        );
        for (kind, name, description, parameters) in definitions() {
            registry.register(
                &ctx,
                None,
                Tool {
                    schema: ToolSchema {
                        name: name.into(),
                        description: description.into(),
                        parameters,
                    },
                    executor: Arc::new(GoalTool {
                        kind,
                        engine: Arc::downgrade(&engine),
                        goals: goals.clone(),
                    }),
                    needs_approval: false,
                },
            )?;
        }
        Ok(())
    })
    .inject(&[TOOLS.name(), ENGINE.name(), GOALS.name()])
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::goal::Snapshot;

    /// 核对 Goal 工具定义、用法段、轮次提示词及收尾说明（基于 0.12 样本 `tests/fixtures/goal.json` 更新为直白说明）。
    #[test]
    fn goal_tools_match_0_12_byte_for_byte() {
        let fixture: Value =
            serde_json::from_str(include_str!("../../tests/fixtures/goal.json")).unwrap();
        let tools: Vec<Value> = definitions()
            .into_iter()
            .map(|(_, name, description, parameters)| {
                json!({ "name": name, "description": description, "parameters": parameters })
            })
            .collect();
        assert_eq!(Value::Array(tools), fixture["tools"]);
        assert_eq!(fixture["sections"][0]["name"], "tool:goal");
        assert_eq!(fixture["sections"][0]["text"], guidance());

        let objective = fixture["objective"].as_str().unwrap();
        let goal = |revision, phase, blocked_reason| View {
            goal: Snapshot {
                id: "goal-1".into(),
                revision,
                objective: objective.into(),
                phase,
                blocked_reason,
                max_goal_rounds: 5,
            },
            rounds_started: 3,
            created_at: 1,
            updated_at: 2,
            activation: Activation::Disarmed,
        };
        assert_eq!(
            fixture["round"]["text"],
            crate::goal::driver::round_prompt(&goal(2, Phase::Active, None).goal, 4)
        );

        let context = |action: &str, reason: Option<&str>| {
            let summary = crate::turn::bound_summary(&format!("{action}: {objective}"));
            json!({ "text": wrapup(objective, reason), "source": { "kind": "tool-goal", "form": "notice", "summary": summary } })
        };
        let complete = goal(3, Phase::Complete, None);
        assert_eq!(fixture["complete"]["output"], output(Some(&complete)));
        assert_eq!(
            fixture["complete"]["contexts"],
            json!([context("complete", None)])
        );
        let reason = " CI is \"down\"\n";
        let blocked = goal(
            3,
            Phase::Blocked,
            Some(BlockReason {
                code: "model-reported".into(),
                message: js_trim(reason).into(),
            }),
        );
        assert_eq!(fixture["blocked"]["output"], output(Some(&blocked)));
        assert_eq!(
            fixture["blocked"]["contexts"],
            json!([context("blocked", Some(reason))])
        );
    }

    #[test]
    fn values_keep_the_0_12_key_order() {
        assert_eq!(output(None), r#"{"goal":null}"#);
        let view = View {
            goal: Snapshot {
                id: "goal-1".into(),
                revision: 3,
                objective: "Ship it".into(),
                phase: Phase::Blocked,
                blocked_reason: Some(BlockReason {
                    code: "model-reported".into(),
                    message: "CI is down".into(),
                }),
                max_goal_rounds: 10,
            },
            rounds_started: 4,
            created_at: 1,
            updated_at: 2,
            activation: Activation::Disarmed,
        };
        assert_eq!(
            output(Some(&view)),
            r#"{"goal":{"id":"goal-1","revision":3,"objective":"Ship it","phase":"blocked","roundsStarted":4,"maxGoalRounds":10,"blockedReason":{"code":"model-reported","message":"CI is down"}},"activation":"disarmed"}"#
        );
    }
}
