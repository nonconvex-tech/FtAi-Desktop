//! Orchestrator 模式（docs/rust-host/orchestrator.md）：同一个会话、同一轮里在规划模型与执行模型之间切换。规划模型调查、
//! 写计划，调用 `exit_plan_mode` 之后这一轮接下来的步骤由执行模型照计划做；执行模型调用 `enter_plan_mode`、或没交回就停下
//! 时换回规划模型。对用户来说从发消息到交还给他始终是一轮，只是中间换了模型：变更、产出、用量与停止都按这一轮算。
//!
//! 持久的状态都在会话日志里，宿主重启后照日志恢复：
//! - 这一对模型记在 [`SELECTION_EVENT`]（关掉时 `pair` 为 null）；`model/selection` 记的是规划模型，所以不认识这个模式的
//!   地方（压缩、远程控制）看到的是一个普通会话。
//! - 每次换模型记一条 [`PHASE_EVENT`]。一轮从规划开始，阶段是开轮之后最后一条 [`PHASE_EVENT`] 记的那个，所以每条用户
//!   消息都从规划开始，被停下或出错的一轮之后也是。
//! - 交接、交回与要求交回的消息都是 `user/message`，排在下一步的输入里，模型看到的输入能从日志重建。
//!
//! 这个模式的工具、协议段、门禁与收起的工具按会话套在工具注册表上（[`Orchestrator::sync`]），没有开这个模式的会话
//! 完全不受影响。

pub mod protocol;
mod tools;

use std::collections::HashMap;
use std::sync::{Arc, Mutex, Weak};

use ftai_ext::{PreStep, PreStepDecision, PreStepPoint, ToolExecution, ToolFilter};
use ftai_framework::{Context, PluginSpec, ServiceKey};
use ftai_session::Event;
use futures::FutureExt;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::engine::{Engine, LiveSession};
use crate::inbox::Target;
use crate::remote::ENGINE;
use protocol::ENTER_TOOL;

pub const ORCHESTRATOR: ServiceKey<Orchestrator> = ServiceKey::new("orchestrator");

/// 会话选了哪一对模型。0.12 不认识，按 ignorable 跳过。
pub const SELECTION_EVENT: &str = "plugin:ftai/orchestrator-selection";
/// 这一轮里换了模型（`phase` 是换到的阶段）。不认识它的读取方按 ignorable 跳过。
pub const PHASE_EVENT: &str = "plugin:ftai/orchestrator-phase";
/// 交接消息的来源。
pub const SOURCE_KIND: &str = "orchestrator";
/// 模型目录里这个模式的合成项的 id 前缀：路由每配一对模型，模型清单末尾就多出一项 `orchestrator:<那一对的 id>`，选它
/// 就是开这个模式。它不是真的模型，不会出现在 `model/selection` 与请求里。
const MODEL_PREFIX: &str = "orchestrator:";

/// 路由上 id 为 `entry` 的那一对模型在模型目录里的 id。
pub fn model_id(entry: &str) -> String {
    format!("{MODEL_PREFIX}{entry}")
}

/// 模型 id 是这个模式的合成项时，给出它指的那一对模型的 id；真的模型为 None。
pub fn entry_of(model: &str) -> Option<&str> {
    model.strip_prefix(MODEL_PREFIX)
}

/// 执行模型接手之后走满这么多步还没交回，要求它带状态报告交回（产品约束 7）。只防跑偏了停不下来：正常照计划做
/// 走不到这个数，不会在干活当中被打断。
const REVIEW_INTERVAL: u64 = 100;
/// 一条用户消息之后最多交给执行模型这么多次（产品约束 6）。
pub(crate) const MAX_HANDOFFS: u64 = 20;
/// 协议段排在各工具的用法段之后：它声明与前面的工作流程冲突时以它为准。
const SECTION_ORDER: i32 = 9000;
/// 规划阶段拒绝的工具：改文件的。命令无法可靠判断是否只读，不拦，由协议段约束（产品约束 5）。
const EDITING_TOOLS: &[&str] = &["write", "edit"];
/// 这个模式下收起的工具：子 agent（含 list_agents）与 Goal（产品约束 3、4）。
const HIDDEN_TOOLS: &[&str] = &[
    "subagent",
    "subagent_fork",
    "send_message",
    "interrupt_agent",
    "list_agents",
    "get_goal",
    "create_goal",
    "update_goal",
];

/// 一个角色用的模型。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoleModel {
    pub provider: String,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
}

/// 规划模型与执行模型。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Pair {
    /// 这一对在它那条路由上的 id（[`ftai_llm::routes::OrchestratorModels::id`]）：会话目录据此给出界面选着的是哪一项。
    pub id: String,
    pub planner: RoleModel,
    pub executor: RoleModel,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Phase {
    Planning,
    Executing,
}

/// 会话当前选的这一对模型；没开这个模式时为 None。
pub fn pair(events: &[Event]) -> Option<Pair> {
    let selection = events
        .iter()
        .rev()
        .find(|event| event.kind == SELECTION_EVENT)?;
    serde_json::from_value(selection.data["pair"].clone()).ok()
}

/// 现在的阶段：开轮之后最后一次换模型换到的那个；这一轮还没换过就是规划。
pub fn phase(events: &[Event]) -> Phase {
    for event in events.iter().rev() {
        match event.kind.as_str() {
            PHASE_EVENT if event.data["phase"] == "planning" => return Phase::Planning,
            PHASE_EVENT => return Phase::Executing,
            "turn/start" => return Phase::Planning,
            _ => {}
        }
    }
    Phase::Planning
}

/// 消息是这个模式的哪一种（`handoff`、`handback`、`review-request`）；别的消息为 None。
fn form_of(message: &Value) -> Option<&str> {
    (message["source"]["kind"] == SOURCE_KIND)
        .then(|| message["source"]["form"].as_str())
        .flatten()
}

/// 这一轮里已经要求过交回、还没交回。
fn review_pending(events: &[Event]) -> bool {
    events
        .iter()
        .rev()
        .take_while(|event| event.kind != PHASE_EVENT && event.kind != "turn/start")
        .any(|event| event.kind == "user/message" && form_of(&event.data) == Some("review-request"))
}

/// 最后一条用户自己发的消息之后，交给执行模型的次数。
pub(crate) fn handoffs_since_user(events: &[Event]) -> u64 {
    events
        .iter()
        .rev()
        .filter(|event| event.kind == "user/message")
        .take_while(|event| event.data["source"]["kind"] != "user")
        .filter(|event| form_of(&event.data) == Some("handoff"))
        .count() as u64
}

/// 执行阶段这一步用的模型（`model/selection` 的形状）；规划阶段与没开这个模式时为 None，用会话自己的选择。
pub(crate) fn executing_model(events: &[Event]) -> Option<Value> {
    let pair = pair(events)?;
    (phase(events) == Phase::Executing)
        .then(|| serde_json::to_value(pair.executor).expect("role models serialize"))
}

/// 换模型：记下换到的阶段，把交接消息排到下一步输入的最前面（用户这时插进来的话排在它后面）。这一轮接着走，下一步
/// 就用换到的模型。
pub(crate) fn hand_over(session: &LiveSession, to: Phase, text: &str) -> anyhow::Result<()> {
    let (phase, form) = match to {
        Phase::Planning => ("planning", "handback"),
        Phase::Executing => ("executing", "handoff"),
    };
    let message = crate::prompt::user_message(text, json!({ "kind": SOURCE_KIND, "form": form }));
    session.splice(Target::NextStep, 0, 0, vec![message], false)?;
    let mut event = Event::new(PHASE_EVENT, json!({ "phase": phase }));
    event.ignorable = true;
    session.record_one(event)?;
    Ok(())
}

/// 这一轮走到了能结束的地方。执行模型没有交回就停下时替它交回，这一轮接着由规划模型走：执行模型可能做完了，也可能
/// 说完下一步要做什么就停了，都由规划模型核对之后续交或收尾。规划模型续交的次数受 [`MAX_HANDOFFS`] 限制，不会无止境
/// 地来回。用户这时插了话的不替它交回：下一步执行模型会被要求带状态报告交回。
pub(crate) fn execution_stopped(session: &LiveSession) {
    // 先看队列再锁会话状态：读队列也要这把锁
    let steered = !session.inbox().next_step.is_empty();
    let report = {
        let state = session.state.lock().unwrap();
        let executing = pair(&state.events).is_some() && phase(&state.events) == Phase::Executing;
        (executing && !steered).then(|| last_words(&state.events))
    };
    let Some(report) = report else { return };
    if let Err(error) = hand_over(
        session,
        Phase::Planning,
        &protocol::unreported_handback(&report),
    ) {
        tracing::warn!(
            session = session.id,
            "orchestrator hand-back not queued: {error:#}"
        );
    }
}

/// 最后这一轮里模型最后一次说的话（只取文字）。
fn last_words(events: &[Event]) -> String {
    events
        .iter()
        .rev()
        .take_while(|event| event.kind != "turn/start")
        .find(|event| event.kind == "assistant/message")
        .and_then(|event| event.data["message"]["content"].as_array())
        .into_iter()
        .flatten()
        .filter(|part| part["type"] == "text")
        .filter_map(|part| part["text"].as_str())
        .collect::<Vec<_>>()
        .join("\n")
        .trim()
        .to_owned()
}

/// 会话读进了内存：开着这个模式的套上它的工具、协议段与门禁。
pub(crate) fn loaded(engine: &Engine, session: &str, events: &[Event]) {
    if let Some(orchestrator) = engine.ctx.get(ORCHESTRATOR) {
        orchestrator.sync(session, events);
    }
}

/// 执行模型接手之后已经走完的步数。
fn steps_since_handoff(events: &[Event]) -> u64 {
    events
        .iter()
        .rev()
        .take_while(|event| event.kind != PHASE_EVENT)
        .filter(|event| event.kind == "step/end")
        .count() as u64
}

/// 执行阶段的这一步要不要求交回：用户发来了消息，或走满了复查的间隔。已经要求过的不再要求。
fn review_request(events: &[Event], input: &PreStep) -> Option<String> {
    if pair(events).is_none() || phase(events) != Phase::Executing || review_pending(events) {
        return None;
    }
    if input
        .claimed
        .iter()
        .any(|message| message["source"]["kind"] == "user")
    {
        return Some(protocol::interruption_request());
    }
    let steps = steps_since_handoff(events);
    (steps >= REVIEW_INTERVAL).then(|| protocol::review_request(steps))
}

/// 执行阶段计划被压缩掉了：最后一次给出计划之后又成功压缩过一次时，返回要重发的计划原文。压缩把早先的消息换成摘要，
/// 计划是执行模型唯一的依据，不能只剩摘要里的转述。
fn compacted_plan(events: &[Event]) -> Option<String> {
    if pair(events).is_none() || phase(events) != Phase::Executing {
        return None;
    }
    let carries_plan = |event: &Event| {
        event.kind == "user/message"
            && matches!(form_of(&event.data), Some("handoff" | "plan-repeat"))
    };
    let given = events.iter().rposition(carries_plan)?;
    let compacted = events[given..]
        .iter()
        .any(|event| event.kind == "compaction/end" && event.data.get("error").is_none());
    if !compacted {
        return None;
    }
    let handoff = events
        .iter()
        .rev()
        .find(|event| event.kind == "user/message" && form_of(&event.data) == Some("handoff"))?;
    let text: String = handoff.data["content"]
        .as_array()?
        .iter()
        .filter_map(|block| block["text"].as_str())
        .collect();
    protocol::plan_in(&text).map(str::to_owned)
}

/// 执行阶段的这一步要加在输入后面的消息（种类与文字）：压缩之后重发的计划，以及要求交回。
fn step_messages(events: &[Event], input: &PreStep) -> Vec<(&'static str, String)> {
    let repeat = compacted_plan(events).map(|plan| ("plan-repeat", protocol::plan_repeat(&plan)));
    let review = review_request(events, input).map(|text| ("review-request", text));
    repeat.into_iter().chain(review).collect()
}

/// 门禁：规划阶段拒绝改文件的工具；复查到期后、交回之前拒绝其他全部工具。
fn refusal(events: &[Event], tool: &str) -> Option<String> {
    match phase(events) {
        Phase::Planning => EDITING_TOOLS
            .contains(&tool)
            .then(|| protocol::plan_mode_refusal(tool)),
        Phase::Executing => (tool != ENTER_TOOL && review_pending(events))
            .then(|| protocol::review_due_refusal(tool)),
    }
}

/// Orchestrator 服务：按会话套上、撤下这个模式的组合。
pub struct Orchestrator {
    ctx: Context,
    engine: Weak<Engine>,
    /// 套着组合的会话与那份组合的作用域。
    bound: Mutex<HashMap<String, Context>>,
}

impl Orchestrator {
    /// 按日志里的选择对齐这个会话的组合：开着就套上，关了就撤掉。
    pub(crate) fn sync(&self, session: &str, events: &[Event]) {
        let enabled = pair(events).is_some();
        let mut bound = self.bound.lock().unwrap();
        match (enabled, bound.contains_key(session)) {
            (true, false) => {
                if let Some(composition) = self.compose(session) {
                    bound.insert(session.to_owned(), composition);
                }
            }
            (false, true) => self.release(&mut bound, session),
            _ => {}
        }
    }

    fn unbind(&self, session: &str) {
        self.release(&mut self.bound.lock().unwrap(), session);
    }

    fn release(&self, bound: &mut HashMap<String, Context>, session: &str) {
        if let Some(composition) = bound.remove(session) {
            composition.dispose();
        }
    }

    /// 这个会话的组合：两个交接工具、按阶段取值的协议段、门禁，以及收起的工具。挂在一个子作用域上，撤掉时一起撤销。
    fn compose(&self, session: &str) -> Option<Context> {
        let engine = self.engine.upgrade()?;
        let registry = engine.registry();
        let ctx = self.ctx.child(&format!("orchestrator:{session}"));
        let composed = tools::register(&ctx, registry, session, &self.engine).and_then(|()| {
            let hidden = HIDDEN_TOOLS.iter().map(|name| (*name).to_owned()).collect();
            registry.restrict(
                &ctx,
                session,
                ToolFilter {
                    allow: None,
                    deny: Some(hidden),
                },
            )
        });
        if let Err(error) = composed {
            tracing::warn!(session, "orchestrator mode not applied: {error:#}");
            ctx.dispose();
            return None;
        }
        registry.section_with(
            &ctx,
            Some(session),
            "orchestrator:protocol",
            SECTION_ORDER,
            Arc::new(|input| match phase(input.events) {
                Phase::Planning => protocol::PLANNING.to_owned(),
                Phase::Executing => protocol::EXECUTION.to_owned(),
            }),
        );
        let weak = self.engine.clone();
        registry.guard(
            &ctx,
            Some(session),
            Arc::new(move |exec: ToolExecution| {
                let reason = weak
                    .upgrade()
                    .and_then(|engine| engine.live(&exec.agent.id))
                    .and_then(|session| refusal(&session.state.lock().unwrap().events, &exec.name));
                async move { Ok(reason) }.boxed()
            }),
            false,
        );
        Some(ctx)
    }
}

impl Engine {
    /// 这条路由给这个模式配的、现在能用的几对模型，连同各自显示的名字，按配置的顺序。有一个模型不在路由的清单里，或
    /// 执行模型的上下文窗口比规划模型小的不算；id 重复的只算第一个。
    pub fn orchestrator_pairs(&self, provider: &str) -> Vec<(String, Pair)> {
        let window = |model: &str| Some(self.routes.resolve(provider, model)?.model.context_window);
        let mut seen = std::collections::HashSet::new();
        self.routes
            .orchestrators(provider)
            .into_iter()
            .filter(|models| {
                window(&models.executor.model)
                    .zip(window(&models.planner.model))
                    .is_some_and(|(executor, planner)| executor >= planner)
            })
            .filter(|models| seen.insert(models.id.clone()))
            .map(|models| {
                let role = |role: ftai_llm::routes::OrchestratorRole| RoleModel {
                    provider: provider.to_owned(),
                    model: role.model,
                    reasoning_effort: role.reasoning_effort,
                };
                let pair = Pair {
                    id: models.id,
                    planner: role(models.planner),
                    executor: role(models.executor),
                };
                (models.name, pair)
            })
            .collect()
    }

    /// 这条路由上 id 为 `entry` 的那一对模型；没有或现在不能用时为 None。
    pub fn orchestrator_pair(&self, provider: &str, entry: &str) -> Option<Pair> {
        self.orchestrator_pairs(provider)
            .into_iter()
            .map(|(_, pair)| pair)
            .find(|pair| pair.id == entry)
    }

    /// 给会话开、换或关 Orchestrator 模式。开的时候两个模型都要可用，执行模型的上下文窗口不小于规划模型的（否则一交接就
    /// 压缩，计划之外的调查内容会丢），会话不能有没完成的 Goal；会话的模型选择同时记成规划模型。与当前相同时不记，
    /// 返回是否记了。
    pub fn select_orchestrator(
        &self,
        session: &LiveSession,
        pair: Option<&Pair>,
    ) -> anyhow::Result<bool> {
        // 没有变化时什么都不做，也不为此打开写句柄
        let events = session.state.lock().unwrap().events.clone();
        if self::pair(&events).as_ref() == pair {
            return Ok(false);
        }
        crate::turn::ensure_ordinary(session)?;
        self.open_for_writing(session)?;
        if let Some(pair) = pair {
            let window = |role: &RoleModel| {
                self.ensure_model(&role.provider, &role.model)?;
                let resolved = self.routes.resolve(&role.provider, &role.model);
                anyhow::Ok(resolved.map_or(0, |resolved| resolved.model.context_window))
            };
            anyhow::ensure!(
                window(&pair.executor)? >= window(&pair.planner)?,
                "the execution model's context window is smaller than the planning model's"
            );
            let goal = crate::goal::current(&events).map_err(anyhow::Error::msg)?;
            anyhow::ensure!(
                goal.is_none_or(|current| current.goal.phase == crate::goal::Phase::Complete),
                "this session has a goal; clear it before turning Orchestrator mode on"
            );
            let planner = &pair.planner;
            self.record_model(
                session,
                &planner.provider,
                &planner.model,
                planner.reasoning_effort.as_deref(),
            )?;
        }
        let mut event = Event::new(SELECTION_EVENT, json!({ "pair": pair }));
        event.ignorable = true;
        session.record_one(event)?;
        let events = session.state.lock().unwrap().events.clone();
        loaded(self, &session.id, &events);
        Ok(true)
    }
}

/// 作为一个核心插件注册：提供 Orchestrator 服务，在执行阶段的步前按需要求交回。
pub fn plugin() -> PluginSpec {
    PluginSpec::new("orchestrator", |ctx: Context, (): ()| async move {
        let engine = ctx
            .get(ENGINE)
            .ok_or_else(|| anyhow::anyhow!("agent engine is gone"))?;
        let orchestrator = Arc::new(Orchestrator {
            ctx: ctx.clone(),
            engine: Arc::downgrade(&engine),
            bound: Mutex::new(HashMap::new()),
        });
        ctx.provide(ORCHESTRATOR, orchestrator.clone())?;
        // 这个插件起来之前就读进内存的会话补上
        for session in engine.live_sessions() {
            let events = session.state.lock().unwrap().events.clone();
            orchestrator.sync(&session.id, &events);
        }
        let released = orchestrator.clone();
        ctx.on::<ftai_ext::SessionDisposed, _, _>(move |session_id: String| {
            released.unbind(&session_id);
            async {}
        });
        // 这个模式加的消息排在这一步的输入后面，随输入一起落盘
        let weak = Arc::downgrade(&engine);
        ctx.on_waterfall::<PreStepPoint, _, _>(move |input: PreStep, next| {
            let added = weak
                .upgrade()
                .and_then(|engine| engine.live(&input.agent.id))
                .map(|session| step_messages(&session.state.lock().unwrap().events, &input))
                .unwrap_or_default();
            async move {
                match next.run(input).await {
                    PreStepDecision::Enter { mut messages } => {
                        messages.extend(added.into_iter().map(|(form, text)| {
                            crate::prompt::user_message(
                                &text,
                                json!({ "kind": SOURCE_KIND, "form": form }),
                            )
                        }));
                        PreStepDecision::Enter { messages }
                    }
                    decision => decision,
                }
            }
        });
        Ok(())
    })
    .inject(&[ENGINE.name()])
}

#[cfg(test)]
mod tests {
    use super::*;

    fn event(kind: &str, data: Value) -> Event {
        Event::new(kind, data)
    }

    fn message(kind: &str, form: Option<&str>) -> Event {
        let mut source = json!({ "kind": kind });
        if let Some(form) = form {
            source["form"] = form.into();
        }
        event("user/message", json!({ "role": "user", "source": source }))
    }

    fn pair_event(on: bool) -> Event {
        let role = |model: &str| json!({ "provider": "ftai", "model": model });
        let pair = on.then(
            || json!({ "id": "default", "planner": role("strong"), "executor": role("fast") }),
        );
        event(SELECTION_EVENT, json!({ "pair": pair }))
    }

    #[test]
    fn a_turn_is_an_execution_turn_only_after_its_phase_event() {
        let mut events = vec![pair_event(true), event("turn/start", json!({ "turn": 1 }))];
        assert_eq!(phase(&events), Phase::Planning);
        assert_eq!(executing_model(&events), None);
        events.push(event("turn/end", json!({ "turn": 1 })));
        events.push(event("turn/start", json!({ "turn": 2 })));
        events.push(event(PHASE_EVENT, json!({ "turn": 2 })));
        assert_eq!(phase(&events), Phase::Executing);
        assert_eq!(executing_model(&events).unwrap()["model"], "fast");
        // 下一轮没有交接消息：回到规划
        events.push(event("turn/end", json!({ "turn": 2 })));
        events.push(event("turn/start", json!({ "turn": 3 })));
        assert_eq!(phase(&events), Phase::Planning);
    }

    #[test]
    fn turning_the_mode_off_drops_the_execution_model() {
        let events = [
            pair_event(true),
            event("turn/start", json!({ "turn": 1 })),
            event(PHASE_EVENT, json!({ "turn": 1 })),
            pair_event(false),
        ];
        assert_eq!(pair(&events), None);
        assert_eq!(executing_model(&events), None);
    }

    #[test]
    fn the_gate_refuses_edits_while_planning_and_everything_but_the_handback_once_a_review_is_due()
    {
        let mut events = vec![pair_event(true), event("turn/start", json!({ "turn": 1 }))];
        assert!(refusal(&events, "edit").is_some());
        assert!(refusal(&events, "bash").is_none());
        events.push(event(PHASE_EVENT, json!({ "turn": 1 })));
        assert!(refusal(&events, "edit").is_none());
        events.push(message(SOURCE_KIND, Some("review-request")));
        assert!(refusal(&events, "edit").is_some());
        assert!(refusal(&events, "bash").is_some());
        assert!(refusal(&events, ENTER_TOOL).is_none());
    }

    #[test]
    fn a_review_is_requested_on_a_user_message_or_after_the_interval_and_only_once() {
        let mut events = vec![
            pair_event(true),
            event("turn/start", json!({ "turn": 1 })),
            event(PHASE_EVENT, json!({ "turn": 1 })),
        ];
        let step = |step: u64, claimed: Vec<Value>| PreStep {
            agent: ftai_ext::AgentRef {
                id: "s".into(),
                cwd: None,
            },
            turn: 1,
            step,
            claimed,
        };
        assert_eq!(
            review_request(&events, &step(REVIEW_INTERVAL, vec![])),
            None
        );
        // 复查的间隔从执行模型接手算起，不是从开轮算起
        events.extend((0..REVIEW_INTERVAL).map(|_| event("step/end", json!({}))));
        let due = review_request(&events, &step(3, vec![])).unwrap();
        assert!(due.starts_with("[plan review due]"));
        let user = json!({ "role": "user", "source": { "kind": "user" } });
        let interrupted = review_request(&events, &step(2, vec![user.clone()])).unwrap();
        assert!(interrupted.contains("The user sent the message above"));
        events.push(message(SOURCE_KIND, Some("review-request")));
        assert_eq!(review_request(&events, &step(40, vec![user])), None);
    }

    #[test]
    fn the_plan_is_repeated_once_after_a_successful_compaction_in_an_execution_turn() {
        let handoff = |form: &str, text: String| {
            event(
                "user/message",
                json!({ "role": "user", "content": [{ "type": "text", "text": text }], "source": { "kind": SOURCE_KIND, "form": form } }),
            )
        };
        let mut events = vec![
            pair_event(true),
            event("turn/start", json!({ "turn": 1 })),
            event(PHASE_EVENT, json!({ "turn": 1 })),
            handoff(
                "handoff",
                protocol::handoff("1. Do it.\n\nRe-plan if:\n- it breaks."),
            ),
        ];
        assert_eq!(compacted_plan(&events), None);
        // 失败的压缩没有丢掉什么
        events.push(event("compaction/end", json!({ "error": "failed" })));
        assert_eq!(compacted_plan(&events), None);
        events.push(event("compaction/end", json!({})));
        let plan = compacted_plan(&events).unwrap();
        assert_eq!(plan, "1. Do it.\n\nRe-plan if:\n- it breaks.");
        // 重发之后不再重发，直到下一次压缩
        events.push(handoff("plan-repeat", protocol::plan_repeat(&plan)));
        assert_eq!(compacted_plan(&events), None);
        events.push(event("compaction/end", json!({})));
        assert_eq!(compacted_plan(&events).unwrap(), plan);
    }

    #[test]
    fn handoffs_are_counted_since_the_last_user_message() {
        let events = [
            message(SOURCE_KIND, Some("handoff")),
            message("user", None),
            message(SOURCE_KIND, Some("handoff")),
            message(SOURCE_KIND, Some("handback")),
            message("runtime-context", None),
            message(SOURCE_KIND, Some("handoff")),
        ];
        assert_eq!(handoffs_since_user(&events), 2);
    }
}
