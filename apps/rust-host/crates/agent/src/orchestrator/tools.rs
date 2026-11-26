//! 两个交接工具：`exit_plan_mode` 把计划交给执行模型，`enter_plan_mode` 把工作交回规划模型。成功时换模型
//! （[`super::hand_over`]）：这一轮接着走，下一步由对方接手。

use std::path::PathBuf;
use std::sync::{Arc, Weak};

use ftai_ext::{ToolExecution, ToolSchema};
use ftai_framework::Context;
use futures::FutureExt;
use futures::future::BoxFuture;
use serde_json::Value;

use super::protocol::{self, ENTER_TOOL, EXIT_TOOL};
use super::{MAX_HANDOFFS, Phase, hand_over, handoffs_since_user, phase};
use crate::args;
use crate::engine::Engine;
use crate::registry::{Tool, ToolExecutor, ToolRegistry, ToolResult};

#[derive(Clone, Copy)]
enum Kind {
    Exit,
    Enter,
}

impl Kind {
    fn name(self) -> &'static str {
        match self {
            Kind::Exit => EXIT_TOOL,
            Kind::Enter => ENTER_TOOL,
        }
    }

    fn parameters(self) -> Value {
        match self {
            Kind::Exit => protocol::exit_parameters(),
            Kind::Enter => protocol::enter_parameters(),
        }
    }

    /// 参数里那段文字的键，与它能用的阶段。
    fn field(self) -> (&'static str, Phase) {
        match self {
            Kind::Exit => ("plan", Phase::Planning),
            Kind::Enter => ("reason", Phase::Executing),
        }
    }
}

struct Handover {
    kind: Kind,
    engine: Weak<Engine>,
}

impl Handover {
    fn run(&self, exec: &ToolExecution) -> ToolResult {
        let name = self.kind.name();
        let value = args::parse(&exec.arguments);
        let violations = args::violations(&self.kind.parameters(), &value);
        if !violations.is_empty() {
            return ToolResult::failed(
                &format!("invalid arguments: {}", violations.join("; ")),
                "ToolArgsError",
                "INVALID_ARGS",
            );
        }
        let (field, wanted) = self.kind.field();
        // 使用 args::js_trim 保持与其余核心工具一致的空白裁剪行为（含 BOM）。
        let text = args::js_trim(value[field].as_str().unwrap_or_default());
        if text.is_empty() {
            return ToolResult::error(&format!("{name}: `{field}` must not be empty"));
        }
        let Some(session) = self
            .engine
            .upgrade()
            .and_then(|engine| engine.session(&exec.agent.id).ok().flatten())
        else {
            return ToolResult::error(&format!("{name}: the session is gone"));
        };
        let (current, handoffs) = {
            let state = session.state.lock().unwrap();
            (phase(&state.events), handoffs_since_user(&state.events))
        };
        if current != wanted {
            let side = match wanted {
                Phase::Planning => "the planning model",
                Phase::Executing => "the execution model",
            };
            return ToolResult::error(&format!("{name} is only available to {side}"));
        }
        let (form, body) = match self.kind {
            Kind::Exit if handoffs >= MAX_HANDOFFS => {
                return ToolResult::error(&protocol::handoff_limit(MAX_HANDOFFS));
            }
            Kind::Exit => (Phase::Executing, protocol::handoff(text)),
            Kind::Enter => (Phase::Planning, protocol::handback(text)),
        };
        if let Err(error) = hand_over(&session, form, &body) {
            return ToolResult::error(&format!("{name}: the handover failed: {error:#}"));
        }
        ToolResult::ok(match self.kind {
            Kind::Exit => "Handed to the execution model.",
            Kind::Enter => "Handed back to the planning model.",
        })
    }
}

impl ToolExecutor for Handover {
    fn execute(&self, exec: ToolExecution, _cwd: PathBuf) -> BoxFuture<'static, ToolResult> {
        let result = self.run(&exec);
        async move { result }.boxed()
    }
}

/// 给这个会话注册两个交接工具（仅在开启 Orchestrator 模式的会话里出现）。
pub(super) fn register(
    ctx: &Context,
    registry: &Arc<ToolRegistry>,
    session: &str,
    engine: &Weak<Engine>,
) -> anyhow::Result<()> {
    for (kind, description) in [
        (Kind::Exit, protocol::EXIT_DESCRIPTION),
        (Kind::Enter, protocol::ENTER_DESCRIPTION),
    ] {
        registry.register(
            ctx,
            Some(session),
            Tool {
                schema: ToolSchema {
                    name: kind.name().into(),
                    description: description.into(),
                    parameters: kind.parameters(),
                },
                executor: Arc::new(Handover {
                    kind,
                    engine: engine.clone(),
                }),
                needs_approval: false,
            },
        )?;
    }
    Ok(())
}
