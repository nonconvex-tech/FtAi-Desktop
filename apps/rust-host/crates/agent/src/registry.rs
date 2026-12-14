//! 声明式注册（架构六类里的 ①）：模型可调用的工具、系统提示词段、运行环境段、变量、按 agent 收起工具。可延迟的工具按组登记，
//! 组太大时延迟加载（判定与交给模型的方式见 crate::deferred）。注册挂在注册者的
//! 作用域上，随它撤销；按 agent 的注册另外随 agent 撤销（0.12 的 `agent.ctx` 注册）。组装请求时同步读取；TS 插件经回调取值的
//! 内容（函数形式的段与运行环境段、变量、工具提供者）在组装之前取好（[`ToolRegistry::fetch`]，见 crate::assembly），只有注册了这类
//! 内容的 agent 才有跨进程调用。工具撤销时还在执行的调用随之取消，按工具不可用记下（同 TS 插件进程退出时）。
//!
//! 工具的执行者可以是核心插件（进程内），也可以是 TS 插件进程（经插件协议转发，见 ftai-plugin-host）。

use std::collections::{BTreeMap, HashMap};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

pub use ftai_ext::ToolContent;
use ftai_ext::{
    AgentRef, AssembledContext, AssembledSection, Callback, PromptAssembly, PromptContextSpec,
    PromptScope, PromptSection, PromptSectionSpec, SystemPromptChanged, ToolErrorInfo,
    ToolExecution, ToolFailure, ToolFilter, ToolOutcome, ToolProviderResult, ToolResultData,
    ToolSchema, UserMessage,
};
use ftai_framework::{Context, Disposal, ServiceKey, SessionFilter};
use ftai_session::Event;
use futures::future::{BoxFuture, try_join_all};
use serde::de::DeserializeOwned;

use crate::assembly::{self, AssembleFailure, StepAssembly};

pub const TOOLS: ServiceKey<ToolRegistry> = ServiceKey::new("tools");

/// 执行一个工具调用。`cwd` 是会话当前的工作目录。
pub trait ToolExecutor: Send + Sync {
    fn execute(
        &self,
        exec: ToolExecution,
        cwd: std::path::PathBuf,
    ) -> BoxFuture<'static, ToolResult>;

    /// 执行中这一轮被取消时记下的结果。0.12 等工具本体结束：本体因取消而抛出的错误原样记下（如提问的
    /// `ASK_ABORTED`），正常返回的记作通用的 `tool call aborted`。这里取消时直接丢掉执行，所以由执行者事先给出它会以
    /// 什么结束；None 用通用的那条。
    fn aborted(&self) -> Option<ToolResult> {
        None
    }

    /// 这次调用能与相邻的同类调用一起跑（0.12 的 `isConcurrencySafe`）：只读、互相不影响的工具返回 true。默认独占。
    fn concurrency_safe(&self, _arguments: &str) -> bool {
        false
    }

    /// 一次调用最多跑多久（0.12 工具定义的 `timeoutMs`，由 `tool-call-timeout-policy` 执行）：到时丢掉执行，记作
    /// `TOOL_TIMEOUT`。执行者要保证执行被丢掉时停下手里的活（如阻塞任务看取消标记）。默认不限时。
    fn timeout(&self) -> Option<std::time::Duration> {
        None
    }

    /// 派发出去的这次调用有了最终结果（0.12 的 `tools/result`，经过了 `tools/post-execute` 与 `finalizeContent`，按模型给的顺序）：
    /// 返回要当即写进会话日志的事件，紧接着记 tool/result。超时、取消换上的结果同样经过这里，执行者据此丢掉为这次调用留下的
    /// 状态；没有派发的调用（拒绝、未知工具等）不经过这里。默认没有。
    fn settled(&self, _exec: &ToolExecution, _result: &ToolResult) -> Vec<Event> {
        Vec::new()
    }

    /// 并发安全要按这次的参数问执行者（函数形式的 `isConcurrencySafe`）：给出时 [`ToolExecutor::concurrency_safe`] 不算数，
    /// future 自己负责时限，失败时给 false。默认不用问。
    fn classify(&self, _arguments: &str) -> Option<BoxFuture<'static, bool>> {
        None
    }

    /// 结果写进会话之前的最后一次改写（0.12 的 `finalizeContent`）：`Ok(Some)` 换内容，`Ok(None)` 不换，`Err` 按失败处理。
    /// 拒绝、超时、取消的结果同样经过这里。没有声明时为 None，不产生跨进程调用。
    fn finalize(
        &self,
        _exec: &ToolExecution,
        _result: &ToolResult,
    ) -> Option<BoxFuture<'static, anyhow::Result<Option<Vec<ToolContent>>>>> {
        None
    }

    /// 工具卡片按参数的待定视图（0.12 的 `presentCall`）。只影响显示，失败时没有视图。
    fn present_call(
        &self,
        _arguments: &str,
    ) -> Option<BoxFuture<'static, Option<serde_json::Value>>> {
        None
    }

    /// 工具卡片按结果的完成视图（0.12 的 `presentResult`）。只影响显示，失败时没有视图。
    fn present_result(
        &self,
        _arguments: &str,
        _result: &ToolResult,
    ) -> Option<BoxFuture<'static, Option<serde_json::Value>>> {
        None
    }
}

/// 一次工具调用的结果：给模型看的内容、是否失败；失败时可以带错误名与错误码（0.12 的 HarnessError 的 name、code），
/// 记在 tool/result 的 `error` 上，界面按错误码区分失败的原因（如用户关掉提问的 `ASK_CANCELLED`）。普通异常与
/// 拒绝没有错误名与错误码（0.12 的 `tools` 只给 HarnessError 记 `error`）。`meta` 原样记在 tool/result 上，模型看不到，
/// 给界面用（如 MCP App 要的完整结果）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolResult {
    /// 按顺序的内容块，原样写进 tool/result 的 `content`。
    pub content: Vec<ToolContent>,
    pub is_error: bool,
    pub error: Option<ToolErrorInfo>,
    pub meta: Option<serde_json::Value>,
    /// 随结果交给模型的上下文（0.12 工具结果的 `additionalContexts`，v4 的用户消息）：记下这次调用的结果之后排进插话，
    /// 下一步交给模型（如 Goal 在自动轮次里完成后要模型写的收尾说明）。
    pub contexts: Vec<serde_json::Value>,
    /// 这次调用成功后结束这一轮（0.12 的 `concludesTurn`）：这一批调用照常跑完、记下，之后这一轮按完成结束。失败的结果不看它。
    pub concludes_turn: bool,
}

impl ToolResult {
    pub fn ok(text: impl Into<String>) -> ToolResult {
        ToolResult::with_content(vec![ToolContent::text(text)])
    }

    /// 成功的结果，内容按给出的顺序。
    pub fn with_content(content: Vec<ToolContent>) -> ToolResult {
        ToolResult {
            content,
            is_error: false,
            error: None,
            meta: None,
            contexts: Vec::new(),
            concludes_turn: false,
        }
    }

    /// 失败的结果，文本同 0.12 的 `tools` 的 toolErrorResult：`Error: <message>`。
    pub fn failed(message: &str, name: &str, code: &str) -> ToolResult {
        ToolResult {
            error: Some(ToolErrorInfo::new(name, code)),
            ..ToolResult::error(message)
        }
    }

    /// 不带错误名与错误码的失败（普通异常、拒绝），文本同样是 `Error: <message>`。
    pub fn error(message: &str) -> ToolResult {
        ToolResult {
            is_error: true,
            ..ToolResult::ok(format!("Error: {message}"))
        }
    }

    /// 带上记在 tool/result 上的 `meta`。
    pub fn with_meta(self, meta: serde_json::Value) -> ToolResult {
        ToolResult {
            meta: Some(meta),
            ..self
        }
    }

    /// 文本块直接相连（同 0.12 的 `llm-pi-ai` 的 flattenText），图片不计。
    pub fn text(&self) -> String {
        self.content
            .iter()
            .filter_map(|block| match block {
                ToolContent::Text { text } => Some(text.as_str()),
                ToolContent::Image { .. } => None,
            })
            .collect()
    }

    /// 交给 TS 监听者的样子（`tools/execute`、`tools/post-execute`、`tools/result`）。失败说明是去掉 `Error: ` 的文字，上下文
    /// 里不是用户消息形状的不交出去（宿主自己写的都是）。
    pub fn data(&self) -> ToolResultData {
        let text = self.text();
        ToolResultData {
            content: self.content.clone(),
            is_error: self.is_error,
            error: self.is_error.then(|| ToolFailure {
                message: text.strip_prefix("Error: ").unwrap_or(&text).to_owned(),
                info: self.error.clone(),
            }),
            meta: self.meta.clone(),
            additional_contexts: (!self.contexts.is_empty()).then(|| {
                self.contexts
                    .iter()
                    .filter_map(|context| UserMessage::parse(context.clone()).ok())
                    .collect()
            }),
            concludes_turn: self.concludes_turn.then_some(true),
        }
    }
}

/// 插件协议的结果只有失败与否，失败一律记作执行失败。图片块的引用由收下结果的一方先核对（插件宿主）。
impl From<ToolOutcome> for ToolResult {
    fn from(outcome: ToolOutcome) -> ToolResult {
        ToolResult {
            is_error: outcome.is_error,
            error: outcome
                .is_error
                .then(|| ToolErrorInfo::new("ToolExecutionError", "TOOL_ERROR")),
            ..ToolResult::with_content(outcome.content)
        }
    }
}

/// 一个工具：声明、执行者，以及默认是否要用户审批（`tools/pre-execute` 的默认结论；监听者可以改判）。
#[derive(Clone)]
pub struct Tool {
    pub schema: ToolSchema,
    pub executor: Arc<dyn ToolExecutor>,
    pub needs_approval: bool,
}

/// 组装一步的请求时交给取值函数的输入（0.12 的 system-prompt 组装上下文里我们用到的部分）。
pub struct Assemble<'a> {
    pub session_id: &'a str,
    /// 会话当前的工作目录。
    pub cwd: &'a Path,
    /// 已落盘的会话事件（这一步的输入还没写）。
    pub events: &'a [Event],
    /// 这一步交给模型的工具：常驻的（含没被延迟的组）按名字排好，之后是已加载的被延迟工具（见 crate::deferred）。
    pub tools: &'a [Tool],
    /// 这个 agent 看得到的被延迟的工具，不论加载与否，按名字排好；没有组被延迟时为空。
    pub deferred: &'a [Tool],
}

/// 一个 agent 看得到的工具，各按名字排序（同 0.12 没有配置顺序时的字典序）。
#[derive(Clone, Default)]
pub struct Toolset {
    /// 每一步都交给模型：常驻的，与没被延迟的组的。
    pub resident: Vec<Tool>,
    /// 被延迟的组的：平时只以名字出现在索引里，加载之后才交给模型。
    pub deferred: Vec<Tool>,
}

/// 工具的延迟加载策略。
#[derive(Clone)]
enum Deferral {
    /// 不延迟：常驻每一步给模型的工具清单。
    Resident,
    /// 按组额度延迟（MCP 服务器工具）：总量与该组体积同时超过门槛时才延迟。
    ByQuota { group: String, size: usize },
    /// 始终延迟（内置大工具组）：不看全局门槛，直接进延迟清单由 `tool_search` 按需加载。
    Always,
}

/// 注册表里的一个工具及其延迟加载策略；按组额度延迟的在注册时算好体积，每一步判定不再序列化。
#[derive(Clone)]
struct Registered {
    tool: Tool,
    deferral: Deferral,
}

/// 按每一步取值的文本；返回空串表示这一步没有这一段。
pub type TextFn = Arc<dyn Fn(&Assemble<'_>) -> String + Send + Sync>;

/// 按每一步取值的变量；None 表示这一步没有值，引用它的段让这一步失败。
pub type VariableFn = Arc<dyn Fn(&Assemble<'_>) -> Option<String> + Send + Sync>;

#[derive(Clone)]
enum Text {
    Static(String),
    Dynamic(TextFn),
    /// TS 插件的函数形式：组装之前经回调取好（[`ToolRegistry::fetch`]），取到的值按名字放在 [`Fetched`] 里。
    Fetched(Callback),
}

impl Text {
    /// 取值。经回调取值的这一步还没有值（取值之后才注册的）时为 None，下一步才有这一段。
    fn render(
        &self,
        input: &Assemble<'_>,
        name: &str,
        fetched: &HashMap<String, String>,
    ) -> Option<String> {
        match self {
            Text::Static(text) => Some(text.clone()),
            Text::Dynamic(text) => Some(text(input)),
            Text::Fetched(_) => fetched.get(name).cloned(),
        }
    }

    fn of_spec(text: Option<String>, callback: &Callback) -> Text {
        text.map_or_else(|| Text::Fetched(callback.clone()), Text::Static)
    }
}

#[derive(Clone)]
struct Section {
    name: String,
    order: i32,
    text: Text,
    /// 替换文本里的 `{{变量}}`（只有 TS 插件声明了才有）。
    interpolate: bool,
    /// 这一段就是完整的系统提示（0.12 的 `complete`）。
    complete: bool,
}

/// 运行环境里的一段（0.12 的 `systemPrompt.context`）：每一步重新取值，合起来是运行环境快照（见 crate::prompt），
/// 有变化时以用户消息交给模型。`order` 用 0.12 的 CONTEXT_ORDERS（工作目录 100、文件策略 110、审批 115、委派 120）。
#[derive(Clone)]
pub struct PromptContext {
    pub name: String,
    pub order: i32,
    pub text: TextFn,
}

/// 运行环境快照里的一段，已取值（快照消息的来源里原样列出）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContextSection {
    pub name: String,
    pub text: String,
}

/// 注册表里的一段运行环境。
#[derive(Clone)]
struct RuntimeContext {
    name: String,
    order: i32,
    text: Text,
    interpolate: bool,
    /// 能被收起、能被瀑布去掉。默认不能（fail-closed）：新注册的段不会因为谁收起运行环境就从模型视野里消失。
    optional: bool,
}

impl RuntimeContext {
    fn core(context: PromptContext, optional: bool) -> RuntimeContext {
        RuntimeContext {
            name: context.name,
            order: context.order,
            text: Text::Dynamic(context.text),
            interpolate: false,
            optional,
        }
    }

    fn resolve(
        &self,
        input: &Assemble<'_>,
        fetched: &HashMap<String, String>,
    ) -> Option<AssembledContext> {
        Some(AssembledContext {
            name: self.name.clone(),
            text: self.text.render(input, &self.name, fetched)?,
            interpolate: self.interpolate.then_some(true),
        })
    }
}

#[derive(Clone)]
enum VariableSource {
    Sync(VariableFn),
    Fetched(Callback),
}

#[derive(Clone)]
struct Variable {
    name: String,
    source: VariableSource,
}

/// 沙箱与审批的说明：名字保留给核心，TS 插件不能注册同名的段去遮蔽它们。它们都不可收起，瀑布去掉或改写后由宿主恢复。
const POLICY_CONTEXTS: [&str; 4] = [
    "sandbox:policy",
    "ftai:sandbox",
    "approval:policy",
    "ftai:guardian",
];

/// 组装之前等 TS 插件取值的上限。0.12 里这些取值是同步函数，这里给得宽，超时这一步失败。
const FETCH_TIMEOUT: Duration = Duration::from_secs(30);

/// 组装之前经回调取到的值：段与运行环境段按名字（已按层合并，名字唯一），变量按名字（没有值的不在里面），工具 schema 按提供者
/// 的顺序（全局的在前）。
#[derive(Default)]
pub(crate) struct Fetched {
    sections: HashMap<String, String>,
    contexts: HashMap<String, String>,
    variables: BTreeMap<String, String>,
    tools: Vec<ToolSchema>,
}

/// 同步组装的结果：瀑布的载荷，以及瀑布之后要恢复的完整段。
pub(crate) struct Proposed {
    pub(crate) assembly: PromptAssembly,
    pub(crate) complete: Option<AssembledSection>,
}

/// 问一个回调要值。回调失败（插件抛错、进程退出）或答复形状不对都算取值失败。
async fn ask<T: DeserializeOwned>(
    callback: &Callback,
    scope: &serde_json::Value,
    what: String,
) -> Result<T, AssembleFailure> {
    let failed =
        |error: String| AssembleFailure::new(assembly::PROVIDER_FAILED, format!("{what}: {error}"));
    let value = callback(scope.clone())
        .await
        .map_err(|error| failed(format!("{error:#}")))?;
    serde_json::from_value(value).map_err(|error| failed(error.to_string()))
}

struct Entry<T> {
    id: u64,
    /// None 为全局；Some 为只对这个 agent 生效。
    agent: Option<String>,
    /// 注册所在作用域的会话过滤（外部应用的应用进程，见 ftai_framework::SessionFilter）：给出时只在它认的会话上生效。
    filter: Option<SessionFilter>,
    item: T,
}

impl<T> Entry<T> {
    /// 在这个 agent 上生效：全局的或它自己的注册，且会话过滤认它。
    fn applies_to(&self, agent: &str) -> bool {
        self.agent.as_deref().is_none_or(|own| own == agent) && self.admits(agent)
    }

    /// 全局的注册（不是某个 agent 自己的），且会话过滤认这个 agent。
    fn global_for(&self, agent: &str) -> bool {
        self.agent.is_none() && self.admits(agent)
    }

    /// 这个 agent 自己的注册，且会话过滤认它。
    fn own_of(&self, agent: &str) -> bool {
        self.agent.as_deref() == Some(agent) && self.admits(agent)
    }

    /// 对全部会话都生效的全局注册：不针对某个 agent 取的时候（`global_view`）只看这些，带会话过滤的不算。
    fn global_everywhere(&self) -> bool {
        self.agent.is_none() && self.filter.is_none()
    }

    fn admits(&self, agent: &str) -> bool {
        self.filter
            .as_ref()
            .is_none_or(|filter| filter.admits(agent))
    }
}

/// 注册者作用域撤销（插件停用、TS 插件进程退出）时取消还在执行的调用：工具已从注册表摘掉，执行却不会自己停，还会一直
/// 用着已停用插件的状态。结果与 TS 插件进程不在时一样记作工具不可用。
struct Scoped {
    inner: Arc<dyn ToolExecutor>,
    disposal: Disposal,
}

impl ToolExecutor for Scoped {
    fn execute(
        &self,
        exec: ToolExecution,
        cwd: std::path::PathBuf,
    ) -> BoxFuture<'static, ToolResult> {
        let execution = self.inner.execute(exec, cwd);
        let disposal = self.disposal.clone();
        Box::pin(async move {
            disposal.until_disposed(execution).await.unwrap_or_else(|| {
                ToolOutcome {
                    content: vec![ToolContent::text(
                        "The tool is unavailable: its plugin has stopped",
                    )],
                    is_error: true,
                }
                .into()
            })
        })
    }

    fn aborted(&self) -> Option<ToolResult> {
        self.inner.aborted()
    }

    fn concurrency_safe(&self, arguments: &str) -> bool {
        self.inner.concurrency_safe(arguments)
    }

    fn timeout(&self) -> Option<std::time::Duration> {
        self.inner.timeout()
    }

    fn settled(&self, exec: &ToolExecution, result: &ToolResult) -> Vec<Event> {
        self.inner.settled(exec, result)
    }

    fn classify(&self, arguments: &str) -> Option<BoxFuture<'static, bool>> {
        self.inner.classify(arguments)
    }

    fn finalize(
        &self,
        exec: &ToolExecution,
        result: &ToolResult,
    ) -> Option<BoxFuture<'static, anyhow::Result<Option<Vec<ToolContent>>>>> {
        self.inner.finalize(exec, result)
    }

    fn present_call(
        &self,
        arguments: &str,
    ) -> Option<BoxFuture<'static, Option<serde_json::Value>>> {
        self.inner.present_call(arguments)
    }

    fn present_result(
        &self,
        arguments: &str,
        result: &ToolResult,
    ) -> Option<BoxFuture<'static, Option<serde_json::Value>>> {
        self.inner.present_result(arguments, result)
    }
}

/// 只能拒绝的关口（0.12 的 `ctx.tools.guard`）：给出理由即拒绝，`Err` 按拒绝。
pub type ToolGuard =
    Arc<dyn Fn(ToolExecution) -> BoxFuture<'static, anyhow::Result<Option<String>>> + Send + Sync>;

/// 注册了的关口与它失败时怎么算：`fail_closed` 为 false 时失败（抛错、超时、插件进程不在）当它没表态。
#[derive(Clone)]
pub(crate) struct Guard {
    pub check: ToolGuard,
    pub fail_closed: bool,
}

/// 工具注册或收起变了时的通知（`tools/change`）。
type ChangeNotice = Arc<dyn Fn() + Send + Sync>;

#[derive(Default)]
pub struct ToolRegistry {
    next: AtomicU64,
    tools: Mutex<Vec<Entry<Registered>>>,
    sections: Mutex<Vec<Entry<Section>>>,
    contexts: Mutex<Vec<Entry<RuntimeContext>>>,
    filters: Mutex<Vec<Entry<ToolFilter>>>,
    /// 收起可选运行环境段的注册；有一项生效就收起（0.12 的 suppressRuntimeContext）。
    suppressions: Mutex<Vec<Entry<()>>>,
    variables: Mutex<Vec<Entry<Variable>>>,
    tool_providers: Mutex<Vec<Entry<Callback>>>,
    /// 发 `system-prompt/change` 用的上下文（Agent 核心的）：注册者撤销时通知也要发得出去，不能用注册者自己的作用域。
    notifier: OnceLock<Context>,
    guards: Mutex<Vec<Entry<Guard>>>,
    /// 插件进程不在、注册的拦截点跟着撤销了（见 [`ToolRegistry::hold_hooks`]）。
    held: Mutex<HeldHooks>,
    notice: OnceLock<ChangeNotice>,
}

/// 插件进程崩溃时撤销的拦截点，在它重新激活之前一直算数（fail-closed）：注册随进程撤销之后，宿主分不清「插件不再要这个关口」
/// 与「插件正在重启」，后者不能让调用与结果趁机绕过它。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct HeldHooks {
    /// 派发之前的（`tools/pre-execute`、`tools/execute`、`guard`）：调用不派发。
    pub dispatch: bool,
    /// 结果写进会话之前的（`tools/post-execute`）：结果换成固定的失败文本。
    pub results: bool,
}

fn remove<T>(list: &Mutex<Vec<Entry<T>>>, id: u64) {
    let removed: Vec<Entry<T>> = {
        let mut list = list.lock().unwrap();
        let (gone, kept) = std::mem::take(&mut *list)
            .into_iter()
            .partition(|entry| entry.id == id);
        *list = kept;
        gone
    };
    drop(removed);
}

impl ToolRegistry {
    /// 之后的注册变化经 `ctx` 发 `system-prompt/change`（Agent 核心启动时）。
    pub(crate) fn notify_changes_on(&self, ctx: &Context) {
        let _ = self.notifier.set(ctx.clone());
    }

    /// 发 `system-prompt/change`。撤销发生在 effect 的同步清理里，这里另起任务：不在注册者的作用域上，通知不随它中止。不在
    /// 运行时里（同步的单元测试）或还没设上下文时不发。
    fn changed(&self) {
        let (Some(ctx), Ok(runtime)) = (self.notifier.get(), tokio::runtime::Handle::try_current())
        else {
            return;
        };
        let ctx = ctx.clone();
        runtime.spawn(async move { ctx.emit::<SystemPromptChanged>(()).await });
    }

    fn insert<T: Send + 'static>(
        self: &Arc<Self>,
        ctx: &Context,
        list: fn(&ToolRegistry) -> &Mutex<Vec<Entry<T>>>,
        agent: Option<&str>,
        item: T,
    ) {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        list(self).lock().unwrap().push(Entry {
            id,
            agent: agent.map(str::to_owned),
            filter: ctx.session_filter(),
            item,
        });
        self.changed();
        let registry = Arc::downgrade(self);
        ctx.effect(move || {
            if let Some(registry) = registry.upgrade() {
                remove(list(&registry), id);
                registry.changed();
            }
        });
    }

    /// 注册常驻的工具。同一层（全局，或同一个 agent）里重名时拒绝，常驻与可延迟的共用一个名字空间；agent 的工具遮蔽
    /// 同名的全局工具。返回登记进注册表的执行者（外面包了一层，随作用域取消进行中的调用）：要在 [`ToolRegistry::view`] 里
    /// 按身份认出自己的工具时拿它比较。
    pub fn register(
        self: &Arc<Self>,
        ctx: &Context,
        agent: Option<&str>,
        tool: Tool,
    ) -> anyhow::Result<Arc<dyn ToolExecutor>> {
        self.add(ctx, ctx, agent, tool, Deferral::Resident)
    }

    /// 注册可延迟的工具（MCP 服务器的工具，`group` 是服务器名）：组太大时延迟加载（见 crate::deferred），其余同
    /// [`ToolRegistry::register`]。
    pub fn register_deferrable(
        self: &Arc<Self>,
        ctx: &Context,
        agent: Option<&str>,
        group: &str,
        tool: Tool,
    ) -> anyhow::Result<Arc<dyn ToolExecutor>> {
        self.register_deferrable_with_execution(ctx, ctx, agent, group, tool)
    }

    /// 同 [`ToolRegistry::register_deferrable`]，但把“注册表条目移除”与“在途调用中止”的生命周期拆开：
    /// `ctx` 撤销时摘掉注册表里的工具定义（例如 MCP 服务器收到 `tools/list_changed` 换代重同步），
    /// 已开始执行的在途调用仅随 `execution`（例如 MCP 服务器连接作用域）撤销而中止，避免动态刷新工具列表时打断正在执行的调用。
    pub fn register_deferrable_with_execution(
        self: &Arc<Self>,
        ctx: &Context,
        execution: &Context,
        agent: Option<&str>,
        group: &str,
        tool: Tool,
    ) -> anyhow::Result<Arc<dyn ToolExecutor>> {
        let size = crate::deferred::definition_chars(&tool.schema);
        self.add(
            ctx,
            execution,
            agent,
            tool,
            Deferral::ByQuota {
                group: group.to_owned(),
                size,
            },
        )
    }

    /// 注册始终延迟的工具（内置大工具组）：不看全局体积门槛与组额度，始终归入延迟清单由 `tool_search` 按需加载；
    /// 仍与常驻工具共用名字空间，并受按 agent 的 `restrict` 过滤。
    pub fn register_deferred(
        self: &Arc<Self>,
        ctx: &Context,
        agent: Option<&str>,
        tool: Tool,
    ) -> anyhow::Result<Arc<dyn ToolExecutor>> {
        self.add(ctx, ctx, agent, tool, Deferral::Always)
    }

    fn add(
        self: &Arc<Self>,
        ctx: &Context,
        execution: &Context,
        agent: Option<&str>,
        tool: Tool,
        deferral: Deferral,
    ) -> anyhow::Result<Arc<dyn ToolExecutor>> {
        // 每一步由核心加上（见 crate::deferred），不进注册表
        anyhow::ensure!(
            tool.schema.name != crate::deferred::TOOL_SEARCH,
            "tool name `{}` is reserved",
            crate::deferred::TOOL_SEARCH
        );
        let duplicate = self.tools.lock().unwrap().iter().any(|entry| {
            entry.agent.as_deref() == agent && entry.item.tool.schema.name == tool.schema.name
        });
        anyhow::ensure!(
            !duplicate,
            "tool `{}` is already registered",
            tool.schema.name
        );
        let executor: Arc<dyn ToolExecutor> = Arc::new(Scoped {
            inner: tool.executor,
            disposal: execution.disposal(),
        });
        let tool = Tool {
            executor: executor.clone(),
            ..tool
        };
        self.watch_removal(ctx);
        self.insert(
            ctx,
            |registry| &registry.tools,
            agent,
            Registered { tool, deferral },
        );
        self.tools_changed();
        Ok(executor)
    }

    /// 工具可见范围变了时怎么通知（`tools/change`）。Agent 核心建好时给一次。
    pub(crate) fn set_notice(&self, notice: impl Fn() + Send + Sync + 'static) {
        let _ = self.notice.set(Arc::new(notice));
    }

    fn tools_changed(&self) {
        if let Some(notice) = self.notice.get() {
            notice();
        }
    }

    /// 在 [`ToolRegistry::insert`] 之前调用：作用域的撤销后进先出，通知排在摘掉注册之后。
    fn watch_removal(self: &Arc<Self>, ctx: &Context) {
        let registry = Arc::downgrade(self);
        ctx.effect(move || {
            if let Some(registry) = registry.upgrade() {
                registry.tools_changed();
            }
        });
    }

    /// 注册只能拒绝的关口；`agent` 给出时只管这个 agent 的调用。`fail_closed` 为 false 时它失败当没表态，为 true 时按拒绝。
    pub fn guard(
        self: &Arc<Self>,
        ctx: &Context,
        agent: Option<&str>,
        guard: ToolGuard,
        fail_closed: bool,
    ) {
        let guard = Guard {
            check: guard,
            fail_closed,
        };
        self.insert(ctx, |registry| &registry.guards, agent, guard);
    }

    /// 管这个 agent 的调用的关口，全局的在前（同 0.12）。
    pub(crate) fn guards(&self, agent: &str) -> Vec<Guard> {
        let guards = self.guards.lock().unwrap();
        let of = |global: bool| {
            guards.iter().filter(move |entry| {
                entry.admits(agent)
                    && match &entry.agent {
                        None => global,
                        Some(own) => !global && own == agent,
                    }
            })
        };
        of(true)
            .chain(of(false))
            .map(|entry| entry.item.clone())
            .collect()
    }

    /// 插件进程不在了：它留下的拦截点到 [`ToolRegistry::release_hooks`] 之前都算数。可以累加（激活前又崩溃）。
    pub fn hold_hooks(&self, hooks: HeldHooks) {
        let mut held = self.held.lock().unwrap();
        held.dispatch |= hooks.dispatch;
        held.results |= hooks.results;
    }

    /// 插件进程重新激活了：拦截点由它重新注册的为准。
    pub fn release_hooks(&self) {
        *self.held.lock().unwrap() = HeldHooks::default();
    }

    pub(crate) fn held_hooks(&self) -> HeldHooks {
        *self.held.lock().unwrap()
    }

    /// 按 agent 收起全局工具（多个限制取交集；agent 自己注册的工具不受影响）。
    pub fn restrict(
        self: &Arc<Self>,
        ctx: &Context,
        agent: &str,
        filter: ToolFilter,
    ) -> anyhow::Result<()> {
        anyhow::ensure!(
            filter.allow.is_some() || filter.deny.is_some(),
            "empty tool filter"
        );
        self.watch_removal(ctx);
        self.insert(ctx, |registry| &registry.filters, Some(agent), filter);
        self.tools_changed();
        Ok(())
    }

    /// 注册系统提示词段；agent 的段遮蔽同名的全局段。
    pub fn section(self: &Arc<Self>, ctx: &Context, agent: Option<&str>, section: PromptSection) {
        let section = Section {
            name: section.name,
            order: section.order,
            text: Text::Static(section.text),
            interpolate: false,
            complete: false,
        };
        self.insert(ctx, |registry| &registry.sections, agent, section);
    }

    /// 注册 TS 插件的一段：`text` 不给时经 `callback` 取值。同一层里重名时拒绝（同 0.12 的 section），agent 的段遮蔽同名的全局段。
    pub fn plugin_section(
        self: &Arc<Self>,
        ctx: &Context,
        agent: Option<&str>,
        spec: PromptSectionSpec,
        callback: &Callback,
    ) -> anyhow::Result<()> {
        let duplicate = self
            .sections
            .lock()
            .unwrap()
            .iter()
            .any(|entry| entry.agent.as_deref() == agent && entry.item.name == spec.name);
        anyhow::ensure!(
            !duplicate,
            "prompt section `{}` is already registered",
            spec.name
        );
        let section = Section {
            text: Text::of_spec(spec.text, callback),
            name: spec.name,
            order: spec.order,
            interpolate: spec.interpolate == Some(true),
            complete: spec.complete == Some(true),
        };
        self.insert(ctx, |registry| &registry.sections, agent, section);
        Ok(())
    }

    /// 注册按每一步取值的系统提示词段（如只在有某个工具时出现的段落）。
    pub fn section_with(
        self: &Arc<Self>,
        ctx: &Context,
        agent: Option<&str>,
        name: &str,
        order: i32,
        text: TextFn,
    ) {
        let section = Section {
            name: name.to_owned(),
            order,
            text: Text::Dynamic(text),
            interpolate: false,
            complete: false,
        };
        self.insert(ctx, |registry| &registry.sections, agent, section);
    }

    /// 注册运行环境段（不可收起）。同一层里重名时拒绝（同 0.12）；agent 的段遮蔽同名的全局段。
    pub fn context(
        self: &Arc<Self>,
        ctx: &Context,
        agent: Option<&str>,
        context: PromptContext,
    ) -> anyhow::Result<()> {
        self.insert_context(ctx, agent, RuntimeContext::core(context, false))
    }

    /// 注册可选的运行环境段：能被 `suppressRuntimeContext` 收起、能被瀑布去掉，其余同 [`ToolRegistry::context`]。
    pub fn optional_context(
        self: &Arc<Self>,
        ctx: &Context,
        agent: Option<&str>,
        context: PromptContext,
    ) -> anyhow::Result<()> {
        self.insert_context(ctx, agent, RuntimeContext::core(context, true))
    }

    /// 注册 TS 插件的运行环境段：`text` 不给时经 `callback` 取值，明确写 `required: false` 才是可选的。沙箱与审批说明的名字
    /// 保留，插件不能遮蔽。
    pub fn plugin_context(
        self: &Arc<Self>,
        ctx: &Context,
        agent: Option<&str>,
        spec: PromptContextSpec,
        callback: &Callback,
    ) -> anyhow::Result<()> {
        anyhow::ensure!(
            !POLICY_CONTEXTS.contains(&spec.name.as_str()),
            "prompt context `{}` is reserved",
            spec.name
        );
        self.insert_context(
            ctx,
            agent,
            RuntimeContext {
                text: Text::of_spec(spec.text, callback),
                name: spec.name,
                order: spec.order,
                interpolate: spec.interpolate == Some(true),
                optional: spec.required == Some(false),
            },
        )
    }

    fn insert_context(
        self: &Arc<Self>,
        ctx: &Context,
        agent: Option<&str>,
        context: RuntimeContext,
    ) -> anyhow::Result<()> {
        let duplicate = self
            .contexts
            .lock()
            .unwrap()
            .iter()
            .any(|entry| entry.agent.as_deref() == agent && entry.item.name == context.name);
        anyhow::ensure!(
            !duplicate,
            "prompt context `{}` is already registered",
            context.name
        );
        self.insert(ctx, |registry| &registry.contexts, agent, context);
        Ok(())
    }

    /// 收起可选的运行环境段，随 `ctx` 撤销（0.12 的 suppressRuntimeContext）。`agent` 为 None 时对全部 agent 生效。
    pub fn suppress_runtime_context(self: &Arc<Self>, ctx: &Context, agent: Option<&str>) {
        self.insert(ctx, |registry| &registry.suppressions, agent, ());
    }

    /// 注册工具 schema 的提供者（0.12 的 systemPrompt.tools）：每一步组装之前经回调取值。
    pub fn tool_provider(self: &Arc<Self>, ctx: &Context, agent: Option<&str>, provider: Callback) {
        self.insert(ctx, |registry| &registry.tool_providers, agent, provider);
    }

    /// 注册提示词变量（核心插件用）。名字的写法与重名的处理同 [`ToolRegistry::plugin_variable`]。
    pub fn variable(
        self: &Arc<Self>,
        ctx: &Context,
        agent: Option<&str>,
        name: &str,
        value: VariableFn,
    ) -> anyhow::Result<()> {
        self.add_variable(ctx, agent, name, VariableSource::Sync(value))
    }

    /// 注册 TS 插件的提示词变量，经回调取值。名字要符合 `[a-z][a-z0-9_]*`；同一层里重名时拒绝，agent 的变量遮蔽同名的全局变量
    /// （同 0.12 的 variable）。
    pub fn plugin_variable(
        self: &Arc<Self>,
        ctx: &Context,
        agent: Option<&str>,
        name: &str,
        callback: Callback,
    ) -> anyhow::Result<()> {
        self.add_variable(ctx, agent, name, VariableSource::Fetched(callback))
    }

    fn add_variable(
        self: &Arc<Self>,
        ctx: &Context,
        agent: Option<&str>,
        name: &str,
        source: VariableSource,
    ) -> anyhow::Result<()> {
        anyhow::ensure!(
            assembly::valid_variable_name(name),
            "invalid prompt variable name `{name}`"
        );
        let duplicate = self
            .variables
            .lock()
            .unwrap()
            .iter()
            .any(|entry| entry.agent.as_deref() == agent && entry.item.name == name);
        anyhow::ensure!(!duplicate, "prompt variable `{name}` is already registered");
        let variable = Variable {
            name: name.to_owned(),
            source,
        };
        self.insert(ctx, |registry| &registry.variables, agent, variable);
        Ok(())
    }

    /// agent 结束：撤销只对它生效的注册。
    pub fn forget_agent(&self, agent: &str) {
        fn forget<T>(list: &Mutex<Vec<Entry<T>>>, agent: &str) -> bool {
            let mut list = list.lock().unwrap();
            let before = list.len();
            list.retain(|entry| entry.agent.as_deref() != Some(agent));
            list.len() != before
        }
        let tools = [forget(&self.tools, agent), forget(&self.filters, agent)];
        let prompt = [
            forget(&self.sections, agent),
            forget(&self.contexts, agent),
            forget(&self.suppressions, agent),
            forget(&self.variables, agent),
            forget(&self.tool_providers, agent),
        ];
        forget(&self.guards, agent);
        if tools.contains(&true) {
            self.tools_changed();
        }
        if tools.contains(&true) || prompt.contains(&true) {
            self.changed();
        }
    }

    /// 全局注册的工具，按名字排序（`ctx.tools.schemas()` 不给 agent 时）。
    pub fn global_view(&self) -> Vec<Tool> {
        let mut view: Vec<Tool> = self
            .tools
            .lock()
            .unwrap()
            .iter()
            .filter(|entry| entry.global_everywhere())
            .map(|entry| entry.item.tool.clone())
            .collect();
        view.sort_by(|a, b| a.schema.name.cmp(&b.schema.name));
        view
    }

    /// 这个 agent 看得到的工具，不分是否被延迟，按名字排序。
    pub fn view(&self, agent: &str) -> Vec<Tool> {
        let toolset = self.toolset(agent);
        let mut view: Vec<Tool> = toolset
            .resident
            .into_iter()
            .chain(toolset.deferred)
            .collect();
        view.sort_by(|a, b| a.schema.name.cmp(&b.schema.name));
        view
    }

    /// 这个 agent 看得到的工具，分常驻与被延迟的：agent 自己的遮蔽同名的全局工具，收起的全局工具不在里面。哪些组延迟按
    /// 全局的与这个 agent 自己的可延迟工具判定，不看收起（见 crate::deferred）。
    pub fn toolset(&self, agent: &str) -> Toolset {
        let filters: Vec<ToolFilter> = self
            .filters
            .lock()
            .unwrap()
            .iter()
            .filter(|entry| entry.own_of(agent))
            .map(|entry| entry.item.clone())
            .collect();
        let tools = self.tools.lock().unwrap();
        let local: Vec<&Registered> = tools
            .iter()
            .filter(|entry| entry.own_of(agent))
            .map(|entry| &entry.item)
            .collect();
        let visible = tools
            .iter()
            .filter(|entry| entry.global_for(agent))
            .map(|entry| &entry.item)
            .filter(|global| {
                !local
                    .iter()
                    .any(|own| own.tool.schema.name == global.tool.schema.name)
            })
            .filter(|global| {
                filters
                    .iter()
                    .all(|filter| filter.admits(&global.tool.schema.name))
            })
            .chain(local.iter().copied());
        let mut sizes: BTreeMap<&str, usize> = BTreeMap::new();
        for entry in tools.iter().filter(|entry| entry.applies_to(agent)) {
            if let Deferral::ByQuota { group, size } = &entry.item.deferral {
                *sizes.entry(group.as_str()).or_default() += size;
            }
        }
        let deferred = crate::deferred::deferred_groups(&sizes);
        let mut toolset = Toolset::default();
        for registered in visible {
            let is_deferred = match &registered.deferral {
                Deferral::Resident => false,
                Deferral::ByQuota { group, .. } => deferred.contains(group.as_str()),
                Deferral::Always => true,
            };
            let list = if is_deferred {
                &mut toolset.deferred
            } else {
                &mut toolset.resident
            };
            list.push(registered.tool.clone());
        }
        toolset
            .resident
            .sort_by(|a, b| a.schema.name.cmp(&b.schema.name));
        toolset
            .deferred
            .sort_by(|a, b| a.schema.name.cmp(&b.schema.name));
        toolset
    }

    /// 这个 agent 看得到的注册：agent 的遮蔽同名的全局的，同名时保留全局那条的位置（同 0.12 按名字合并各层）。
    fn layered<T: Clone>(
        list: &Mutex<Vec<Entry<T>>>,
        agent: &str,
        name: impl Fn(&T) -> &str,
    ) -> Vec<T> {
        let list = list.lock().unwrap();
        let mut merged: Vec<T> = list
            .iter()
            .filter(|entry| entry.global_for(agent))
            .map(|entry| entry.item.clone())
            .collect();
        for entry in list.iter().filter(|entry| entry.own_of(agent)) {
            match merged
                .iter_mut()
                .find(|item| name(item) == name(&entry.item))
            {
                Some(item) => *item = entry.item.clone(),
                None => merged.push(entry.item.clone()),
            }
        }
        merged
    }

    /// 收起在这个 agent 上生效：全局的，或它自己的注册。
    fn suppressed(&self, agent: &str) -> bool {
        self.suppressions
            .lock()
            .unwrap()
            .iter()
            .any(|entry| entry.applies_to(agent))
    }

    /// 这个 agent 看得到的运行环境段：按 order 排序（同 order 按注册顺序）。
    fn registered_contexts(&self, agent: &str) -> Vec<RuntimeContext> {
        let mut contexts = Self::layered(&self.contexts, agent, |context| &context.name);
        contexts.sort_by_key(|context| context.order);
        contexts
    }

    /// 这个 agent 这一步生效的运行环境段：收起时去掉可选的。
    fn effective_contexts(&self, agent: &str) -> Vec<RuntimeContext> {
        let mut contexts = self.registered_contexts(agent);
        if self.suppressed(agent) {
            contexts.retain(|context| !context.optional);
        }
        contexts
    }

    /// 全部经回调取值的运行环境段：只取生效的。
    async fn fetch_context_values(
        &self,
        agent: &str,
        scope: &serde_json::Value,
    ) -> Result<HashMap<String, String>, AssembleFailure> {
        let contexts = self.effective_contexts(agent);
        let asks = contexts.iter().filter_map(|context| match &context.text {
            Text::Fetched(callback) => Some(async move {
                let what = format!("prompt context `{}`", context.name);
                let text: String = ask(callback, scope, what).await?;
                Ok::<_, AssembleFailure>((context.name.clone(), text))
            }),
            _ => None,
        });
        Ok(try_join_all(asks).await?.into_iter().collect())
    }

    /// 取这个 agent 这次组装经回调取值的内容（0.12 里是组装时同步调用的函数）。失败或超时时整个失败，调用方不能缺段或少工具地
    /// 继续；丢掉返回的 future 时插件那边的取值收到取消。没有注册这类内容的 agent 不产生跨进程调用。`agent` 为 None 时只有全局的
    /// 注册参与。
    pub(crate) async fn fetch(&self, agent: Option<&AgentRef>) -> Result<Fetched, AssembleFailure> {
        let id = agent.map_or("", |agent| agent.id.as_str());
        let scope = &Self::scope_payload(agent);
        let sections = Self::layered(&self.sections, id, |section| &section.name);
        let variables = Self::layered(&self.variables, id, |variable| &variable.name);
        let providers: Vec<Callback> = {
            let list = self.tool_providers.lock().unwrap();
            let (global, own): (Vec<_>, Vec<_>) = list
                .iter()
                .filter(|entry| entry.applies_to(id))
                .partition(|entry| entry.agent.is_none());
            global
                .into_iter()
                .chain(own)
                .map(|entry| entry.item.clone())
                .collect()
        };
        // 同时取：哪个失败就不再等其余的（丢掉时插件那边收到取消）
        let work = async {
            let section_values = try_join_all(sections.iter().filter_map(|section| {
                let Text::Fetched(callback) = &section.text else {
                    return None;
                };
                Some(async move {
                    let what = format!("prompt section `{}`", section.name);
                    let text: String = ask(callback, scope, what).await?;
                    Ok::<_, AssembleFailure>((section.name.clone(), text))
                })
            }));
            let variable_values = try_join_all(variables.iter().filter_map(|variable| {
                let VariableSource::Fetched(callback) = &variable.source else {
                    return None;
                };
                Some(async move {
                    let what = format!("prompt variable `{}`", variable.name);
                    let value: Option<String> = ask(callback, scope, what).await?;
                    Ok::<_, AssembleFailure>(value.map(|value| (variable.name.clone(), value)))
                })
            }));
            let tool_values = try_join_all(providers.iter().map(|provider| {
                ask::<ToolProviderResult>(provider, scope, "tool provider".to_owned())
            }));
            let (sections, contexts, variables, tools) = futures::try_join!(
                section_values,
                self.fetch_context_values(id, scope),
                variable_values,
                tool_values,
            )?;
            Ok(Fetched {
                sections: sections.into_iter().collect(),
                contexts,
                variables: variables.into_iter().flatten().collect(),
                tools: tools.into_iter().flat_map(|tools| tools.schemas).collect(),
            })
        };
        Self::in_time(work).await
    }

    /// 只取运行环境段的值（0.12 的 refreshContext 不重跑其余的提供者）。
    pub(crate) async fn fetch_contexts(
        &self,
        agent: Option<&AgentRef>,
    ) -> Result<Fetched, AssembleFailure> {
        let id = agent.map_or("", |agent| agent.id.as_str());
        let scope = Self::scope_payload(agent);
        let contexts = Self::in_time(self.fetch_context_values(id, &scope)).await?;
        Ok(Fetched {
            contexts,
            ..Fetched::default()
        })
    }

    fn scope_payload(agent: Option<&AgentRef>) -> serde_json::Value {
        let scope = PromptScope {
            agent: agent.cloned(),
        };
        serde_json::to_value(scope).expect("payload serializes")
    }

    async fn in_time<T>(
        work: impl Future<Output = Result<T, AssembleFailure>>,
    ) -> Result<T, AssembleFailure> {
        tokio::time::timeout(FETCH_TIMEOUT, work)
            .await
            .unwrap_or_else(|_| {
                Err(AssembleFailure::new(
                    assembly::PROVIDER_FAILED,
                    "prompt providers timed out",
                ))
            })
    }

    /// 这个 agent 的系统提示词段：各段按 order、再按名字排序，取值（空的留着，渲染时去掉，同 0.12 的 assemble），以及生效的完整段。
    /// 取值函数在锁外调用。
    fn assembled_sections(
        &self,
        input: &Assemble<'_>,
        fetched: &Fetched,
    ) -> Result<(Vec<AssembledSection>, Option<AssembledSection>), AssembleFailure> {
        let mut sections = Self::layered(&self.sections, input.session_id, |section| &section.name);
        sections.sort_by(|a, b| a.order.cmp(&b.order).then_with(|| a.name.cmp(&b.name)));
        let mut complete = sections.iter().filter(|section| section.complete);
        if let (Some(first), Some(second)) = (complete.next(), complete.next()) {
            return Err(AssembleFailure::new(
                assembly::COMPLETE_CONFLICT,
                format!(
                    "multiple complete prompt sections are active: `{}`, `{}`",
                    first.name, second.name
                ),
            ));
        }
        let mut complete = None;
        let assembled = sections
            .iter()
            .filter_map(|section| {
                let assembled = AssembledSection {
                    name: section.name.clone(),
                    text: section
                        .text
                        .render(input, &section.name, &fetched.sections)?,
                    interpolate: section.interpolate.then_some(true),
                };
                if section.complete {
                    complete = Some(assembled.clone());
                }
                Some(assembled)
            })
            .collect();
        Ok((assembled, complete))
    }

    /// 同步组装（0.12 的 assemble 在瀑布之前的部分）：段、运行环境、这一步的工具与变量，全部已取值、还没替换变量。agent 的段与
    /// 变量遮蔽同名的全局的。提供者给的 schema 不去重（同 0.12），是否都有执行者在瀑布之后一起核对。
    pub(crate) fn propose(
        &self,
        input: &Assemble<'_>,
        fetched: &Fetched,
    ) -> Result<Proposed, AssembleFailure> {
        let (sections, complete) = self.assembled_sections(input, fetched)?;
        let contexts = self
            .effective_contexts(input.session_id)
            .iter()
            .filter_map(|context| context.resolve(input, &fetched.contexts))
            .collect();
        let mut variables = fetched.variables.clone();
        for variable in Self::layered(&self.variables, input.session_id, |variable| &variable.name)
        {
            if let VariableSource::Sync(value) = &variable.source
                && let Some(value) = value(input)
            {
                variables.insert(variable.name, value);
            }
        }
        // 已加载的延迟工具留在末尾以保持请求前缀缓存稳定；提供者给的 schema（同名按 0.12 保留）只与常驻部分（含 tool_search）一起
        // 稳定排序，排法同 step_tools（按名字，命令行工具最后，见 crate::deferred::resident_order）。
        let (mut tools, loaded_deferred): (Vec<ToolSchema>, Vec<ToolSchema>) = input
            .tools
            .iter()
            .map(|tool| tool.schema.clone())
            .partition(|schema| {
                !input
                    .deferred
                    .iter()
                    .any(|deferred| deferred.schema.name == schema.name)
            });
        if !fetched.tools.is_empty() {
            tools.extend(fetched.tools.iter().cloned());
            tools.sort_by(|a, b| crate::deferred::resident_order(&a.name, &b.name));
        }
        tools.extend(loaded_deferred);
        Ok(Proposed {
            assembly: PromptAssembly {
                sections,
                contexts,
                tools,
                variables,
            },
            complete,
        })
    }

    /// 按已接受的组装刷新运行环境段（0.12 的 refreshContext）：注册着的段按注册的取值（瀑布改的文字不算数），只由瀑布加上的保留
    /// 接受时的值；收起时只留不可收起的；不可收起的段不在清单里时按 order 补回。沙箱与审批的说明都不可收起，由此恢复。
    pub(crate) fn refresh_contexts(
        &self,
        accepted: &[AssembledContext],
        input: &Assemble<'_>,
        fetched: &Fetched,
    ) -> Vec<AssembledContext> {
        let registered = self.registered_contexts(input.session_id);
        let suppressed = self.suppressed(input.session_id);
        let find = |name: &str| registered.iter().find(|context| context.name == name);
        let mut contexts = Vec::new();
        for item in accepted {
            match find(&item.name) {
                Some(context) if !(suppressed && context.optional) => {
                    contexts.extend(context.resolve(input, &fetched.contexts));
                }
                None if !suppressed => contexts.push(item.clone()),
                _ => {}
            }
        }
        for context in registered.iter().filter(|context| {
            !context.optional && !accepted.iter().any(|item| item.name == context.name)
        }) {
            let Some(resolved) = context.resolve(input, &fetched.contexts) else {
                continue;
            };
            let at = contexts
                .iter()
                .position(|item: &AssembledContext| {
                    find(&item.name).is_some_and(|other| other.order > context.order)
                })
                .unwrap_or(contexts.len());
            contexts.insert(at, resolved);
        }
        contexts
    }

    /// 这一步此刻的运行环境段（还没替换变量）：瀑布没有改过时按注册表现取，与没有这些接口时一样；改过时按接受的清单刷新。
    pub(crate) fn step_context_list(
        &self,
        input: &Assemble<'_>,
        step: &StepAssembly,
    ) -> Vec<AssembledContext> {
        match &step.contexts {
            None => self
                .effective_contexts(input.session_id)
                .iter()
                .filter_map(|context| context.resolve(input, &step.fetched.contexts))
                .collect(),
            Some(accepted) => self.refresh_contexts(accepted, input, &step.fetched),
        }
    }

    /// 这一步此刻要交给模型的运行环境段：替换变量，去掉空的（同 0.12 的 renderContextSections）。组装时已严格核对过引用；组装之后
    /// 才注册、引用没有定义的段这次不算，下一步的组装才报错，这里不让发请求失败。
    pub(crate) fn step_contexts(
        &self,
        input: &Assemble<'_>,
        step: &StepAssembly,
    ) -> Vec<ContextSection> {
        self.step_context_list(input, step)
            .iter()
            .filter_map(
                |context| match assembly::render_context(context, &step.variables) {
                    Ok(text) => Some(ContextSection {
                        name: context.name.clone(),
                        text,
                    }),
                    Err(failure) => {
                        tracing::warn!("{}: {}", failure.code, failure.message);
                        None
                    }
                },
            )
            .filter(|section| !section.text.is_empty())
            .collect()
    }

    /// 这个 agent 这一步的系统提示（不经回调与瀑布的部分）：各段按 order、再按名字排序，取值后去掉空的，以空行相连（同 0.12 的
    /// renderPrompt）。一步真正用的组装见 crate::assembly。
    pub fn system_prompt(&self, input: &Assemble<'_>) -> String {
        let fetched = Fetched::default();
        self.assembled_sections(input, &fetched)
            .and_then(|(sections, _)| assembly::render_sections(&sections, &fetched.variables))
            .unwrap_or_default()
    }

    /// 这个 agent 这一步的运行环境段（不经回调与瀑布的部分）：按 order 排序（同 order 按注册顺序），取值后去掉空的（同 0.12 的
    /// renderContextSections）。
    pub fn contexts(&self, input: &Assemble<'_>) -> Vec<ContextSection> {
        self.step_contexts(input, &StepAssembly::default())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ftai_framework::App;
    use futures::FutureExt;
    use serde_json::json;

    struct Echo;
    impl ToolExecutor for Echo {
        fn execute(
            &self,
            exec: ToolExecution,
            _cwd: std::path::PathBuf,
        ) -> BoxFuture<'static, ToolResult> {
            async move { ToolResult::ok(exec.arguments) }.boxed()
        }
    }

    fn tool(name: &str) -> Tool {
        Tool {
            schema: ToolSchema {
                name: name.into(),
                description: String::new(),
                parameters: json!({}),
            },
            executor: Arc::new(Echo),
            needs_approval: false,
        }
    }

    fn names(tools: Vec<Tool>) -> Vec<String> {
        tools.into_iter().map(|tool| tool.schema.name).collect()
    }

    fn system_prompt(registry: &ToolRegistry, agent: &str, tools: &[Tool]) -> String {
        registry.system_prompt(&Assemble {
            session_id: agent,
            cwd: Path::new("/w"),
            events: &[],
            tools,
            deferred: &[],
        })
    }

    /// 带会话过滤的作用域上注册的（外部应用的应用进程）：只在过滤认的会话里看得到，不算全局的工具。
    #[test]
    fn registrations_under_a_session_filter_apply_only_to_admitted_sessions() {
        let app = App::new();
        let registry = Arc::new(ToolRegistry::default());
        let core = app.context().child("core");
        registry.register(&core, None, tool("bash")).unwrap();
        let filter = ftai_framework::SessionFilter::new(|session| session == "mine");
        let external = app.context().filtered("app", filter).child("plugin");
        registry.register(&external, None, tool("design")).unwrap();
        assert_eq!(names(registry.view("mine")), ["bash", "design"]);
        assert_eq!(names(registry.view("other")), ["bash"]);
        assert_eq!(names(registry.global_view()), ["bash"]);
        // 与全局的同名照样拒绝：在它的会话里两个都看得到
        assert!(registry.register(&external, None, tool("bash")).is_err());
        external.dispose();
        assert_eq!(names(registry.view("mine")), ["bash"]);
    }

    #[test]
    fn view_applies_scope_shadowing_and_restrictions() {
        let app = App::new();
        let registry = Arc::new(ToolRegistry::default());
        let plugin = app.context().child("plugin");
        registry.register(&plugin, None, tool("bash")).unwrap();
        registry.register(&plugin, None, tool("read")).unwrap();
        assert!(registry.register(&plugin, None, tool("read")).is_err());
        registry
            .register(&plugin, Some("a1"), tool("local"))
            .unwrap();
        registry
            .restrict(
                &plugin,
                "a1",
                ToolFilter {
                    allow: None,
                    deny: Some(vec!["bash".into(), "local".into()]),
                },
            )
            .unwrap();
        // 收起只作用于全局工具；其他 agent 不受影响
        assert_eq!(names(registry.view("a1")), ["local", "read"]);
        assert_eq!(names(registry.view("a2")), ["bash", "read"]);

        registry.section(
            &plugin,
            None,
            PromptSection {
                name: "b".into(),
                order: 10,
                text: "global b".into(),
            },
        );
        registry.section(
            &plugin,
            None,
            PromptSection {
                name: "a".into(),
                order: 0,
                text: "persona".into(),
            },
        );
        registry.section(
            &plugin,
            Some("a1"),
            PromptSection {
                name: "b".into(),
                order: 10,
                text: "agent b".into(),
            },
        );
        // 按每一步取值的段：只在有 read 工具时出现
        registry.section_with(
            &plugin,
            None,
            "c",
            5,
            Arc::new(|input: &Assemble<'_>| {
                if input.tools.iter().any(|tool| tool.schema.name == "read") {
                    "reference".into()
                } else {
                    String::new()
                }
            }),
        );
        assert_eq!(
            system_prompt(&registry, "a1", &registry.view("a1")),
            "persona\n\nreference\n\nagent b"
        );
        assert_eq!(system_prompt(&registry, "a2", &[]), "persona\n\nglobal b");

        registry.forget_agent("a1");
        assert_eq!(names(registry.view("a1")), ["bash", "read"]);
        plugin.dispose();
        assert!(registry.view("a1").is_empty());
        assert_eq!(system_prompt(&registry, "a1", &[]), "");
    }

    /// 定义体积恰好是 `chars` 个字符的工具（用描述补齐）。
    fn sized(name: &str, chars: usize) -> Tool {
        let mut tool = tool(name);
        let base = crate::deferred::definition_chars(&tool.schema);
        tool.schema.description = "x".repeat(chars - base);
        tool
    }

    #[test]
    fn big_groups_are_deferred_whatever_the_agent_restricts() {
        let app = App::new();
        let registry = Arc::new(ToolRegistry::default());
        let core = app.context().child("core");
        let big = app.context().child("big");
        let small = app.context().child("small");
        registry.register(&core, None, tool("read")).unwrap();
        for name in ["mcp__big__b", "mcp__big__a"] {
            registry
                .register_deferrable(&big, None, "big", sized(name, 15_000))
                .unwrap();
        }
        registry
            .register_deferrable(&small, None, "small", sized("mcp__small__c", 12_000))
            .unwrap();
        // 常驻与可延迟的共用一个名字空间；tool_search 保留
        assert!(registry.register(&core, None, tool("mcp__big__a")).is_err());
        assert!(
            registry
                .register_deferrable(&core, None, "x", tool("read"))
                .is_err()
        );
        assert!(registry.register(&core, None, tool("tool_search")).is_err());
        // 共 42,000 超过门槛：超过额度的 big 整组延迟，small 照常直接交给模型
        let all = registry.toolset("a2");
        assert_eq!(names(all.resident), ["mcp__small__c", "read"]);
        assert_eq!(names(all.deferred), ["mcp__big__a", "mcp__big__b"]);
        assert_eq!(
            names(registry.view("a2")),
            ["mcp__big__a", "mcp__big__b", "mcp__small__c", "read"]
        );
        // 收起不改变判定，只决定看不看得到
        registry
            .restrict(
                &core,
                "a1",
                ToolFilter {
                    allow: None,
                    deny: Some(vec!["mcp__big__b".into(), "mcp__small__c".into()]),
                },
            )
            .unwrap();
        let restricted = registry.toolset("a1");
        assert_eq!(names(restricted.resident), ["read"]);
        assert_eq!(names(restricted.deferred), ["mcp__big__a"]);
        // small 断开：剩下 30,000 不超过门槛，big 也直接交给模型
        small.dispose();
        let all = registry.toolset("a2");
        assert_eq!(names(all.resident), ["mcp__big__a", "mcp__big__b", "read"]);
        assert!(all.deferred.is_empty());
    }

    #[test]
    fn always_deferred_tools_defer_without_quota_respect_restrict_and_coexist_with_deferrable() {
        let app = App::new();
        let registry = Arc::new(ToolRegistry::default());
        let core = app.context().child("core");
        let mcp_big = app.context().child("mcp_big");
        let mcp_extra = app.context().child("mcp_extra");

        registry.register(&core, None, tool("read")).unwrap();
        // 体积远低于 TOTAL_THRESHOLD / GROUP_QUOTA，仍始终进入 deferred
        registry
            .register_deferred(&core, None, sized("browser_click", 1_000))
            .unwrap();
        registry
            .register_deferred(&core, None, sized("computer_click", 1_000))
            .unwrap();
        // 与 register / register_deferrable 共用名字空间
        assert!(
            registry
                .register(&core, None, tool("browser_click"))
                .is_err()
        );
        assert!(
            registry
                .register_deferred(&core, None, tool("read"))
                .is_err()
        );
        assert!(
            registry
                .register_deferred(&core, None, tool("tool_search"))
                .is_err()
        );

        // 即使 register_deferred 体积很大，也不计入 MCP 按组延迟的总量门槛
        let builtin_large = app.context().child("builtin_large");
        registry
            .register_deferred(&builtin_large, None, sized("computer_drag", 25_000))
            .unwrap();
        registry
            .register_deferrable(&mcp_big, None, "big", sized("mcp__big__a", 25_000))
            .unwrap();
        let below_mcp_threshold = registry.toolset("main");
        assert_eq!(names(below_mcp_threshold.resident), ["mcp__big__a", "read"]);
        assert_eq!(
            names(below_mcp_threshold.deferred),
            ["browser_click", "computer_click", "computer_drag"]
        );

        // MCP 总量超过 40,000 后，ByQuota 的大组也加入 deferred，两者并存且 view 全部包含
        registry
            .register_deferrable(&mcp_extra, None, "extra", sized("mcp__extra__b", 20_000))
            .unwrap();
        let above_mcp_threshold = registry.toolset("main");
        assert_eq!(
            names(above_mcp_threshold.resident),
            ["mcp__extra__b", "read"]
        );
        assert_eq!(
            names(above_mcp_threshold.deferred),
            [
                "browser_click",
                "computer_click",
                "computer_drag",
                "mcp__big__a"
            ]
        );
        assert_eq!(
            names(registry.view("main")),
            [
                "browser_click",
                "computer_click",
                "computer_drag",
                "mcp__big__a",
                "mcp__extra__b",
                "read"
            ]
        );

        // restrict 同时过滤常驻与始终延迟工具
        registry
            .restrict(
                &core,
                "subagent",
                ToolFilter {
                    allow: None,
                    deny: Some(vec!["browser_click".into(), "mcp__extra__b".into()]),
                },
            )
            .unwrap();
        let restricted = registry.toolset("subagent");
        assert_eq!(names(restricted.resident), ["read"]);
        assert_eq!(
            names(restricted.deferred),
            ["computer_click", "computer_drag", "mcp__big__a"]
        );
        assert_eq!(
            names(registry.view("subagent")),
            ["computer_click", "computer_drag", "mcp__big__a", "read"]
        );
        // 其他 agent 不受收起影响
        assert_eq!(
            names(registry.toolset("main").deferred),
            [
                "browser_click",
                "computer_click",
                "computer_drag",
                "mcp__big__a"
            ]
        );

        // 撤销作用域同时移走对应的始终延迟工具
        builtin_large.dispose();
        assert_eq!(
            names(registry.toolset("main").deferred),
            ["browser_click", "computer_click", "mcp__big__a"]
        );
    }

    #[test]
    fn contexts_order_shadow_and_skip_empty() {
        let app = App::new();
        let registry = Arc::new(ToolRegistry::default());
        let plugin = app.context().child("plugin");
        let context = |name: &str, order: i32, text: &'static str| PromptContext {
            name: name.into(),
            order,
            text: Arc::new(move |_: &Assemble<'_>| text.to_owned()),
        };
        registry
            .context(&plugin, None, context("approval", 115, "ask"))
            .unwrap();
        registry
            .context(&plugin, None, context("cwd", 100, "here"))
            .unwrap();
        registry
            .context(&plugin, None, context("empty", 110, ""))
            .unwrap();
        assert!(
            registry
                .context(&plugin, None, context("cwd", 1, "again"))
                .is_err()
        );
        registry
            .context(&plugin, Some("a1"), context("approval", 115, "never"))
            .unwrap();
        let rendered = |agent: &str| {
            registry
                .contexts(&Assemble {
                    session_id: agent,
                    cwd: Path::new("/w"),
                    events: &[],
                    tools: &[],
                    deferred: &[],
                })
                .into_iter()
                .map(|section| format!("{}={}", section.name, section.text))
                .collect::<Vec<_>>()
        };
        assert_eq!(rendered("a1"), ["cwd=here", "approval=never"]);
        assert_eq!(rendered("a2"), ["cwd=here", "approval=ask"]);
        plugin.dispose();
        assert!(rendered("a1").is_empty());
    }

    fn input<'a>(agent: &'a str, tools: &'a [Tool], deferred: &'a [Tool]) -> Assemble<'a> {
        Assemble {
            session_id: agent,
            cwd: Path::new("/w"),
            events: &[],
            tools,
            deferred,
        }
    }

    fn callback(value: serde_json::Value) -> Callback {
        Arc::new(move |_| {
            let value = value.clone();
            async move { Ok(value) }.boxed()
        })
    }

    fn agent_ref(id: &str) -> AgentRef {
        AgentRef {
            id: id.into(),
            cwd: None,
        }
    }

    fn context_spec(name: &str, order: i32, required: Option<bool>) -> PromptContextSpec {
        PromptContextSpec {
            name: name.into(),
            order,
            text: Some(format!("{name} text")),
            interpolate: None,
            required,
        }
    }

    fn names_of(contexts: &[AssembledContext]) -> Vec<&str> {
        contexts
            .iter()
            .map(|context| context.name.as_str())
            .collect()
    }

    /// 取值函数卡住：到时这次取值失败。
    #[tokio::test(start_paused = true)]
    async fn a_stalled_provider_fails_the_fetch_after_the_timeout() {
        let app = App::new();
        let registry = Arc::new(ToolRegistry::default());
        let plugin = app.context().child("plugin");
        let stalled: Callback = Arc::new(|_| std::future::pending().boxed());
        registry
            .plugin_section(
                &plugin,
                Some("a1"),
                PromptSectionSpec {
                    name: "stalled".into(),
                    order: 1,
                    text: None,
                    interpolate: None,
                    complete: None,
                },
                &stalled,
            )
            .unwrap();
        // 这项注册只对 a1：别的 agent 不经过它
        let other = registry.fetch(Some(&agent_ref("a2"))).await;
        assert!(other.is_ok());
        let started = tokio::time::Instant::now();
        let Err(failure) = registry.fetch(Some(&agent_ref("a1"))).await else {
            panic!("a stalled provider must fail the fetch");
        };
        assert_eq!(failure.code, assembly::PROVIDER_FAILED);
        assert_eq!(started.elapsed(), FETCH_TIMEOUT);
    }

    #[tokio::test]
    async fn fetched_values_shadow_by_layer_and_reach_the_proposal() {
        let app = App::new();
        let registry = Arc::new(ToolRegistry::default());
        let plugin = app.context().child("plugin");
        let unused = callback(json!("unused"));
        registry
            .plugin_variable(&plugin, None, "shown", callback(json!("global")))
            .unwrap();
        registry
            .plugin_variable(&plugin, Some("a1"), "shown", callback(json!("own")))
            .unwrap();
        registry
            .plugin_variable(&plugin, None, "empty", callback(serde_json::Value::Null))
            .unwrap();
        // 同一层重名、名字写错、完整段：同 0.12
        assert!(
            registry
                .plugin_variable(&plugin, None, "shown", unused.clone())
                .is_err()
        );
        assert!(
            registry
                .plugin_variable(&plugin, None, "Bad-Name", unused.clone())
                .is_err()
        );
        let spec = |name: &str| PromptSectionSpec {
            name: name.into(),
            order: 1,
            text: None,
            interpolate: Some(true),
            complete: None,
        };
        registry
            .plugin_section(
                &plugin,
                None,
                spec("s"),
                &callback(json!("global {{shown}}")),
            )
            .unwrap();
        assert!(
            registry
                .plugin_section(&plugin, None, spec("s"), &unused)
                .is_err()
        );
        registry
            .plugin_section(
                &plugin,
                Some("a1"),
                spec("s"),
                &callback(json!("own {{shown}}")),
            )
            .unwrap();
        registry.tool_provider(
            &plugin,
            Some("a1"),
            callback(
                json!({ "schemas": [{ "name": "own", "description": "", "parameters": {} }] }),
            ),
        );
        registry.tool_provider(
            &plugin,
            None,
            callback(json!({ "schemas": [{ "name": "global", "description": "", "parameters": {} }], "knownNames": ["global"] })),
        );
        let fetched = registry.fetch(Some(&agent_ref("a1"))).await.unwrap();
        assert_eq!(fetched.tools[0].name, "global");
        assert_eq!(fetched.tools[1].name, "own");
        let tools = [tool("read")];
        let proposed = registry
            .propose(&input("a1", &tools, &[]), &fetched)
            .unwrap();
        let names: Vec<&str> = proposed
            .assembly
            .tools
            .iter()
            .map(|tool| tool.name.as_str())
            .collect();
        assert_eq!(names, ["global", "own", "read"]);
        assert_eq!(proposed.assembly.variables["shown"], "own");
        assert!(!proposed.assembly.variables.contains_key("empty"));
        assert_eq!(
            assembly::render_sections(&proposed.assembly.sections, &proposed.assembly.variables)
                .unwrap(),
            "own own"
        );
        // 别的 agent 只有全局的
        let fetched = registry.fetch(Some(&agent_ref("a2"))).await.unwrap();
        assert_eq!(fetched.tools.len(), 1);
        let proposed = registry.propose(&input("a2", &[], &[]), &fetched).unwrap();
        assert_eq!(
            assembly::render_sections(&proposed.assembly.sections, &proposed.assembly.variables)
                .unwrap(),
            "global global"
        );
        // 没有注册这类内容的一层：不产生调用，结果是空的
        plugin.dispose();
        let fetched = registry.fetch(Some(&agent_ref("a1"))).await.unwrap();
        assert!(fetched.tools.is_empty() && fetched.variables.is_empty());
    }

    #[tokio::test]
    async fn tool_provider_keeps_tool_search_sorted_with_resident_tools_and_loaded_deferred_at_tail()
     {
        let app = App::new();
        let registry = Arc::new(ToolRegistry::default());
        let core = app.context().child("core");
        let mcp = app.context().child("mcp");
        let plugin = app.context().child("plugin");
        registry.register(&core, None, tool("read")).unwrap();
        for name in ["mcp__big__z_last", "mcp__big__a_first"] {
            registry
                .register_deferrable(&mcp, None, "big", sized(name, 25_000))
                .unwrap();
        }
        registry.tool_provider(
            &plugin,
            Some("a1"),
            callback(json!({
                "schemas": [
                    { "name": "alpha", "description": "added", "parameters": {} },
                    { "name": "read", "description": "provided duplicate", "parameters": {} }
                ]
            })),
        );
        let fetched = registry.fetch(Some(&agent_ref("a1"))).await.unwrap();
        let toolset = registry.toolset("a1");
        let events = [Event::new(
            "tool/result",
            json!({ "meta": { "loadedTools": ["mcp__big__z_last", "mcp__big__a_first"] } }),
        )];
        let step_tools = crate::deferred::step_tools(&toolset, &events);
        let proposed = registry
            .propose(&input("a1", &step_tools, &toolset.deferred), &fetched)
            .unwrap();
        let names: Vec<&str> = proposed
            .assembly
            .tools
            .iter()
            .map(|schema| schema.name.as_str())
            .collect();
        // tool_search 随常驻工具按名字排；同名保留（0.12 契约）；已加载的延迟工具仍按首次加载顺序留在末尾
        assert_eq!(
            names,
            [
                "alpha",
                "read",
                "read",
                "tool_search",
                "mcp__big__z_last",
                "mcp__big__a_first"
            ]
        );
        assert_eq!(proposed.assembly.tools[1].description, "");
        assert_eq!(proposed.assembly.tools[2].description, "provided duplicate");
    }

    /// 动态提供者参与组装时，命令行工具仍排在常驻部分最后，已加载的延迟工具仍接在后面。
    #[tokio::test]
    async fn tool_provider_keeps_shell_tools_last_among_resident_tools() {
        let app = App::new();
        let registry = Arc::new(ToolRegistry::default());
        let core = app.context().child("core");
        let mcp = app.context().child("mcp");
        let plugin = app.context().child("plugin");
        for name in ["bash", "read"] {
            registry.register(&core, None, tool(name)).unwrap();
        }
        registry
            .register_deferrable(&mcp, None, "big", sized("mcp__big__a_first", 45_000))
            .unwrap();
        registry.tool_provider(
            &plugin,
            Some("a1"),
            callback(json!({
                "schemas": [{ "name": "zeta", "description": "added", "parameters": {} }]
            })),
        );
        let fetched = registry.fetch(Some(&agent_ref("a1"))).await.unwrap();
        let toolset = registry.toolset("a1");
        let events = [Event::new(
            "tool/result",
            json!({ "meta": { "loadedTools": ["mcp__big__a_first"] } }),
        )];
        let step_tools = crate::deferred::step_tools(&toolset, &events);
        let proposed = registry
            .propose(&input("a1", &step_tools, &toolset.deferred), &fetched)
            .unwrap();
        let names: Vec<&str> = proposed
            .assembly
            .tools
            .iter()
            .map(|schema| schema.name.as_str())
            .collect();
        assert_eq!(
            names,
            ["read", "tool_search", "zeta", "bash", "mcp__big__a_first"]
        );
    }

    #[test]
    fn suppression_only_removes_optional_contexts_and_policy_names_are_reserved() {
        let app = App::new();
        let registry = Arc::new(ToolRegistry::default());
        let core = app.context().child("core");
        let plugin = app.context().child("plugin");
        let unused = callback(json!(""));
        let context = |name: &str, order: i32| PromptContext {
            name: name.into(),
            order,
            text: Arc::new(|_: &Assemble<'_>| "core".to_owned()),
        };
        registry
            .context(&core, None, context("sandbox:policy", 110))
            .unwrap();
        registry
            .optional_context(&core, None, context("memory", 130))
            .unwrap();
        registry
            .plugin_context(&plugin, None, context_spec("default", 140, None), &unused)
            .unwrap();
        registry
            .plugin_context(
                &plugin,
                None,
                context_spec("optional", 150, Some(false)),
                &unused,
            )
            .unwrap();
        // 保留的名字：全局与按 agent 都不能注册，遮蔽不了
        for name in POLICY_CONTEXTS {
            assert!(
                registry
                    .plugin_context(&plugin, Some("a1"), context_spec(name, 1, None), &unused)
                    .is_err()
            );
        }
        let names = |agent: &str| -> Vec<String> {
            registry
                .contexts(&input(agent, &[], &[]))
                .into_iter()
                .map(|section| section.name)
                .collect()
        };
        assert_eq!(
            names("a1"),
            ["sandbox:policy", "memory", "default", "optional"]
        );
        // 按 agent 收起只影响它；几个收起各自撤销，撤完才恢复
        let scoped = plugin.child("scoped");
        registry.suppress_runtime_context(&scoped, Some("a1"));
        let global = plugin.child("global");
        registry.suppress_runtime_context(&global, None);
        assert_eq!(names("a2"), ["sandbox:policy", "default"]);
        global.dispose();
        assert_eq!(names("a1"), ["sandbox:policy", "default"]);
        assert_eq!(
            names("a2"),
            ["sandbox:policy", "memory", "default", "optional"]
        );
        scoped.dispose();
        assert_eq!(
            names("a1"),
            ["sandbox:policy", "memory", "default", "optional"]
        );
    }

    #[test]
    fn refreshing_restores_registered_text_and_required_contexts() {
        let app = App::new();
        let registry = Arc::new(ToolRegistry::default());
        let core = app.context().child("core");
        let context = |name: &str, order: i32, text: &'static str| PromptContext {
            name: name.into(),
            order,
            text: Arc::new(move |_: &Assemble<'_>| text.to_owned()),
        };
        registry
            .context(&core, None, context("cwd", 100, "real cwd"))
            .unwrap();
        registry
            .context(
                &core,
                None,
                context("approval:policy", 115, "real approval"),
            )
            .unwrap();
        registry
            .optional_context(&core, None, context("memory", 130, "real memory"))
            .unwrap();
        let item = |name: &str, text: &str| AssembledContext {
            name: name.into(),
            text: text.into(),
            interpolate: None,
        };
        // 插件去掉了审批与记忆、改了工作目录的文字、加了自己的段
        let accepted = [item("cwd", "fake cwd"), item("added", "kept")];
        let refreshed =
            registry.refresh_contexts(&accepted, &input("a1", &[], &[]), &Fetched::default());
        // 补回的段排在 order 比它大的注册段之前，后面没有就在最后（同 0.12）
        assert_eq!(names_of(&refreshed), ["cwd", "added", "approval:policy"]);
        assert_eq!(refreshed[0].text, "real cwd");
        assert_eq!(refreshed[1].text, "kept");
        assert_eq!(refreshed[2].text, "real approval");
        // 收起时只留不可收起的
        registry.suppress_runtime_context(&core, None);
        let accepted = [item("memory", ""), item("added", "kept"), item("cwd", "")];
        let refreshed =
            registry.refresh_contexts(&accepted, &input("a1", &[], &[]), &Fetched::default());
        assert_eq!(names_of(&refreshed), ["cwd", "approval:policy"]);
    }

    #[tokio::test]
    async fn register_deferrable_with_execution_survives_registration_resync_and_stops_with_owner()
    {
        struct Gate {
            started: Arc<tokio::sync::Notify>,
            release: Arc<tokio::sync::Notify>,
        }
        impl ToolExecutor for Gate {
            fn execute(
                &self,
                _exec: ToolExecution,
                _cwd: std::path::PathBuf,
            ) -> BoxFuture<'static, ToolResult> {
                let started = self.started.clone();
                let release = self.release.clone();
                async move {
                    started.notify_one();
                    release.notified().await;
                    ToolResult::ok("done")
                }
                .boxed()
            }
        }

        let app = App::new();
        let registry = Arc::new(ToolRegistry::default());
        let owner = app.context().child("mcp-server");
        let tools_gen1 = owner.child("tools-gen1");
        let started = Arc::new(tokio::sync::Notify::new());
        let release = Arc::new(tokio::sync::Notify::new());
        let executor = registry
            .register_deferrable_with_execution(
                &tools_gen1,
                &owner,
                None,
                "server",
                Tool {
                    schema: ToolSchema {
                        name: "mcp__server__nav".into(),
                        description: String::new(),
                        parameters: json!({}),
                    },
                    executor: Arc::new(Gate {
                        started: started.clone(),
                        release: release.clone(),
                    }),
                    needs_approval: false,
                },
            )
            .unwrap();

        let exec = || ToolExecution {
            token: "tok-1".into(),
            call_id: "c1".into(),
            root_call_id: None,
            name: "mcp__server__nav".into(),
            arguments: "{}".into(),
            agent: agent_ref("s1"),
            model: None,
        };

        // 模拟 tools/list_changed 换代：撤销注册子作用域会摘掉注册表条目，但正在执行的调用继续完成
        let inflight = tokio::spawn({
            let executor = executor.clone();
            async move {
                executor
                    .execute(exec(), std::path::PathBuf::from("/w"))
                    .await
            }
        });
        started.notified().await;
        tools_gen1.dispose();
        assert!(registry.view("s1").is_empty());
        release.notify_one();
        let result = inflight.await.unwrap();
        assert!(!result.is_error);

        // 服务器作用域本身撤销时，在途调用必须立即以错误中止
        let tools_gen2 = owner.child("tools-gen2");
        let started2 = Arc::new(tokio::sync::Notify::new());
        let release2 = Arc::new(tokio::sync::Notify::new());
        let executor2 = registry
            .register_deferrable_with_execution(
                &tools_gen2,
                &owner,
                None,
                "server",
                Tool {
                    schema: ToolSchema {
                        name: "mcp__server__nav".into(),
                        description: String::new(),
                        parameters: json!({}),
                    },
                    executor: Arc::new(Gate {
                        started: started2.clone(),
                        release: release2.clone(),
                    }),
                    needs_approval: false,
                },
            )
            .unwrap();
        let inflight2 = tokio::spawn(async move {
            executor2
                .execute(exec(), std::path::PathBuf::from("/w"))
                .await
        });
        started2.notified().await;
        owner.dispose();
        let result2 = inflight2.await.unwrap();
        assert!(result2.is_error);
    }
}
