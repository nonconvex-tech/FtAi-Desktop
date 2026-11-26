//! 一步的组装（0.12 `system-prompt` 的 assemble、renderPrompt 与 refreshContext）。0.12 在插件进程里同步做完；这里插件在另一个进程，
//! 分成四段：
//!
//! 1. 取值（[`ToolRegistry::fetch`]）：TS 插件函数形式的段、运行环境段、变量与工具提供者经回调取好。只有注册了这类内容的 agent
//!    才有往返；失败或超时时这一步失败，不能缺段或少工具地继续。
//! 2. 同步组装（[`ToolRegistry::propose`]）。
//! 3. 瀑布（`system-prompt/assemble`）：载荷是 JSON，超时或崩溃时这一步失败，不回退到瀑布之前的组装。
//! 4. 宿主核对（[`run`]）：完整段恢复为唯一的一段；没有完整段时回复语言段固定回身份段之后（插件能换身份，改不了回复语言规则）；
//!    运行环境段按注册的取值刷新、补回不可收起的段，沙箱与审批的说明因此总在；工具清单
//!    只认这个 agent 看得到、有执行者的工具（模型看到的工具都能执行）；严格替换 `{{变量}}`。
//!
//! 结果照常写进 `system/message`、`request/header` 与运行环境快照，能从日志重建，没有新的写法。没有用到这些接口时结果与逐项取注册表
//! 相同，每一步的请求前缀不变。

use std::collections::BTreeMap;
use std::path::PathBuf;

use ftai_ext::{
    AgentRef, ApiError, AssembleDecision, AssembledContext, AssembledSection, PromptAssembly,
    SystemPromptAssemble, SystemPromptAssemblePoint, ToolSchema,
};
use ftai_framework::Context;
use ftai_session::Event;

use crate::engine::Engine;
use crate::registry::{Assemble, Fetched, Tool, ToolRegistry};

/// 经回调取值失败或超时。
pub const PROVIDER_FAILED: &str = "agent/prompt-provider-failed";
/// `system-prompt/assemble` 的监听者失败、超时或插件进程不在。
pub const ASSEMBLE_FAILED: &str = "agent/prompt-assemble-failed";
/// 同时生效的完整段多于一段。
pub const COMPLETE_CONFLICT: &str = "agent/prompt-complete-conflict";
/// 段里的 `{{变量}}` 写错、没有定义或这一步没有值。
pub const VARIABLE_INVALID: &str = "agent/prompt-variable-invalid";
/// 工具清单里有没有执行者的工具（提供者或瀑布给的）。
pub const TOOL_WITHOUT_EXECUTOR: &str = "agent/tool-without-executor";

/// 组装失败：这一轮以错误结束，错误码记在 `turn/end` 上。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AssembleFailure {
    pub code: &'static str,
    pub message: String,
}

impl AssembleFailure {
    pub(crate) fn new(code: &'static str, message: impl Into<String>) -> AssembleFailure {
        AssembleFailure {
            code,
            message: message.into(),
        }
    }
}

impl From<AssembleFailure> for ApiError {
    fn from(failure: AssembleFailure) -> ApiError {
        ApiError::new(failure.code, failure.message)
    }
}

/// 一步接受的组装里，发请求前还要用到的部分：每次请求都按此刻的取值刷新运行环境段（工具执行之外的状态可能变了，重试也算），
/// TS 插件取到的值与变量不再跨进程取。
#[derive(Default)]
pub(crate) struct StepAssembly {
    /// 瀑布改过运行环境段时接受的清单。没有改过时为 None：按注册表现取，与没有这些接口时一样。
    pub(crate) contexts: Option<Vec<AssembledContext>>,
    pub(crate) fetched: Fetched,
    pub(crate) variables: BTreeMap<String, String>,
}

/// 宿主接受的一次组装。
pub(crate) struct Accepted {
    pub(crate) system: String,
    pub(crate) tools: Vec<Tool>,
    pub(crate) step: StepAssembly,
    /// 给 `ctx.systemPrompt.assemble` 的结果：运行环境段已刷新，还没替换变量。
    pub(crate) assembly: PromptAssembly,
}

/// 变量名的写法：`[a-z][a-z0-9_]*`（同 0.12）。
pub(crate) fn valid_variable_name(name: &str) -> bool {
    let mut chars = name.chars();
    chars.next().is_some_and(|first| first.is_ascii_lowercase())
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_')
}

/// 严格替换 `{{变量}}`（同 0.12 的 interpolate）：写错、没有定义的引用报错；后面没有 `}}` 的 `{{` 是字面文字；替换进去的值不再扫描。
fn interpolate(
    text: &str,
    variables: &BTreeMap<String, String>,
    owner: &str,
) -> Result<String, AssembleFailure> {
    let invalid = |detail: String| {
        Err(AssembleFailure::new(
            VARIABLE_INVALID,
            format!("{detail} in {owner}"),
        ))
    };
    let mut result = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(open) = rest.find("{{") {
        let after = &rest[open + 2..];
        // 一个完整的引用：`{{` 与最近的 `}}` 之间没有别的花括号
        let close = after
            .find(['{', '}'])
            .filter(|at| after[*at..].starts_with("}}"));
        let Some(close) = close else {
            if after.contains("}}") {
                return invalid(format!(
                    "malformed prompt variable reference near `{}`",
                    &rest[open..].chars().take(16).collect::<String>()
                ));
            }
            result.push_str(&rest[..open + 2]);
            rest = after;
            continue;
        };
        let name = &after[..close];
        if !valid_variable_name(name) {
            return invalid(format!(
                "malformed prompt variable reference `{{{{{name}}}}}`"
            ));
        }
        let Some(value) = variables.get(name) else {
            return invalid(format!(
                "prompt variable `{name}` is not defined or has no value for this assembly"
            ));
        };
        result.push_str(&rest[..open]);
        result.push_str(value);
        rest = &after[close + 2..];
    }
    result.push_str(rest);
    Ok(result)
}

/// 渲染系统提示：声明了 `interpolate` 的段替换变量，去掉空的，以空行相连（同 0.12 的 renderPrompt，只是不写 `interpolate` 时不替换）。
pub(crate) fn render_sections(
    sections: &[AssembledSection],
    variables: &BTreeMap<String, String>,
) -> Result<String, AssembleFailure> {
    let mut parts = Vec::new();
    for section in sections {
        let text = if section.interpolate == Some(true) {
            interpolate(
                &section.text,
                variables,
                &format!("section `{}`", section.name),
            )?
        } else {
            section.text.clone()
        };
        if !text.is_empty() {
            parts.push(text);
        }
    }
    Ok(parts.join("\n\n"))
}

/// 一段运行环境的文本：声明了 `interpolate` 的替换变量。
pub(crate) fn render_context(
    context: &AssembledContext,
    variables: &BTreeMap<String, String>,
) -> Result<String, AssembleFailure> {
    if context.interpolate == Some(true) {
        interpolate(
            &context.text,
            variables,
            &format!("context `{}`", context.name),
        )
    } else {
        Ok(context.text.clone())
    }
}

/// 工具清单换成能执行的工具：schema 用清单里的（瀑布可以改说明），执行者与默认审批用注册的。这一步看得到的工具（含没加载的延迟工具）
/// 之外的名字没有执行者，被收起的工具也在其外（插件不能放宽）。
fn executable(schemas: &[ToolSchema], input: &Assemble<'_>) -> Result<Vec<Tool>, AssembleFailure> {
    schemas
        .iter()
        .map(|schema| {
            let tool = input
                .tools
                .iter()
                .chain(input.deferred)
                .find(|tool| tool.schema.name == schema.name)
                .ok_or_else(|| {
                    AssembleFailure::new(
                        TOOL_WITHOUT_EXECUTOR,
                        format!("tool `{}` has no executor", schema.name),
                    )
                })?;
            Ok(Tool {
                schema: schema.clone(),
                executor: tool.executor.clone(),
                needs_approval: tool.needs_approval,
            })
        })
        .collect()
}

/// 取值之后的一次组装：同步组装、瀑布、宿主核对。丢掉返回的 future 时插件那边的监听者收到取消。
pub(crate) async fn run(
    ctx: &Context,
    registry: &ToolRegistry,
    agent: Option<AgentRef>,
    input: &Assemble<'_>,
    fetched: Fetched,
) -> Result<Accepted, AssembleFailure> {
    let proposed = registry.propose(input, &fetched)?;
    let original_contexts = proposed.assembly.contexts.clone();
    // 核心注册了回复语言段（Agent 核心的组合里都有）时，瀑布之后把它固定回去
    let reply_language = proposed
        .assembly
        .sections
        .iter()
        .any(|section| section.name == crate::prompt::REPLY_LANGUAGE_SECTION);
    let decided = ctx
        .waterfall::<SystemPromptAssemblePoint, _, _>(
            SystemPromptAssemble {
                agent,
                assembly: proposed.assembly,
            },
            |input| async move { AssembleDecision::Use(input.assembly) },
        )
        .await;
    let decided = match decided {
        AssembleDecision::Use(decided) => decided,
        AssembleDecision::Failed(reason) => {
            return Err(AssembleFailure::new(ASSEMBLE_FAILED, reason));
        }
    };
    let PromptAssembly {
        sections,
        contexts,
        tools,
        variables,
    } = decided;
    // 完整段就是整个系统提示，宿主不往里加；否则回复语言段固定回去，插件只能换身份
    let sections = match proposed.complete {
        Some(complete) => vec![complete],
        None if reply_language => crate::prompt::pin_reply_language(sections),
        None => sections,
    };
    let system = render_sections(&sections, &variables)?;
    let step = StepAssembly {
        contexts: (contexts != original_contexts).then_some(contexts),
        fetched,
        variables,
    };
    let contexts = registry.step_context_list(input, &step);
    for context in &contexts {
        render_context(context, &step.variables)?;
    }
    let executable = executable(&tools, input)?;
    let assembly = PromptAssembly {
        sections,
        contexts,
        tools,
        variables: step.variables.clone(),
    };
    Ok(Accepted {
        system,
        tools: executable,
        step,
        assembly,
    })
}

/// 不带 agent 的显式组装里取值函数看到的会话 id：没有这个会话，按 agent 的注册都不参与。
const NO_AGENT: &str = "no-agent:assemble";

/// 显式组装（不在这一轮里）用到的状态：`agent` 为 None 时只有全局的注册，没有会话。
struct Explicit {
    agent: Option<AgentRef>,
    id: String,
    cwd: PathBuf,
    events: Vec<Event>,
    tools: Vec<Tool>,
    deferred: Vec<Tool>,
}

impl Explicit {
    fn of(engine: &Engine, agent: Option<&str>) -> anyhow::Result<Explicit> {
        let session = match agent {
            Some(id) => Some(engine.session(id)?.ok_or_else(|| {
                ApiError::new(
                    "agent/session-not-found",
                    format!("session {id} does not exist"),
                )
            })?),
            None => None,
        };
        let events = session
            .as_ref()
            .map(|session| session.state.lock().unwrap().events.clone())
            .unwrap_or_default();
        let id = agent.unwrap_or(NO_AGENT);
        let toolset = engine.registry.toolset(id);
        Ok(Explicit {
            agent: session.as_ref().map(|session| session.agent_ref()),
            id: id.to_owned(),
            cwd: session.as_ref().map_or_else(
                || engine.default_cwd().to_path_buf(),
                |session| engine.working_directory(session),
            ),
            tools: crate::deferred::step_tools(&toolset, &events),
            deferred: toolset.deferred,
            events,
        })
    }

    fn input(&self) -> Assemble<'_> {
        Assemble {
            session_id: &self.id,
            cwd: &self.cwd,
            events: &self.events,
            tools: &self.tools,
            deferred: &self.deferred,
        }
    }
}

/// `ctx.systemPrompt.assemble`：只读地组装一次（取值、跑瀑布），不写会话，也不要求这个会话在跑。
pub async fn read(engine: &Engine, agent: Option<String>) -> anyhow::Result<PromptAssembly> {
    let explicit = Explicit::of(engine, agent.as_deref())?;
    let registry = &engine.registry;
    let fetched = registry
        .fetch(explicit.agent.as_ref())
        .await
        .map_err(ApiError::from)?;
    let accepted = run(
        &engine.ctx,
        registry,
        explicit.agent.clone(),
        &explicit.input(),
        fetched,
    )
    .await
    .map_err(ApiError::from)?;
    Ok(accepted.assembly)
}

/// `ctx.systemPrompt.refreshContext`：按已接受的组装刷新运行环境段，其余原样（0.12 不重跑段、工具、变量的提供者与瀑布）。
pub async fn refresh(
    engine: &Engine,
    assembly: PromptAssembly,
    agent: Option<String>,
) -> anyhow::Result<PromptAssembly> {
    let explicit = Explicit::of(engine, agent.as_deref())?;
    let registry = &engine.registry;
    let fetched = registry
        .fetch_contexts(explicit.agent.as_ref())
        .await
        .map_err(ApiError::from)?;
    let contexts = registry.refresh_contexts(&assembly.contexts, &explicit.input(), &fetched);
    Ok(PromptAssembly {
        contexts,
        ..assembly
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn variables() -> BTreeMap<String, String> {
        BTreeMap::from([
            ("model".to_owned(), "m1".to_owned()),
            ("loop_var".to_owned(), "{{model}}".to_owned()),
        ])
    }

    #[test]
    fn interpolation_is_strict_and_keeps_lone_braces() {
        let render = |text: &str| interpolate(text, &variables(), "section `s`");
        assert_eq!(render("a {{model}} b {{model}}").unwrap(), "a m1 b m1");
        // 替换进去的值不再扫描
        assert_eq!(render("{{loop_var}}").unwrap(), "{{model}}");
        // 后面没有 `}}` 的 `{{` 是字面文字
        assert_eq!(render("if {{ x").unwrap(), "if {{ x");
        assert_eq!(render("{{ {{").unwrap(), "{{ {{");
        assert_eq!(render("no refs }}").unwrap(), "no refs }}");
        for bad in [
            "{{Model}}",
            "{{ model }}",
            "{{}}",
            "{{a.b}}",
            "{{ {{model}}",
            "{{{model}}}",
        ] {
            let failure = render(bad).unwrap_err();
            assert_eq!(failure.code, VARIABLE_INVALID, "{bad}");
        }
        let failure = render("x {{missing}}").unwrap_err();
        assert_eq!(failure.code, VARIABLE_INVALID);
        assert!(
            failure.message.contains("section `s`"),
            "{}",
            failure.message
        );
    }

    #[test]
    fn only_declared_sections_are_interpolated() {
        let section = |name: &str, text: &str, interpolate| AssembledSection {
            name: name.into(),
            text: text.into(),
            interpolate,
        };
        let rendered = render_sections(
            &[
                section("a", "literal {{missing}}", None),
                section("b", "", None),
                section("c", "{{model}}", Some(true)),
                section("d", "{{model}}", Some(false)),
            ],
            &variables(),
        )
        .unwrap();
        assert_eq!(rendered, "literal {{missing}}\n\nm1\n\n{{model}}");
        let context = AssembledContext {
            name: "c".into(),
            text: "{{missing}}".into(),
            interpolate: Some(true),
        };
        assert_eq!(
            render_context(&context, &variables()).unwrap_err().code,
            VARIABLE_INVALID
        );
    }

    #[test]
    fn variable_names_follow_0_12() {
        for good in ["a", "model", "a_1"] {
            assert!(valid_variable_name(good), "{good}");
        }
        for bad in ["", "1a", "A", "a-b", "a.b", "é"] {
            assert!(!valid_variable_name(bad), "{bad}");
        }
    }
}
