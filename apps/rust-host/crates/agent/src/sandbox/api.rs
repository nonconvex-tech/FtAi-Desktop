//! 给 TS 插件的 `sandboxPolicy`（只读）与 `sandbox`（0.12 的 `ctx.sandboxPolicy`、`ctx.sandbox`）。放开的是读策略与包启动参数：
//! 解析不收调用方传的模式，包启动参数不回退成不围。

use std::path::Path;
use std::sync::{Arc, Weak};

use ftai_ext::{
    ApiError, Caller, ConfinedArgv, RunnerFailureRule, SANDBOX_API, SANDBOX_POLICY_API, SandboxApi,
    SandboxExecutionPolicy, SandboxPolicy, SandboxPolicyApi, SandboxPolicyRequest,
};
use ftai_framework::Context;
use futures::future::BoxFuture;

use super::{Policy, runner};
use crate::engine::Engine;
use crate::permissions::{Knobs, SandboxMode};

pub(crate) fn provide(ctx: &Context, engine: &Arc<Engine>) -> anyhow::Result<()> {
    let service = Arc::new(Service(Arc::downgrade(engine)));
    ctx.provide(
        SANDBOX_POLICY_API,
        service.clone() as Arc<dyn SandboxPolicyApi>,
    )?;
    ctx.provide(SANDBOX_API, service as Arc<dyn SandboxApi>)?;
    Ok(())
}

struct Service(Weak<Engine>);

impl Service {
    fn engine(&self) -> anyhow::Result<Arc<Engine>> {
        self.0
            .upgrade()
            .ok_or_else(|| anyhow::anyhow!("the agent core is gone"))
    }
}

fn invalid(message: impl Into<String>) -> anyhow::Error {
    ApiError::new("invalid_params", message).into()
}

/// 进行中的这次工具调用用的策略与它的会话：调用定下的模式（声明了可以申请提权的工具），没有定过时是会话常设的（同 `fs.writeBytes`）。
/// 调用已经结束或 token 不对时报错。
pub(crate) fn execution_policy(engine: &Engine, token: &str) -> anyhow::Result<(Policy, String)> {
    let exec = engine
        .execution(token)
        .ok_or_else(|| invalid(format!("execution {token} is not a running tool call")))?;
    let standing = engine
        .permissions(&exec.agent.id)?
        .ok_or_else(|| anyhow::anyhow!("session {} is not open", exec.agent.id))?
        .sandbox();
    let mode = engine.decided_mode(&exec.token).unwrap_or(standing.mode);
    Ok((Policy { mode, ..standing }, exec.agent.id))
}

fn policy_view(policy: Policy, session_id: Option<String>) -> SandboxExecutionPolicy {
    SandboxExecutionPolicy {
        mode: policy.mode.into(),
        workspace_root: policy.workspace_root.to_string_lossy().into_owned(),
        session_id,
    }
}

impl SandboxPolicyApi for Service {
    fn resolve(
        &self,
        _caller: &Caller,
        request: SandboxPolicyRequest,
    ) -> BoxFuture<'static, anyhow::Result<SandboxExecutionPolicy>> {
        let engine = self.engine();
        Box::pin(async move {
            let engine = engine?;
            if let Some(token) = &request.execution {
                let (policy, session) = execution_policy(&engine, token)?;
                // 调用属于另一个会话时不猜调用方要哪个：两个模式可能不同，读错了就是放宽
                if request.session_id.as_ref().is_some_and(|id| id != &session) {
                    return Err(invalid(format!(
                        "execution {token} does not belong to session {}",
                        request.session_id.as_deref().unwrap_or_default()
                    )));
                }
                return Ok(policy_view(policy, Some(session)));
            }
            let Some(session_id) = request.session_id else {
                return Ok(policy_view(Policy::deployment_default(&engine), None));
            };
            crate::driving::existing(&engine, &session_id)?;
            let permissions = engine
                .permissions(&session_id)?
                .ok_or_else(|| anyhow::anyhow!("session {session_id} is not open"))?;
            Ok(policy_view(permissions.sandbox(), Some(session_id)))
        })
    }

    fn override_of(
        &self,
        _caller: &Caller,
        session_id: String,
    ) -> BoxFuture<'static, anyhow::Result<Option<ftai_ext::SandboxMode>>> {
        let engine = self.engine();
        Box::pin(async move {
            let engine = engine?;
            let session = crate::driving::existing(&engine, &session_id)?;
            let knobs = Knobs::fold(&session.state.lock().unwrap().events);
            Ok(knobs
                .sandbox
                .as_deref()
                .map(|mode| SandboxMode::parse(mode).into()))
        })
    }

    fn default_mode(
        &self,
        _caller: &Caller,
    ) -> BoxFuture<'static, anyhow::Result<ftai_ext::SandboxMode>> {
        Box::pin(async { Ok(crate::permissions::default_mode().into()) })
    }

    fn workspace_root(&self, _caller: &Caller) -> BoxFuture<'static, anyhow::Result<String>> {
        let engine = self.engine();
        Box::pin(async move { Ok(engine?.default_cwd().to_string_lossy().into_owned()) })
    }
}

impl SandboxApi for Service {
    /// 只包启动参数，进程由调用方起。不可用时报错，绝不把原样的启动参数交回去。
    fn confine(
        &self,
        _caller: &Caller,
        argv: Vec<String>,
        policy: SandboxPolicy,
    ) -> BoxFuture<'static, anyhow::Result<ConfinedArgv>> {
        let engine = self.engine();
        Box::pin(async move {
            let engine = engine?;
            let mode = SandboxMode::from(policy.mode);
            if mode == SandboxMode::DangerFullAccess {
                return Err(invalid(
                    "sandbox.confine() takes read-only or workspace-write; danger-full-access is not a confined mode",
                ));
            }
            if argv.is_empty() {
                return Err(invalid("sandbox.confine() needs a program to run"));
            }
            if !Path::new(&policy.workspace_root).is_absolute() {
                return Err(invalid("the workspace root must be an absolute path"));
            }
            let policy = Policy {
                mode,
                workspace_root: policy.workspace_root.into(),
            };
            let homes = engine.sandbox_homes.clone();
            let confined =
                tokio::task::spawn_blocking(move || runner::confine(&argv, &policy, &homes))
                    .await
                    .unwrap_or_else(|error| {
                        Err(runner::unavailable(mode, Some(&error.to_string())))
                    })
                    .map_err(|message| ApiError::new("SANDBOX_UNAVAILABLE", message))?;
            let strings = |list: &[&str]| list.iter().map(|text| (*text).to_owned()).collect();
            Ok(ConfinedArgv {
                argv: confined.argv,
                enforcement: "full".to_owned(),
                denial_signatures: strings(confined.runner.denial_signatures()),
                runner_failure_rules: vec![RunnerFailureRule {
                    fatal_signatures: strings(confined.runner.failure_signatures()),
                }],
            })
        })
    }
}
